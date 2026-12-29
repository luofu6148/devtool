(function (AG) {
  'use strict';

  /*
   * OpenAI-compatible Provider（DeepSeek / OpenAI / OpenRouter / one-api ...）。
   * 无 DOM、无 Node API，浏览器与 Node vm 均可加载；依赖 util.js 先加载。
   *
   * 对外：
   *   AG.createOpenAIProvider(config) -> { kind, streamChat, listModels }
   *   AG.normalizeUsage(raw) -> usage 归一化（缺失字段为 null）
   *   AG.classifyFinish(finishReason) -> 'stop'|'length'|'content_filter'|
   *        'tool_calls'|'insufficient_system_resource'|'aborted'|'unknown'
   *
   * streamChat 事件（options.onEvent，同步回调，不 await）：
   *   { type:'text-delta', text }
   *   { type:'reasoning-delta', text }
   *   { type:'tool-call-delta', index, idDelta, nameDelta, argumentsDelta }
   *   { type:'usage', usage, rawUsage }
   *   { type:'finish', finishReason, classification, usage, rawUsage,
   *     hasVisibleContent, hasReasoning, hasToolCalls, isEmpty, requestId? }
   * 非流式 JSON 响应也按整段发出同样的 text/reasoning/tool-call 事件。
   */

  var ERR = AG.ERR;
  var DEFAULT_BASE_URL = 'https://api.openai.com/v1';
  var MAX_ERROR_BODY_CHARS = 4096;
  var MAX_ERROR_SUMMARY_CHARS = 600;

  /* ------------------------------ 纯函数 ------------------------------ */

  function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value);
  }

  function toFiniteNumberOrNull(value) {
    if (isFiniteNumber(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      var n = Number(value);
      if (isFinite(n)) return n;
    }
    return null;
  }

  /**
   * 归一化 OpenAI-compatible usage。
   * 支持的来源：
   *   - prompt_tokens / completion_tokens / total_tokens
   *   - DeepSeek：prompt_cache_hit_tokens / prompt_cache_miss_tokens
   *   - OpenAI：prompt_tokens_details.cached_tokens
   *   - reasoning：completion_tokens_details.reasoning_tokens（或 reasoning_tokens）
   * 缺失字段一律返回 null（显式 0 保留为 0）。
   */
  function normalizeUsage(raw) {
    var out = {
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      cachedPromptTokens: null,
      reasoningTokens: null
    };
    if (!raw || typeof raw !== 'object') return out;

    out.promptTokens = toFiniteNumberOrNull(raw.prompt_tokens);
    out.completionTokens = toFiniteNumberOrNull(raw.completion_tokens);
    out.totalTokens = toFiniteNumberOrNull(raw.total_tokens);

    var cached = toFiniteNumberOrNull(raw.prompt_cache_hit_tokens);
    if (cached === null && raw.prompt_tokens_details && typeof raw.prompt_tokens_details === 'object') {
      cached = toFiniteNumberOrNull(raw.prompt_tokens_details.cached_tokens);
    }
    if (cached === null) cached = toFiniteNumberOrNull(raw.cached_tokens);
    if (cached === null) {
      // DeepSeek 同时给出 hit/miss；只有 miss 时可由 prompt - miss 还原 hit。
      var miss = toFiniteNumberOrNull(raw.prompt_cache_miss_tokens);
      if (miss !== null && out.promptTokens !== null) cached = Math.max(0, out.promptTokens - miss);
    }
    out.cachedPromptTokens = cached;

    var reasoning = null;
    if (raw.completion_tokens_details && typeof raw.completion_tokens_details === 'object') {
      reasoning = toFiniteNumberOrNull(raw.completion_tokens_details.reasoning_tokens);
    }
    if (reasoning === null) reasoning = toFiniteNumberOrNull(raw.reasoning_tokens);
    out.reasoningTokens = reasoning;

    return out;
  }

  var FINISH_MAP = {
    stop: 'stop',
    length: 'length',
    content_filter: 'content_filter',
    tool_calls: 'tool_calls',
    insufficient_system_resource: 'insufficient_system_resource',
    aborted: 'aborted'
  };

  /** 纯函数：finish_reason -> 固定分类（未知/缺失 -> 'unknown'）。 */
  function classifyFinish(finishReason) {
    if (finishReason === null || finishReason === undefined) return 'unknown';
    var key = String(finishReason).trim().toLowerCase();
    if (!key) return 'unknown';
    return FINISH_MAP[key] || 'unknown';
  }

  /* ------------------------------ 文本/JSON 小工具 ------------------------------ */

  function appendFragment(current, fragment) {
    if (!fragment) return current;
    if (!current) return fragment;
    // 少数 OpenAI-compatible 服务会在每个分片重复完整 id/name；相同则不要重复拼接。
    if (current === fragment) return current;
    return current + fragment;
  }

  function contentToText(value) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      var out = '';
      for (var i = 0; i < value.length; i++) {
        var part = value[i];
        if (typeof part === 'string') out += part;
        else if (part && typeof part === 'object') {
          if (typeof part.text === 'string') out += part.text;
          else if (typeof part.content === 'string') out += part.content;
        }
      }
      return out;
    }
    if (value && typeof value === 'object' && typeof value.text === 'string') return value.text;
    return '';
  }

  function mergeUsage(prev, next) {
    if (!prev || typeof prev !== 'object') return next;
    if (!next || typeof next !== 'object') return prev;
    var out = {};
    Object.keys(prev).forEach(function (k) { out[k] = prev[k]; });
    Object.keys(next).forEach(function (k) {
      var a = out[k];
      var b = next[k];
      if (a && typeof a === 'object' && !Array.isArray(a) && b && typeof b === 'object' && !Array.isArray(b)) {
        var nested = {};
        Object.keys(a).forEach(function (kk) { nested[kk] = a[kk]; });
        Object.keys(b).forEach(function (kk) { nested[kk] = b[kk]; });
        out[k] = nested;
      } else {
        out[k] = b;
      }
    });
    return out;
  }

  /** 按 LF/CRLF/CR 切出完整行；末尾可能未闭合的行留在 rest（含末尾单独的 CR）。 */
  function consumeLines(buffer) {
    var lines = [];
    var start = 0;
    var i = 0;
    var n = buffer.length;
    while (i < n) {
      var ch = buffer.charAt(i);
      if (ch === '\n') {
        lines.push(buffer.slice(start, i));
        start = i + 1;
        i += 1;
      } else if (ch === '\r') {
        if (i === n - 1) break; // 等下一块确认是 CRLF 还是单独 CR
        lines.push(buffer.slice(start, i));
        if (buffer.charAt(i + 1) === '\n') {
          start = i + 2;
          i += 2;
        } else {
          start = i + 1;
          i += 1;
        }
      } else {
        i += 1;
      }
    }
    return { lines: lines, rest: buffer.slice(start) };
  }

  function parseJsonText(text, code, label, apiKey) {
    try {
      return JSON.parse(text);
    } catch (err) {
      var raw = String(text === null || text === undefined ? '' : text).replace(/\s+/g, ' ').trim();
      var safe = truncateRedacted(raw, apiKey, 200);
      throw AG.makeError(code, label + (safe ? ': ' + safe : ''), { cause: err, stage: 'parse' });
    }
  }

  /* ------------------------------ 安全文本/错误 ------------------------------ */

  function redactText(text, apiKey) {
    var s = String(text === null || text === undefined ? '' : text);
    var key = apiKey === null || apiKey === undefined ? '' : String(apiKey);
    if (key) s = s.split(key).join('[REDACTED]');
    s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
    s = s.replace(/(authorization\s*[:=]\s*)([^\s,;"']+(?:\s+[^\s,;"']+)?)/gi, '$1[REDACTED]');
    return s;
  }

  function truncateRedacted(text, apiKey, maxChars) {
    var s = redactText(text, apiKey).replace(/\s+/g, ' ').trim();
    var t = AG.truncateText(s, maxChars);
    return t.truncated ? t.text + '…' : t.text;
  }

  function safeMessage(err, apiKey) {
    var msg = '';
    try {
      msg = err && err.message ? String(err.message) : String(err === null || err === undefined ? '' : err);
    } catch (_e) {
      msg = '未知错误';
    }
    return truncateRedacted(msg, apiKey, 300);
  }

  function describeProviderError(value, apiKey) {
    var code = '';
    var type = '';
    var messageText = '';
    if (typeof value === 'string') {
      messageText = value;
    } else if (value && typeof value === 'object') {
      if (value.message !== undefined && value.message !== null) messageText = String(value.message);
      if (value.code !== undefined && value.code !== null) code = String(value.code);
      if (value.type !== undefined && value.type !== null) type = String(value.type);
      if (!messageText) {
        if (value.detail !== undefined && value.detail !== null) {
          if (typeof value.detail === 'string') {
            messageText = value.detail;
          } else {
            try { messageText = JSON.stringify(value.detail); } catch (_e) { messageText = String(value.detail); }
          }
        } else {
          try { messageText = JSON.stringify(value); } catch (_e) { messageText = String(value); }
        }
      }
    } else if (value !== null && value !== undefined) {
      messageText = String(value);
    }
    return {
      code: code,
      type: type,
      message: truncateRedacted(messageText, apiKey, MAX_ERROR_SUMMARY_CHARS)
    };
  }

  function classifyProviderFailure(status, type, code, message) {
    var t = String(type === null || type === undefined ? '' : type).toLowerCase();
    var c = String(code === null || code === undefined ? '' : code).toLowerCase();
    var detail = [t, c, String(message === null || message === undefined ? '' : message)].join(' ');
    if (status === 401 || status === 403 || t === 'authentication_error' || t === 'permission_error') return 'AUTH';
    if (status === 402 || /\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i.test(detail) ||
        /\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b/i.test(detail) ||
        /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b/i.test(detail) ||
        /\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/i.test(detail)) return 'QUOTA';
    if (status === 429 || t === 'rate_limit_error') return 'RATE_LIMIT';
    if (/\b(?:model_not_found|model_not_supported|unsupported_model)\b/i.test(c + ' ' + t)) return 'MODEL_UNSUPPORTED';
    if (/\bcontext[_-]?(?:length|window)[_-]?exceeded\b/i.test(c + ' ' + t + ' ' + detail)) return 'CONTEXT_WINDOW_EXCEEDED';
    if (/\b(?:maximum|max)\s+(?:allowed\s+)?context\s+(?:length|window)\b/i.test(detail)) return 'CONTEXT_WINDOW_EXCEEDED';
    if (/\bcontext\s+(?:length|window)\b.{0,120}\b(?:exceed|overflow|too\s+(?:long|large))\b/i.test(detail)) return 'CONTEXT_WINDOW_EXCEEDED';
    if (/\b(?:prompt|input)\s+is\s+too\s+(?:long|large)\b/i.test(detail)) return 'CONTEXT_WINDOW_EXCEEDED';
    if (/\breduce\s+the\s+length\s+of\s+the\s+messages\b/i.test(detail)) return 'CONTEXT_WINDOW_EXCEEDED';
    if (/\b(?:max(?:imum)?\s+(?:allowed\s+)?context|context[\s_-]+(?:length|window)|input|prompt|request)\b.{0,80}\b(?:exceed|overflow|too\s+(?:long|large))\b/i.test(detail)) return 'CONTEXT_WINDOW_EXCEEDED';
    if (status === 400 || status === 413 || t === 'invalid_request_error') return 'INVALID_REQUEST';
    if ((isFiniteNumber(status) && status >= 500) || t === 'api_error' || t === 'overloaded_error') return 'SERVER';
    if (isFiniteNumber(status)) return 'HTTP_' + status;
    return 'UNKNOWN';
  }

  function summarizeBody(text, apiKey) {
    var raw = String(text === null || text === undefined ? '' : text);
    var summary = '';
    try {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        var errValue = parsed.error !== undefined ? parsed.error : parsed;
        var d = describeProviderError(errValue, apiKey);
        summary = d.message;
        if (d.code) summary += (summary ? ' ' : '') + '(' + d.code + ')';
        else if (d.type) summary += (summary ? ' ' : '') + '(' + d.type + ')';
      }
    } catch (_e) { /* 非 JSON 时退回原文 */ }
    if (!summary) summary = truncateRedacted(raw, apiKey, MAX_ERROR_SUMMARY_CHARS);
    return summary;
  }

  function parseRetryAfterMs(raw) {
    if (raw === null || raw === undefined) return null;
    var s = String(raw).trim();
    if (!s) return null;
    if (/^\d+(\.\d+)?$/.test(s)) return Math.max(0, Number(s) * 1000);
    var at = Date.parse(s);
    if (!isNaN(at)) return Math.max(0, at - Date.now());
    return null;
  }

  function addRetryAfter(extra, headersObj) {
    var raw = headersObj ? headersObj['retry-after'] : undefined;
    if (raw === undefined) return;
    extra.retryAfter = raw;
    var ms = parseRetryAfterMs(raw);
    if (ms !== null) extra.retryAfterMs = ms;
  }

  function makeHttpError(response, bodyText, headersObj, apiKey) {
    var status = isFiniteNumber(response && response.status) ? response.status : 0;
    var statusText = response && response.statusText ? String(response.statusText) : '';
    var bodySummary = summarizeBody(bodyText, apiKey);
    var message = 'Provider HTTP ' + status + (statusText ? ' ' + statusText : '');
    if (bodySummary) message += ': ' + bodySummary;
    var extra = {
      status: status,
      statusText: statusText,
      bodySummary: bodySummary,
      category: classifyProviderFailure(status, '', '', bodySummary),
      responseHeaders: headersObj
    };
    addRetryAfter(extra, headersObj);
    var requestId = findRequestId(headersObj);
    if (requestId) extra.requestId = requestId;
    return AG.makeError(ERR.EPROVIDER_HTTP, redactText(message, apiKey), extra);
  }

  function makeProviderError(value, status, headersObj, apiKey) {
    var d = describeProviderError(value, apiKey);
    var message = 'Provider 返回错误';
    if (d.code) message += ' [' + d.code + ']';
    else if (d.type) message += ' [' + d.type + ']';
    if (d.message) message += ': ' + d.message;
    var extra = {
      status: status,
      category: classifyProviderFailure(status, d.type, d.code, d.message),
      providerError: {
        code: d.code || undefined,
        type: d.type || undefined,
        message: d.message || undefined
      },
      responseHeaders: headersObj
    };
    addRetryAfter(extra, headersObj);
    var requestId = findRequestId(headersObj);
    if (requestId) extra.requestId = requestId;
    return AG.makeError(ERR.EPROVIDER, redactText(message, apiKey), extra);
  }

  /* ------------------------------ 配置/请求构造 ------------------------------ */

  function normalizeBaseUrl(baseUrl) {
    var s = baseUrl === null || baseUrl === undefined ? '' : String(baseUrl).trim();
    if (!s) s = DEFAULT_BASE_URL;
    s = s.replace(/\/+$/, '');
    // 允许用户直接填完整的 .../chat/completions 地址。
    s = s.replace(/\/chat\/completions$/i, '');
    return s;
  }

  function createConfig(config) {
    var c = config || {};
    var base = normalizeBaseUrl(c.baseUrl);
    var timeout = toFiniteNumberOrNull(c.timeoutMs);
    var extras = c.extraBody && typeof c.extraBody === 'object' && !Array.isArray(c.extraBody) ? c.extraBody : null;
    var streamOptions = c.streamOptions && typeof c.streamOptions === 'object' && !Array.isArray(c.streamOptions) ? c.streamOptions : null;
    return {
      baseUrl: base,
      chatUrl: base ? base + '/chat/completions' : '/chat/completions',
      modelsUrl: base ? base + '/models' : '/models',
      apiKey: c.apiKey === null || c.apiKey === undefined ? '' : String(c.apiKey).trim(),
      model: c.model === null || c.model === undefined ? '' : String(c.model),
      headers: c.headers && typeof c.headers === 'object' ? c.headers : null,
      fetch: typeof c.fetchImpl === 'function' ? c.fetchImpl : (typeof c.fetch === 'function' ? c.fetch : null),
      maxTokensField: c.maxTokensField ? String(c.maxTokensField) : 'max_tokens',
      extraBody: extras,
      timeoutMs: timeout !== null && timeout > 0 ? timeout : 0,
      includeUsage: c.includeUsage !== false && c.streamOptions !== false,
      streamOptions: streamOptions
    };
  }

  function resolveFetch(cfg) {
    var fn = cfg.fetch;
    if (typeof fn !== 'function' && typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function') {
      fn = globalThis.fetch;
    }
    if (typeof fn !== 'function') {
      throw AG.makeError(ERR.EPROVIDER, '当前环境没有可用的 fetch 实现');
    }
    return fn;
  }

  function forEachHeader(source, fn) {
    if (!source) return;
    try {
      if (typeof source !== 'string' && typeof source.forEach === 'function') {
        source.forEach(function (value, key) { fn(String(key), value); });
        return;
      }
    } catch (_e) {
      return;
    }
    if (typeof source === 'object') {
      Object.keys(source).forEach(function (key) { fn(key, source[key]); });
    }
  }

  function findHeaderKey(headers, lowerName) {
    var keys = Object.keys(headers);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === lowerName) return keys[i];
    }
    return null;
  }

  function mergeHeaders(target, source) {
    forEachHeader(source, function (key, value) {
      if (value === undefined || value === null) return;
      var existing = findHeaderKey(target, key.toLowerCase());
      if (existing && existing !== key) delete target[existing];
      target[key] = String(value);
    });
  }

  function buildHeaders(cfg, options) {
    var opts = options || {};
    var headers = {};
    if (opts.json) headers['Content-Type'] = 'application/json';
    headers['Accept'] = opts.accept || 'application/json';
    mergeHeaders(headers, cfg.headers);
    if (opts.extraHeaders) mergeHeaders(headers, opts.extraHeaders);
    if (cfg.apiKey && !findHeaderKey(headers, 'authorization')) {
      headers['Authorization'] = 'Bearer ' + cfg.apiKey;
    }
    return headers;
  }

  function headersToObject(headers) {
    var out = {};
    forEachHeader(headers, function (key, value) {
      var lower = key.toLowerCase();
      // 不把认证相关响应头记录/返回给上层。
      if (lower === 'authorization' || lower === 'proxy-authorization') return;
      if (value === undefined || value === null) return;
      out[lower] = String(value);
    });
    return out;
  }

  function getResponseHeader(response, name, headersObj) {
    try {
      if (response && response.headers && typeof response.headers.get === 'function') {
        var value = response.headers.get(name);
        if (value !== null && value !== undefined) return String(value);
      }
    } catch (_e) { /* 退回 headersObj */ }
    var lower = String(name).toLowerCase();
    if (headersObj && Object.prototype.hasOwnProperty.call(headersObj, lower)) return headersObj[lower];
    return undefined;
  }

  var REQUEST_ID_HEADERS = [
    'x-request-id',
    'request-id',
    'x-ds-request-id',
    'x-trace-id',
    'openai-request-id',
    'x-requestid',
    'x-amzn-requestid'
  ];

  function findRequestId(headersObj) {
    if (!headersObj) return undefined;
    for (var i = 0; i < REQUEST_ID_HEADERS.length; i++) {
      var value = headersObj[REQUEST_ID_HEADERS[i]];
      if (value) return value;
    }
    return undefined;
  }

  function responseIsOk(response) {
    if (!response) return false;
    if (typeof response.ok === 'boolean') return response.ok;
    var status = Number(response.status);
    if (isFinite(status) && status > 0) return status >= 200 && status < 300;
    return true;
  }

  function isJsonContentType(value) {
    if (!value) return false;
    var ct = String(value).toLowerCase();
    return ct.indexOf('application/json') !== -1 || ct.indexOf('+json') !== -1 || ct.indexOf('text/json') !== -1;
  }

  function mergeBody(target, source) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return;
    Object.keys(source).forEach(function (key) {
      if (source[key] !== undefined) target[key] = source[key];
    });
  }

  function buildRequestBody(request, cfg) {
    var req = request || {};
    if (!Array.isArray(req.messages)) {
      throw AG.makeError(ERR.EINVAL, 'streamChat 需要 request.messages 数组');
    }
    var model = req.model !== undefined && req.model !== null && String(req.model) !== ''
      ? String(req.model)
      : cfg.model;
    if (!model) throw AG.makeError(ERR.EINVAL, '缺少模型名（config.model 或 request.model）');

    var body = {};
    // extraBody 由调用方显式提供，用于供应商专有字段；核心字段随后覆盖它。
    mergeBody(body, cfg.extraBody);
    mergeBody(body, req.extraBody);

    body.model = model;
    body.messages = req.messages;
    var stream = req.stream !== false;
    body.stream = stream;

    if (req.tools !== undefined && req.tools !== null) {
      if (!Array.isArray(req.tools)) throw AG.makeError(ERR.EINVAL, 'request.tools 必须是数组');
      if (req.tools.length > 0) body.tools = req.tools;
    }
    if (req.tool_choice !== undefined && req.tool_choice !== null) {
      body.tool_choice = req.tool_choice;
    }

    var direct = [
      'temperature',
      'stop',
      'presence_penalty',
      'frequency_penalty',
      'seed',
      'n',
      'logprobs',
      'top_logprobs',
      'user',
      'parallel_tool_calls',
      'thinking',
      'enable_thinking'
    ];
    for (var i = 0; i < direct.length; i++) {
      if (req[direct[i]] !== undefined && req[direct[i]] !== null) body[direct[i]] = req[direct[i]];
    }

    var topP = req.topP !== undefined ? req.topP : req.top_p;
    if (topP !== undefined && topP !== null) body.top_p = topP;

    var maxTokens = req.maxTokens;
    if (maxTokens === undefined) maxTokens = req.max_tokens;
    if (maxTokens === undefined) maxTokens = req.maxOutputTokens;
    if (maxTokens === undefined) maxTokens = req.max_output_tokens;
    if (maxTokens !== undefined && maxTokens !== null) body[cfg.maxTokensField] = maxTokens;

    var responseFormat = req.responseFormat !== undefined ? req.responseFormat : req.response_format;
    if (responseFormat !== undefined && responseFormat !== null) body.response_format = responseFormat;

    var reasoningEffort = req.reasoningEffort !== undefined ? req.reasoningEffort : req.reasoning_effort;
    if (reasoningEffort !== undefined && reasoningEffort !== null) body.reasoning_effort = reasoningEffort;

    if (stream) {
      var includeUsage = cfg.includeUsage !== false && req.includeUsage !== false && req.streamOptions !== false;
      if (includeUsage) {
        var streamOptions = {};
        if (body.stream_options && typeof body.stream_options === 'object' && !Array.isArray(body.stream_options)) {
          mergeBody(streamOptions, body.stream_options);
        }
        mergeBody(streamOptions, cfg.streamOptions);
        if (req.streamOptions && typeof req.streamOptions === 'object' && !Array.isArray(req.streamOptions)) {
          mergeBody(streamOptions, req.streamOptions);
        }
        if (streamOptions.include_usage === undefined) streamOptions.include_usage = true;
        body.stream_options = streamOptions;
      } else {
        delete body.stream_options;
      }
    } else {
      delete body.stream_options;
    }

    return body;
  }

  /* ------------------------------ 取消/超时/读取 ------------------------------ */

  function createControl(options, timeoutMs, apiKey) {
    var opts = options || {};
    var userSignal = opts.signal || null;
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var userAborted = false;
    var timedOut = false;
    var stopped = false;
    var timer = null;
    var reader = null;

    function makeUserAbortError() {
      return AG.makeError(ERR.EABORT, '请求已取消', { aborted: true, reason: 'user' });
    }

    function makeTimeoutError() {
      return AG.makeError(ERR.ETIMEOUT, 'Provider 请求超时（' + timeoutMs + 'ms 内没有新数据）', {
        aborted: true,
        timeout: true,
        timeoutMs: timeoutMs
      });
    }

    function cancelReader() {
      if (!reader) return;
      try {
        var result = reader.cancel();
        if (result && typeof result.catch === 'function') result.catch(function () {});
      } catch (_e) { /* reader 可能已经关闭 */ }
    }

    function abortInternal() {
      try {
        if (controller) controller.abort();
      } catch (_e) { /* 忽略 */ }
      cancelReader();
    }

    function onUserAbort() {
      if (stopped) return;
      userAborted = true;
      abortInternal();
    }

    function armTimer() {
      if (stopped || !(timeoutMs > 0)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () {
        if (stopped) return;
        timedOut = true;
        abortInternal();
      }, timeoutMs);
    }

    if (userSignal && userSignal.aborted) {
      userAborted = true;
    } else if (userSignal && typeof userSignal.addEventListener === 'function') {
      userSignal.addEventListener('abort', onUserAbort, { once: true });
    }
    if (!userAborted) armTimer();

    function check() {
      if (timedOut) throw makeTimeoutError();
      if (userAborted) throw makeUserAbortError();
    }

    function touch() {
      if (stopped) return;
      check();
      armTimer();
    }

    function mapError(error, fallbackCode, label) {
      if (AG.isAgentError(error)) return error;
      if (timedOut) return makeTimeoutError();
      if (userAborted) return makeUserAbortError();
      if (error && error.name === 'AbortError') {
        return AG.makeError(ERR.EPROVIDER_ABORTED, 'Provider 请求被中止', {
          aborted: true,
          cause: error,
          stage: label || undefined
        });
      }
      var code = fallbackCode || ERR.EPROVIDER;
      var text = safeMessage(error, apiKey);
      return AG.makeError(code, 'Provider ' + (label || '请求') + '失败' + (text ? ': ' + text : ''), {
        cause: error,
        stage: label || undefined
      });
    }

    return {
      signal: controller ? controller.signal : (userSignal || undefined),
      check: check,
      touch: touch,
      mapError: mapError,
      setReader: function (value) { reader = value || null; },
      clearReader: function (value) { if (!value || reader === value) reader = null; },
      stop: function () {
        if (stopped) return;
        stopped = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (userSignal && typeof userSignal.removeEventListener === 'function') {
          userSignal.removeEventListener('abort', onUserAbort);
        }
      }
    };
  }

  function bindReader(response, readerBox, control) {
    if (!response || !response.body || typeof response.body.getReader !== 'function') return null;
    var reader = response.body.getReader();
    readerBox.reader = reader;
    control.setReader(reader);
    return reader;
  }

  function releaseReaderBox(readerBox, control) {
    var reader = readerBox.reader;
    readerBox.reader = null;
    if (reader && control) control.clearReader(reader);
    if (!reader) return;
    try {
      var result = reader.cancel();
      if (result && typeof result.catch === 'function') result.catch(function () {});
    } catch (_e) { /* 已关闭 */ }
    try { reader.releaseLock(); } catch (_e) { /* 已释放 */ }
  }

  async function readAllText(response, maxChars, control, readerBox) {
    var reader = bindReader(response, readerBox, control);
    if (reader) {
      var decoder = new TextDecoder('utf-8');
      var out = '';
      var truncated = false;
      while (true) {
        control.check();
        var chunk;
        try {
          chunk = await reader.read();
        } catch (err) {
          throw control.mapError(err, ERR.EPROVIDER, '读取响应');
        }
        control.check();
        if (chunk && chunk.done) break;
        if (!chunk || chunk.value === undefined || chunk.value === null) continue;
        control.touch();
        var piece = typeof chunk.value === 'string' ? chunk.value : decoder.decode(chunk.value, { stream: true });
        if (piece) {
          out += piece;
          if (maxChars > 0 && out.length >= maxChars) {
            out = out.slice(0, maxChars);
            truncated = true;
            break;
          }
        }
      }
      if (!truncated) {
        try { out += decoder.decode(); } catch (_e) { /* ignore */ }
      }
      return out;
    }

    var text = '';
    try {
      if (response && typeof response.text === 'function') text = await response.text();
    } catch (err) {
      throw control.mapError(err, ERR.EPROVIDER, '读取响应');
    }
    control.check();
    control.touch();
    text = text === null || text === undefined ? '' : String(text);
    if (maxChars > 0 && text.length > maxChars) return text.slice(0, maxChars);
    return text;
  }

  /* ------------------------------ Provider 工厂 ------------------------------ */

  function createOpenAIProvider(config) {
    var cfg = createConfig(config);

    async function streamChat(request, options) {
      var opts = options || {};
      var req = request || {};
      var body = buildRequestBody(req, cfg);
      var fetchFn = resolveFetch(cfg);
      var headers = buildHeaders(cfg, {
        json: true,
        accept: body.stream ? 'text/event-stream' : 'application/json',
        extraHeaders: req.headers
      });
      var bodyText;
      try {
        bodyText = JSON.stringify(body);
      } catch (err) {
        throw AG.makeError(ERR.EINVAL, '无法序列化请求体: ' + safeMessage(err, cfg.apiKey));
      }

      var control = createControl(opts, cfg.timeoutMs, cfg.apiKey);
      var readerBox = { reader: null };
      var onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;

      function emit(event) {
        if (onEvent) onEvent(event);
      }

      function createAccumulator() {
        return {
          id: null,
          model: null,
          content: '',
          reasoning: '',
          toolCalls: {},
          finishReason: null,
          rawUsage: null
        };
      }

      function pickChoice(choices) {
        for (var i = 0; i < choices.length; i++) {
          if (choices[i] && choices[i].index === 0) return choices[i];
        }
        for (var j = 0; j < choices.length; j++) {
          if (choices[j]) return choices[j];
        }
        return null;
      }

      function recordUsage(acc, usage) {
        if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return;
        if (Object.keys(usage).length === 0) return;
        acc.rawUsage = mergeUsage(acc.rawUsage, usage);
        emit({ type: 'usage', usage: normalizeUsage(acc.rawUsage), rawUsage: acc.rawUsage });
      }

      function applyToolCallDelta(acc, toolCall, position) {
        if (!toolCall || typeof toolCall !== 'object') return;
        var index = isFiniteNumber(toolCall.index) ? toolCall.index : position;
        var key = String(index);
        var entry = acc.toolCalls[key];
        if (!entry) {
          entry = { index: index, id: '', name: '', arguments: '' };
          acc.toolCalls[key] = entry;
        }
        var idFragment = typeof toolCall.id === 'string' ? toolCall.id : '';
        if (idFragment) entry.id = appendFragment(entry.id, idFragment);
        var fn = toolCall.function && typeof toolCall.function === 'object' ? toolCall.function : {};
        var nameFragment = typeof fn.name === 'string' ? fn.name : '';
        var argsFragment = '';
        if (typeof fn.arguments === 'string') {
          argsFragment = fn.arguments;
        } else if (fn.arguments !== undefined && fn.arguments !== null) {
          try { argsFragment = JSON.stringify(fn.arguments); } catch (_e) { argsFragment = String(fn.arguments); }
        }
        if (nameFragment) entry.name = appendFragment(entry.name, nameFragment);
        if (argsFragment) entry.arguments += argsFragment;
        if (idFragment || nameFragment || argsFragment) {
          emit({
            type: 'tool-call-delta',
            index: index,
            idDelta: idFragment,
            nameDelta: nameFragment,
            argumentsDelta: argsFragment
          });
        }
      }

      function applyDelta(acc, delta) {
        if (!delta || typeof delta !== 'object') return;
        var reasoningValue = delta.reasoning_content !== undefined ? delta.reasoning_content : delta.reasoning;
        var reasoningText = contentToText(reasoningValue);
        if (reasoningText) {
          acc.reasoning += reasoningText;
          emit({ type: 'reasoning-delta', text: reasoningText });
        }
        var text = contentToText(delta.content);
        if (text) {
          acc.content += text;
          emit({ type: 'text-delta', text: text });
        }
        if (Array.isArray(delta.tool_calls)) {
          for (var i = 0; i < delta.tool_calls.length; i++) {
            applyToolCallDelta(acc, delta.tool_calls[i], i);
          }
        }
      }

      function applyMessage(acc, message) {
        if (!message || typeof message !== 'object') return;
        var reasoningValue = message.reasoning_content !== undefined ? message.reasoning_content : message.reasoning;
        var reasoningText = contentToText(reasoningValue);
        if (reasoningText) {
          acc.reasoning += reasoningText;
          emit({ type: 'reasoning-delta', text: reasoningText });
        }
        var text = contentToText(message.content);
        if (text) {
          acc.content += text;
          emit({ type: 'text-delta', text: text });
        }
        if (Array.isArray(message.tool_calls)) {
          for (var i = 0; i < message.tool_calls.length; i++) {
            applyToolCallDelta(acc, message.tool_calls[i], i);
          }
        }
      }

      function collectToolCalls(acc) {
        var entries = Object.keys(acc.toolCalls).map(function (key) { return acc.toolCalls[key]; });
        entries.sort(function (a, b) {
          var ai = Number(a.index);
          var bi = Number(b.index);
          if (ai < bi) return -1;
          if (ai > bi) return 1;
          return 0;
        });
        return entries.map(function (entry) {
          return { id: entry.id, name: entry.name, arguments: entry.arguments };
        });
      }

      function buildResult(acc, responseHeaders, requestId) {
        var toolCalls = collectToolCalls(acc);
        var usage = normalizeUsage(acc.rawUsage);
        var hasVisibleContent = acc.content.trim().length > 0;
        var finishReason = acc.finishReason;
        var finishEvent = {
          type: 'finish',
          finishReason: finishReason,
          classification: classifyFinish(finishReason),
          usage: usage,
          rawUsage: acc.rawUsage,
          hasVisibleContent: hasVisibleContent,
          hasReasoning: acc.reasoning.length > 0,
          hasToolCalls: toolCalls.length > 0,
          isEmpty: !hasVisibleContent && toolCalls.length === 0
        };
        if (requestId) finishEvent.requestId = requestId;
        emit(finishEvent);

        var result = {
          ok: true,
          id: acc.id,
          model: acc.model,
          content: acc.content,
          reasoning: acc.reasoning,
          toolCalls: toolCalls,
          finishReason: finishReason,
          usage: usage,
          rawUsage: acc.rawUsage,
          responseHeaders: responseHeaders
        };
        if (requestId) result.requestId = requestId;
        return result;
      }

      function handleChunkObject(acc, parsed, eventType, status, responseHeaders) {
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw AG.makeError(ERR.EPROVIDER_STREAM, 'Provider 流返回了无效的 JSON 数据', {
            status: status,
            responseHeaders: responseHeaders
          });
        }
        if (parsed.error !== undefined && parsed.error !== null) {
          throw makeProviderError(parsed.error, status, responseHeaders, cfg.apiKey);
        }
        if (eventType === 'error') {
          throw makeProviderError(parsed, status, responseHeaders, cfg.apiKey);
        }
        if (parsed.type === 'error' && !parsed.choices) {
          throw makeProviderError(parsed.error !== undefined ? parsed.error : parsed, status, responseHeaders, cfg.apiKey);
        }
        if (parsed.id !== undefined && parsed.id !== null && !acc.id) acc.id = String(parsed.id);
        if (parsed.model !== undefined && parsed.model !== null && !acc.model) acc.model = String(parsed.model);
        if (parsed.usage && typeof parsed.usage === 'object') recordUsage(acc, parsed.usage);
        if (Array.isArray(parsed.choices) && parsed.choices.length > 0) {
          var choice = pickChoice(parsed.choices);
          if (choice) {
            if (choice.delta && typeof choice.delta === 'object') applyDelta(acc, choice.delta);
            else if (choice.message && typeof choice.message === 'object') applyMessage(acc, choice.message);
            if (choice.finish_reason !== undefined && choice.finish_reason !== null && choice.finish_reason !== '') {
              acc.finishReason = String(choice.finish_reason);
            }
          }
        }
      }

      function handleFullCompletion(parsed, status, responseHeaders, requestId) {
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw AG.makeError(ERR.EPROVIDER, 'Provider 返回了无效的 JSON 响应', {
            status: status,
            responseHeaders: responseHeaders
          });
        }
        if (parsed.error !== undefined && parsed.error !== null) {
          throw makeProviderError(parsed.error, status, responseHeaders, cfg.apiKey);
        }
        if (!Array.isArray(parsed.choices) || parsed.choices.length === 0) {
          throw AG.makeError(ERR.EPROVIDER, 'Provider 响应缺少 choices', {
            status: status,
            responseHeaders: responseHeaders
          });
        }
        var acc = createAccumulator();
        if (parsed.id !== undefined && parsed.id !== null) acc.id = String(parsed.id);
        if (parsed.model !== undefined && parsed.model !== null) acc.model = String(parsed.model);
        var choice = pickChoice(parsed.choices);
        if (!choice) {
          throw AG.makeError(ERR.EPROVIDER, 'Provider 响应缺少 choices', {
            status: status,
            responseHeaders: responseHeaders
          });
        }
        if (choice.message && typeof choice.message === 'object') applyMessage(acc, choice.message);
        else if (choice.delta && typeof choice.delta === 'object') applyDelta(acc, choice.delta);
        if (choice.finish_reason !== undefined && choice.finish_reason !== null && choice.finish_reason !== '') {
          acc.finishReason = String(choice.finish_reason);
        }
        if (parsed.usage) recordUsage(acc, parsed.usage);
        return buildResult(acc, responseHeaders, requestId);
      }

      async function readSseResponse(response, status, responseHeaders, requestId) {
        var acc = createAccumulator();
        var decoder = new TextDecoder('utf-8');
        var buffer = '';
        var dataLines = [];
        var eventName = '';
        var mode = 'unknown'; // unknown -> 'sse' | 'json'
        var jsonBuffer = '';
        var done = false;

        function dispatch() {
          if (dataLines.length === 0) {
            eventName = '';
            return;
          }
          var payload = dataLines.join('\n');
          dataLines = [];
          var currentEvent = eventName;
          eventName = '';
          if (payload.trim() === '') return;
          if (payload.trim() === '[DONE]') {
            done = true;
            return;
          }
          var parsed = parseJsonText(payload, ERR.EPROVIDER_STREAM, 'Provider 流数据不是合法 JSON', cfg.apiKey);
          handleChunkObject(acc, parsed, currentEvent, status, responseHeaders);
        }

        function handleLine(line) {
          if (mode === 'unknown') {
            if (line === '') return;
            var trimmed = line.replace(/^\s+/, '');
            if (line.charAt(0) === ':') {
              mode = 'sse';
              return;
            }
            if (/^(data|event|id|retry)(:|$)/.test(line)) {
              mode = 'sse';
            } else if (trimmed.charAt(0) === '{' || trimmed.charAt(0) === '[') {
              mode = 'json';
              jsonBuffer += line + '\n';
              return;
            } else if (line.indexOf(':') !== -1) {
              mode = 'sse';
            } else {
              var snippet = truncateRedacted(line, cfg.apiKey, 200);
              throw AG.makeError(ERR.EPROVIDER_STREAM, 'Provider 返回了无法解析的响应内容: ' + snippet);
            }
          }

          if (mode === 'json') {
            jsonBuffer += line + '\n';
            return;
          }

          if (line === '') {
            dispatch();
            return;
          }
          if (line.charAt(0) === ':') return;

          var colon = line.indexOf(':');
          var field = colon === -1 ? line : line.slice(0, colon);
          var value = colon === -1 ? '' : line.slice(colon + 1);
          if (value.charAt(0) === ' ') value = value.slice(1);
          if (field === 'data') dataLines.push(value);
          else if (field === 'event') eventName = value;
        }

        function feed(text) {
          if (!text || done) return;
          if (mode === 'json') {
            jsonBuffer += text;
            return;
          }
          buffer += text;
          var result = consumeLines(buffer);
          buffer = result.rest;
          for (var i = 0; i < result.lines.length; i++) {
            handleLine(result.lines[i]);
            if (mode === 'json') {
              for (var j = i + 1; j < result.lines.length; j++) jsonBuffer += result.lines[j] + '\n';
              jsonBuffer += buffer;
              buffer = '';
              return;
            }
            if (done) {
              buffer = '';
              return;
            }
          }
        }

        function finalize() {
          var tail = decoder.decode();
          if (tail) feed(tail);

          if (mode === 'json') {
            if (buffer) {
              jsonBuffer += buffer;
              buffer = '';
            }
            if (!done) {
              var jsonFallback = parseJsonText(jsonBuffer, ERR.EPROVIDER_STREAM, 'Provider 返回了非法 JSON', cfg.apiKey);
              return handleFullCompletion(jsonFallback, status, responseHeaders, requestId);
            }
            return buildResult(acc, responseHeaders, requestId);
          }

          if (!done) {
            if (buffer) {
              var lastLine = buffer;
              buffer = '';
              if (lastLine.charAt(lastLine.length - 1) === '\r') lastLine = lastLine.slice(0, -1);
              handleLine(lastLine);
            }
            if (mode === 'json' && !done) {
              var jsonFallback2 = parseJsonText(jsonBuffer, ERR.EPROVIDER_STREAM, 'Provider 返回了非法 JSON', cfg.apiKey);
              return handleFullCompletion(jsonFallback2, status, responseHeaders, requestId);
            }
            if (!done && mode === 'sse' && dataLines.length > 0) dispatch();
          }
          return buildResult(acc, responseHeaders, requestId);
        }

        var reader = bindReader(response, readerBox, control);
        if (reader) {
          while (!done) {
            control.check();
            var chunk;
            try {
              chunk = await reader.read();
            } catch (err) {
              throw control.mapError(err, ERR.EPROVIDER_STREAM, '读取响应流');
            }
            control.check();
            if (chunk && chunk.done) break;
            if (chunk && chunk.value !== undefined && chunk.value !== null) {
              control.touch();
              var piece = typeof chunk.value === 'string' ? chunk.value : decoder.decode(chunk.value, { stream: true });
              if (piece) feed(piece);
            }
          }
        } else {
          var text = await readAllText(response, 0, control, readerBox);
          if (text) feed(text);
        }
        return finalize();
      }

      try {
        control.check();
        var response;
        try {
          response = await fetchFn(cfg.chatUrl, {
            method: 'POST',
            headers: headers,
            body: bodyText,
            signal: control.signal
          });
        } catch (err) {
          throw control.mapError(err, ERR.EPROVIDER, '网络请求');
        }
        control.touch();
        if (!response || typeof response !== 'object') {
          throw AG.makeError(ERR.EPROVIDER, 'Provider 返回了无效的响应');
        }
        var responseHeaders = headersToObject(response.headers);
        var requestId = findRequestId(responseHeaders);
        var status = isFiniteNumber(response.status) ? response.status : 0;

        if (!responseIsOk(response)) {
          var errorText = await readAllText(response, MAX_ERROR_BODY_CHARS, control, readerBox);
          throw makeHttpError(response, errorText, responseHeaders, cfg.apiKey);
        }

        var contentType = getResponseHeader(response, 'content-type', responseHeaders);
        if (isJsonContentType(contentType)) {
          var jsonText = await readAllText(response, 0, control, readerBox);
          var parsed = parseJsonText(jsonText, ERR.EPROVIDER, 'Provider 返回了非法 JSON', cfg.apiKey);
          return handleFullCompletion(parsed, status, responseHeaders, requestId);
        }
        return await readSseResponse(response, status, responseHeaders, requestId);
      } finally {
        control.stop();
        releaseReaderBox(readerBox, control);
      }
    }

    async function listModels(options) {
      var opts = options || {};
      var fetchFn = resolveFetch(cfg);
      var headers = buildHeaders(cfg, { json: false, accept: 'application/json' });
      var control = createControl(opts, cfg.timeoutMs, cfg.apiKey);
      var readerBox = { reader: null };
      try {
        control.check();
        var response;
        try {
          response = await fetchFn(cfg.modelsUrl, { method: 'GET', headers: headers, signal: control.signal });
        } catch (err) {
          throw control.mapError(err, ERR.EPROVIDER, '网络请求');
        }
        control.touch();
        if (!response || typeof response !== 'object') {
          throw AG.makeError(ERR.EPROVIDER, 'Provider 返回了无效的响应');
        }
        var responseHeaders = headersToObject(response.headers);
        var requestId = findRequestId(responseHeaders);
        var status = isFiniteNumber(response.status) ? response.status : 0;

        if (!responseIsOk(response)) {
          var errorText = await readAllText(response, MAX_ERROR_BODY_CHARS, control, readerBox);
          throw makeHttpError(response, errorText, responseHeaders, cfg.apiKey);
        }

        var text = await readAllText(response, 0, control, readerBox);
        var parsed = parseJsonText(text, ERR.EPROVIDER, 'Provider 返回了非法 JSON', cfg.apiKey);
        if (parsed && typeof parsed === 'object' && parsed.error !== undefined && parsed.error !== null) {
          throw makeProviderError(parsed.error, status, responseHeaders, cfg.apiKey);
        }

        var list = null;
        if (Array.isArray(parsed)) list = parsed;
        else if (parsed && typeof parsed === 'object') {
          if (Array.isArray(parsed.data)) list = parsed.data;
          else if (Array.isArray(parsed.models)) list = parsed.models;
        }
        if (!list) {
          throw AG.makeError(ERR.EPROVIDER, 'Provider /models 响应格式无效', {
            status: status,
            responseHeaders: responseHeaders
          });
        }

        var models = [];
        for (var i = 0; i < list.length; i++) {
          var item = list[i];
          if (typeof item === 'string') {
            if (item) models.push({ id: item });
          } else if (item && typeof item === 'object') {
            var id = item.id !== undefined && item.id !== null
              ? String(item.id)
              : (item.name !== undefined && item.name !== null ? String(item.name) : '');
            if (!id) continue;
            var model = { id: id };
            var owned = item.owned_by !== undefined ? item.owned_by : item.ownedBy;
            if (owned !== undefined && owned !== null) model.ownedBy = String(owned);
            var context = toFiniteNumberOrNull(item.context_length !== undefined ? item.context_length : item.contextLength);
            if (context !== null) model.contextLength = context;
            models.push(model);
          }
        }

        var result = { ok: true, models: models, responseHeaders: responseHeaders };
        if (requestId) result.requestId = requestId;
        return result;
      } finally {
        control.stop();
        releaseReaderBox(readerBox, control);
      }
    }

    return {
      kind: 'openai',
      streamChat: streamChat,
      listModels: listModels
    };
  }

  AG.createOpenAIProvider = createOpenAIProvider;
  AG.normalizeUsage = normalizeUsage;
  AG.classifyFinish = classifyFinish;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
