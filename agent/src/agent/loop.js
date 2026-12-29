(function (AG) {
  'use strict';

  /*
   * 单次 run 的 agent loop（一个用户消息 -> 若干模型调用/工具调用 -> 收尾）。
   * - 同会话串行由 service 负责；这里只处理一个已排定的 run。
   * - 所有状态写入 session-store 事件；UI 通过事件订阅 + 投影刷新。
   * - Provider 可能返回 empty / length / resource / content_filter；
   *   有限次空回响重试、长度续传、资源退避与熔断，始终闭合 run。
   */

  var ERR = AG.ERR;
  var DEFAULTS = {
    maxEmptyRetries: 2,
    maxResourceRetries: 2,
    maxContinuations: 2,
    maxOverflowRetries: 1,
    emptyRetryDelayMs: 250,
    resourceRetryBaseMs: 1000,
    maxRetryDelayMs: 30000
  };

  var CONTINUATION_TEXT = '[系统续传] 上一条回复达到输出长度上限而被截断。请从中断处继续，不要重复已经写过的内容；如果要调用工具，请给出完整、合法的调用参数。';

  function pickOption(options, key, fallback) {
    if (options && options[key] !== undefined && options[key] !== null) return options[key];
    return fallback;
  }

  function intOption(options, key, fallback) {
    var v = pickOption(options, key, fallback);
    var n = Number(v);
    if (!isFinite(n) || n < 0) return fallback;
    return Math.floor(n);
  }

  function abortError(message) {
    return AG.makeError(ERR.EABORT, message || '运行已取消', { aborted: true, reason: 'user' });
  }

  function abortableDelay(ms, signal) {
    if (signal && signal.aborted) return Promise.reject(abortError());
    var wait = Math.max(0, Number(ms) || 0);
    if (!wait) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        cleanup();
        resolve();
      }, wait);
      function onAbort() {
        cleanup();
        reject(abortError());
      }
      function cleanup() {
        clearTimeout(timer);
        if (signal && typeof signal.removeEventListener === 'function') {
          try { signal.removeEventListener('abort', onAbort); } catch (_e) {}
        }
      }
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  function safeString(value, fallback) {
    return (typeof value === 'string' && value) ? value : (fallback || '');
  }

  function serializeRunError(err) {
    var e = AG.asError(err);
    var out = {
      code: e.code || ERR.EIO,
      message: e.message || String(e)
    };
    if (typeof e.reason === 'string' && e.reason) out.reason = e.reason;
    if (typeof e.status === 'number') out.status = e.status;
    if (typeof e.category === 'string' && e.category) out.category = e.category;
    if (typeof e.statusText === 'string' && e.statusText) out.statusText = e.statusText;
    if (typeof e.retryAfterMs === 'number') out.retryAfterMs = e.retryAfterMs;
    if (e.aborted === true) out.aborted = true;
    if (e.timeout === true) out.timeout = true;
    if (typeof e.requestId === 'string' && e.requestId) out.requestId = e.requestId;
    if (typeof e.bodySummary === 'string' && e.bodySummary) out.bodySummary = e.bodySummary.slice(0, 1000);
    if (e.providerError && typeof e.providerError === 'object') out.providerError = e.providerError;
    if (typeof e.budgetBasis === 'string' && e.budgetBasis) out.budgetBasis = e.budgetBasis;
    if (typeof e.spentTokens === 'number' && isFinite(e.spentTokens)) out.spentTokens = e.spentTokens;
    if (typeof e.budgetTokens === 'number' && isFinite(e.budgetTokens)) out.budgetTokens = e.budgetTokens;
    if (typeof e.tokensUsed === 'number' && isFinite(e.tokensUsed)) out.tokensUsed = e.tokensUsed;
    if (typeof e.tokensRemaining === 'number' && isFinite(e.tokensRemaining)) out.tokensRemaining = e.tokensRemaining;
    if (typeof e.uncachedInputTokens === 'number' && isFinite(e.uncachedInputTokens)) out.uncachedInputTokens = e.uncachedInputTokens;
    if (typeof e.outputTokens === 'number' && isFinite(e.outputTokens)) out.outputTokens = e.outputTokens;
    if (typeof e.rawTokens === 'number' && isFinite(e.rawTokens)) out.rawTokens = e.rawTokens;
    if (typeof e.cacheReadTokens === 'number' && isFinite(e.cacheReadTokens)) out.cacheReadTokens = e.cacheReadTokens;
    return out;
  }

  function isRetriableProviderError(err) {
    if (!err) return false;
    var code = err.code;
    var status = Number(err.status);
    var category = (typeof err.category === 'string' && err.category) ? err.category : '';
    if (category === 'AUTH' || category === 'QUOTA' || category === 'INVALID_REQUEST' ||
        category === 'CONTEXT_WINDOW_EXCEEDED' || category === 'MODEL_UNSUPPORTED' ||
        category === 'MISSING_CREDENTIAL' || category === 'INVALID_CREDENTIAL' ||
        category === 'CONTENT_REFUSED') return false;
    if (category === 'RATE_LIMIT' || category === 'SERVER' || category === 'TIMEOUT' ||
        category === 'TRANSPORT' || category === 'STREAM_CLOSED' ||
        category === 'EMPTY_RESPONSE' || category === 'INVALID_TOOL_ARGUMENTS') return true;
    if (code === ERR.EPROVIDER_HTTP) {
      if (!isFinite(status)) return true;
      return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
    }
    if (code === ERR.ETIMEOUT || code === ERR.EPROVIDER || code === ERR.EPROVIDER_STREAM ||
        code === ERR.EPROVIDER_RESOURCE || code === ERR.EPROVIDER_ABORTED) {
      if (isFinite(status) && status >= 400 && status < 500 && status !== 408 && status !== 429) return false;
      return true;
    }
    return false;
  }

  function isContextOverflowError(err) {
    if (!err || typeof err !== 'object') return false;
    if (err.category === 'CONTEXT_WINDOW_EXCEEDED' ||
      err.code === 'CONTEXT_WINDOW_EXCEEDED' ||
      err.code === 'PROVIDER_CONTEXT_WINDOW_EXCEEDED') return true;
    var detail = [
      err.code || '',
      err.category || '',
      err.providerError && err.providerError.code ? err.providerError.code : '',
      err.providerError && err.providerError.message ? err.providerError.message : '',
      err.bodySummary || '',
      err.message || ''
    ].join(' ');
    return /context[_-]?(?:length|window)[_-]?exceeded/i.test(detail) ||
      /maximum\s+context\s+length/i.test(detail) ||
      /context\s+window\s+exceeded/i.test(detail) ||
      /prompt\s+is\s+too\s+long/i.test(detail) ||
      /reduce\s+the\s+length\s+of\s+the\s+messages/i.test(detail);
  }

  function retryDelayFor(err, attempt, resourceRetryBaseMs, maxRetryDelayMs) {
    var ra = Number(err && err.retryAfterMs);
    if (isFinite(ra) && ra > 0) return Math.min(ra, maxRetryDelayMs);
    var d = resourceRetryBaseMs * Math.pow(2, Math.max(0, attempt - 1));
    return Math.min(d, maxRetryDelayMs);
  }

  function shortText(value, max) {
    var s = String(value == null ? '' : value);
    if (s.length <= max) return s;
    return s.slice(0, max) + '…';
  }

  /* ------------------------- 工具调用规范化 ------------------------- */

  function parseToolArguments(raw) {
    if (raw === undefined || raw === null) return { ok: true, args: {} };
    if (typeof raw === 'object' && !Array.isArray(raw)) return { ok: true, args: raw };
    if (typeof raw !== 'string') {
      return { ok: false, message: '工具参数必须是 JSON 对象字符串' };
    }
    var s = raw.trim();
    if (!s) return { ok: true, args: {} };
    try {
      var parsed = JSON.parse(s);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, message: '工具参数必须是 JSON 对象' };
      }
      return { ok: true, args: parsed };
    } catch (e) {
      return { ok: false, message: '工具参数不是合法 JSON: ' + shortText(e && e.message, 160) };
    }
  }

  function normalizeToolCalls(rawCalls, runId, tools) {
    var out = [];
    if (!Array.isArray(rawCalls)) return out;
    var used = Object.create(null);
    for (var i = 0; i < rawCalls.length; i++) {
      var raw = rawCalls[i] || {};
      var fn = (raw.function && typeof raw.function === 'object') ? raw.function : null;
      var idRaw = raw.callId !== undefined && raw.callId !== null && raw.callId !== ''
        ? raw.callId
        : (raw.id !== undefined && raw.id !== null && raw.id !== '' ? raw.id : raw.toolCallId);
      var name = raw.name;
      if (name === undefined || name === null) name = fn && fn.name;
      name = name === undefined || name === null ? '' : String(name).trim();
      var args = raw.arguments;
      if (args === undefined) args = raw.args;
      if (args === undefined && fn) args = fn.arguments;
      if (args !== undefined && args !== null && typeof args === 'object') {
        try { args = JSON.stringify(args); } catch (_e) { args = ''; }
      }
      if (args === undefined || args === null) args = '';
      if (typeof args !== 'string') args = String(args);
      var callId = (idRaw !== undefined && idRaw !== null && String(idRaw)) || ('call_' + String(runId || 'run').slice(-8) + '_' + i + '_' + AG.uid('c'));
      callId = String(callId);
      if (used[callId]) {
        var base = callId;
        var n = 2;
        while (used[base + '_' + n]) n++;
        callId = base + '_' + n;
      }
      used[callId] = true;
      var entry = tools && typeof tools.resolve === 'function' ? tools.resolve(name) : null;
      out.push({
        callId: callId,
        name: name,
        arguments: args,
        toolId: entry ? entry.id : undefined
      });
    }
    return out;
  }

  function toolMetaFor(entry, name) {
    return {
      toolId: entry ? entry.id : null,
      modelName: entry ? entry.name : name,
      title: entry ? entry.title : '',
      risk: entry ? entry.risk : 'read'
    };
  }

  function makeToolResultError(entry, name, code, message, contentText) {
    var text = contentText || ('工具错误 [' + code + ']：' + message);
    return {
      ok: false,
      data: null,
      content: [{ type: 'text', text: text }],
      error: { code: code, message: message },
      meta: Object.assign(toolMetaFor(entry, name), { durationMs: 0, truncated: false })
    };
  }

  function normalizeToolResult(result, entry, name) {
    if (!result || typeof result !== 'object') {
      return makeToolResultError(entry, name, ERR.EIO, '工具返回了无效结果');
    }
    var content = Array.isArray(result.content)
      ? result.content
      : (result.content == null ? [] : [{ type: 'text', text: String(result.content) }]);
    if (!content.length) content = [{ type: 'text', text: result.ok === false ? (result.error && result.error.message) || '工具失败' : '（无输出）' }];
    return {
      ok: result.ok === true,
      data: result.data === undefined ? null : result.data,
      content: content,
      error: result.ok === true ? null : (result.error || { code: ERR.EIO, message: '工具执行失败' }),
      meta: Object.assign(toolMetaFor(entry, name), result.meta || {})
    };
  }

  /* ------------------------- Provider 消息转换 ------------------------- */

  function toolContentToProvider(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) {
      if (content == null) return '';
      try { return JSON.stringify(content); } catch (_e) { return String(content); }
    }
    var hasNonText = false;
    for (var i = 0; i < content.length; i++) {
      if (!content[i] || content[i].type !== 'text') { hasNonText = true; break; }
    }
    if (!hasNonText) return AG.contentText(content);
    // M1 工具结果还没有图片/附件块；遇到非文本块先投影成占位，避免把 base64 当文本灌进上下文。
    var parts = [];
    for (var j = 0; j < content.length; j++) {
      var b = content[j];
      if (b && b.type === 'text') parts.push(String(b.text == null ? '' : b.text));
      else if (b && b.type === 'image') parts.push('[image 结果未作为文本发送；需要图片能力由运行时处理]');
      else parts.push('[' + ((b && b.type) || 'block') + ']');
    }
    return parts.join('\n');
  }

  /*
   * 图片注入协议开启时，tool 消息只发送文本；图片块由紧随连续 tool 块之后的
   * user 消息里的 image_url 承载。未能注入（超出上限/解析失败）的图片块仍投影成
   * 文本占位，避免模型误以为图片已附上。
   */
  function toolContentTextForProvider(content, injectedImageCount) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) {
      if (content == null) return '';
      try { return JSON.stringify(content); } catch (_e) { return String(content); }
    }
    var parts = [];
    var imageBlocks = 0;
    for (var i = 0; i < content.length; i++) {
      var b = content[i];
      if (b && b.type === 'text') parts.push(String(b.text == null ? '' : b.text));
      else if (b && b.type === 'image') imageBlocks++;
      else parts.push('[' + ((b && b.type) || 'block') + ']');
    }
    var covered = (typeof injectedImageCount === 'number' && injectedImageCount > 0)
      ? Math.min(imageBlocks, Math.floor(injectedImageCount))
      : 0;
    for (var k = covered; k < imageBlocks; k++) {
      parts.push('[image 结果未作为文本发送；需要图片能力由运行时处理]');
    }
    var text = parts.join('\n');
    if (!text.trim() && covered > 0) return '(see attached image)';
    return text;
  }

  var DEFAULT_PROVIDER_IMAGES = 8;
  var MAX_PROVIDER_IMAGES = 32;

  function normalizeProviderImageLimit(value) {
    var n = Number(value);
    if (!isFinite(n) || n < 1) n = DEFAULT_PROVIDER_IMAGES;
    return Math.max(1, Math.min(MAX_PROVIDER_IMAGES, Math.floor(n)));
  }

  /*
   * 从当前投影里的工具结果图片块解析出 Provider 可用的 data URL：
   * 默认取日志顺序最后 8 个图片块（可由 Agent 设置 1..32 调整）；
   * 缺字段/解析失败/异常都跳过，不失败整轮。
   */
  async function resolveProviderImages(messages, resolveImage, maxImages) {
    var map = {};
    if (!Array.isArray(messages) || typeof resolveImage !== 'function') return map;
    var refs = [];
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      if (!m || m.role !== 'tool' || !Array.isArray(m.content)) continue;
      var callId = m.toolCallId || m.callId || '';
      for (var j = 0; j < m.content.length; j++) {
        var b = m.content[j];
        if (!b || b.type !== 'image' || !b.image || typeof b.image !== 'object') continue;
        refs.push({ callId: callId, ref: b.image });
      }
    }
    if (!refs.length) return map;
    var limit = normalizeProviderImageLimit(maxImages);
    var picked = refs.slice(Math.max(0, refs.length - limit));
    for (var k = 0; k < picked.length; k++) {
      var item = picked[k];
      if (!item.callId) continue;
      var resolved;
      try {
        resolved = await resolveImage(item.ref);
      } catch (_e) {
        resolved = null;
      }
      if (!resolved || typeof resolved.dataUrl !== 'string' || !/^data:image\//i.test(resolved.dataUrl)) continue;
      if (!Array.isArray(map[item.callId])) map[item.callId] = [];
      map[item.callId].push({
        type: 'image_url',
        image_url: { url: resolved.dataUrl }
      });
    }
    return map;
  }

  function buildProviderMessages(messages, systemPrompt, opts) {
    var reasoningReplay = !!(opts && opts.reasoningReplay === true);
    var supportsImages = !!(opts && opts.supportsImages === true);
    var imageMap = (opts && opts.imagesByCallId && typeof opts.imagesByCallId === 'object')
      ? opts.imagesByCallId
      : null;
    var injectImages = supportsImages && imageMap !== null;
    var out = [];
    if (systemPrompt) out.push({ role: 'system', content: String(systemPrompt) });
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      if (!m || typeof m !== 'object') continue;
      if (m.role === 'user') {
        out.push({ role: 'user', content: m.content == null ? '' : m.content });
      } else if (m.role === 'assistant') {
        var assistant = { role: 'assistant', content: (m.content === undefined || m.content === null) ? '' : m.content };
        var calls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
        if (calls.length) {
          if (assistant.content === '') assistant.content = null;
          assistant.tool_calls = calls.map(function (c) {
            return {
              id: c.callId || c.id,
              type: 'function',
              function: { name: c.name || '', arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments == null ? {} : c.arguments) }
            };
          });
        }
        if (reasoningReplay && m.reasoning) {
          assistant.reasoning_content = String(m.reasoning);
        }
        out.push(assistant);
      } else if (m.role === 'tool') {
        if (!injectImages) {
          out.push({
            role: 'tool',
            tool_call_id: m.toolCallId || m.callId || '',
            content: toolContentToProvider(m.content)
          });
          continue;
        }
        // 连续 tool 消息：逐个发送纯文本 tool 消息，并收集要附加的图片；
        // 整块结束后追加一条 user 消息携带 image_url 数组（对齐 DSH 适配器协议）。
        var attached = [];
        var j = i;
        for (; j < messages.length; j++) {
          var tm = messages[j];
          if (!tm || typeof tm !== 'object' || tm.role !== 'tool') break;
          var callId = tm.toolCallId || tm.callId || '';
          var parts = (callId && Object.prototype.hasOwnProperty.call(imageMap, callId) &&
            Array.isArray(imageMap[callId])) ? imageMap[callId] : [];
          out.push({
            role: 'tool',
            tool_call_id: callId,
            content: toolContentTextForProvider(tm.content, parts.length)
          });
          for (var p = 0; p < parts.length; p++) {
            if (parts[p]) attached.push(parts[p]);
          }
        }
        if (attached.length > 0) {
          out.push({
            role: 'user',
            content: [{ type: 'text', text: 'Attached image(s) from tool result:' }].concat(attached)
          });
        }
        i = j - 1;
      }
    }
    return out;
  }

  async function runAgentTurn(params) {
    params = params || {};
    var store = params.store;
    var provider = params.provider;
    var tools = params.tools;
    var emitFn = typeof params.emit === 'function' ? params.emit : function () {};
    var sessionId = params.sessionId;
    var userContent = params.userContent;
    var runId = params.runId || AG.uid('run');
    var depth = (typeof params.depth === 'number' && isFinite(params.depth)) ? Math.max(0, Math.floor(params.depth)) : 0;
    var agentId = params.agentId || ('agent_' + String(sessionId || 'root').slice(-12));
    var signal = params.signal;
    var options = params.options || {};
    var maxEmptyRetries = intOption(options, 'maxEmptyRetries', DEFAULTS.maxEmptyRetries);
    var maxResourceRetries = intOption(options, 'maxResourceRetries', DEFAULTS.maxResourceRetries);
    var maxContinuations = intOption(options, 'maxContinuations', DEFAULTS.maxContinuations);
    var maxOverflowRetries = intOption(options, 'maxOverflowRetries', DEFAULTS.maxOverflowRetries);
    if (params.compactionOptions && params.compactionOptions.maxOverflowRetries !== undefined &&
        params.compactionOptions.maxOverflowRetries !== null) {
      var configuredOverflow = Number(params.compactionOptions.maxOverflowRetries);
      if (isFinite(configuredOverflow) && configuredOverflow >= 0) {
        maxOverflowRetries = Math.floor(configuredOverflow);
      }
    }
    var emptyRetryDelayMs = Math.max(0, Number(pickOption(options, 'emptyRetryDelayMs', DEFAULTS.emptyRetryDelayMs)) || 0);
    var resourceRetryBaseMs = Math.max(0, Number(pickOption(options, 'resourceRetryBaseMs', DEFAULTS.resourceRetryBaseMs)) || 0);
    var maxRetryDelayMs = Math.max(0, Number(pickOption(options, 'maxRetryDelayMs', DEFAULTS.maxRetryDelayMs)) || DEFAULTS.maxRetryDelayMs);

    if (!store || typeof store.appendEvent !== 'function' || typeof store.getProjection !== 'function' || typeof store.updateSession !== 'function') {
      throw AG.makeError(ERR.EINVAL, 'runAgentTurn 需要 session store');
    }
    if (!tools || typeof tools.modelTools !== 'function' || typeof tools.call !== 'function') {
      throw AG.makeError(ERR.EINVAL, 'runAgentTurn 需要工具注册表');
    }
    if (typeof userContent !== 'string' || !userContent.trim()) {
      throw AG.makeError(ERR.EINVAL, '用户消息不能为空');
    }
    if (!provider || typeof provider.streamChat !== 'function') {
      throw AG.makeError(ERR.EPROVIDER, '尚未配置模型 Provider');
    }

    var systemPrompt = params.systemPrompt || AG.buildSystemPrompt();
    var modelName = (typeof params.model === 'string' && params.model.trim()) ? params.model.trim() : undefined;
    var providerName = (typeof params.providerName === 'string' && params.providerName) ? params.providerName : 'openai-compatible';
    var teamMode = params.teamMode === true;
    var modelTools = tools.modelTools();
    var toolsHash = tools.toolsHash || '';
    var subagentRun = params.subagent === true || depth > 0;
    /*
     * 开发者模式按当前 run 固定白名单：service 在 run 开始时按会话有效状态
     * （根自身 meta；或根开启且允许子代理继承时的子代理）传入 developerMode。
     * 子代理默认不继承；继承开启时与根同样按此白名单放行，执行前仍复核
     * checkDeveloperMode，并继续受审批/审计/审计策略约束。
     * 工具列表与执行 ctx 都用同一个值，避免只靠隐藏名字。
     */
    var topEvalAllowed = params.developerMode === true;
    var budgetRaw = Number(params.subagentTokenBudget);
    // 只有子代理 run 才受 tokenBudget 影响；0/缺失/非法均视为不限。
    var subagentTokenBudget = (subagentRun && isFinite(budgetRaw) && budgetRaw > 0)
      ? Math.floor(budgetRaw)
      : 0;
    var forbiddenTools = subagentRun ? {
      ask_user: true,
      subagent_spawn: true,
      subagent_fork: true,
    } : null;
    // 根与队友共用同一套过滤：Team 关闭时 4 个 team_task_* 工具对谁都不出现；
    // 子代理的固定禁投工具仍按原规则过滤。
    modelTools = modelTools.filter(function (t) {
      var n = t && t.function && t.function.name;
      if (forbiddenTools && forbiddenTools[n]) return false;
      if (n === 'runtime_topEval' && !topEvalAllowed) return false;
      if (!teamMode && typeof n === 'string' && n.indexOf('team_task_') === 0) return false;
      return true;
    });
    if (typeof AG.toolSchemaHash === 'function') toolsHash = AG.toolSchemaHash(modelTools);
    var contextEngine = params.contextEngine || null;
    var maxTokens = Number(params.maxTokens);
    if (!isFinite(maxTokens) || maxTokens <= 0) maxTokens = undefined;
    var temperature = (typeof params.temperature === 'number' && isFinite(params.temperature)) ? params.temperature : undefined;
    var extraBody = (params.extraBody && typeof params.extraBody === 'object') ? params.extraBody : undefined;

    var status = 'done';
    var finalText = '';
    var finalParts = [];
    var finalError = null;
    var started = false;
    var streamed = false;

    function emit(name, payload) {
      try { emitFn(name, payload); } catch (_e) {}
    }

    async function addEvent(event) {
      var stored = await store.appendEvent(sessionId, event);
      emit('session:event', { sessionId: sessionId, event: stored });
      return stored;
    }

    async function appendAssistant(content, reasoning, toolCalls, finishReason, usage, extra) {
      var data = {
        content: content == null ? '' : String(content),
        reasoning: reasoning == null ? '' : String(reasoning),
        toolCalls: Array.isArray(toolCalls) ? toolCalls : [],
        finishReason: finishReason === undefined ? null : finishReason,
        usage: usage === undefined ? null : usage
      };
      if (extra && typeof extra === 'object') {
        Object.keys(extra).forEach(function (k) { if (data[k] === undefined) data[k] = extra[k]; });
      }
      return addEvent({ type: 'assistant.message', runId: runId, data: data });
    }

    /*
     * step 级子代理有效 token 预算：
     * - 用事件重放（与 manager/UI 同一 projectContext 口径）读取会话累计 usage；
     * - effective = 未命中缓存输入 + 输出，压缩/摘要请求 usage 也会进入聚合；
     * - 只读检查，不改写 usage，因此不会重复计数；达到/超过（>=）即停止。
     * - 根会话不会传 subagentTokenBudget，检查直接跳过。
     */
    async function readSubagentBudgetState() {
      if (!(subagentTokenBudget > 0)) return null;
      try {
        var events = await store.listEvents(sessionId);
        if (!Array.isArray(events) || typeof AG.projectContext !== 'function') return null;
        var projected = AG.projectContext(events);
        var usage = projected && projected.usage ? projected.usage.session : null;
        if (!usage) return null;
        var breakdown = typeof AG.usageBudgetBreakdown === 'function'
          ? AG.usageBudgetBreakdown(usage)
          : {
            effectiveTokens: Number(usage.effectiveTokens) || 0,
            uncachedInputTokens: null,
            outputTokens: null,
            rawTokens: null,
            cacheReadTokens: null
          };
        var spent = Number(breakdown.effectiveTokens) || 0;
        if (!(spent >= subagentTokenBudget)) return null;
        return { spent: spent, breakdown: breakdown };
      } catch (_eBudgetState) {
        // 计量模块缺失/事件读取失败时保持原有 loop 行为（fail open），不阻断运行。
        return null;
      }
    }

    function makeBudgetError(state) {
      var breakdown = (state && state.breakdown) || {};
      var extra = {
        reason: 'token_budget',
        budgetBasis: 'effective',
        spentTokens: state ? state.spent : 0,
        budgetTokens: subagentTokenBudget,
        tokensUsed: state ? state.spent : 0,
        tokensRemaining: 0
      };
      ['uncachedInputTokens', 'outputTokens', 'rawTokens', 'cacheReadTokens'].forEach(function (k) {
        var v = breakdown[k];
        if (typeof v === 'number' && isFinite(v)) extra[k] = v;
      });
      return AG.makeError(ERR.ELIMIT,
        '子代理有效 token 预算已用尽（未命中缓存输入+输出）: ' +
        (state ? state.spent : 0) + ' / ' + subagentTokenBudget,
        extra);
    }

    async function ensureBudgetFinalText() {
      if (finalText && finalText.trim()) return;
      try {
        var projection = await store.getProjection(sessionId);
        var messages = projection && Array.isArray(projection.messages) ? projection.messages : [];
        for (var i = messages.length - 1; i >= 0; i--) {
          var m = messages[i];
          if (m && m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
            finalParts = [m.content];
            finalText = m.content;
            return;
          }
        }
      } catch (_eBudgetText) {}
    }

    async function enforceSubagentBudgetBoundary() {
      var state = await readSubagentBudgetState();
      if (!state) return;
      await ensureBudgetFinalText();
      throw makeBudgetError(state);
    }

    async function terminateForBudget(state, calls, content) {
      if (typeof content === 'string' && content.trim()) {
        // 保留触发预算这一步已生成的可见内容，避免预算停止后 resultSummary 丢失。
        finalParts.push(content);
        finalText = finalParts.join('\n\n');
      } else {
        await ensureBudgetFinalText();
      }
      if (Array.isArray(calls) && calls.length) {
        // 不再真正执行工具；补上错误结果保持 tool_call / tool_result 配对。
        await appendToolErrorResults(calls, ERR.ELIMIT,
          '子代理有效 token 预算已用尽，工具调用未执行',
          '工具未执行：子代理有效 token 预算已达上限，本次 run 已停止，不再发起新的模型请求。');
      }
      throw makeBudgetError(state);
    }

    async function appendUserSynthetic(text) {
      return addEvent({
        type: 'user.message',
        runId: runId,
        synthetic: true,
        hidden: true,
        data: { content: text, synthetic: true, hidden: true }
      });
    }

    /*
     * 统一 owner pending inbox 的 next-step 注入（2.3）：
     * - run 运行中后台 job / 队友完成 / AI 消息进入 inbox；
     * - 每个模型 step 前以及准备给出最终答复前调用，把当前整批 pending 作为
     *   一条 hidden synthetic user 消息注入当前 run（不额外起 run）；
     * - 追加失败时把批次还回收件箱，避免丢失；
     * - 没有 pending 时返回 false，不产生任何消息，保持旧 loop 语义。
     */
    async function injectPendingInbox() {
      if (typeof params.takeInbox !== 'function') return false;
      var batch = null;
      try { batch = await params.takeInbox(); } catch (_eTake) { return false; }
      if (!batch || !batch.items || !batch.items.length || !batch.text) return false;
      var data = {
        content: String(batch.text),
        synthetic: true,
        hidden: true,
        inbox: true
      };
      if (batch.meta && typeof batch.meta === 'object') {
        Object.keys(batch.meta).forEach(function (k) {
          if (data[k] === undefined && batch.meta[k] !== undefined) data[k] = batch.meta[k];
        });
      }
      try {
        await addEvent({ type: 'user.message', runId: runId, synthetic: true, hidden: true, data: data });
      } catch (errAppend) {
        try {
          if (typeof params.restoreInbox === 'function') params.restoreInbox(batch);
        } catch (_eRestore) {}
        throw errAppend;
      }
      var counts = batch.counts || {};
      emit('inbox:delivered', {
        sessionId: sessionId,
        runId: runId,
        mode: 'inject',
        count: batch.items.length,
        jobCount: counts.job || 0,
        subagentCount: counts.subagent || 0,
        agentMessageCount: counts.agentMessage || 0,
        jobIds: Array.isArray(counts.jobIds) ? counts.jobIds.slice() : [],
        subagentJobIds: Array.isArray(counts.subagentJobIds) ? counts.subagentJobIds.slice() : [],
        agentIds: Array.isArray(counts.agentIds) ? counts.agentIds.slice() : [],
        fromAgentIds: Array.isArray(counts.fromAgentIds) ? counts.fromAgentIds.slice() : [],
        wakeCount: batch.wakeCount || 0,
        maxConsecutiveWakes: batch.maxConsecutiveWakes,
        pending: batch.pending || 0,
        at: AG.nowIso()
      });
      return true;
    }

    function toolResultEvent(call, result) {
      var r = normalizeToolResult(result, tools.resolve(call.name), call.name);
      return {
        type: 'tool.result',
        runId: runId,
        callId: call.callId,
        name: call.name,
        content: r.content,
        ok: r.ok,
        error: r.error || null,
        data: {
          result: r.data === undefined ? null : r.data,
          meta: r.meta || null,
          toolId: r.meta ? r.meta.toolId : (call.toolId || null)
        }
      };
    }

    async function appendToolResult(call, result) {
      var ev = toolResultEvent(call, result);
      var stored = await addEvent(ev);
      emit('run:tool-end', {
        sessionId: sessionId,
        runId: runId,
        callId: call.callId,
        name: call.name,
        toolId: ev.data.toolId,
        ok: ev.ok,
        error: ev.error,
        durationMs: ev.data.meta && ev.data.meta.durationMs
      });
      return stored;
    }

    function providerToolCtx(call) {
      return {
        sessionId: sessionId,
        agentId: agentId,
        depth: depth,
        actor: 'agent',
        origin: depth > 0 ? 'subagent' : 'agent',
        runId: runId,
        callId: call && call.callId ? call.callId : undefined,
        requestId: requestId,
        spaceId: params.workspaceBinding && params.workspaceBinding.spaceId
          ? params.workspaceBinding.spaceId
          : undefined,
        workspaceRoot: params.workspaceBinding && params.workspaceBinding.rootPath
          ? params.workspaceBinding.rootPath
          : undefined,
        workspaceGrants: Array.isArray(params.workspaceGrants) ? params.workspaceGrants : [],
        topEvalAllowed: topEvalAllowed === true,
        signal: signal
      };
    }

    function logToolCall(call, outcome, startedAt) {
      try {
        if (tools && typeof tools.logCall === 'function') {
          tools.logCall(call.name, call.arguments, providerToolCtx(call), outcome, startedAt || Date.now());
        }
      } catch (_eLog) {}
    }

    async function appendToolErrorResults(calls, code, message, text) {
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        var entry = tools.resolve(call.name);
        var result = makeToolResultError(entry, call.name, code, message, text);
        logToolCall(call, { ok: false, error: AG.makeError(code, message) }, Date.now());
        await appendToolResult(call, result);
      }
    }

    function logUnexecutedToolCalls(calls, code, message) {
      if (!Array.isArray(calls) || !calls.length) return;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        if (!call) continue;
        logToolCall(call, { ok: false, error: AG.makeError(code, message) }, Date.now());
      }
    }

    async function executeToolCall(call, entry) {
      var startedAt = Date.now();
      var parsed = parseToolArguments(call.arguments);
      if (!parsed.ok) {
        logToolCall(call, { ok: false, error: AG.makeError(ERR.EINVAL, parsed.message) }, startedAt);
        return makeToolResultError(entry, call.name, ERR.EINVAL, parsed.message);
      }
      try {
        var toolCtx = providerToolCtx(call);
        /*
         * 顶层执行执行前再核对会话当前有效状态：即使本轮工具列表还是旧白名单，
         * 会话在运行中被关闭/归档或变成子代理上下文时也必须立即拒绝。
         */
        if (topEvalAllowed && entry && entry.id === 'runtime.topEval' &&
            typeof params.checkDeveloperMode === 'function') {
          var stillAllowed = false;
          try { stillAllowed = (await params.checkDeveloperMode(sessionId)) === true; } catch (_eCheckDev) { stillAllowed = false; }
          if (!stillAllowed) toolCtx.topEvalAllowed = false;
        }
        return await tools.call(call.name, parsed.args, toolCtx);
      } catch (err) {
        logToolCall(call, { ok: false, error: err }, startedAt);
        return makeToolResultError(entry, call.name, (err && err.code) || ERR.EIO, (err && err.message) || String(err));
      }
    }

    async function appendAbortedToolResult(call, entry, message) {
      var result = makeToolResultError(entry, call.name, ERR.EABORT, message);
      logToolCall(call, { ok: false, error: AG.makeError(ERR.EABORT, message, { aborted: true }) }, Date.now());
      return appendToolResult(call, result);
    }

    function emitToolStart(call, entry) {
      emit('run:tool-start', {
        sessionId: sessionId,
        runId: runId,
        callId: call.callId,
        name: call.name,
        toolId: entry ? entry.id : null
      });
      emit('run:phase', { sessionId: sessionId, runId: runId, phase: 'tool', tool: call.name });
    }

    /*
     * A2.5：同一助手回合内连续出现的 concurrencySafe 只读工具可并发执行。
     * - 只在连续段内并发；遇到写/审批/预览/消息/子代理等非安全工具即断开，
     *   保证“先写后读”等调用顺序语义不被破坏。
     * - 结果仍按原始 tool call 顺序追加，保证日志/投影/工具配对稳定。
     * - 每批最多 4 个；写工具、审批、headless、workspace 锁仍由各自层串行。
     */
    var MAX_CONCURRENT_SAFE_TOOLS = 4;

    async function executeToolCalls(calls) {
      var aborted = false;
      var i = 0;
      while (i < calls.length) {
        var call = calls[i];
        var entry = tools.resolve(call.name);
        if (!(entry && entry.concurrencySafe === true)) {
          if (signal && signal.aborted) {
            await appendAbortedToolResult(call, entry, '运行已取消，工具未执行');
            aborted = true;
            i++;
            continue;
          }
          emitToolStart(call, entry);
          await appendToolResult(call, await executeToolCall(call, entry));
          if (signal && signal.aborted) aborted = true;
          i++;
          continue;
        }

        var batch = [];
        while (i < calls.length) {
          var safeEntry = tools.resolve(calls[i].name);
          if (!(safeEntry && safeEntry.concurrencySafe === true)) break;
          batch.push({ call: calls[i], entry: safeEntry });
          i++;
        }
        if (signal && signal.aborted) {
          for (var b = 0; b < batch.length; b++) {
            await appendAbortedToolResult(batch[b].call, batch[b].entry, '运行已取消，工具未执行');
          }
          aborted = true;
          continue;
        }
        for (var start = 0; start < batch.length; start += MAX_CONCURRENT_SAFE_TOOLS) {
          if (signal && signal.aborted) {
            for (var pre = start; pre < batch.length; pre++) {
              await appendAbortedToolResult(batch[pre].call, batch[pre].entry, '运行已取消，工具未执行');
            }
            aborted = true;
            break;
          }
          var chunk = batch.slice(start, start + MAX_CONCURRENT_SAFE_TOOLS);
          for (var s = 0; s < chunk.length; s++) emitToolStart(chunk[s].call, chunk[s].entry);
          var results = await Promise.all(chunk.map(function (item) {
            return executeToolCall(item.call, item.entry);
          }));
          for (var k = 0; k < chunk.length; k++) await appendToolResult(chunk[k].call, results[k]);
          if (signal && signal.aborted) {
            for (var rest = start + chunk.length; rest < batch.length; rest++) {
              await appendAbortedToolResult(batch[rest].call, batch[rest].entry, '运行已取消，工具未执行');
            }
            aborted = true;
            break;
          }
        }
      }
      return aborted;
    }

    async function persistPartial(stream, finishReason) {
      if (!stream || !stream.content || !stream.content.trim()) return;
      await appendAssistant(stream.content, stream.reasoning || '', [], finishReason, null, { partial: true });
    }

    function handleProviderEvent(ev, stream) {
      if (!ev || typeof ev !== 'object') return;
      if (ev.type === 'text-delta' && ev.text) {
        stream.content += ev.text;
        emit('run:delta', { sessionId: sessionId, runId: runId, channel: 'text', text: ev.text });
      } else if (ev.type === 'reasoning-delta' && ev.text) {
        stream.reasoning += ev.text;
        emit('run:delta', { sessionId: sessionId, runId: runId, channel: 'reasoning', text: ev.text });
      } else if (ev.type === 'usage') {
        emit('run:usage', { sessionId: sessionId, runId: runId, usage: ev.usage || null, rawUsage: ev.rawUsage || null });
      } else if (ev.type === 'finish') {
        emit('run:provider-finish', { sessionId: sessionId, runId: runId, finishReason: ev.finishReason || null, classification: ev.classification || null });
      }
    }

    try {
      var userData = { content: userContent };
      if (params.userSynthetic === true) userData.synthetic = true;
      if (params.userHidden === true) userData.hidden = true;
      if (params.userInbox === true) userData.inbox = true;
      if (params.jobId) userData.jobId = String(params.jobId);
      if (params.userAgentMessage === true) userData.agentMessage = true;
      if (params.userFromAgentId) userData.fromAgentId = String(params.userFromAgentId);
      if (params.userFromSessionId) userData.fromSessionId = String(params.userFromSessionId);
      if (params.userMessageId) userData.messageId = String(params.userMessageId);
      await addEvent({ type: 'user.message', runId: runId, data: userData });
      await addEvent({
        type: 'run.started',
        runId: runId,
        data: {
          agentId: agentId,
          depth: depth,
          provider: providerName,
          model: modelName || null,
          toolsHash: toolsHash,
          startedAt: AG.nowIso()
        }
      });
      started = true;
      var patch = { status: 'running', runId: runId };
      if (modelName) patch.model = modelName;
      patch.provider = providerName;
      try { await store.updateSession(sessionId, patch); } catch (ePatch) { /* run 仍会收尾；写失败由上层/修复处理 */ }
      emit('run:start', { sessionId: sessionId, runId: runId, agentId: agentId, depth: depth });

    var emptyRetries = 0;
    var resourceRetries = 0;
    var continuations = 0;
    var overflowRetries = 0;

      while (true) {
        if (signal && signal.aborted) throw abortError();
        // 预算边界：上一 step / 上一轮 / 压缩摘要已累计达到预算时，不再发起新请求，
        // 也不执行后续工具调用或注入收件箱。
        await enforceSubagentBudgetBoundary();
        // DSH 口径：每个模型请求前对账项目指令；工具/文件操作后下一请求即可看到更新
        // （同一次 run 内也生效）。没有变化时 ensureInstructions 不会追加消息。
        if (typeof params.ensureInstructions === 'function') {
          try { await params.ensureInstructions(sessionId, { runId: runId, preserveInjectedStatus: true }); } catch (_eEnsureRequest) {}
        }
        // 统一收件箱：每个模型 step 前先把 pending 通知注入当前 run（busy owner next-step）。
        await injectPendingInbox();
        var projection = await store.getProjection(sessionId);
        if (!projection) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sessionId, { id: sessionId });
        var comp = null;
        if (contextEngine && typeof contextEngine.maybeCompact === 'function') {
          comp = await contextEngine.maybeCompact({
            sessionId: sessionId,
            runId: runId,
            agentId: agentId,
            depth: depth,
            signal: signal,
            emit: emitFn,
            provider: provider,
            providerName: providerName,
            model: modelName,
            systemPrompt: systemPrompt,
            modelTools: modelTools,
            maxTokens: maxTokens,
            contextWindow: params.contextWindow,
            reasoningReplay: params.reasoningReplay === true,
            temperature: temperature,
            extraBody: extraBody,
            compactionOptions: params.compactionOptions
          });
          if (comp && comp.changed) {
            // 压缩可能遮蔽工作区指令基线；发生实际变化后重新对账并取新投影。
            if (typeof params.ensureInstructions === 'function') {
              try { await params.ensureInstructions(sessionId, { runId: runId, preserveInjectedStatus: true }); } catch (_eEnsure) {}
            }
            projection = await store.getProjection(sessionId);
            if (!projection) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sessionId, { id: sessionId });
          }
          // 摘要/压缩请求的 usage 也会计入会话累计；达到预算时在发出主请求前停止。
          if (comp && (comp.changed === true || comp.compacted === true)) {
            await enforceSubagentBudgetBoundary();
          }
        }
        var imagesByCallId;
        if (params.supportsImages === true && typeof params.resolveImage === 'function') {
          imagesByCallId = await resolveProviderImages(projection.messages, params.resolveImage, params.maxProviderImages);
        }
        var messages = buildProviderMessages(projection.messages, systemPrompt, {
          reasoningReplay: params.reasoningReplay === true,
          supportsImages: params.supportsImages === true,
          imagesByCallId: imagesByCallId
        });
        var requestId = AG.uid('req');
        if (contextEngine && typeof contextEngine.beginRequest === 'function') {
          await contextEngine.beginRequest({
            sessionId: sessionId,
            runId: runId,
            agentId: agentId,
            depth: depth,
            purpose: 'assistant',
            requestId: requestId,
            emit: emitFn,
            provider: provider,
            providerName: providerName,
            model: modelName,
            systemPrompt: systemPrompt,
            modelTools: modelTools,
            messages: projection.messages,
            maxTokens: maxTokens,
            contextWindow: params.contextWindow,
            reasoningReplay: params.reasoningReplay === true,
            temperature: temperature,
            extraBody: extraBody
          });
        }
        var stream = { content: '', reasoning: '' };
        emit('run:stream-reset', { sessionId: sessionId, runId: runId });
        emit('run:phase', { sessionId: sessionId, runId: runId, phase: 'generating' });
        var request = {
          messages: messages,
          tools: modelTools
        };
        if (modelName) request.model = modelName;
        if (maxTokens !== undefined) request.maxTokens = maxTokens;
        if (temperature !== undefined) request.temperature = temperature;
        if (extraBody) request.extraBody = extraBody;

        var response;
        try {
          response = await provider.streamChat(request, {
            signal: signal,
            onEvent: function (ev) { handleProviderEvent(ev, stream); }
          });
        } catch (err) {
          var errCode = err && err.code;
          var abortedByUser = !!(signal && signal.aborted) || errCode === ERR.EABORT;
          if (abortedByUser) {
            await persistPartial(stream, 'aborted');
            throw abortError('用户停止了运行');
          }
          if (isContextOverflowError(err) && contextEngine && typeof contextEngine.compactOverflow === 'function' &&
              overflowRetries < maxOverflowRetries) {
            overflowRetries++;
            var overflowCompaction = null;
            try {
              overflowCompaction = await contextEngine.compactOverflow({
                sessionId: sessionId,
                runId: runId,
                agentId: agentId,
                depth: depth,
                signal: signal,
                emit: emitFn,
                provider: provider,
                providerName: providerName,
                model: modelName,
                systemPrompt: systemPrompt,
                modelTools: modelTools,
                maxTokens: maxTokens,
                contextWindow: params.contextWindow,
                reasoningReplay: params.reasoningReplay === true,
                temperature: temperature,
                extraBody: extraBody,
                compactionOptions: params.compactionOptions
              });
            } catch (compactErr) {
              var compactErrCode = compactErr && compactErr.code;
              if ((signal && signal.aborted) || compactErrCode === ERR.EABORT) {
                await persistPartial(stream, 'aborted');
                throw abortError('用户停止了运行');
              }
              overflowCompaction = { changed: false, error: serializeRunError(compactErr) };
            }
            if (overflowCompaction && overflowCompaction.changed === true) {
              // 溢出压缩同样可能遮蔽指令基线；重试前重新对账。
              if (typeof params.ensureInstructions === 'function') {
                try { await params.ensureInstructions(sessionId, { runId: runId, preserveInjectedStatus: true }); } catch (_eEnsureOverflow) {}
              }
              emit('run:retry', {
                sessionId: sessionId, runId: runId, kind: 'context',
                attempt: overflowRetries, maxRetries: maxOverflowRetries,
                delayMs: 0, code: (err && err.code) || ERR.EPROVIDER,
                message: 'Provider 上下文溢出，已压缩并重试'
              });
              continue;
            }
          }
          if (isRetriableProviderError(err) && resourceRetries < maxResourceRetries) {
            resourceRetries++;
            var delay = retryDelayFor(err, resourceRetries, resourceRetryBaseMs, maxRetryDelayMs);
            emit('run:retry', {
              sessionId: sessionId, runId: runId, kind: 'resource',
              attempt: resourceRetries, maxRetries: maxResourceRetries,
              delayMs: delay, code: (err && err.code) || ERR.EPROVIDER, message: (err && err.message) || ''
            });
            await abortableDelay(delay, signal);
            continue;
          }
          await persistPartial(stream, 'error');
          throw err;
        }

        if (signal && signal.aborted) {
          logUnexecutedToolCalls(calls, ERR.EABORT, '用户停止了运行');
          await persistPartial(stream, 'aborted');
          throw abortError('用户停止了运行');
        }

        var classification = AG.classifyFinish ? AG.classifyFinish(response.finishReason) : 'unknown';
        var content = typeof response.content === 'string' ? response.content : '';
        var reasoning = typeof response.reasoning === 'string' ? response.reasoning : '';
        var calls = normalizeToolCalls(response.toolCalls, runId, tools);
        var hasVisible = content.trim().length > 0;
        var hasCalls = calls.length > 0;
        var usage = response.usage || null;
        var usageExtra = {};
        if (requestId) usageExtra.requestId = requestId;
        if (usage && AG.usageDetails) {
          try {
            var details = AG.usageDetails(usage, response.rawUsage);
            if (details) usageExtra.usageBreakdown = details;
          } catch (_eUsage) {}
        }

        if (response.finishReason === undefined || response.finishReason === null || response.finishReason === '' || classification === 'unknown') {
          logUnexecutedToolCalls(calls, ERR.EPROVIDER_STREAM, 'Provider 响应缺少可识别的 finish_reason，工具调用未执行');
          await persistPartial(stream, 'stream_error');
          throw AG.makeError(ERR.EPROVIDER_STREAM, 'Provider 响应缺少可识别的 finish_reason，不能视为正常完成', {
            finishReason: response.finishReason === undefined ? null : response.finishReason,
            classification: classification
          });
        }

        if (classification === 'insufficient_system_resource' || (classification === 'aborted' && !(signal && signal.aborted))) {
          logUnexecutedToolCalls(calls,
            classification === 'insufficient_system_resource' ? ERR.EPROVIDER_RESOURCE : ERR.EPROVIDER_ABORTED,
            'Provider 返回 ' + (response.finishReason || classification) + '，工具调用未执行');
          if (resourceRetries < maxResourceRetries) {
            resourceRetries++;
            var rdelay = retryDelayFor(response, resourceRetries, resourceRetryBaseMs, maxRetryDelayMs);
            emit('run:retry', {
              sessionId: sessionId, runId: runId, kind: 'resource',
              attempt: resourceRetries, maxRetries: maxResourceRetries,
              delayMs: rdelay, code: classification === 'insufficient_system_resource' ? ERR.EPROVIDER_RESOURCE : ERR.EPROVIDER_ABORTED,
              message: 'Provider 返回 ' + (response.finishReason || classification)
            });
            await abortableDelay(rdelay, signal);
            continue;
          }
          throw AG.makeError(
            classification === 'insufficient_system_resource' ? ERR.EPROVIDER_RESOURCE : ERR.EPROVIDER_ABORTED,
            'Provider 资源不足或中止，重试 ' + resourceRetries + ' 次后仍失败',
            { finishReason: response.finishReason || null, classification: classification }
          );
        }

        if (classification === 'content_filter') {
          logUnexecutedToolCalls(calls, ERR.EPROVIDER_CONTENT_FILTER, '模型因内容策略终止了输出，工具调用未执行');
          if (hasVisible || reasoning) {
            await appendAssistant(content, reasoning, [], response.finishReason || 'content_filter', usage,
              Object.assign({ filtered: true }, usageExtra));
          }
          throw AG.makeError(ERR.EPROVIDER_CONTENT_FILTER, '模型因内容策略终止了输出', { finishReason: response.finishReason || null });
        }

        if (!hasVisible && !hasCalls) {
          if (emptyRetries < maxEmptyRetries) {
            emptyRetries++;
            var edelay = Math.min(emptyRetryDelayMs * emptyRetries, maxRetryDelayMs);
            emit('run:retry', {
              sessionId: sessionId, runId: runId, kind: 'empty',
              attempt: emptyRetries, maxRetries: maxEmptyRetries,
              delayMs: edelay, code: classification === 'length' ? ERR.EPROVIDER_LENGTH : ERR.EPROVIDER_EMPTY,
              message: '模型返回空响应（无可见正文且无工具调用）'
            });
            await abortableDelay(edelay, signal);
            continue;
          }
          throw AG.makeError(
            classification === 'length' ? ERR.EPROVIDER_LENGTH : ERR.EPROVIDER_EMPTY,
            '模型连续返回空响应（无可见正文且无工具调用），已重试 ' + emptyRetries + ' 次',
            { finishReason: response.finishReason || null, classification: classification }
          );
        }

        emptyRetries = 0;
        resourceRetries = 0;
        overflowRetries = 0;

        if (classification === 'length') {
          continuations++;
          if (hasCalls) {
            await appendAssistant(content, reasoning, calls, response.finishReason || 'length', usage,
              Object.assign({ truncated: true }, usageExtra));
            var lengthCallsBudget = await readSubagentBudgetState();
            if (lengthCallsBudget) await terminateForBudget(lengthCallsBudget, calls, content);
            await appendToolErrorResults(calls, ERR.EPROVIDER_LENGTH,
              '回复因达到输出长度上限被截断；工具调用未执行，请重新给出完整的工具调用',
              '工具未执行：上一条回复因输出长度上限被截断，工具参数可能不完整。请重新发起完整调用或缩小本次改动。');
            if (continuations > maxContinuations) {
              throw AG.makeError(ERR.EPROVIDER_LENGTH, '输出连续达到长度上限（续传 ' + maxContinuations + ' 次后仍截断）', {
                finishReason: response.finishReason || null, continuations: continuations
              });
            }
            continue;
          }
          await appendAssistant(content, reasoning, [], response.finishReason || 'length', usage,
            Object.assign({ truncated: true }, usageExtra));
          var lengthBudget = await readSubagentBudgetState();
          if (lengthBudget) await terminateForBudget(lengthBudget, [], content);
          if (continuations > maxContinuations) {
            throw AG.makeError(ERR.EPROVIDER_LENGTH, '输出连续达到长度上限（续传 ' + maxContinuations + ' 次后仍截断）', {
              finishReason: response.finishReason || null, continuations: continuations
            });
          }
          await appendUserSynthetic(CONTINUATION_TEXT);
          emit('run:continuation', {
            sessionId: sessionId, runId: runId, attempt: continuations, max: maxContinuations
          });
          continue;
        }

        continuations = 0;

        if (hasCalls) {
          await appendAssistant(content, reasoning, calls, response.finishReason || null, usage, usageExtra);
          // 本 step 已把预算用到阈值：不再执行工具，也不再发起下一次模型请求。
          var callsBudget = await readSubagentBudgetState();
          if (callsBudget) await terminateForBudget(callsBudget, calls, content);
          var abortedDuringTools = await executeToolCalls(calls);
          if (abortedDuringTools || (signal && signal.aborted)) throw abortError('工具执行期间用户停止了运行');
          continue;
        }

        await appendAssistant(content, reasoning, [], response.finishReason || null, usage, usageExtra);
        // 同一 run 内可能因收件箱注入而出现多段最终答复（报告 + 增量补充）；
        // finalText 保留各段拼接，避免子代理的 resultSummary 丢掉前面的报告。
        finalParts.push(content);
        finalText = finalParts.join('\n\n');
        // 最终答复本身已生成并保留；若本 step 达到预算，按 token_budget 收尾，
        // 不再注入后续收件箱/发起新请求。
        var finalBudget = await readSubagentBudgetState();
        if (finalBudget) throw makeBudgetError(finalBudget);
        // 准备收尾前再检查一次：有 pending 时不能带着未处理的完成/摘要通知结束本轮；
        // 把通知注入后继续下一个 step，让模型在同一 run 内做增量处理。
        if (await injectPendingInbox()) continue;
        break;
      }
    } catch (err) {
      var abortedNow = !!(signal && signal.aborted) || (err && err.code === ERR.EABORT);
      if (abortedNow) {
        status = 'cancelled';
        finalError = { code: ERR.EABORT, message: (err && err.message) || '已停止', aborted: true, reason: 'user' };
      } else {
        status = 'error';
        finalError = serializeRunError(err);
      }
    } finally {
      if (started) {
        try {
          await store.appendEvent(sessionId, {
            type: 'run.finished',
            runId: runId,
            status: status,
            error: finalError || null,
            data: { status: status, error: finalError || null, finishedAt: AG.nowIso() }
          });
        } catch (_eClose) {}
        try {
          await store.updateSession(sessionId, {
            status: status === 'error' ? 'error' : 'idle',
            runId: null
          });
        } catch (_eUpdate) {}
        streamed = true;
        emit('run:finish', {
          sessionId: sessionId,
          runId: runId,
          status: status,
          error: finalError || null,
          finalText: finalText || ''
        });
      }
    }

    return {
      ok: status === 'done',
      status: status,
      runId: runId,
      sessionId: sessionId,
      error: finalError || null,
      finalText: finalText || '',
      emitted: streamed
    };
  }

  AG.runAgentTurn = runAgentTurn;
  AG.agentLoop = {
    buildProviderMessages: buildProviderMessages,
    parseToolArguments: parseToolArguments,
    normalizeToolCalls: normalizeToolCalls,
    isRetriableProviderError: isRetriableProviderError,
    isContextOverflowError: isContextOverflowError,
    serializeRunError: serializeRunError,
    DEFAULTS: DEFAULTS,
    CONTINUATION_TEXT: CONTINUATION_TEXT,
    DEFAULT_PROVIDER_IMAGES: DEFAULT_PROVIDER_IMAGES,
    MAX_PROVIDER_IMAGES: MAX_PROVIDER_IMAGES,
    normalizeProviderImageLimit: normalizeProviderImageLimit,
    resolveProviderImages: resolveProviderImages
  };
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
