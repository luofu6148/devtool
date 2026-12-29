(function (AG) {
  'use strict';

  /*
   * devtool-agent 公共小工具（无 DOM、无 Node 依赖）。
   * 所有模块挂在 globalThis.__DEVTOOL_AGENT__（简写 AG）；构建时按 manifest 顺序拼接/打包。
   */

  var ERR = Object.freeze({
    EINVAL: 'EINVAL',
    ENOENT: 'ENOENT',
    EEXIST: 'EEXIST',
    ENOTDIR: 'ENOTDIR',
    EISDIR: 'EISDIR',
    ENOTEMPTY: 'ENOTEMPTY',
    EROOT: 'EROOT',
    STALE_VERSION: 'STALE_VERSION',
    ELIMIT: 'ELIMIT',
    EIO: 'EIO',
    ETIMEOUT: 'ETIMEOUT',
    EABORT: 'EABORT',
    EUNKNOWN: 'EUNKNOWN',
    EINTERRUPTED: 'EINTERRUPTED',
    EPROVIDER: 'EPROVIDER',
    EPROVIDER_HTTP: 'EPROVIDER_HTTP',
    EPROVIDER_STREAM: 'EPROVIDER_STREAM',
    EPROVIDER_ABORTED: 'EPROVIDER_ABORTED',
    EPROVIDER_EMPTY: 'EPROVIDER_EMPTY',
    EPROVIDER_LENGTH: 'EPROVIDER_LENGTH',
    EPROVIDER_CONTENT_FILTER: 'EPROVIDER_CONTENT_FILTER',
    EPROVIDER_RESOURCE: 'EPROVIDER_RESOURCE',
    EAPPROVAL: 'EAPPROVAL',
    EUNSUPPORTED: 'EUNSUPPORTED',
    EINTERACTION: 'EINTERACTION'
  });

  function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  function makeError(code, message, extra) {
    var e = new Error(message || String(code || 'EIO'));
    e.name = 'AgentError';
    e.code = String(code || 'EIO');
    e.isAgentError = true;
    if (extra && typeof extra === 'object') {
      Object.keys(extra).forEach(function (k) { if (extra[k] !== undefined) e[k] = extra[k]; });
    }
    return e;
  }

  function isAgentError(err) {
    return !!(err && typeof err === 'object' && err.isAgentError === true && typeof err.code === 'string');
  }

  /*
   * 原生工具在 devtool 的 Tools.call 内运行；抛出带 isDevError 的错误，
   * devtool 才不会把它降级成 EIO。agent 侧仍能读出原始 code。
   */
  function makeDevError(code, message, extra) {
    var e = makeError(code, message, extra);
    e.name = 'DevError';
    e.isDevError = true;
    return e;
  }

  function asError(err) {
    if (isAgentError(err)) return err;
    if (err && typeof err === 'object' && typeof err.code === 'string' && err.code) {
      var extra = { cause: err };
      // devtool 的 DevError 也带 approval/policy/status 等字段；跨层归一错误时不能丢掉。
      ['reason', 'approval', 'policy', 'status', 'category', 'statusText', 'retryAfterMs',
        'aborted', 'timeout', 'requestId', 'bodySummary', 'providerError', 'tool', 'risk',
        'field', 'fieldErrors'].forEach(function (k) {
        if (err[k] !== undefined) extra[k] = err[k];
      });
      return makeError(err.code, err.message || String(err.code), extra);
    }
    var e = makeError(ERR.EIO, (err && err.message) ? err.message : String(err || '未知错误'), { cause: err });
    return e;
  }

  function nowIso() {
    return new Date().toISOString();
  }

  var uidSeq = 0;
  function uid(prefix) {
    uidSeq = (uidSeq + 1) % 0xFFFFFF;
    var rnd = '';
    try {
      if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
        var a = new Uint32Array(1);
        globalThis.crypto.getRandomValues(a);
        rnd = a[0].toString(36);
      }
    } catch (_e) { /* fall through */ }
    if (!rnd) rnd = Math.random().toString(36).slice(2, 10);
    return (prefix || 'id') + '_' + Date.now().toString(36) + uidSeq.toString(36) + '_' + rnd;
  }

  function clamp(n, lo, hi) {
    if (n < lo) return lo;
    if (n > hi) return hi;
    return n;
  }

  function encodeUtf8(text) {
    try {
      if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(text == null ? '' : text));
      if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(String(text == null ? '' : text), 'utf8'));
    } catch (_e) {}
    return null;
  }

  function byteLength(text) {
    var s = String(text == null ? '' : text);
    var u = encodeUtf8(s);
    if (u) return u.length;
    return s.length * 2;
  }

  function safeJson(text, fallback) {
    try { return JSON.parse(text); } catch (_e) { return fallback; }
  }

  function cloneJson(value) {
    if (value == null) return value;
    try {
      if (typeof structuredClone === 'function') return structuredClone(value);
      return JSON.parse(JSON.stringify(value));
    } catch (_e) {
      return value;
    }
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, Math.max(0, Number(ms) || 0)); });
  }

  function truncateText(text, maxChars) {
    var s = String(text == null ? '' : text);
    var max = Math.max(0, Number(maxChars) || 0);
    if (s.length <= max) return { text: s, truncated: false };
    return { text: s.slice(0, max), truncated: true };
  }

  function omitUndefined(obj) {
    var out = {};
    if (!obj) return out;
    Object.keys(obj).forEach(function (k) { if (obj[k] !== undefined) out[k] = obj[k]; });
    return out;
  }

  /*
   * 子代理 token 预算口径（2.4.1 起）：
   *   有效 tokens = 未命中缓存输入（uncachedInputTokens）+ 输出（outputTokens）。
   * 缓存命中不占预算；raw prompt（含缓存）+ output 只用于展示/对账。
   * 字段缺失时按现有 usage 形态健壮回退：
   *   - uncached 缺失但 prompt + cacheRead 已知：prompt - cacheRead（- cacheWrite，若给出）；
   *   - cache 也缺失：回退 raw prompt + output；
   *   - 只有 totalTokens：按 total - cacheRead 估算。
   */
  function tokenCount(value) {
    if (value === undefined || value === null || value === '') return null;
    var n = Number(value);
    if (!isFinite(n) || n < 0) return null;
    return n;
  }

  function firstTokenCount(obj, keys) {
    if (!isPlainObject(obj)) return null;
    for (var i = 0; i < keys.length; i++) {
      var v = tokenCount(obj[keys[i]]);
      if (v !== null) return v;
    }
    return null;
  }

  function usageBudgetBreakdown(usage) {
    var u = isPlainObject(usage) ? usage : {};
    var promptTokens = firstTokenCount(u, ['promptTokens', 'prompt_tokens']);
    var outputTokens = firstTokenCount(u, ['outputTokens', 'completionTokens', 'completion_tokens']);
    var totalTokens = firstTokenCount(u, ['totalTokens', 'total_tokens']);
    var cacheReadTokens = firstTokenCount(u, [
      'cacheReadTokens', 'cache_read_tokens',
      'cachedPromptTokens', 'cached_prompt_tokens',
      'prompt_cache_hit_tokens'
    ]);
    var cacheWriteTokens = firstTokenCount(u, [
      'cacheWriteTokens', 'cache_write_tokens',
      'prompt_cache_write_tokens', 'cache_creation_input_tokens',
      'cache_write_input_tokens'
    ]);
    var rawUncached = firstTokenCount(u, ['uncachedInputTokens', 'uncached_input_tokens']);
    var uncachedSource = rawUncached !== null ? 'field' : 'derived';
    if (outputTokens === null && totalTokens !== null && promptTokens !== null) {
      outputTokens = Math.max(0, totalTokens - promptTokens);
    }
    var uncachedInputTokens = rawUncached;
    if (uncachedInputTokens === null && promptTokens !== null && cacheReadTokens !== null) {
      var write = cacheWriteTokens === null ? 0 : cacheWriteTokens;
      uncachedInputTokens = Math.max(0, promptTokens - cacheReadTokens - write);
    }
    if (uncachedInputTokens === null) uncachedSource = 'missing';
    var rawTokens = (totalTokens !== null && totalTokens > 0)
      ? totalTokens
      : ((promptTokens === null ? 0 : promptTokens) + (outputTokens === null ? 0 : outputTokens));
    var effectiveTokens;
    if (uncachedInputTokens !== null) {
      var effOutput = outputTokens;
      if (effOutput === null && totalTokens !== null && promptTokens !== null) {
        effOutput = Math.max(0, totalTokens - promptTokens);
      }
      if (effOutput === null && totalTokens !== null && promptTokens === null) {
        effOutput = Math.max(0, totalTokens - uncachedInputTokens -
          (cacheReadTokens === null ? 0 : cacheReadTokens) -
          (cacheWriteTokens === null ? 0 : cacheWriteTokens));
      }
      effectiveTokens = uncachedInputTokens + (effOutput === null ? 0 : effOutput);
    } else if (promptTokens !== null) {
      effectiveTokens = promptTokens + (outputTokens === null ? 0 : outputTokens);
    } else if (totalTokens !== null) {
      effectiveTokens = Math.max(0, totalTokens - (cacheReadTokens === null ? 0 : cacheReadTokens));
    } else {
      effectiveTokens = outputTokens === null ? 0 : outputTokens;
    }
    return {
      budgetBasis: 'effective',
      effectiveTokens: effectiveTokens,
      rawTokens: rawTokens,
      promptTokens: promptTokens,
      outputTokens: outputTokens,
      uncachedInputTokens: uncachedInputTokens,
      cacheReadTokens: cacheReadTokens,
      cacheWriteTokens: cacheWriteTokens,
      uncachedSource: uncachedSource
    };
  }

  function usageRawTokens(usage) {
    return usageBudgetBreakdown(usage).rawTokens;
  }

  function usageEffectiveTokens(usage) {
    return usageBudgetBreakdown(usage).effectiveTokens;
  }

  AG.ERR = ERR;
  AG.isPlainObject = isPlainObject;
  AG.makeError = makeError;
  AG.makeDevError = makeDevError;
  AG.isAgentError = isAgentError;
  AG.asError = asError;
  AG.nowIso = nowIso;
  AG.uid = uid;
  AG.clamp = clamp;
  AG.byteLength = byteLength;
  AG.safeJson = safeJson;
  AG.cloneJson = cloneJson;
  AG.sleep = sleep;
  AG.truncateText = truncateText;
  AG.omitUndefined = omitUndefined;
  AG.usageBudgetBreakdown = usageBudgetBreakdown;
  AG.usageRawTokens = usageRawTokens;
  AG.usageEffectiveTokens = usageEffectiveTokens;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
