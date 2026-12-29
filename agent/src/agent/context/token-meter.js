(function (AG) {
  'use strict';

  /*
   * 上下文 token / usage / cache 计量（B0）。
   *
   * 纯函数模块：不读写存储、不修改入参、不依赖 Node API。
   * 估算口径对齐 DSH @deepseek-ai/dsh-token-meter:
   *   - 文本 4 字符/token；每个内容块 +4；每条消息角色框架 +4；
   *   - system 提示 trim 后按「ceil(chars/4) + 4」计价，不加块开销；
   *   - tools 按 JSON 结构「ceil(len/4) + 4」计价。
   * 预算口径对齐 compaction-basic:
   *   - messageBudget = W - reserved；pressureBudget = messageBudget - headroom；
   *   - threshold = floor(min(W * thresholdRatio, pressureBudget))；
   *   - retain = floor(messageBudget * retainRatio) 或显式 retainTokens。
   */

  var CHARS_PER_TOKEN = 4;
  var BLOCK_OVERHEAD = 4;
  var ROLE_OVERHEAD = 4;
  var IMAGE_TOKEN_ESTIMATE = 1200;
  var FNV_OFFSET = 0x811c9dc5;
  var FNV_PRIME = 16777619;
  var USAGE_SAMPLE_LIMIT_DEFAULT = 200;
  var CACHE_RESET_LIMIT_DEFAULT = 50;

  var CONTEXT_DEFAULTS = {
    thresholdRatio: 0.8,
    headroomTokens: 65536,
    retainRatio: 0.16,
    maxSummaryTokens: 65536,
    compactionRetries: 1,
    maxOverflowRetries: 1
  };

  /* ------------------------------------------------------------------ *
   * 基础工具
   * ------------------------------------------------------------------ */

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value);
  }

  function isNonNegInt(value) {
    return isFiniteNumber(value) && value >= 0 && Math.floor(value) === value;
  }

  function isPosInt(value) {
    return isNonNegInt(value) && value > 0;
  }

  function toFiniteNumberOrNull(value) {
    if (isFiniteNumber(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      var n = Number(value);
      if (isFinite(n)) return n;
    }
    return null;
  }

  function toNonNegNumberOrNull(value) {
    var n = toFiniteNumberOrNull(value);
    if (n === null || n < 0) return null;
    return n;
  }

  function toNonNegIntOrNull(value) {
    var n = toFiniteNumberOrNull(value);
    if (n === null || n < 0 || Math.floor(n) !== n) return null;
    return n;
  }

  function textValue(value) {
    if (typeof value === 'string') return value;
    if (value === null || value === undefined) return '';
    return String(value);
  }

  function idValue(value) {
    if (typeof value === 'string') return value === '' ? null : value;
    if (typeof value === 'number' && isFinite(value)) return String(value);
    return null;
  }

  function cloneJson(value) {
    if (value === null || typeof value !== 'object') return value;
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (_e) {
      if (Array.isArray(value)) return value.slice();
      var out = {};
      Object.keys(value).forEach(function (key) { out[key] = value[key]; });
      return out;
    }
  }

  function firstNumber(values) {
    for (var i = 0; i < values.length; i++) {
      if (values[i] !== null && values[i] !== undefined) return values[i];
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   * 哈希
   * ------------------------------------------------------------------ */

  function fnvStep(hash, code) {
    hash = hash ^ code;
    // 用 16 位拆分做 mod 2^32 乘法，不依赖 Math.imul。
    hash = ((hash & 0xffff) * FNV_PRIME +
      ((((hash >>> 16) * FNV_PRIME) & 0xffff) << 16)) >>> 0;
    return hash >>> 0;
  }

  function toHex32(value) {
    var hex = (value >>> 0).toString(16);
    while (hex.length < 8) hex = '0' + hex;
    return hex;
  }

  /**
   * 稳定的 32 位 FNV-1a 哈希 + 原文长度字符串；用于比较 system/tools。
   * 按 JS UTF-16 码元计算，跨浏览器/Node 一致。
   */
  function contextHash(value) {
    var s = textValue(value);
    var hash = FNV_OFFSET;
    for (var i = 0; i < s.length; i++) hash = fnvStep(hash, s.charCodeAt(i));
    return 'fnv1a32:' + toHex32(hash) + ':' + String(s.length);
  }

  /* ------------------------------------------------------------------ *
   * token 估算
   * ------------------------------------------------------------------ */

  /** 纯文本密度：ceil(len/4)，不含块/角色开销。 */
  function estimateTextTokens(text) {
    var s = textValue(text);
    if (s.length === 0) return 0;
    return Math.ceil(s.length / CHARS_PER_TOKEN);
  }

  function structuralBlockTokens(block) {
    var candidate = block;
    // 对齐 DSH：图片 offloaded 标记不计入参考结构。
    if (isPlainObject(block) && block.type === 'image' &&
        Object.prototype.hasOwnProperty.call(block, 'offloaded')) {
      candidate = {};
      Object.keys(block).forEach(function (key) {
        if (key !== 'offloaded') candidate[key] = block[key];
      });
    }
    var json;
    try {
      json = JSON.stringify(candidate);
    } catch (_e) {
      json = String(candidate);
    }
    if (typeof json !== 'string') json = '';
    return BLOCK_OVERHEAD + Math.ceil(json.length / CHARS_PER_TOKEN);
  }

  /**
   * 内容块估算。
   * 字符串视为一个 text 块：ceil(len/4) + 4。
   * 数组支持 text/reasoning 块，其余块按 JSON 结构估算。
   */
  function estimateContentTokens(blocks) {
    if (typeof blocks === 'string') {
      return estimateTextTokens(blocks) + BLOCK_OVERHEAD;
    }
    if (blocks === null || blocks === undefined) return 0;
    if (!Array.isArray(blocks)) {
      if (isPlainObject(blocks) && typeof blocks.type === 'string') {
        return estimateContentTokens([blocks]);
      }
      return structuralBlockTokens(blocks);
    }
    var tokens = 0;
    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i];
      if (block === null || block === undefined) continue;
      if (typeof block === 'string') {
        tokens += estimateTextTokens(block) + BLOCK_OVERHEAD;
        continue;
      }
      if (!isPlainObject(block)) {
        tokens += structuralBlockTokens(block);
        continue;
      }
      if (block.type === 'text' || block.type === 'reasoning') {
        var text = typeof block.text === 'string' ? block.text : textValue(block.text);
        tokens += estimateTextTokens(text) + BLOCK_OVERHEAD;
      } else if (block.type === 'image') {
        // 图片块按固定估算，不按 base64/JSON 文本计；已有 estimatedTokens 时优先使用。
        var estimated = block.estimatedTokens;
        if (isFiniteNumber(estimated) && estimated >= 0) {
          tokens += estimated;
        } else {
          tokens += IMAGE_TOKEN_ESTIMATE;
        }
      } else {
        tokens += structuralBlockTokens(block);
      }
    }
    return tokens;
  }

  /**
   * system 提示估算：textOrMessage 可为字符串或消息对象。
   * 文本块 trim 后拼接（块间补 2 字符），非文本块按 JSON；
   * 总字符为空返回 0，否则 ceil(chars/4) + 4（不加块开销）。
   */
  function estimateSystemTokens(textOrMessage) {
    if (typeof textOrMessage === 'string') {
      var trimmed = textOrMessage.trim();
      return trimmed.length === 0 ? 0 : estimateTextTokens(trimmed) + ROLE_OVERHEAD;
    }
    if (Array.isArray(textOrMessage)) {
      return estimateSystemTokens({ content: textOrMessage });
    }
    if (!isPlainObject(textOrMessage)) return 0;

    var content = textOrMessage.content;
    if (content === undefined || content === null) {
      if (typeof textOrMessage.text === 'string') content = textOrMessage.text;
      else return 0;
    }
    if (typeof content === 'string') {
      var s = content.trim();
      return s.length === 0 ? 0 : estimateTextTokens(s) + ROLE_OVERHEAD;
    }

    var blocks = Array.isArray(content) ? content : [content];
    var characters = 0;
    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i];
      if (block === null || block === undefined) continue;
      var piece;
      if (typeof block === 'string') {
        piece = block.trim();
      } else if (isPlainObject(block) && block.type === 'text') {
        piece = typeof block.text === 'string' ? block.text.trim() : textValue(block.text).trim();
      } else {
        try {
          piece = JSON.stringify(block);
        } catch (_e) {
          piece = String(block);
        }
        if (typeof piece !== 'string') piece = '';
      }
      if (piece.length === 0) continue;
      if (characters > 0) characters += 2;
      characters += piece.length;
    }
    return characters === 0 ? 0 : Math.ceil(characters / CHARS_PER_TOKEN) + ROLE_OVERHEAD;
  }

  function toolCallArgumentsText(value) {
    if (typeof value === 'string') return value;
    try {
      var json = JSON.stringify(value);
      return typeof json === 'string' ? json : '';
    } catch (_e) {
      return value === null || value === undefined ? '' : String(value);
    }
  }

  function estimateToolCallsTokens(toolCalls) {
    if (!Array.isArray(toolCalls)) return 0;
    var tokens = 0;
    for (var i = 0; i < toolCalls.length; i++) {
      var call = toolCalls[i];
      if (!isPlainObject(call)) continue;
      var fn = isPlainObject(call.function) ? call.function : null;
      var rawName = call.name;
      if (rawName === undefined && call.toolName !== undefined) rawName = call.toolName;
      if (rawName === undefined && fn) rawName = fn.name;
      var name = textValue(rawName);
      var rawArgs = call.arguments;
      if (rawArgs === undefined && call.args !== undefined) rawArgs = call.args;
      if (rawArgs === undefined && fn) rawArgs = fn.arguments;
      var argsText = toolCallArgumentsText(rawArgs);
      tokens += Math.ceil(name.length / CHARS_PER_TOKEN)
        + Math.ceil(argsText.length / CHARS_PER_TOKEN)
        + BLOCK_OVERHEAD;
    }
    return tokens;
  }

  /**
   * 估算一条模型可见消息。
   * opts.includeReasoning === true 时才计入 assistant 顶层 reasoning 字符串
   * （作为一个 reasoning 块：ceil(len/4) + 4）；默认不计。
   */
  function estimateMessageTokens(message, opts) {
    opts = opts || {};
    if (typeof message === 'string') {
      return estimateContentTokens(message) + ROLE_OVERHEAD;
    }
    if (!isPlainObject(message)) return 0;
    if (message.role === 'system') return estimateSystemTokens(message);

    var tokens = estimateContentTokens(message.content) + ROLE_OVERHEAD;
    var calls = Array.isArray(message.toolCalls)
      ? message.toolCalls
      : (Array.isArray(message.tool_calls) ? message.tool_calls : null);
    tokens += estimateToolCallsTokens(calls);

    if (opts.includeReasoning === true && message.reasoning !== undefined && message.reasoning !== null) {
      if (typeof message.reasoning === 'string') {
        if (message.reasoning.length > 0) {
          tokens += estimateTextTokens(message.reasoning) + BLOCK_OVERHEAD;
        }
      } else if (Array.isArray(message.reasoning)) {
        tokens += estimateContentTokens(message.reasoning);
      } else if (isPlainObject(message.reasoning)) {
        tokens += estimateContentTokens(message.reasoning);
      }
    }
    return tokens;
  }

  /** tools schema 估算：空/缺失为 0，否则 ceil(JSON.len/4) + 4。 */
  function estimateToolsTokens(modelTools) {
    if (!Array.isArray(modelTools) || modelTools.length === 0) return 0;
    var json;
    try {
      json = JSON.stringify(modelTools);
    } catch (_e) {
      json = String(modelTools);
    }
    if (typeof json !== 'string') return 0;
    return Math.ceil(json.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
  }

  /* ------------------------------------------------------------------ *
   * usage 归一化
   * ------------------------------------------------------------------ */

  function usageNum(obj, key) {
    if (!isPlainObject(obj)) return null;
    return toNonNegNumberOrNull(obj[key]);
  }

  function nestedUsageNum(obj, key, childKey) {
    if (!isPlainObject(obj)) return null;
    var child = obj[key];
    if (!isPlainObject(child)) return null;
    return toNonNegNumberOrNull(child[childKey]);
  }

  /**
   * 把 provider 归一化 usage（camelCase）或原始 snake_case usage 转成细节。
   * 缺失字段为 null；0 是有效值，不会被当成缺失。
   */
  function usageDetails(usage, rawUsage) {
    var u = isPlainObject(usage) ? usage : {};
    var r = isPlainObject(rawUsage) ? rawUsage : {};

    var promptTokens = firstNumber([
      usageNum(u, 'promptTokens'), usageNum(u, 'prompt_tokens'),
      usageNum(r, 'promptTokens'), usageNum(r, 'prompt_tokens')
    ]);
    var completionTokens = firstNumber([
      usageNum(u, 'completionTokens'), usageNum(u, 'completion_tokens'),
      usageNum(r, 'completionTokens'), usageNum(r, 'completion_tokens')
    ]);
    var totalTokens = firstNumber([
      usageNum(u, 'totalTokens'), usageNum(u, 'total_tokens'),
      usageNum(r, 'totalTokens'), usageNum(r, 'total_tokens')
    ]);

    var cached = firstNumber([
      usageNum(u, 'cachedPromptTokens'), usageNum(u, 'cached_prompt_tokens'),
      usageNum(u, 'cacheReadTokens'), usageNum(u, 'cache_read_tokens'),
      usageNum(r, 'cachedPromptTokens'), usageNum(r, 'cached_prompt_tokens'),
      usageNum(r, 'cacheReadTokens'), usageNum(r, 'cache_read_tokens'),
      usageNum(u, 'prompt_cache_hit_tokens'), usageNum(r, 'prompt_cache_hit_tokens'),
      nestedUsageNum(u, 'prompt_tokens_details', 'cached_tokens'),
      nestedUsageNum(r, 'prompt_tokens_details', 'cached_tokens'),
      usageNum(u, 'cached_tokens'), usageNum(r, 'cached_tokens'),
      usageNum(u, 'cache_read_input_tokens'), usageNum(r, 'cache_read_input_tokens')
    ]);
    if (cached === null) {
      var miss = firstNumber([
        usageNum(u, 'prompt_cache_miss_tokens'),
        usageNum(r, 'prompt_cache_miss_tokens')
      ]);
      if (miss !== null && promptTokens !== null) {
        cached = Math.max(0, promptTokens - miss);
      }
    }

    var cacheWriteTokens = firstNumber([
      usageNum(u, 'cacheWriteTokens'), usageNum(u, 'cache_write_tokens'),
      usageNum(u, 'prompt_cache_write_tokens'), usageNum(u, 'cache_creation_input_tokens'),
      usageNum(u, 'cache_write_input_tokens'),
      usageNum(r, 'cacheWriteTokens'), usageNum(r, 'cache_write_tokens'),
      usageNum(r, 'prompt_cache_write_tokens'), usageNum(r, 'cache_creation_input_tokens'),
      usageNum(r, 'cache_write_input_tokens'),
      nestedUsageNum(u, 'prompt_tokens_details', 'cache_write_tokens'),
      nestedUsageNum(r, 'prompt_tokens_details', 'cache_write_tokens')
    ]);

    var reasoningTokens = firstNumber([
      usageNum(u, 'reasoningTokens'), usageNum(u, 'reasoning_tokens'),
      nestedUsageNum(u, 'completion_tokens_details', 'reasoning_tokens'),
      nestedUsageNum(u, 'completionTokensDetails', 'reasoning_tokens'),
      usageNum(r, 'reasoningTokens'), usageNum(r, 'reasoning_tokens'),
      nestedUsageNum(r, 'completion_tokens_details', 'reasoning_tokens'),
      nestedUsageNum(r, 'completionTokensDetails', 'reasoning_tokens')
    ]);

    var uncachedInputTokens = null;
    if (promptTokens !== null && cached !== null) {
      var write = cacheWriteTokens === null ? 0 : cacheWriteTokens;
      uncachedInputTokens = Math.max(0, promptTokens - cached - write);
    }

    return {
      promptTokens: promptTokens,
      completionTokens: completionTokens,
      totalTokens: totalTokens,
      cachedPromptTokens: cached,
      cacheReadTokens: cached,
      cacheWriteTokens: cacheWriteTokens,
      uncachedInputTokens: uncachedInputTokens,
      outputTokens: completionTokens,
      reasoningTokens: reasoningTokens
    };
  }

  function hasMeaningfulUsage(details) {
    return details.promptTokens !== null ||
      details.completionTokens !== null ||
      details.totalTokens !== null ||
      details.cachedPromptTokens !== null ||
      details.cacheReadTokens !== null ||
      details.cacheWriteTokens !== null ||
      details.uncachedInputTokens !== null ||
      details.outputTokens !== null ||
      details.reasoningTokens !== null;
  }

  /* ------------------------------------------------------------------ *
   * 预算
   * ------------------------------------------------------------------ */

  function budgetError(message) {
    return {
      available: false,
      error: { code: 'EINVAL', message: message }
    };
  }

  /**
   * 对齐 compaction-basic 的预算解析；任何非法输入都返回 EINVAL，不抛异常。
   */
  function resolveContextBudget(options) {
    var opts = isPlainObject(options) ? options : {};
    var contextWindow = opts.contextWindow;
    if (!isPosInt(contextWindow)) return budgetError('contextWindow 必须是正整数');

    var reserved;
    if (opts.reservedOutputTokens !== undefined && opts.reservedOutputTokens !== null) {
      reserved = opts.reservedOutputTokens;
    } else if (opts.maxOutputTokens !== undefined && opts.maxOutputTokens !== null) {
      reserved = opts.maxOutputTokens;
    } else {
      reserved = 0;
    }
    if (!isNonNegInt(reserved)) return budgetError('reservedOutputTokens 必须是非负整数');

    var headroomTokens = (opts.headroomTokens !== undefined && opts.headroomTokens !== null)
      ? opts.headroomTokens
      : CONTEXT_DEFAULTS.headroomTokens;
    if (!isNonNegInt(headroomTokens)) return budgetError('headroomTokens 必须是非负整数');

    var thresholdRatio = (opts.thresholdRatio !== undefined && opts.thresholdRatio !== null)
      ? opts.thresholdRatio
      : CONTEXT_DEFAULTS.thresholdRatio;
    if (!isFiniteNumber(thresholdRatio) || thresholdRatio < 0) {
      return budgetError('thresholdRatio 必须是非负数');
    }

    var hasRetainTokens = opts.retainTokens !== undefined && opts.retainTokens !== null;
    var retainTokensOverride = null;
    var retainRatio = null;
    if (hasRetainTokens) {
      if (!isNonNegInt(opts.retainTokens)) return budgetError('retainTokens 必须是非负整数');
      retainTokensOverride = opts.retainTokens;
    } else {
      retainRatio = (opts.retainRatio !== undefined && opts.retainRatio !== null)
        ? opts.retainRatio
        : CONTEXT_DEFAULTS.retainRatio;
      if (!isFiniteNumber(retainRatio) || retainRatio < 0) {
        return budgetError('retainRatio 必须是非负数');
      }
    }

    var maxSummaryTokens = (opts.maxSummaryTokens !== undefined && opts.maxSummaryTokens !== null)
      ? opts.maxSummaryTokens
      : CONTEXT_DEFAULTS.maxSummaryTokens;
    if (!isNonNegInt(maxSummaryTokens)) return budgetError('maxSummaryTokens 必须是非负整数');

    var compactionRetries = (opts.compactionRetries !== undefined && opts.compactionRetries !== null)
      ? opts.compactionRetries
      : CONTEXT_DEFAULTS.compactionRetries;
    if (!isNonNegInt(compactionRetries)) return budgetError('compactionRetries 必须是非负整数');

    var maxOverflowRetries = (opts.maxOverflowRetries !== undefined && opts.maxOverflowRetries !== null)
      ? opts.maxOverflowRetries
      : CONTEXT_DEFAULTS.maxOverflowRetries;
    if (!isNonNegInt(maxOverflowRetries)) return budgetError('maxOverflowRetries 必须是非负整数');

    var messageBudgetTokens = contextWindow - reserved;
    if (messageBudgetTokens <= 0) {
      return budgetError('预留输出 token 后没有消息预算');
    }
    var pressureBudgetTokens = messageBudgetTokens - headroomTokens;
    if (pressureBudgetTokens <= 0) {
      return budgetError('扣除 headroom 后没有压力预算');
    }
    var thresholdTokens = Math.floor(Math.min(
      contextWindow * thresholdRatio,
      pressureBudgetTokens
    ));
    var retainTokens = hasRetainTokens
      ? retainTokensOverride
      : Math.floor(messageBudgetTokens * retainRatio);
    if (retainTokens >= thresholdTokens) {
      return budgetError('retainTokens (' + retainTokens + ') 必须小于 thresholdTokens (' + thresholdTokens + ')');
    }

    return {
      available: true,
      contextWindow: contextWindow,
      reservedOutputTokens: reserved,
      messageBudgetTokens: messageBudgetTokens,
      headroomTokens: headroomTokens,
      thresholdRatio: thresholdRatio,
      retainRatio: hasRetainTokens ? null : retainRatio,
      thresholdTokens: thresholdTokens,
      retainTokens: retainTokens,
      maxSummaryTokens: maxSummaryTokens,
      compactionRetries: compactionRetries,
      maxOverflowRetries: maxOverflowRetries
    };
  }

  /* ------------------------------------------------------------------ *
   * 上下文重放
   * ------------------------------------------------------------------ */

  function eventData(ev) {
    return isPlainObject(ev && ev.data) ? ev.data : {};
  }

  /** 类型专属字段先读事件顶层，再读 data（对齐 session-store 约定）。 */
  function eventField(ev, names) {
    if (!ev || typeof ev !== 'object') return undefined;
    var data = isPlainObject(ev.data) ? ev.data : null;
    var i;
    for (i = 0; i < names.length; i++) {
      if (ev[names[i]] !== undefined) return ev[names[i]];
    }
    if (data) {
      for (i = 0; i < names.length; i++) {
        if (data[names[i]] !== undefined) return data[names[i]];
      }
    }
    return undefined;
  }

  function orderedEvents(events) {
    if (!Array.isArray(events)) return [];
    var items = [];
    for (var i = 0; i < events.length; i++) {
      if (events[i] && typeof events[i] === 'object') items.push({ ev: events[i], i: i });
    }
    var allSeq = items.length > 0;
    for (var j = 0; j < items.length; j++) {
      if (!isFiniteNumber(items[j].ev.seq)) { allSeq = false; break; }
    }
    if (allSeq) {
      items.sort(function (a, b) {
        return (a.ev.seq - b.ev.seq) || (a.i - b.i);
      });
    }
    var out = [];
    for (var k = 0; k < items.length; k++) out.push(items[k].ev);
    return out;
  }

  function numberField(ev, names) {
    for (var i = 0; i < names.length; i++) {
      var v = eventField(ev, [names[i]]);
      var n = toNonNegNumberOrNull(v);
      if (n !== null) return n;
    }
    return null;
  }

  function requestSystemTokensFromEvent(ev) {
    if (!ev) return 0;
    var direct = numberField(ev, ['estimatedSystemTokens', 'systemTokens', 'systemPromptTokens']);
    if (direct !== null) return direct;
    var breakdown = eventField(ev, ['breakdown']);
    if (isPlainObject(breakdown)) {
      var fromBreakdown = toNonNegNumberOrNull(breakdown.systemTokens);
      if (fromBreakdown !== null) return fromBreakdown;
    }
    var systemPrompt = eventField(ev, ['systemPrompt', 'systemText']);
    if (typeof systemPrompt === 'string') return estimateSystemTokens(systemPrompt);
    return 0;
  }

  function requestToolsTokensFromEvent(ev) {
    if (!ev) return 0;
    var direct = numberField(ev, ['estimatedToolsTokens', 'toolsTokens', 'toolTokens']);
    if (direct !== null) return direct;
    var breakdown = eventField(ev, ['breakdown']);
    if (isPlainObject(breakdown)) {
      var fromBreakdown = toNonNegNumberOrNull(breakdown.toolsTokens);
      if (fromBreakdown !== null) return fromBreakdown;
    }
    var modelTools = eventField(ev, ['modelTools']);
    if (Array.isArray(modelTools)) return estimateToolsTokens(modelTools);
    var tools = eventField(ev, ['tools']);
    if (Array.isArray(tools)) return estimateToolsTokens(tools);
    return 0;
  }

  function requestEstimatedPromptFromEvent(ev) {
    if (!ev) return null;
    var direct = numberField(ev, ['estimatedPromptTokens', 'estimatedInputTokens']);
    if (direct !== null) return direct;
    var messageTokens = numberField(ev, ['messageTokens', 'estimatedMessageTokens']);
    if (messageTokens === null) return null;
    return requestSystemTokensFromEvent(ev) + requestToolsTokensFromEvent(ev) + messageTokens;
  }

  function mergeUsageObjects(base, extra) {
    var out = {};
    if (isPlainObject(base)) {
      Object.keys(base).forEach(function (key) { out[key] = base[key]; });
    }
    if (isPlainObject(extra)) {
      Object.keys(extra).forEach(function (key) {
        var a = out[key];
        var b = extra[key];
        if (isPlainObject(a) && isPlainObject(b)) {
          var nested = {};
          Object.keys(a).forEach(function (k) { nested[k] = a[k]; });
          Object.keys(b).forEach(function (k) { nested[k] = b[k]; });
          out[key] = nested;
        } else {
          out[key] = b;
        }
      });
    }
    return out;
  }

  /** 取事件上的 usage 样本；usageBreakdown 优先，usage/rawUsage 作为回填。 */
  function usageSampleFromEvent(ev) {
    var usageValue = eventField(ev, ['usage']);
    var breakdownValue = eventField(ev, ['usageBreakdown']);
    if (!isPlainObject(usageValue) && !isPlainObject(breakdownValue)) return null;
    var primary = isPlainObject(breakdownValue) ? breakdownValue : usageValue;
    var rawValue = eventField(ev, ['rawUsage']);
    var raw = null;
    if (isPlainObject(usageValue) || isPlainObject(rawValue)) {
      raw = {};
      if (isPlainObject(usageValue)) raw = mergeUsageObjects(raw, usageValue);
      if (isPlainObject(rawValue)) raw = mergeUsageObjects(raw, rawValue);
    }
    var details = usageDetails(primary, raw);
    return hasMeaningfulUsage(details) ? details : null;
  }

  function usageCacheHitRate(details) {
    if (!isPlainObject(details)) return null;
    var prompt = details.promptTokens;
    var cached = details.cacheReadTokens;
    if (!isFiniteNumber(prompt) || !isFiniteNumber(cached) || prompt <= 0) return null;
    return cached / prompt;
  }

  function createAggregate() {
    return {
      requestCount: 0,
      regularRequestCount: 0,
      usageCount: 0,
      regularUsageCount: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cachedPromptTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      promptKnown: 0,
      completionKnown: 0,
      totalKnown: 0,
      cachedKnown: 0,
      cacheReadKnown: 0,
      cacheWriteKnown: 0,
      uncachedKnown: 0,
      outputKnown: 0,
      reasoningKnown: 0,
      allPromptKnown: true,
      allCacheReadKnown: true,
      coreMissing: false
    };
  }

  function accumulateField(agg, sumName, knownName, value) {
    if (value === null || value === undefined || !isFiniteNumber(value)) {
      return false;
    }
    agg[sumName] += value;
    agg[knownName] += 1;
    return true;
  }

  function addUsageSampleToAggregate(agg, details, isRegular) {
    agg.usageCount += 1;
    if (isRegular) agg.regularUsageCount += 1;
    accumulateField(agg, 'promptTokens', 'promptKnown', details.promptTokens);
    accumulateField(agg, 'completionTokens', 'completionKnown', details.completionTokens);
    accumulateField(agg, 'totalTokens', 'totalKnown', details.totalTokens);
    accumulateField(agg, 'cachedPromptTokens', 'cachedKnown', details.cachedPromptTokens);
    accumulateField(agg, 'cacheReadTokens', 'cacheReadKnown', details.cacheReadTokens);
    accumulateField(agg, 'cacheWriteTokens', 'cacheWriteKnown', details.cacheWriteTokens);
    accumulateField(agg, 'uncachedInputTokens', 'uncachedKnown', details.uncachedInputTokens);
    accumulateField(agg, 'outputTokens', 'outputKnown', details.outputTokens);
    accumulateField(agg, 'reasoningTokens', 'reasoningKnown', details.reasoningTokens);
    if (details.promptTokens === null) {
      agg.allPromptKnown = false;
      agg.coreMissing = true;
    }
    if (details.completionTokens === null) agg.coreMissing = true;
    if (details.cacheReadTokens === null) agg.allCacheReadKnown = false;
  }

  function aggregateOutput(agg) {
    var promptTokens = agg.promptKnown > 0 ? agg.promptTokens : null;
    var completionTokens = agg.completionKnown > 0 ? agg.completionTokens : null;
    var totalTokens = agg.totalKnown > 0 ? agg.totalTokens : null;
    var cachedPromptTokens = agg.cachedKnown > 0 ? agg.cachedPromptTokens : null;
    var cacheReadTokens = agg.cacheReadKnown > 0 ? agg.cacheReadTokens : null;
    var cacheWriteTokens = agg.cacheWriteKnown > 0 ? agg.cacheWriteTokens : null;
    var uncachedInputTokens = agg.uncachedKnown > 0 ? agg.uncachedInputTokens : null;
    var outputTokens = agg.outputKnown > 0 ? agg.outputTokens : null;
    var reasoningTokens = agg.reasoningKnown > 0 ? agg.reasoningTokens : null;

    var cacheHitRate = null;
    if (agg.usageCount > 0 && agg.allPromptKnown && agg.allCacheReadKnown &&
        promptTokens !== null && promptTokens > 0) {
      cacheHitRate = cacheReadTokens / promptTokens;
    }

    /*
     * complete 只看 regular context.request 是否被 usage 报告覆盖；
     * 压缩尝试单独计入 requestCount，但不能代替缺失的常规 usage。
     * 没有常规请求时，有任意 usage 样本即视为覆盖。
     */
    var complete;
    if (agg.regularRequestCount > 0) {
      complete = agg.regularUsageCount >= agg.regularRequestCount;
    } else {
      complete = agg.usageCount > 0;
    }

    var incomplete = !complete ||
      agg.usageCount < agg.requestCount ||
      agg.coreMissing ||
      !agg.allCacheReadKnown;

    return {
      requestCount: agg.requestCount,
      usageCount: agg.usageCount,
      complete: complete,
      promptTokens: promptTokens,
      cachedPromptTokens: cachedPromptTokens,
      cacheReadTokens: cacheReadTokens,
      cacheWriteTokens: cacheWriteTokens,
      uncachedInputTokens: uncachedInputTokens,
      outputTokens: outputTokens,
      reasoningTokens: reasoningTokens,
      totalTokens: totalTokens,
      cacheHitRate: cacheHitRate,
      cacheReadAvailable: agg.cacheReadKnown > 0,
      cacheWriteAvailable: agg.cacheWriteKnown > 0,
      incomplete: incomplete
    };
  }

  function buildRequestSample(ev, info) {
    var requestId = idValue(eventField(ev, ['requestId']));
    var at = typeof ev.at === 'string' ? ev.at : null;
    if (at === null) {
      var dataAt = eventField(ev, ['at']);
      if (typeof dataAt === 'string') at = dataAt;
    }
    var purpose = eventField(ev, ['purpose']);
    var provider = eventField(ev, ['provider']);
    var model = eventField(ev, ['model']);
    return {
      requestId: requestId,
      at: at,
      seq: isFiniteNumber(ev.seq) ? ev.seq : null,
      runId: idValue(eventField(ev, ['runId'])),
      agentId: info.agentId,
      depth: info.depth,
      purpose: typeof purpose === 'string' ? purpose : null,
      provider: typeof provider === 'string' ? provider : null,
      model: typeof model === 'string' ? model : null,
      contextWindow: numberField(ev, ['contextWindow']),
      systemTokens: requestSystemTokensFromEvent(ev),
      toolsTokens: requestToolsTokensFromEvent(ev),
      messageTokens: numberField(ev, ['messageTokens', 'estimatedMessageTokens']),
      estimatedPromptTokens: requestEstimatedPromptFromEvent(ev),
      usage: null,
      usageCount: 0,
      cacheHitRate: null
    };
  }

  function recordRequestSample(state, ev, info) {
    state.requestTotal += 1;
    var sample = buildRequestSample(ev, info);
    state.requestSamples.push(sample);
    if (sample.requestId !== null) {
      state.requestSampleMap[sample.requestId] = sample;
    }
    while (state.requestSamples.length > state.usageSampleLimit) {
      var removed = state.requestSamples.shift();
      if (removed.requestId !== null &&
          state.requestSampleMap[removed.requestId] === removed) {
        delete state.requestSampleMap[removed.requestId];
      }
    }
  }

  function buildResetSample(info, resetTrigger, index) {
    var reason = info.reason;
    var at = info.at;
    var seq = info.seq;
    var compactionId = idValue(info.compactionId);
    return {
      at: typeof at === 'string' ? at : null,
      seq: isFiniteNumber(seq) ? seq : null,
      reason: typeof reason === 'string' ? reason : null,
      trigger: typeof resetTrigger === 'string' ? resetTrigger : null,
      from: info.from === undefined ? null : cloneJson(info.from),
      to: info.to === undefined ? null : cloneJson(info.to),
      compactionId: compactionId,
      index: index
    };
  }

  function createReplayState(usageSampleLimit) {
    return {
      sessionAgg: createAggregate(),
      agentMap: Object.create(null),
      agentList: [],
      runs: Object.create(null),
      requests: Object.create(null),
      compactions: Object.create(null),
      attemptSeen: Object.create(null),
      noIdStartByRun: Object.create(null),
      noIdUsageByRun: Object.create(null),
      summaryCount: 0,
      pruneCount: 0,
      totalSavedTokens: 0,
      savesByCompaction: Object.create(null),
      endsCounted: Object.create(null),
      sawSummaryOrPrune: false,
      summaryMeta: Object.create(null),
      lastCompaction: null,
      lastReset: null,
      resetCount: 0,
      resets: [],
      latestRegular: null,
      assistantRecords: [],
      requestSamples: [],
      requestSampleMap: Object.create(null),
      requestTotal: 0,
      usageSampleLimit: isNonNegInt(usageSampleLimit)
        ? usageSampleLimit
        : USAGE_SAMPLE_LIMIT_DEFAULT
    };
  }

  function getAgentEntry(state, agentId, depth) {
    var id = typeof agentId === 'string' && agentId ? agentId : 'root';
    var entry = state.agentMap[id];
    if (!entry) {
      entry = {
        agentId: id,
        depth: isNonNegInt(depth) ? depth : (id === 'root' ? 0 : null),
        aggregate: createAggregate()
      };
      state.agentMap[id] = entry;
      state.agentList.push(entry);
    } else if ((entry.depth === null || entry.depth === undefined) && isNonNegInt(depth)) {
      entry.depth = depth;
    }
    return entry;
  }

  function resolveAgentInfo(state, ev) {
    var runId = idValue(eventField(ev, ['runId']));
    var requestId = idValue(eventField(ev, ['requestId']));
    var compactionId = idValue(eventField(ev, ['compactionId']));
    var mapped = null;
    if (runId !== null && state.runs[runId]) mapped = state.runs[runId];
    if (!mapped && requestId !== null && state.requests[requestId]) mapped = state.requests[requestId];
    if (!mapped && compactionId !== null && state.compactions[compactionId]) mapped = state.compactions[compactionId];

    var agentId = eventField(ev, ['agentId']);
    if (typeof agentId !== 'string' || agentId === '') {
      agentId = mapped && typeof mapped.agentId === 'string' && mapped.agentId ? mapped.agentId : 'root';
    }
    var depthValue = null;
    var depthField = eventField(ev, ['depth']);
    if (isNonNegInt(depthField)) depthValue = depthField;
    if (depthValue === null && mapped && isNonNegInt(mapped.depth)) depthValue = mapped.depth;
    if (depthValue === null) depthValue = agentId === 'root' ? 0 : null;
    return { agentId: agentId, depth: depthValue };
  }

  function addRequest(state, info, isRegular) {
    state.sessionAgg.requestCount += 1;
    if (isRegular) state.sessionAgg.regularRequestCount += 1;
    var entry = getAgentEntry(state, info.agentId, info.depth);
    entry.aggregate.requestCount += 1;
    if (isRegular) entry.aggregate.regularRequestCount += 1;
  }

  function addUsageSample(state, details, info, isRegular) {
    addUsageSampleToAggregate(state.sessionAgg, details, isRegular);
    var entry = getAgentEntry(state, info.agentId, info.depth);
    addUsageSampleToAggregate(entry.aggregate, details, isRegular);
  }

  function extractSavedTokens(ev) {
    var direct = numberField(ev, ['savedTokens', 'tokensSaved', 'saved']);
    if (direct !== null) return direct;
    var before = numberField(ev, ['shadowedTokenCount']);
    var after = numberField(ev, ['prunedTokenCount']);
    if (after === null) after = numberField(ev, ['summaryTokens']);
    if (before !== null && after !== null) return Math.max(0, before - after);
    return null;
  }

  function recordSavedTokens(state, ev, kind, savedTokens) {
    if (savedTokens === null) return;
    var compactionId = idValue(eventField(ev, ['compactionId']));
    if (kind === 'end') {
      if (compactionId !== null) {
        if (state.savesByCompaction[compactionId] || state.endsCounted[compactionId]) return;
        state.endsCounted[compactionId] = true;
        state.totalSavedTokens += savedTokens;
        return;
      }
      if (state.sawSummaryOrPrune) return;
      state.totalSavedTokens += savedTokens;
      return;
    }
    state.sawSummaryOrPrune = true;
    if (compactionId !== null) state.savesByCompaction[compactionId] = true;
    state.totalSavedTokens += savedTokens;
  }

  function buildCompactionLast(state, ev, savedTokens) {
    var compactionId = idValue(eventField(ev, ['compactionId']));
    var summaryText = eventField(ev, ['summary']);
    var summaryChars = numberField(ev, ['summaryChars']);
    if (summaryChars === null && typeof summaryText === 'string') summaryChars = summaryText.length;
    var summaryTokens = numberField(ev, ['summaryTokens']);
    var meta = compactionId !== null && state.summaryMeta[compactionId]
      ? state.summaryMeta[compactionId]
      : null;
    var inheritedSaved = null;
    if (ev.type === 'compaction.end' && meta) {
      if (summaryChars === null) summaryChars = meta.summaryChars;
      if (summaryTokens === null) summaryTokens = meta.summaryTokens;
      if (savedTokens === null) inheritedSaved = meta.savedTokens;
    }
    if (savedTokens === null && inheritedSaved !== null) savedTokens = inheritedSaved;

    var at = typeof ev.at === 'string' ? ev.at : null;
    if (at === null) {
      var dataAt = eventField(ev, ['at']);
      if (typeof dataAt === 'string') at = dataAt;
    }
    var seq = isFiniteNumber(ev.seq) ? ev.seq : null;
    var trigger = eventField(ev, ['trigger']);

    var out = {
      type: ev.type,
      compactionId: compactionId,
      trigger: typeof trigger === 'string' ? trigger : null,
      savedTokens: savedTokens,
      summaryChars: summaryChars,
      summaryTokens: summaryTokens,
      at: at,
      seq: seq
    };
    var extraNames = [
      'provider', 'model', 'requestId', 'agentId', 'depth', 'ok', 'changed',
      'pruned', 'compacted', 'summaryAttempted', 'reason', 'shadowedTokenCount',
      'thresholdTokens', 'retainTokens', 'pressureTokens', 'contextWindow',
      'error'
    ];
    for (var i = 0; i < extraNames.length; i++) {
      var name = extraNames[i];
      if (out[name] !== undefined) continue;
      var value = eventField(ev, [name]);
      if (value !== undefined && value !== null) out[name] = cloneJson(value);
    }

    if (ev.type === 'compaction.summary' && compactionId !== null) {
      state.summaryMeta[compactionId] = {
        summaryChars: summaryChars,
        summaryTokens: summaryTokens,
        savedTokens: savedTokens
      };
    }
    return out;
  }

  function resetInfoFromEvent(ev) {
    var out = {};
    var data = eventData(ev);
    Object.keys(data).forEach(function (key) { out[key] = cloneJson(data[key]); });
    Object.keys(ev).forEach(function (key) {
      if (key === 'data' || key === 'type') return;
      if (out[key] === undefined) out[key] = cloneJson(ev[key]);
    });
    if (typeof ev.at === 'string') out.at = ev.at;
    else if (out.at === undefined) out.at = null;
    if (isFiniteNumber(ev.seq)) out.seq = ev.seq;
    else if (out.seq === undefined) out.seq = null;
    out.type = 'cache.reset';
    return out;
  }

  function compactionAttemptKey(state, ev, type) {
    var compactionId = idValue(eventField(ev, ['compactionId']));
    if (compactionId !== null) {
      if (state.attemptSeen[compactionId]) return false;
      state.attemptSeen[compactionId] = true;
      return true;
    }
    var runId = idValue(eventField(ev, ['runId']));
    var key = runId !== null ? 'run:' + runId : '__global__';
    if (type === 'compaction.start') {
      if (state.noIdStartByRun[key]) return false;
      state.noIdStartByRun[key] = true;
      return true;
    }
    if (state.noIdStartByRun[key]) {
      state.noIdStartByRun[key] = false;
      if (type === 'compaction.summary') state.noIdUsageByRun[key] = 'summary';
      else if (type === 'compaction.end') state.noIdUsageByRun[key] = 'end';
      return false;
    }
    if (type === 'compaction.end' && state.noIdUsageByRun[key] === 'summary') {
      return false;
    }
    if (state.noIdUsageByRun[key] === 'summary' && type === 'compaction.summary') {
      return false;
    }
    if (type === 'compaction.summary') state.noIdUsageByRun[key] = 'summary';
    else if (type === 'compaction.end') state.noIdUsageByRun[key] = 'end';
    return true;
  }

  /**
   * 确定性重放事件，得到当前上下文预算、占用、usage/cache/compaction 统计。
   * 不读写存储、不修改 events/options，返回值全部为新建的可 JSON 序列化对象。
   */
  function projectContext(events, options) {
    var opts = isPlainObject(options) ? options : {};
    var ordered = orderedEvents(events);
    var usageSampleLimit = isNonNegInt(opts.usageSampleLimit)
      ? opts.usageSampleLimit
      : USAGE_SAMPLE_LIMIT_DEFAULT;
    var cacheResetLimit = isNonNegInt(opts.cacheResetLimit)
      ? opts.cacheResetLimit
      : CACHE_RESET_LIMIT_DEFAULT;
    var state = createReplayState(usageSampleLimit);
    var i;

    for (i = 0; i < ordered.length; i++) {
      var ev = ordered[i];
      var type = ev.type;

      if (type === 'run.started') {
        var runId = idValue(eventField(ev, ['runId']));
        if (runId !== null) {
          var runAgent = eventField(ev, ['agentId']);
          var runDepth = eventField(ev, ['depth']);
          state.runs[runId] = {
            agentId: typeof runAgent === 'string' && runAgent ? runAgent : 'root',
            depth: isNonNegInt(runDepth) ? runDepth : null
          };
        }
        continue;
      }

      if (type === 'context.request') {
        var requestInfo = resolveAgentInfo(state, ev);
        var requestId = idValue(eventField(ev, ['requestId']));
        var purpose = eventField(ev, ['purpose']);
        var isRegularRequest = purpose !== 'compaction';
        addRequest(state, requestInfo, isRegularRequest);
        recordRequestSample(state, ev, requestInfo);
        if (requestId !== null) state.requests[requestId] = requestInfo;
        if (isRegularRequest) {
          state.latestRegular = {
            index: i,
            ev: ev,
            requestId: requestId,
            info: requestInfo
          };
        }
        continue;
      }

      if (type === 'assistant.message') {
        var assistantDetails = usageSampleFromEvent(ev);
        if (assistantDetails !== null) {
          var assistantInfo = resolveAgentInfo(state, ev);
          addUsageSample(state, assistantDetails, assistantInfo, true);
          var assistantRequestId = idValue(eventField(ev, ['requestId']));
          state.assistantRecords.push({
            index: i,
            requestId: assistantRequestId,
            details: assistantDetails
          });
          if (assistantRequestId !== null) {
            var requestSample = state.requestSampleMap[assistantRequestId];
            if (requestSample) {
              requestSample.usageCount += 1;
              requestSample.usage = cloneJson(assistantDetails);
              requestSample.cacheHitRate = usageCacheHitRate(assistantDetails);
            }
          }
        }
        continue;
      }

      if (type === 'compaction.start') {
        var startInfo = resolveAgentInfo(state, ev);
        var startCompactionId = idValue(eventField(ev, ['compactionId']));
        if (startCompactionId !== null) state.compactions[startCompactionId] = startInfo;
        if (compactionAttemptKey(state, ev, 'compaction.start')) {
          addRequest(state, startInfo, false);
        }
        continue;
      }

      if (type === 'compaction.summary' || type === 'compaction.end') {
        var compInfo = resolveAgentInfo(state, ev);
        var compactionId = idValue(eventField(ev, ['compactionId']));
        if (compactionId !== null && !state.compactions[compactionId]) {
          state.compactions[compactionId] = compInfo;
        }
        if (type === 'compaction.summary') state.summaryCount += 1;

        var compDetails = usageSampleFromEvent(ev);
        if (compDetails !== null) {
          if (compactionAttemptKey(state, ev, type)) {
            addRequest(state, compInfo, false);
          }
          addUsageSample(state, compDetails, compInfo, false);
        }

        var savedTokens = extractSavedTokens(ev);
        recordSavedTokens(state, ev, type === 'compaction.end' ? 'end' : 'summary', savedTokens);
        if (type === 'compaction.summary' || eventField(ev, ['ok']) !== false) {
          state.lastCompaction = buildCompactionLast(state, ev, savedTokens);
        }
        continue;
      }

      if (type === 'compaction.prune') {
        state.pruneCount += 1;
        var pruneSaved = extractSavedTokens(ev);
        recordSavedTokens(state, ev, 'prune', pruneSaved);
        continue;
      }

      if (type === 'cache.reset') {
        state.resetCount += 1;
        var resetInfo = resetInfoFromEvent(ev);
        var resetTrigger = eventField(ev, ['trigger']);
        state.resets.push(buildResetSample(resetInfo, resetTrigger, i));
        state.lastReset = resetInfo;
        continue;
      }
    }

    var projection = null;
    if (typeof AG.projectEvents === 'function') {
      try {
        projection = AG.projectEvents(events);
      } catch (_e) {
        projection = null;
      }
    }
    var messages = projection && Array.isArray(projection.messages) ? projection.messages : [];
    var includeReasoning = opts.includeReasoning === true;
    var messageTokens = 0;
    for (i = 0; i < messages.length; i++) {
      messageTokens += estimateMessageTokens(messages[i], { includeReasoning: includeReasoning });
    }

    var latest = state.latestRegular;
    var systemTokens = latest ? requestSystemTokensFromEvent(latest.ev) : 0;
    if (opts.systemPrompt !== undefined && opts.systemPrompt !== null) {
      systemTokens = estimateSystemTokens(opts.systemPrompt);
    }
    var toolsTokens = latest ? requestToolsTokensFromEvent(latest.ev) : 0;
    if (opts.modelTools !== undefined && opts.modelTools !== null) {
      toolsTokens = estimateToolsTokens(opts.modelTools);
    }
    var estimatedTokens = systemTokens + toolsTokens + messageTokens;

    var lastRequest = null;
    var providerAnchor = null;
    if (latest) {
      var matched = null;
      if (latest.requestId !== null) {
        for (i = 0; i < state.assistantRecords.length; i++) {
          var record = state.assistantRecords[i];
          if (record.index > latest.index && record.requestId === latest.requestId) {
            matched = record;
            break;
          }
        }
      }
      var requestEstimated = requestEstimatedPromptFromEvent(latest.ev);
      var requestModel = eventField(latest.ev, ['model']);
      var requestProvider = eventField(latest.ev, ['provider']);
      var requestPurpose = eventField(latest.ev, ['purpose']);
      var requestAt = typeof latest.ev.at === 'string' ? latest.ev.at : null;
      if (requestAt === null) {
        var dataAt = eventField(latest.ev, ['at']);
        if (typeof dataAt === 'string') requestAt = dataAt;
      }
      lastRequest = {
        requestId: latest.requestId,
        at: requestAt,
        seq: isFiniteNumber(latest.ev.seq) ? latest.ev.seq : null,
        runId: idValue(eventField(latest.ev, ['runId'])),
        agentId: latest.info.agentId,
        depth: latest.info.depth,
        purpose: typeof requestPurpose === 'string' ? requestPurpose : null,
        provider: typeof requestProvider === 'string' ? requestProvider : null,
        model: typeof requestModel === 'string' ? requestModel : null,
        systemTokens: requestSystemTokensFromEvent(latest.ev),
        toolsTokens: requestToolsTokensFromEvent(latest.ev),
        estimatedPromptTokens: requestEstimated,
        usage: matched ? cloneJson(matched.details) : null
      };

      if (matched) {
        var invalidated = false;
        for (i = 0; i < state.resets.length; i++) {
          if (state.resets[i].index > latest.index && state.resets[i].trigger === 'request') {
            invalidated = true;
            break;
          }
        }
        var providerPrompt = matched.details.promptTokens;
        if (!invalidated && providerPrompt !== null &&
            requestEstimated !== null && providerPrompt >= requestEstimated) {
          providerAnchor = {
            promptTokens: providerPrompt,
            requestEstimated: requestEstimated
          };
        }
      }
    }

    var pressureSource;
    var pressureTokens;
    var projectedTokens;
    if (providerAnchor !== null) {
      pressureSource = 'provider';
      pressureTokens = providerAnchor.promptTokens;
      projectedTokens = Math.max(
        0,
        pressureTokens + (estimatedTokens - providerAnchor.requestEstimated)
      );
    } else {
      pressureTokens = estimatedTokens;
      projectedTokens = estimatedTokens;
      var hasTokenData = estimatedTokens > 0 || state.sessionAgg.usageCount > 0;
      if (!hasTokenData && latest) {
        hasTokenData = requestEstimatedPromptFromEvent(latest.ev) !== null ||
          requestSystemTokensFromEvent(latest.ev) > 0 ||
          requestToolsTokensFromEvent(latest.ev) > 0;
      }
      pressureSource = hasTokenData ? 'estimated' : 'none';
    }

    var budget = resolveContextBudget({
      contextWindow: opts.contextWindow,
      reservedOutputTokens: opts.reservedOutputTokens,
      maxOutputTokens: opts.maxOutputTokens,
      thresholdRatio: opts.thresholdRatio,
      headroomTokens: opts.headroomTokens,
      retainRatio: opts.retainRatio,
      retainTokens: opts.retainTokens,
      maxSummaryTokens: opts.maxSummaryTokens,
      compactionRetries: opts.compactionRetries,
      maxOverflowRetries: opts.maxOverflowRetries
    });

    var validWindow = isPosInt(opts.contextWindow) ? opts.contextWindow : null;
    var displayReservedRaw;
    if (opts.reservedOutputTokens !== undefined && opts.reservedOutputTokens !== null) {
      displayReservedRaw = opts.reservedOutputTokens;
    } else if (opts.maxOutputTokens !== undefined && opts.maxOutputTokens !== null) {
      displayReservedRaw = opts.maxOutputTokens;
    } else {
      displayReservedRaw = 0;
    }
    var displayReserved = isNonNegInt(displayReservedRaw) ? displayReservedRaw : null;
    var displayHeadroomRaw = (opts.headroomTokens !== undefined && opts.headroomTokens !== null)
      ? opts.headroomTokens
      : CONTEXT_DEFAULTS.headroomTokens;
    var displayHeadroom = isNonNegInt(displayHeadroomRaw) ? displayHeadroomRaw : null;
    var displayThresholdRaw = (opts.thresholdRatio !== undefined && opts.thresholdRatio !== null)
      ? opts.thresholdRatio
      : CONTEXT_DEFAULTS.thresholdRatio;
    var displayThresholdRatio = isFiniteNumber(displayThresholdRaw) && displayThresholdRaw >= 0
      ? displayThresholdRaw
      : null;
    var displayRetainRatio = null;
    if (!(opts.retainTokens !== undefined && opts.retainTokens !== null)) {
      var displayRetainRaw = (opts.retainRatio !== undefined && opts.retainRatio !== null)
        ? opts.retainRatio
        : CONTEXT_DEFAULTS.retainRatio;
      displayRetainRatio = isFiniteNumber(displayRetainRaw) && displayRetainRaw >= 0
        ? displayRetainRaw
        : null;
    }

    var budgetAvailable = budget.available === true;
    var context = {
      available: budgetAvailable,
      contextWindow: validWindow,
      reservedOutputTokens: budgetAvailable ? budget.reservedOutputTokens : displayReserved,
      headroomTokens: budgetAvailable ? budget.headroomTokens : displayHeadroom,
      thresholdRatio: budgetAvailable ? budget.thresholdRatio : displayThresholdRatio,
      retainRatio: budgetAvailable ? budget.retainRatio : displayRetainRatio,
      thresholdTokens: budgetAvailable ? budget.thresholdTokens : null,
      retainTokens: budgetAvailable ? budget.retainTokens : null,
      budgetAvailable: budgetAvailable,
      pressureTokens: pressureTokens,
      projectedTokens: projectedTokens,
      estimatedTokens: estimatedTokens,
      pressureSource: pressureSource,
      pressureRatio: validWindow !== null ? projectedTokens / validWindow : null,
      breakdown: {
        systemTokens: systemTokens,
        toolsTokens: toolsTokens,
        messageTokens: messageTokens
      }
    };
    if (!budgetAvailable && budget.error) {
      context.error = { code: budget.error.code, message: budget.error.message };
    }

    var sessionUsage = aggregateOutput(state.sessionAgg);
    var agents = [];
    for (i = 0; i < state.agentList.length; i++) {
      var entry = state.agentList[i];
      var usage = aggregateOutput(entry.aggregate);
      agents.push({
        agentId: entry.agentId,
        depth: entry.depth,
        requestCount: usage.requestCount,
        usageCount: usage.usageCount,
        complete: usage.complete,
        promptTokens: usage.promptTokens,
        cachedPromptTokens: usage.cachedPromptTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        uncachedInputTokens: usage.uncachedInputTokens,
        outputTokens: usage.outputTokens,
        reasoningTokens: usage.reasoningTokens,
        totalTokens: usage.totalTokens,
        cacheHitRate: usage.cacheHitRate,
        cacheReadAvailable: usage.cacheReadAvailable,
        cacheWriteAvailable: usage.cacheWriteAvailable,
        incomplete: usage.incomplete
      });
    }

    var requestsTotal = state.requestTotal;
    var requestsOmitted = Math.max(0, requestsTotal - state.requestSamples.length);
    var resetsTotal = state.resets.length;
    var resetStart = Math.max(0, resetsTotal - cacheResetLimit);
    var resetWindow = state.resets.slice(resetStart);
    var resetsOmitted = resetsTotal - resetWindow.length;

    var cache = {
      hitRate: sessionUsage.cacheHitRate,
      cacheReadTokens: sessionUsage.cacheReadTokens,
      uncachedInputTokens: sessionUsage.uncachedInputTokens,
      cacheWriteTokens: sessionUsage.cacheWriteTokens,
      available: sessionUsage.cacheReadAvailable === true || sessionUsage.cacheWriteAvailable === true,
      complete: state.sessionAgg.usageCount > 0 && state.sessionAgg.allCacheReadKnown,
      resetCount: state.resetCount,
      lastReset: state.lastReset ? cloneJson(state.lastReset) : null,
      resets: resetWindow.map(function (entry) { return cloneJson(entry); }),
      resetsTotal: resetsTotal,
      resetsTruncated: resetsOmitted > 0,
      resetsOmitted: resetsOmitted
    };

    var compaction = {
      summaryCount: state.summaryCount,
      pruneCount: state.pruneCount,
      totalSavedTokens: state.totalSavedTokens,
      last: state.lastCompaction ? cloneJson(state.lastCompaction) : null
    };

    var maxSeq = null;
    for (i = 0; i < ordered.length; i++) {
      if (isFiniteNumber(ordered[i].seq)) {
        if (maxSeq === null || ordered[i].seq > maxSeq) maxSeq = ordered[i].seq;
      }
    }
    var logRevision = maxSeq !== null ? maxSeq : ordered.length;

    return {
      logRevision: logRevision,
      context: context,
      usage: {
        session: sessionUsage,
        agents: agents,
        requests: state.requestSamples.map(function (sample) { return cloneJson(sample); }),
        requestsTotal: requestsTotal,
        requestsTruncated: requestsOmitted > 0,
        requestsOmitted: requestsOmitted
      },
      cache: cache,
      compaction: compaction,
      lastRequest: lastRequest
    };
  }

  /* ------------------------------------------------------------------ *
   * 导出
   * ------------------------------------------------------------------ */

  AG.contextDefaults = {
    thresholdRatio: CONTEXT_DEFAULTS.thresholdRatio,
    headroomTokens: CONTEXT_DEFAULTS.headroomTokens,
    retainRatio: CONTEXT_DEFAULTS.retainRatio,
    maxSummaryTokens: CONTEXT_DEFAULTS.maxSummaryTokens,
    compactionRetries: CONTEXT_DEFAULTS.compactionRetries,
    maxOverflowRetries: CONTEXT_DEFAULTS.maxOverflowRetries
  };
  AG.contextHash = contextHash;
  AG.estimateTextTokens = estimateTextTokens;
  AG.estimateContentTokens = estimateContentTokens;
  AG.estimateSystemTokens = estimateSystemTokens;
  AG.estimateMessageTokens = estimateMessageTokens;
  AG.estimateToolsTokens = estimateToolsTokens;
  AG.usageDetails = usageDetails;
  AG.resolveContextBudget = resolveContextBudget;
  AG.projectContext = projectContext;
  // 可选辅助：与 usageDetails 同一实现，方便按上下文命名调用。
  AG.contextUsageDetails = usageDetails;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
