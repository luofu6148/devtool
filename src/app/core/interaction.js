(function (DT) {
  'use strict';

  if (!DT || typeof DT !== 'object') throw new Error('devtool interaction.js requires DT');

  var E = DT.ERR || {
    EINVAL: 'EINVAL', EIO: 'EIO', EINTERACTION: 'EINTERACTION'
  };
  var makeError = DT.makeError || function (code, msg, extra) {
    var e = new Error(msg || code); e.name = 'DevError'; e.code = code; e.isDevError = true;
    if (extra) Object.keys(extra).forEach(function (k) { e[k] = extra[k]; });
    return e;
  };

  var MAX_QUESTIONS = 6;
  var MAX_OPTIONS = 8;
  var MAX_QUESTION_LEN = 500;
  var MAX_OPTION_LABEL_LEN = 120;
  var MAX_OPTION_DESC_LEN = 300;
  var MAX_CUSTOM_LEN = 4000;

  function str(v) {
    return typeof v === 'string' ? v : (v == null ? '' : String(v));
  }
  function clean(v) {
    return str(v).replace(/\s+/g, ' ').trim();
  }

  function normalizeQuestions(input) {
    if (!Array.isArray(input) || input.length === 0) {
      throw makeError(E.EINVAL, 'questions 必须是非空数组');
    }
    if (input.length > MAX_QUESTIONS) {
      throw makeError(E.EINVAL, '一次最多提问 ' + MAX_QUESTIONS + ' 个问题');
    }
    var used = Object.create(null);
    var out = [];
    for (var i = 0; i < input.length; i++) {
      var q = input[i];
      if (!q || typeof q !== 'object' || Array.isArray(q)) {
        throw makeError(E.EINVAL, 'questions[' + i + '] 必须是对象');
      }
      var question = clean(q.question);
      if (!question) throw makeError(E.EINVAL, 'questions[' + i + '].question 不能为空');
      if (question.length > MAX_QUESTION_LEN) throw makeError(E.EINVAL, '问题文字过长');
      var header = clean(q.header).slice(0, 60);
      var id = typeof q.id === 'string' && q.id.trim() ? q.id.trim().slice(0, 64) : ('q' + (i + 1));
      if (used[id]) throw makeError(E.EINVAL, '问题 id 重复: ' + id);
      used[id] = true;
      var options = [];
      if (q.options != null) {
        if (!Array.isArray(q.options)) throw makeError(E.EINVAL, 'questions[' + i + '].options 必须是数组');
        if (q.options.length > MAX_OPTIONS) throw makeError(E.EINVAL, '每个问题最多 ' + MAX_OPTIONS + ' 个选项');
        var labels = Object.create(null);
        for (var j = 0; j < q.options.length; j++) {
          var o = q.options[j];
          if (!o || typeof o !== 'object' || Array.isArray(o)) {
            throw makeError(E.EINVAL, 'questions[' + i + '].options[' + j + '] 必须是对象');
          }
          var label = clean(o.label);
          if (!label) throw makeError(E.EINVAL, '选项 label 不能为空');
          if (label.length > MAX_OPTION_LABEL_LEN) throw makeError(E.EINVAL, '选项 label 过长');
          if (labels[label]) throw makeError(E.EINVAL, '同一问题内选项 label 重复: ' + label);
          labels[label] = true;
          var desc = clean(o.description).slice(0, MAX_OPTION_DESC_LEN);
          options.push({ label: label, description: desc });
        }
      }
      var multiSelect = q.multiSelect === true;
      // 没有选项时只能自定义回答；有选项时默认允许“其他”自由文本，模型可显式关闭。
      var allowCustom = q.allowCustom === false ? false : true;
      if (!options.length && !allowCustom) {
        throw makeError(E.EINVAL, '没有选项的问题必须允许自定义回答');
      }
      out.push({ id: id, header: header, question: question, options: options, multiSelect: multiSelect, allowCustom: allowCustom });
    }
    return out;
  }

  function normalizeAnswer(raw) {
    if (!raw || typeof raw !== 'object') return { answered: false, reason: 'no-answer' };
    if (raw.answered !== true) {
      var reason = typeof raw.reason === 'string' && raw.reason ? raw.reason : 'cancelled';
      return { answered: false, reason: reason };
    }
    var list = Array.isArray(raw.answers) ? raw.answers : [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var a = list[i];
      if (!a || typeof a !== 'object') continue;
      var selected = Array.isArray(a.selected) ? a.selected.map(clean).filter(Boolean) : [];
      var custom = clean(a.custom).slice(0, MAX_CUSTOM_LEN);
      out.push({ id: str(a.id).slice(0, 64), question: str(a.question), selected: selected, custom: custom });
    }
    return { answered: true, answers: out };
  }

  function validateAnswer(questions, answer) {
    if (!answer || answer.answered !== true) return answer;
    var byId = Object.create(null);
    answer.answers.forEach(function (a) { byId[a.id] = a; });
    for (var i = 0; i < questions.length; i++) {
      var q = questions[i];
      var a = byId[q.id];
      if (!a) throw makeError(E.EINVAL, '缺少问题回答: ' + q.id);
      if (!a.selected.length && !a.custom) throw makeError(E.EINVAL, '问题 ' + q.id + ' 还没有回答');
      if (!q.multiSelect && a.selected.length > 1) {
        throw makeError(E.EINVAL, '问题 ' + q.id + ' 只能选择一个选项');
      }
    }
    return answer;
  }

  /* Interaction：提问接到 UI；与 Approval 共用模态队列；无 handler 不悬挂；不负责审批。 */
  function Interaction(opts) {
    if (!(this instanceof Interaction)) return new Interaction(opts);
    this._handler = null;
    this._chain = Promise.resolve();
    this._pending = 0;
    if (opts && typeof opts.handler === 'function') this._handler = opts.handler;
  }

  Interaction.prototype.setHandler = function setHandler(fn) {
    if (fn != null && typeof fn !== 'function') throw makeError(E.EINVAL, 'setHandler 需要函数或 null');
    this._handler = fn || null;
    return this;
  };

  Interaction.prototype.hasHandler = function hasHandler() {
    return typeof this._handler === 'function';
  };

  Interaction.prototype.pending = function pending() {
    return this._pending;
  };

  Interaction.prototype.request = function request(req) {
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      return Promise.reject(makeError(E.EINVAL, '提问请求必须是对象'));
    }
    var questions;
    try {
      questions = normalizeQuestions(req.questions);
    } catch (err) {
      return Promise.reject(err);
    }
    var copy = {
      title: clean(req.title).slice(0, 120),
      questions: questions,
      sessionId: typeof req.sessionId === 'string' ? req.sessionId : undefined,
      agentId: typeof req.agentId === 'string' ? req.agentId : undefined,
      sourceLabel: clean(req.sourceLabel).slice(0, 160),
      origin: clean(req.origin).slice(0, 60) || 'agent',
      signal: req.signal,
      timeoutMs: Number(req.timeoutMs) > 0 ? Number(req.timeoutMs) : 0
    };
    var self = this;
    self._pending++;
    var run = function () {
      if (copy.signal && copy.signal.aborted) {
        self._pending = Math.max(0, self._pending - 1);
        return { answered: false, reason: 'aborted' };
      }
      var handler = self._handler;
      if (typeof handler !== 'function') {
        self._pending = Math.max(0, self._pending - 1);
        return { answered: false, reason: 'unavailable' };
      }
      var p;
      try { p = handler(copy); } catch (err) {
        self._pending = Math.max(0, self._pending - 1);
        return { answered: false, reason: 'error', error: (err && err.message) ? err.message : String(err) };
      }
      return Promise.resolve(p).then(function (res) {
        self._pending = Math.max(0, self._pending - 1);
        var answer = normalizeAnswer(res);
        try { return validateAnswer(questions, answer); } catch (err) {
          return { answered: false, reason: 'invalid-answer', error: (err && err.message) ? err.message : String(err) };
        }
      }, function (err) {
        self._pending = Math.max(0, self._pending - 1);
        return { answered: false, reason: 'error', error: (err && err.message) ? err.message : String(err) };
      });
    };
    var result = self._chain.then(run, run);
    self._chain = result.then(function () {}, function () {});
    return result;
  };

  function shortId(id) {
    var s = str(id);
    return s.length > 12 ? s.slice(0, 8) + '…' : s;
  }

  /* 注册 ask_user（risk=read；子代理直接拒绝）。 */
  function registerAskTool(tools, opts) {
    if (!tools || typeof tools.register !== 'function') throw makeError(E.EINVAL, 'registerAskTool 需要 tools 实例');
    var interaction = opts && opts.interaction;
    if (!interaction || typeof interaction.request !== 'function') throw makeError(E.EINVAL, 'registerAskTool 需要 interaction 服务');
    if (typeof tools.has === 'function' && tools.has('ask_user')) return tools.get('ask_user');
    tools.register({
      id: 'ask_user',
      title: '向用户提问',
      group: '交互',
      risk: 'read',
      description: '在继续执行前向用户提出 1–6 个结构化问题（单选/多选，可附自由文本）。工具会阻塞并弹出提问模态，直到用户回答、跳过或在运行时被取消。只在需要用户决定、澄清需求或确认偏好时使用；不要用它询问系统已能查到的信息。子代理不可调用。',
      input: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          questions: { type: 'array' }
        },
        required: ['questions']
      },
      validate: function (args) {
        normalizeQuestions(args.questions);
        if (args.title != null && typeof args.title !== 'string') throw makeError(E.EINVAL, 'title 必须是字符串');
      },
      run: async function (args, ctx) {
        ctx = ctx || {};
        if (ctx.origin === 'subagent' || (typeof ctx.depth === 'number' && ctx.depth > 0)) {
          throw makeError(E.EINTERACTION || 'EINTERACTION', '子代理不能向用户提问', { reason: 'subagent' });
        }
        var source = '';
        if (ctx.sessionId) source = '会话 ' + shortId(ctx.sessionId);
        if (ctx.agentId) source += (source ? ' · ' : '') + '代理 ' + shortId(ctx.agentId);
        var res = await interaction.request({
          title: args.title || 'AI 想确认一些事情',
          questions: args.questions,
          sessionId: ctx.sessionId,
          agentId: ctx.agentId,
          sourceLabel: source,
          origin: ctx.origin || 'agent',
          signal: ctx.signal,
          timeoutMs: 0
        });
        if (res && res.answered === true) {
          return { answered: true, answers: res.answers || [] };
        }
        return { answered: false, reason: (res && res.reason) || 'cancelled' };
      }
    });
    return tools.get('ask_user');
  }

  DT.Interaction = Interaction;
  DT.interactionCore = {
    MAX_QUESTIONS: MAX_QUESTIONS,
    MAX_OPTIONS: MAX_OPTIONS,
    normalizeQuestions: normalizeQuestions,
    normalizeAnswer: normalizeAnswer,
    registerAskTool: registerAskTool
  };
  DT.registerAskTool = registerAskTool;
})(DT);
