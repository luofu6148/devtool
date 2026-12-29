(function (AG) {
  'use strict';

  /*
   * agent 工具注册表：
   * - 模型侧工具名只能是 [A-Za-z0-9_-]（DeepSeek/OpenAI function name 限制）；
   *   内部 id 仍保留 workspace.read 这样的命名，模型名由 id 稳定转换得到。
   * - 所有执行都经 host.callTool -> devtool DT.Tools.call，统一审批/审计。
   * - 结果规范为 {ok, data, content, error?, meta}，model content 有预算截断。
   */

  var NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
  var DEFAULT_MAX_MODEL_CHARS = 60000;

  function clone(v) {
    if (v == null) return v;
    return AG.cloneJson(v);
  }

  function toModelName(id) {
    var s = String(id == null ? '' : id).replace(/[^A-Za-z0-9_-]/g, '_');
    if (!/^[A-Za-z]/.test(s)) s = 't_' + s;
    return s.slice(0, 64);
  }

  function jsonString(value) {
    try {
      var s = JSON.stringify(value);
      if (typeof s === 'string') return s;
    } catch (_e) {}
    try { return String(value); } catch (_e2) { return '[unserializable]'; }
  }

  /* ------------------------- JSON Schema 子集校验 ------------------------- */
  function typeMatches(type, value) {
    if (type === 'string') return typeof value === 'string';
    if (type === 'number') return typeof value === 'number' && isFinite(value);
    if (type === 'integer') return typeof value === 'number' && isFinite(value) && Math.floor(value) === value;
    if (type === 'boolean') return typeof value === 'boolean';
    if (type === 'array') return Array.isArray(value);
    if (type === 'object') return AG.isPlainObject(value);
    if (type === 'null') return value === null;
    return true;
  }

  function validateJsonSchema(schema, value, options) {
    options = options || {};
    var errors = [];
    var maxErrors = Number(options.maxErrors) || 20;
    function err(path, msg) {
      if (errors.length < maxErrors) errors.push((path || '$') + ': ' + msg);
    }
    function walk(s, v, path, depth) {
      if (errors.length >= maxErrors) return;
      if (depth > 30) { err(path, 'schema 嵌套过深'); return; }
      if (!s || typeof s !== 'object') return;
      if (Array.isArray(s.type)) {
        var okAny = false;
        for (var ti = 0; ti < s.type.length; ti++) if (typeMatches(s.type[ti], v)) { okAny = true; break; }
        if (!okAny) { err(path, '类型应为 ' + s.type.join('|')); return; }
      } else if (typeof s.type === 'string' && !typeMatches(s.type, v)) {
        err(path, '类型应为 ' + s.type + '，实际 ' + (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v));
        return;
      }
      if (s.enum && Array.isArray(s.enum)) {
        var found = false;
        for (var ei = 0; ei < s.enum.length; ei++) if (s.enum[ei] === v) { found = true; break; }
        if (!found) err(path, '值不在枚举范围内');
      }
      if (s.const !== undefined && s.const !== v) err(path, '值必须等于固定值');
      if (typeof v === 'string') {
        if (s.minLength != null && v.length < s.minLength) err(path, '字符串太短（最少 ' + s.minLength + '）');
        if (s.maxLength != null && v.length > s.maxLength) err(path, '字符串太长（最多 ' + s.maxLength + '）');
      }
      if (typeof v === 'number') {
        if (s.minimum != null && v < s.minimum) err(path, '数值小于最小值 ' + s.minimum);
        if (s.maximum != null && v > s.maximum) err(path, '数值大于最大值 ' + s.maximum);
      }
      if (Array.isArray(v)) {
        if (s.minItems != null && v.length < s.minItems) err(path, '数组元素太少（最少 ' + s.minItems + '）');
        if (s.maxItems != null && v.length > s.maxItems) err(path, '数组元素太多（最多 ' + s.maxItems + '）');
        if (s.items && typeof s.items === 'object') {
          for (var ai = 0; ai < v.length; ai++) walk(s.items, v[ai], path + '[' + ai + ']', depth + 1);
        }
      }
      if (AG.isPlainObject(v)) {
        if (Array.isArray(s.required)) {
          for (var ri = 0; ri < s.required.length; ri++) {
            var rk = s.required[ri];
            if (!Object.prototype.hasOwnProperty.call(v, rk) || v[rk] === undefined) err(path, '缺少必填字段 ' + rk);
          }
        }
        if (s.properties && typeof s.properties === 'object') {
          Object.keys(s.properties).forEach(function (k) {
            if (Object.prototype.hasOwnProperty.call(v, k)) walk(s.properties[k], v[k], path + '.' + k, depth + 1);
          });
        }
        if (s.additionalProperties === false) {
          var known = s.properties || {};
          Object.keys(v).forEach(function (k) {
            if (v[k] !== undefined && !Object.prototype.hasOwnProperty.call(known, k)) err(path, '不支持的字段 ' + k);
          });
        }
      }
      if (Array.isArray(s.allOf)) s.allOf.forEach(function (sub) { walk(sub, v, path, depth + 1); });
      if (Array.isArray(s.anyOf)) {
        var anyOk = s.anyOf.some(function (sub) {
          var probe = { errors: [] };
          return validateJsonSchema(sub, v, { maxErrors: 1 }).length === 0;
        });
        if (!anyOk) err(path, '不满足 anyOf 中的任何 schema');
      }
      if (Array.isArray(s.oneOf)) {
        var oneCount = s.oneOf.filter(function (sub) {
          return validateJsonSchema(sub, v, { maxErrors: 1 }).length === 0;
        }).length;
        if (oneCount !== 1) err(path, '必须恰好满足 oneOf 中的一个 schema');
      }
    }
    walk(schema, value, '$', 0);
    return errors;
  }

  function truncateTextHeadTail(text, maxChars, info) {
    var s = String(text == null ? '' : text);
    if (s.length <= maxChars) return s;
    var tail = Math.floor(maxChars * 0.2);
    var head = Math.max(0, maxChars - tail - 120);
    var note = '\n…[内容已截断：共 ' + s.length + ' 字符，展示前 ' + head + ' 与后 ' + tail + ' 字符]…\n';
    if (info) info.truncated = true;
    return s.slice(0, head) + note + (tail > 0 ? s.slice(-tail) : '');
  }

  function applyModelBudget(blocks, maxChars) {
    var info = { truncated: false, totalTextChars: 0, keptTextChars: 0 };
    var out = [];
    var used = 0;
    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i];
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') {
        var text = String(b.text == null ? '' : b.text);
        info.totalTextChars += text.length;
        var remain = maxChars - used;
        if (remain <= 0) { info.truncated = true; continue; }
        if (text.length > remain) {
          var cut = truncateTextHeadTail(text, remain, info);
          out.push({ type: 'text', text: cut });
          used += Math.min(cut.length, remain);
        } else {
          out.push({ type: 'text', text: text });
          used += text.length;
        }
      } else {
        out.push(clone(b));
      }
    }
    if (info.truncated) out.push({ type: 'text', text: '（工具结果已按上下文预算截断；需要更多内容时请缩小范围或使用 offset/limit 继续读取。）' });
    info.keptTextChars = used;
    return { blocks: out, info: info };
  }

  function defaultProject(raw) {
    return {
      data: raw,
      content: [{ type: 'text', text: jsonString(raw) }]
    };
  }

  function contentText(content) {
    if (!Array.isArray(content)) return '';
    var arr = [];
    for (var i = 0; i < content.length; i++) {
      var b = content[i];
      if (b && b.type === 'text') arr.push(String(b.text == null ? '' : b.text));
      else if (b) arr.push('[' + (b.type || 'block') + ']');
    }
    return arr.join('\n');
  }

  function errorResult(err, entry, startedAt) {
    var e = AG.asError(err);
    var error = {
      code: e.code || AG.ERR.EIO,
      message: e.message || String(e),
      reason: e.reason,
      approval: e.approval,
      policy: e.policy
    };
    var parts = ['工具错误 [' + error.code + ']：' + error.message];
    if (error.reason) parts.push('原因：' + error.reason);
    if (error.approval) parts.push('审批：' + error.approval + (error.policy ? ' / ' + error.policy : ''));
    var content = [{ type: 'text', text: parts.join('\n') }];
    return {
      ok: false,
      data: null,
      content: content,
      error: error,
      meta: {
        toolId: entry ? entry.id : null,
        modelName: entry ? entry.name : null,
        title: entry ? entry.title : '',
        risk: entry ? entry.risk : 'write',
        durationMs: Date.now() - (startedAt || Date.now()),
        truncated: false
      }
    };
  }

  function hashToolList(modelTools) {
    var s = jsonString(modelTools);
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return ('00000000' + h.toString(16)).slice(-8) + ':' + s.length;
  }

  function createToolRegistry(options) {
    options = options || {};
    var host = options.host;
    if (!host || typeof host.callTool !== 'function') {
      throw AG.makeError(AG.ERR.EINVAL, 'createToolRegistry 需要 host.callTool');
    }
    var defs = Array.isArray(options.defs) ? options.defs : [];
    var maxModelChars = Number(options.maxModelChars) > 0 ? Number(options.maxModelChars) : DEFAULT_MAX_MODEL_CHARS;
    var entries = [];
    var byId = Object.create(null);
    var byName = Object.create(null);
    var lockTails = Object.create(null);
    var lockOwners = Object.create(null);
    var env = {
      host: host,
      workspaceId: function () {
        if (typeof options.resolveWorkspaceId === 'function') {
          try {
            var w = options.resolveWorkspaceId();
            if (typeof w === 'string' && w) return w;
          } catch (_e) {}
        }
        return host.activeWorkspaceId ? host.activeWorkspaceId() : 'default';
      }
    };

    function summarizeLogValue(value, max) {
      if (value === undefined) return '';
      try {
        var s = JSON.stringify(value, function (_k, v) {
          if (typeof v === 'string' && v.length > 300) return v.slice(0, 300) + '…(' + v.length + '字)';
          return v;
        });
        if (s == null) s = String(value);
        if (s.length > max) s = s.slice(0, max) + '…';
        return s;
      } catch (_e) {
        return '[无法序列化]';
      }
    }

    function isSubagentContext(ctx) {
      if (!ctx || typeof ctx !== 'object') return false;
      if (ctx.origin === 'subagent') return true;
      var d = Number(ctx.depth);
      return isFinite(d) && d > 0;
    }

    /*
     * 未进入 devtool Tools 的拒绝点补审计（如 catalog prepare 阶段 EROOT/权限拒绝）。
     * 只传工具/风险/定位字段/错误码与 ctx；不带参数内容，失败不影响工具结果。
     */
    function auditDenied(entry, args, ctx, err) {
      try {
        if (!host || typeof host.recordDenied !== 'function') return;
        host.recordDenied({
          toolId: entry && entry.id,
          risk: entry && entry.risk,
          args: args,
          ctx: ctx || {},
          error: err
        });
      } catch (_eDenied) { /* 审计失败不影响工具结果 */ }
    }

    /*
     * 写 devtool 运行日志（logs 工作区）：
     * - 根 Agent 工具 -> kind 'agent'；子代理工具 -> kind 'subagent'；
     * - 根 Agent 的宿主顶层执行 -> kind 'top'（与编辑器顶层日志同一类，actor 区分）。
     * 这是执行后的运行日志；审批/审计仍由 devtool Tools 的 audit 负责。
     * 写入失败不能影响工具结果。
     */
    function appendToolLog(entry, input, ctx, outcome, startedAt) {
      if (!host || typeof host.log !== 'function') return;
      try {
        var c = ctx || {};
        var sub = isSubagentContext(c);
        var kind = (entry.id === 'runtime.topEval' && !sub) ? 'top' : (sub ? 'subagent' : 'agent');
        var depth = Number(c.depth);
        if (!isFinite(depth) || depth < 0) depth = 0;
        var rec = {
          actor: c.actor || 'agent',
          origin: c.origin || (sub ? 'subagent' : 'agent'),
          depth: depth,
          agentId: c.agentId,
          sessionId: c.sessionId,
          requestId: c.requestId,
          runId: c.runId,
          callId: c.callId,
          jobId: c.jobId,
          tool: entry.id,
          title: entry.title || entry.id,
          risk: entry.risk || 'write',
          ok: outcome.ok === true,
          decision: outcome.ok === true ? 'allowed' : 'error',
          argsSummary: summarizeLogValue(input, 500),
          durationMs: Math.max(0, Date.now() - (startedAt || Date.now()))
        };
        if (c.background === true) rec.background = true;
        if (entry.id === 'runtime.topEval' && !sub) {
          rec.level = 'top';
          rec.target = 'window.top';
          if (input && typeof input.code === 'string') rec.code = input.code.slice(0, 2000);
          if (input && typeof input.label === 'string') rec.label = input.label.slice(0, 120);
        }
        if (outcome.ok === true) {
          var data = outcome.data;
          if (entry.id === 'runtime.topEval' && !sub && data && typeof data === 'object') {
            rec.value = String(data.valueText == null ? '' : data.valueText).slice(0, 2000);
            rec.valueType = data.valueType || '';
            rec.truncated = data.truncated === true;
            if (data.totalChars !== undefined) rec.totalChars = data.totalChars;
          } else {
            rec.resultSummary = summarizeLogValue(data, 500);
          }
        } else {
          var e = AG.asError(outcome.error);
          rec.errorCode = e.code || AG.ERR.EIO;
          rec.errorMessage = String(e.message || outcome.error || '').slice(0, 1000);
          if (e.approval) rec.approval = e.approval;
          if (e.policy) rec.policy = e.policy;
          rec.decision = e.code === AG.ERR.EAPPROVAL ? 'denied' : 'error';
        }
        host.log(kind, rec);
      } catch (_eLog) {}
    }

    /*
     * loop 在未进入 call() 的路径（非法 JSON、预取消、provider 截断未执行等）
     * 调用这里补一条运行日志。已进入 call() 的路径仍由 appendToolLog 记录，
     * 避免同一次模型 tool_call 写两条。
     */
    function logCall(name, input, ctx, outcome, startedAt) {
      var entry = resolve(name);
      if (!entry) entry = { id: String(name == null ? '' : name), title: String(name == null ? '' : name), risk: 'read' };
      appendToolLog(entry, input, ctx || {}, outcome || { ok: false, error: AG.makeError(AG.ERR.EINVAL, '工具未执行') }, startedAt || Date.now());
    }

    function makeEntry(def, index) {
      if (!def || typeof def !== 'object') throw AG.makeError(AG.ERR.EINVAL, '工具定义必须是对象');
      if (typeof def.id !== 'string' || !def.id) throw AG.makeError(AG.ERR.EINVAL, '工具定义缺少 id');
      var name = def.name || toModelName(def.id);
      if (!NAME_RE.test(name)) throw AG.makeError(AG.ERR.EINVAL, '模型工具名非法: ' + name);
      if (byId[def.id]) throw AG.makeError(AG.ERR.EINVAL, '工具 id 重复: ' + def.id);
      if (byName[name]) throw AG.makeError(AG.ERR.EINVAL, '模型工具名重复: ' + name);
      var entry = {
        id: def.id,
        name: name,
        title: def.title || def.id,
        description: def.description || '',
        inputSchema: def.inputSchema || { type: 'object', properties: {}, additionalProperties: false },
        risk: def.risk || 'write',
        prepare: typeof def.prepare === 'function' ? def.prepare : null,
        project: typeof def.project === 'function' ? def.project : null,
        lock: (typeof def.lock === 'string' && def.lock) ? def.lock : null,
        concurrencySafe: def.concurrencySafe === true && (def.risk || 'write') === 'read',
        background: def.background === true,
        setsOwner: (typeof def.setsOwner === 'string' && def.setsOwner) ? def.setsOwner : null,
        requiresOwner: (typeof def.requiresOwner === 'string' && def.requiresOwner) ? def.requiresOwner : null,
        order: index
      };
      byId[entry.id] = entry;
      byName[entry.name] = entry;
      entries.push(entry);
      return entry;
    }

    defs.forEach(function (def, index) {
      makeEntry(def, index);
    });

    function modelTools() {
      return entries.map(function (e) {
        return {
          type: 'function',
          function: {
            name: e.name,
            description: e.description,
            parameters: clone(e.inputSchema)
          }
        };
      });
    }

    function list() {
      return entries.map(function (e) {
        return { id: e.id, name: e.name, title: e.title, risk: e.risk };
      });
    }

    function resolve(nameOrId) {
      if (typeof nameOrId !== 'string' || !nameOrId) return null;
      return byName[nameOrId] || byId[nameOrId] || null;
    }

    function add(def) {
      var order = 0;
      for (var i = 0; i < entries.length; i++) {
        if (Number(entries[i].order) >= order) order = Number(entries[i].order) + 1;
      }
      return makeEntry(def, order);
    }

    function remove(id) {
      if (typeof id !== 'string' || !id) return false;
      var entry = byId[id];
      if (!entry) return false;
      delete byId[id];
      if (byName[entry.name]) delete byName[entry.name];
      for (var i = 0; i < entries.length; i++) {
        if (entries[i] === entry) {
          entries.splice(i, 1);
          break;
        }
      }
      return true;
    }

    /* 全局资源锁（如 headless preview/test 单例）：同一 key 串行执行。 */
    function withLock(key, task) {
      var prev = lockTails[key] || Promise.resolve();
      var run = prev.then(task, task);
      lockTails[key] = run.then(function () {}, function () {});
      return run;
    }

    async function call(nameOrId, args, ctx) {
      var startedAt = Date.now();
      var entry = resolve(nameOrId);
      if (!entry) {
        // 模型调用了不存在的工具：作为普通工具错误回给模型，不抛给 loop。
        var e = AG.makeError(AG.ERR.ENOENT, '未知工具: ' + String(nameOrId));
        appendToolLog({ id: String(nameOrId), title: String(nameOrId), risk: 'read' }, {}, ctx || {}, { ok: false, error: e }, startedAt);
        return errorResult(e, null, startedAt);
      }
      var input = (args === undefined || args === null) ? {} : args;
      if (!AG.isPlainObject(input)) {
        var invalidInputErr = AG.makeError(AG.ERR.EINVAL, '工具参数必须是对象');
        appendToolLog(entry, input, ctx || {}, { ok: false, error: invalidInputErr }, startedAt);
        return errorResult(invalidInputErr, entry, startedAt);
      }
      var validationErrors = validateJsonSchema(entry.inputSchema, input);
      if (validationErrors.length) {
        var validationErr = AG.makeError(AG.ERR.EINVAL, '工具参数不合法: ' + validationErrors.join('; '), {
          fieldErrors: validationErrors
        });
        appendToolLog(entry, input, ctx || {}, { ok: false, error: validationErr }, startedAt);
        auditDenied(entry, input, ctx || {}, validationErr);
        return errorResult(validationErr, entry, startedAt);
      }
      // 子代理固定禁投：ask_user、派生。runtime.topEval 不再按子代理身份直接拒绝，
      // 而是由下方 ctx.topEvalAllowed（loop 每轮 run 白名单，默认不继承，仅队长开启
      // 开发者模式且允许继承时为 true）与执行前复核共同门控。
      if (isSubagentContext(ctx) && (entry.id === 'ask_user' ||
          entry.id === 'subagent.spawn' || entry.id === 'subagent.fork')) {
        var forbiddenErr = AG.makeError(AG.ERR.EINVAL, '子代理不能使用工具: ' + entry.id, {
          reason: 'subagent_forbidden'
        });
        appendToolLog(entry, input, ctx || {}, { ok: false, error: forbiddenErr }, startedAt);
        auditDenied(entry, input, ctx || {}, forbiddenErr);
        return errorResult(forbiddenErr, entry, startedAt);
      }
      /*
       * 开发者模式执行门：runtime.topEval 只接受当前 run 白名单
       * （ctx.topEvalAllowed 由 loop 按会话当前有效状态生成）。
       * 不能只依赖“模型工具列表里没出现名字”来防隐藏工具被强行调用；
       * 跨会话、无白名单或陈旧 ctx 一律拒绝并补审计。
       */
      if (entry.id === 'runtime.topEval' && !(ctx && ctx.topEvalAllowed === true)) {
        var topDeniedErr = AG.makeError(AG.ERR.EAPPROVAL, '开发者模式未在当前会话开启，宿主顶层执行不可用', {
          reason: 'developer_mode_required'
        });
        appendToolLog(entry, input, ctx || {}, { ok: false, error: topDeniedErr }, startedAt);
        auditDenied(entry, input, ctx || {}, topDeniedErr);
        return errorResult(topDeniedErr, entry, startedAt);
      }
      var prepared = input;
      var execInput = input;
      var wantBackground = input.run_in_background === true;
      if (Object.prototype.hasOwnProperty.call(input, 'run_in_background')) {
        execInput = clone(input);
        delete execInput.run_in_background;
      }
      if (wantBackground) {
        if (entry.background !== true) {
          var noBgErr = AG.makeError(AG.ERR.EINVAL, '该工具不支持 run_in_background');
          appendToolLog(entry, input, ctx || {}, { ok: false, error: noBgErr }, startedAt);
          return errorResult(noBgErr, entry, startedAt);
        }
        if (typeof options.startBackgroundJob !== 'function') {
          var noBgRuntimeErr = AG.makeError(AG.ERR.EUNSUPPORTED, '当前运行时不支持后台 job');
          appendToolLog(entry, input, ctx || {}, { ok: false, error: noBgRuntimeErr }, startedAt);
          return errorResult(noBgRuntimeErr, entry, startedAt);
        }
        try {
          var startedJob = await options.startBackgroundJob({
            toolId: entry.id,
            args: execInput,
            ctx: ctx || {},
            entry: entry,
            kind: entry.id,
            label: entry.title || entry.id
          });
          if (!startedJob || !startedJob.jobId) {
            throw AG.makeError(AG.ERR.EIO, '后台 job 未返回 jobId');
          }
          appendToolLog(entry, input, Object.assign({}, ctx || {}, {
            background: true,
            jobId: startedJob.jobId
          }), { ok: true, data: startedJob }, startedAt);
          return {
            ok: true,
            data: startedJob,
            content: [{
              type: 'text',
              text: '后台任务已启动：' + String(startedJob.jobId) +
                '（' + String(startedJob.kind || entry.id) + '）。使用 job_output 读取结果，job_kill 取消；页内 job，刷新/关页即失。'
            }],
            meta: {
              toolId: entry.id,
              modelName: entry.name,
              title: entry.title,
              risk: entry.risk,
              durationMs: Date.now() - startedAt,
              truncated: false,
              background: true
            }
          };
        } catch (startErr) {
          var bgStartErr = AG.makeError(
            (startErr && startErr.code) || AG.ERR.EIO,
            (startErr && startErr.message) || String(startErr)
          );
          appendToolLog(entry, input, Object.assign({}, ctx || {}, { background: true }), { ok: false, error: bgStartErr }, startedAt);
          return errorResult(bgStartErr, entry, startedAt);
        }
      }
      try {
        prepared = entry.prepare ? entry.prepare(clone(execInput), ctx || {}, env) : execInput;
      } catch (prepErr) {
        appendToolLog(entry, input, ctx || {}, { ok: false, error: prepErr }, startedAt);
        auditDenied(entry, input, ctx || {}, prepErr);
        return errorResult(prepErr, entry, startedAt);
      }
      var raw;
      try {
        var exec = async function () {
          if (ctx && ctx.signal && ctx.signal.aborted) {
            var abortedErr = AG.makeError(AG.ERR.EABORT, '运行已取消，跳过工具执行', { aborted: true });
            appendToolLog(entry, prepared, ctx || {}, { ok: false, error: abortedErr }, startedAt);
            throw abortedErr;
          }
          var c = ctx || {};
          if (entry.requiresOwner && c.sessionId && lockOwners[entry.requiresOwner] && lockOwners[entry.requiresOwner] !== c.sessionId) {
            var ownerErr = AG.makeError(AG.ERR.EINVAL, 'headless 预览当前属于另一个会话；请先在当前会话重新运行 preview.run，再读取控制台', {
              reason: 'headless_owner_mismatch', ownerSessionId: lockOwners[entry.requiresOwner]
            });
            appendToolLog(entry, prepared, c, { ok: false, error: ownerErr }, startedAt);
            auditDenied(entry, prepared, c, ownerErr);
            throw ownerErr;
          }
          var rawResult;
          try {
            rawResult = await host.callTool(entry.id, prepared, c);
          } catch (callErr) {
            appendToolLog(entry, prepared, c, { ok: false, error: callErr }, startedAt);
            throw callErr;
          }
          if (entry.setsOwner && c.sessionId) lockOwners[entry.setsOwner] = c.sessionId;
          return rawResult;
        };
        var lockKey = entry.lock;
        if (lockKey === 'workspace') {
          var wsId = (prepared && typeof prepared.ws === 'string' && prepared.ws)
            ? prepared.ws
            : env.workspaceId();
          lockKey = 'workspace:' + String(wsId || 'default');
        }
        raw = lockKey ? await withLock(lockKey, exec) : await exec();
      } catch (execErr) {
        return errorResult(execErr, entry, startedAt);
      }
      var projected;
      try {
        projected = entry.project ? entry.project(raw, execInput, ctx || {}, env) : defaultProject(raw);
      } catch (projErr) {
        appendToolLog(entry, prepared, ctx || {}, { ok: false, error: projErr }, startedAt);
        return errorResult(projErr, entry, startedAt);
      }
      if (!projected || typeof projected !== 'object') projected = defaultProject(raw);
      var content = Array.isArray(projected.content) ? projected.content : [{ type: 'text', text: jsonString(projected.content != null ? projected.content : raw) }];
      content = content.map(function (b) {
        if (b && b.type === 'text') return { type: 'text', text: String(b.text == null ? '' : b.text) };
        return clone(b);
      });
      var budgeted = applyModelBudget(content, maxModelChars);
      var data = projected.data !== undefined ? projected.data : raw;
      appendToolLog(entry, prepared, ctx || {}, { ok: true, data: data }, startedAt);
      return {
        ok: true,
        data: data,
        content: budgeted.blocks,
        meta: {
          toolId: entry.id,
          modelName: entry.name,
          title: entry.title,
          risk: entry.risk,
          durationMs: Date.now() - startedAt,
          truncated: !!budgeted.info.truncated,
          totalTextChars: budgeted.info.totalTextChars,
          keptTextChars: budgeted.info.keptTextChars
        }
      };
    }

    return {
      list: list,
      listModelTools: function () { return clone(modelTools()); },
      modelTools: modelTools,
      get toolsHash() { return hashToolList(modelTools()); },
      resolve: resolve,
      add: add,
      remove: remove,
      call: call,
      logCall: logCall,
      contentText: contentText,
      maxModelChars: maxModelChars,
      entries: entries
    };
  }

  AG.toModelToolName = toModelName;
  AG.validateJsonSchema = validateJsonSchema;
  AG.createToolRegistry = createToolRegistry;
  AG.toolSchemaHash = hashToolList;
  AG.contentText = contentText;
  AG.applyModelBudget = applyModelBudget;
  AG.TOOL_NAME_RE = NAME_RE;
  AG.DEFAULT_MAX_MODEL_CHARS = DEFAULT_MAX_MODEL_CHARS;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
