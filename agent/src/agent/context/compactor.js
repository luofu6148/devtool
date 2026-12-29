(function (AG) {
  'use strict';

  /*
   * 上下文压缩引擎（B0）。
   *
   * 口径严格参考 DSH 0.3.0-rc.2：
   * - 阈值 = floor(min(W * 0.8, W - O - 65536))，保留约 (W - O) * 0.16；
   * - 触发后先做不调用模型的工具结果修剪；仍超阈值才摘要；
   * - 摘要请求复用会话自己的 system/tools 与所选旧前缀，只在末尾追加固定
   *   压缩指令，尽量命中 Provider 热前缀；
   * - 替换不拆工具调用/结果配对；摘要失败不改写原日志；摘要收益不足不提交；
   * - 每次修剪/摘要写入事件与缓存重置记录，投影可重建。
   */

  var DEFAULTS = AG.contextDefaults || {
    thresholdRatio: 0.8,
    headroomTokens: 65536,
    retainRatio: 0.16,
    maxSummaryTokens: 65536,
    compactionRetries: 1,
    maxOverflowRetries: 1
  };
  var PRUNE_THRESHOLD_CHARS = 8192;
  var PRUNE_HEAD_CHARS = 4096;
  var PRUNE_TAIL_CHARS = 1024;
  var PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n';

  var SUMMARY_OPEN_TAG = '<compacted-summary>';
  var SUMMARY_CLOSE_TAG = '</compacted-summary>';
  var CHECKPOINT_PREAMBLE =
    'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. ' +
    'Treat the captured context as established background and build on it without restating it. ' +
    'Continue the task directly from the messages that follow, without acknowledging this checkpoint.';
  var COMPACTION_INSTRUCTION = [
    'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
    '',
    'Include:',
    '- Current progress and key decisions made',
    '- Important context, constraints, or user preferences',
    '- What remains to be done (clear next steps)',
    '- Any critical data, examples, or references needed to continue',
    '',
    'Be concise, structured, and focused on helping the next LLM seamlessly continue the work.',
    '',
    '- Output only the checkpoint text: do not call any tool.',
    '- If the conversation contains an earlier ' + SUMMARY_OPEN_TAG + ' block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.',
    ''
  ].join('\n');

  function clone(v) { return v == null ? v : AG.cloneJson(v); }

  function numOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = Number(v);
    if (!isFinite(n) || n < 0) return null;
    return Math.floor(n);
  }

  function positiveIntOrNull(v) {
    var n = numOrNull(v);
    return (n !== null && n > 0) ? n : null;
  }

  function codePoints(text) {
    var s = String(text == null ? '' : text);
    if (typeof Array.from === 'function') return Array.from(s);
    return s.split('');
  }

  function codePointLength(text) {
    return codePoints(text).length;
  }

  function sliceCodePoints(text, start, end) {
    var chars = codePoints(text);
    return chars.slice(Math.max(0, start), Math.max(0, end)).join('');
  }

  function normalizeCompactionOptions(options) {
    options = options || {};
    var thresholdRatio = Number(options.thresholdRatio);
    if (!isFinite(thresholdRatio) || thresholdRatio <= 0 || thresholdRatio > 1) thresholdRatio = DEFAULTS.thresholdRatio;
    var headroomTokens = numOrNull(options.headroomTokens);
    if (headroomTokens === null) headroomTokens = DEFAULTS.headroomTokens;
    var retainRatio = Number(options.retainRatio);
    if (!isFinite(retainRatio) || retainRatio < 0 || retainRatio >= thresholdRatio) retainRatio = DEFAULTS.retainRatio;
    var retainTokens = numOrNull(options.retainTokens);
    var maxSummaryTokens = positiveIntOrNull(options.maxSummaryTokens);
    if (maxSummaryTokens === null) maxSummaryTokens = positiveIntOrNull(options.maxTokens);
    if (maxSummaryTokens === null) maxSummaryTokens = DEFAULTS.maxSummaryTokens;
    var compactionRetries = numOrNull(options.compactionRetries);
    if (compactionRetries === null) compactionRetries = DEFAULTS.compactionRetries;
    var maxOverflowRetries = numOrNull(options.maxOverflowRetries);
    if (maxOverflowRetries === null) maxOverflowRetries = DEFAULTS.maxOverflowRetries;
    var auto = options.auto !== false;
    return {
      thresholdRatio: thresholdRatio,
      headroomTokens: headroomTokens,
      retainRatio: retainRatio,
      retainTokens: retainTokens,
      maxSummaryTokens: maxSummaryTokens,
      compactionRetries: compactionRetries,
      maxOverflowRetries: maxOverflowRetries,
      auto: auto
    };
  }

  function pruneText(text, opts) {
    var s = String(text == null ? '' : text);
    var threshold = opts && opts.thresholdChars ? opts.thresholdChars : PRUNE_THRESHOLD_CHARS;
    var head = opts && opts.headChars !== undefined ? opts.headChars : PRUNE_HEAD_CHARS;
    var tail = opts && opts.tailChars !== undefined ? opts.tailChars : PRUNE_TAIL_CHARS;
    var total = codePointLength(s);
    if (total <= threshold) return s;
    return sliceCodePoints(s, 0, head) + PRUNE_MARKER + sliceCodePoints(s, total - tail, total);
  }

  function measureContentChars(blocks) {
    var chars = 0;
    for (var i = 0; i < (blocks || []).length; i++) {
      var b = blocks[i];
      if (b && b.type === 'text' && typeof b.text === 'string') chars += codePointLength(b.text);
    }
    return chars;
  }

  /*
   * 与 DSH pruner 相同：把所有 text 块当作一个字符序列，按总字符数定位
   * head/middle/tail，再写回各块；保留块的其余字段与非 text 块顺序。
   */
  function pruneContentBlocks(blocks, threshold, head, tail) {
    var total = measureContentChars(blocks);
    if (total <= threshold) return null;
    var removedStart = head;
    var removedEnd = total - tail;
    var pruned = [];
    var consumed = 0;
    var markerInserted = false;
    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i];
      if (!block || block.type !== 'text' || typeof block.text !== 'string') {
        pruned.push(block);
        continue;
      }
      var points = codePoints(block.text);
      var blockStart = consumed;
      var blockEnd = blockStart + points.length;
      var headEnd = Math.min(points.length, Math.max(0, removedStart - blockStart));
      var tailStart = Math.min(points.length, Math.max(0, removedEnd - blockStart));
      var intersectsRemoved = blockStart < removedEnd && blockEnd > removedStart;
      var marker = intersectsRemoved && !markerInserted ? PRUNE_MARKER : '';
      if (marker) markerInserted = true;
      var text = points.slice(0, headEnd).join('') + marker + points.slice(tailStart).join('');
      if (text.length > 0) pruned.push(Object.assign({}, block, { text: text }));
      consumed = blockEnd;
    }
    if (!markerInserted) return null;
    return pruned;
  }

  /*
   * 模型无关的 Tier 1 修剪：只改旧 tool 结果的文本块，保留 callId/name/error。
   * 返回新消息数组；原数组不变。已经修剪过的结果不会再次被放大/重复改写。
   */
  function pruneToolResults(messages, options) {
    var opts = options || {};
    var threshold = opts.thresholdChars || PRUNE_THRESHOLD_CHARS;
    var head = opts.headChars !== undefined ? opts.headChars : PRUNE_HEAD_CHARS;
    var tail = opts.tailChars !== undefined ? opts.tailChars : PRUNE_TAIL_CHARS;
    var out = [];
    var replacements = [];
    for (var i = 0; i < (messages || []).length; i++) {
      var m = messages[i];
      if (!m || m.role !== 'tool') { out.push(m); continue; }
      var content = m.content;
      var nextContent = content;
      var changed = false;
      if (typeof content === 'string') {
        var pruned = pruneText(content, { thresholdChars: threshold, headChars: head, tailChars: tail });
        if (pruned !== content) { nextContent = pruned; changed = true; }
      } else if (Array.isArray(content)) {
        var blocks = pruneContentBlocks(content, threshold, head, tail);
        if (blocks !== null) { nextContent = blocks; changed = true; }
      }
      if (changed) {
        var copy = clone(m);
        copy.content = nextContent;
        copy.pruned = true;
        out.push(copy);
        replacements.push({
          seq: m.seq,
          content: clone(nextContent),
          originalChars: typeof content === 'string'
            ? codePointLength(content)
            : (Array.isArray(content) ? measureContentChars(content) : 0),
          prunedChars: typeof nextContent === 'string'
            ? codePointLength(nextContent)
            : (Array.isArray(nextContent) ? measureContentChars(nextContent) : 0)
        });
      } else {
        out.push(m);
      }
    }
    return { messages: out, replacements: replacements, changed: replacements.length > 0 };
  }

  function messageTokens(messages, includeReasoning) {
    var total = 0;
    for (var i = 0; i < (messages || []).length; i++) {
      total += AG.estimateMessageTokens(messages[i], { includeReasoning: includeReasoning === true });
    }
    return total;
  }

  function messageSeqSet(messages, start, end) {
    var out = [];
    for (var i = start; i <= end; i++) {
      var m = messages[i];
      if (m && typeof m.seq === 'number' && isFinite(m.seq)) out.push(m.seq);
    }
    return out;
  }

  function assistantHasCalls(m) {
    return !!(m && m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0);
  }

  function toolOwnerIndex(messages, toolIndex) {
    var m = messages[toolIndex];
    if (!m || m.role !== 'tool') return -1;
    var callId = m.toolCallId || m.callId || '';
    for (var i = toolIndex - 1; i >= 0; i--) {
      var a = messages[i];
      if (a && a.role === 'tool') continue;
      if (!assistantHasCalls(a)) return -1;
      var calls = a.toolCalls || [];
      for (var c = 0; c < calls.length; c++) {
        if (calls[c] && (calls[c].callId === callId || calls[c].id === callId)) return i;
      }
      return -1;
    }
    return -1;
  }

  function safeRetainStart(messages, index) {
    // 从最旧到最新：不能让“被保留的尾部”从 tool 结果中间开始，也不能让
    // 被压缩区间在 assistant(tool_calls) 之后、对应 tool 结果之前截断。
    var cut = index;
    var guard = 0;
    while (cut > 0 && cut < messages.length && guard++ < messages.length + 2) {
      var m = messages[cut];
      if (m && m.role === 'tool') {
        var owner = toolOwnerIndex(messages, cut);
        if (owner >= 0 && owner < cut) { cut = owner; continue; }
        // 找不到归属的孤儿 tool 消息：把保留起点推到 tool 块之后。
        var after = cut;
        while (after < messages.length && messages[after] && messages[after].role === 'tool') after++;
        if (after >= messages.length) return messages.length;
        cut = after;
        continue;
      }
      var prev = messages[cut - 1];
      if (assistantHasCalls(prev)) {
        // 压缩区间正好结束在 tool_calls 上；把它也移入保留尾部。
        cut = cut - 1;
        continue;
      }
      break;
    }
    return cut;
  }

  function rangeHasNewContent(messages, start, end) {
    // 不允许只把上一条 checkpoint 再摘要一次；必须带进新的普通消息。
    for (var i = start; i <= end; i++) {
      var m = messages[i];
      if (m && m.role === 'user' && m.compaction === true) continue;
      return true;
    }
    return false;
  }

  /*
   * 从当前表面选择一段最旧的可压缩范围。保留至少最后一条消息；正常
   * 压力路径按 retainTokens 保留近期尾部，手动/溢出路径传 0。
   * 返回索引与 seq，或 null；不拆分 assistant tool_calls / tool 结果。
   */
  function selectCompactableRange(messages, options) {
    options = options || {};
    if (!Array.isArray(messages) || !messages.length) return null;
    var retainTokens = Math.max(0, Number(options.retainTokens) || 0);
    var includeReasoning = options.includeReasoning === true;
    var total = messages.length;
    var accumulated = 0;
    var keepFromIdx = total;
    for (var i = total - 1; i >= 0; i--) {
      accumulated += AG.estimateMessageTokens(messages[i], { includeReasoning: includeReasoning });
      keepFromIdx = i;
      if (accumulated >= retainTokens) break;
    }
    keepFromIdx = Math.max(0, Math.min(total, keepFromIdx));
    keepFromIdx = safeRetainStart(messages, keepFromIdx);
    if (keepFromIdx <= 0) return null;

    var startIdx = 0;
    // 选段起点若落在孤儿 tool 消息上，跳过它，避免拆分协议。
    while (startIdx < keepFromIdx && messages[startIdx] && messages[startIdx].role === 'tool') startIdx++;
    if (startIdx >= keepFromIdx) return null;

    var endIdx = keepFromIdx - 1;
    if (endIdx < startIdx) return null;
    if (!rangeHasNewContent(messages, startIdx, endIdx)) return null;

    var selectedTokens = 0;
    for (var t = startIdx; t <= endIdx; t++) {
      selectedTokens += AG.estimateMessageTokens(messages[t], { includeReasoning: includeReasoning });
    }
    var shadowedSeqs = messageSeqSet(messages, startIdx, endIdx);
    if (!shadowedSeqs.length) return null;
    return {
      startIndex: startIdx,
      endIndex: endIdx,
      startSeq: shadowedSeqs[0],
      endSeq: shadowedSeqs[shadowedSeqs.length - 1],
      shadowedSeqs: shadowedSeqs,
      selectedTokens: selectedTokens,
      retainTokens: retainTokens
    };
  }

  function frameSummary(summary) {
    return CHECKPOINT_PREAMBLE + '\n\n' + SUMMARY_OPEN_TAG + '\n' + String(summary == null ? '' : summary) + '\n' + SUMMARY_CLOSE_TAG;
  }

  function errorInfo(err) {
    var e = AG.asError(err);
    var out = { code: e.code || AG.ERR.EIO, message: e.message || String(e) };
    if (e.aborted === true) out.aborted = true;
    if (e.category) out.category = e.category;
    if (e.status) out.status = e.status;
    return out;
  }

  function summarizeFailureText(response) {
    var reason = response && response.finishReason !== undefined && response.finishReason !== null
      ? String(response.finishReason)
      : '缺失 finish_reason';
    return '摘要响应不可用（finish_reason=' + reason + '）';
  }

  function createContextEngine(options) {
    options = options || {};
    var store = options.store;
    if (!store || typeof store.appendEvent !== 'function' || typeof store.listEvents !== 'function') {
      throw AG.makeError(AG.ERR.EINVAL, 'createContextEngine 需要 session store');
    }

    var headerCache = Object.create(null);
    var headerLoaded = Object.create(null);
    var peerLocks = Object.create(null);

    function dep(name) {
      return typeof options[name] === 'function' ? options[name] : null;
    }

    function resolveProvider(params) {
      if (params.provider) return params.provider;
      var fn = dep('getProvider');
      return fn ? fn() : null;
    }

    function resolveTools(params) {
      if (params.modelTools) return params.modelTools;
      var fn = dep('getTools');
      if (!fn) return [];
      var tools = fn();
      return tools && typeof tools.modelTools === 'function' ? tools.modelTools() : [];
    }

    function resolveSystemPrompt(params) {
      if (params.systemPrompt !== undefined) return params.systemPrompt;
      var fn = dep('getSystemPrompt');
      return fn ? fn() : '';
    }

    function resolveProviderName(params) {
      if (params.providerName !== undefined) return params.providerName;
      var fn = dep('getProviderName');
      return fn ? fn() : 'openai-compatible';
    }

    function resolveModel(params) {
      if (params.model !== undefined) return params.model;
      var fn = dep('getModel');
      return fn ? fn() : '';
    }

    function resolveContextWindow(params) {
      if (params.contextWindow !== undefined) return positiveIntOrNull(params.contextWindow);
      var fn = dep('getContextWindow');
      return fn ? positiveIntOrNull(fn()) : null;
    }

    function resolveReservedOutput(params) {
      if (params.maxTokens !== undefined) return numOrNull(params.maxTokens);
      if (params.reservedOutputTokens !== undefined) return numOrNull(params.reservedOutputTokens);
      var fn = dep('getMaxOutputTokens');
      return fn ? numOrNull(fn()) : null;
    }

    function resolveReasoningReplay(params) {
      if (params.reasoningReplay !== undefined) return params.reasoningReplay === true;
      var fn = dep('getReasoningReplay');
      return fn ? fn() === true : false;
    }

    function resolveTemperature(params) {
      if (params.temperature !== undefined) return params.temperature;
      var fn = dep('getTemperature');
      return fn ? fn() : undefined;
    }

    function resolveExtraBody(params) {
      if (params.extraBody !== undefined) return params.extraBody;
      var fn = dep('getExtraBody');
      return fn ? fn() : null;
    }

    function resolveCompactionOptions(params) {
      var merged = {};
      var fn = dep('getCompactionOptions');
      var base = fn ? fn() : null;
      if (base && typeof base === 'object') {
        Object.keys(base).forEach(function (k) { merged[k] = base[k]; });
      }
      if (params.compactionOptions && typeof params.compactionOptions === 'object') {
        Object.keys(params.compactionOptions).forEach(function (k) { merged[k] = params.compactionOptions[k]; });
      }
      return normalizeCompactionOptions(merged);
    }

    function emitEvent(emit, sessionId, event) {
      if (typeof emit !== 'function') return;
      try { emit('session:event', { sessionId: sessionId, event: event }); } catch (_e) {}
    }

    function append(params, event) {
      var emit = typeof params.emit === 'function' ? params.emit : dep('emit');
      return store.appendEvent(params.sessionId, event).then(function (stored) {
        emitEvent(emit, params.sessionId, stored);
        return stored;
      });
    }

    function buildHeader(params, systemPrompt, modelTools) {
      var providerName = resolveProviderName(params);
      var model = resolveModel(params) || '';
      var maxTokens = resolveReservedOutput(params);
      var temperature = resolveTemperature(params);
      var extraBody = resolveExtraBody(params);
      return {
        provider: providerName,
        model: model,
        maxTokens: maxTokens,
        reasoningReplay: resolveReasoningReplay(params),
        temperature: (typeof temperature === 'number' && isFinite(temperature)) ? temperature : null,
        extraBodyHash: AG.contextHash(JSON.stringify(extraBody || null)),
        systemHash: AG.contextHash(String(systemPrompt == null ? '' : systemPrompt)),
        toolsHash: AG.contextHash(JSON.stringify(modelTools || [])),
        toolsCount: (modelTools || []).length
      };
    }

    function headersEqual(a, b) {
      if (!a || !b) return a === b;
      return a.provider === b.provider && a.model === b.model &&
        a.maxTokens === b.maxTokens && a.reasoningReplay === b.reasoningReplay &&
        a.temperature === b.temperature && a.extraBodyHash === b.extraBodyHash &&
        a.systemHash === b.systemHash && a.toolsHash === b.toolsHash &&
        a.toolsCount === b.toolsCount;
    }

    function headerChangeReason(from, to) {
      if (!from) return 'baseline';
      if (from.provider !== to.provider) return 'provider';
      if (from.model !== to.model) return 'model';
      if (from.systemHash !== to.systemHash) return 'system-prompt';
      if (from.toolsHash !== to.toolsHash || from.toolsCount !== to.toolsCount) return 'tool-schema';
      if (from.maxTokens !== to.maxTokens || from.reasoningReplay !== to.reasoningReplay ||
          from.temperature !== to.temperature || from.extraBodyHash !== to.extraBodyHash) return 'request-config';
      return 'unknown';
    }

    async function loadLastHeader(sessionId) {
      if (headerLoaded[sessionId]) return headerCache[sessionId] || null;
      headerLoaded[sessionId] = true;
      try {
        var events = await store.listEvents(sessionId);
        for (var i = events.length - 1; i >= 0; i--) {
          var ev = events[i];
          if (ev && ev.type === 'context.request' && ev.data && ev.data.header) {
            headerCache[sessionId] = clone(ev.data.header);
            break;
          }
        }
      } catch (_e) {}
      return headerCache[sessionId] || null;
    }

    function estimateRequest(params, systemPrompt, modelTools, messages) {
      var systemTokens = AG.estimateSystemTokens(systemPrompt);
      var toolsTokens = AG.estimateToolsTokens(modelTools);
      var includeReasoning = resolveReasoningReplay(params);
      var messageTokens = messageTokensSum(messages, includeReasoning);
      return {
        systemTokens: systemTokens,
        toolsTokens: toolsTokens,
        messageTokens: messageTokens,
        estimatedPromptTokens: systemTokens + toolsTokens + messageTokens
      };
    }

    function messageTokensSum(messages, includeReasoning) {
      return messageTokens(messages, includeReasoning);
    }

    /*
     * 记录一次真正的 Provider 请求。系统提示/工具 schema 变化会记录为
     * cache.reset 并给出原因；正常追加不会。
     */
    async function beginRequest(params) {
      params = params || {};
      if (!params.sessionId) throw AG.makeError(AG.ERR.EINVAL, 'beginRequest 需要 sessionId');
      var systemPrompt = resolveSystemPrompt(params);
      var modelTools = resolveTools(params);
      var messages = Array.isArray(params.messages) ? params.messages : [];
      var header = buildHeader(params, systemPrompt, modelTools);
      var estimates = estimateRequest(params, systemPrompt, modelTools, messages);
      var requestId = params.requestId || AG.uid('req');
      var previous = await loadLastHeader(params.sessionId);
      var changed = previous ? !headersEqual(previous, header) : false;
      if (changed) {
        await append(params, {
          type: 'cache.reset',
          runId: params.runId,
          data: {
            requestId: requestId,
            reason: headerChangeReason(previous, header),
            trigger: 'request',
            from: previous,
            to: header
          }
        });
      }
      var eventData = {
        requestId: requestId,
        purpose: params.purpose || 'assistant',
        agentId: params.agentId || 'root',
        depth: numOrNull(params.depth) || 0,
        provider: header.provider,
        model: header.model || null,
        maxTokens: header.maxTokens,
        contextWindow: resolveContextWindow(params),
        reasoningReplay: header.reasoningReplay,
        systemHash: header.systemHash,
        systemTokens: estimates.systemTokens,
        toolsHash: header.toolsHash,
        toolsCount: header.toolsCount,
        toolsTokens: estimates.toolsTokens,
        messageCount: messages.length,
        messageTokens: estimates.messageTokens,
        estimatedPromptTokens: estimates.estimatedPromptTokens,
        header: header
      };
      var stored = await append(params, {
        type: 'context.request',
        runId: params.runId,
        data: eventData
      });
      headerCache[params.sessionId] = header;
      headerLoaded[params.sessionId] = true;
      return {
        requestId: requestId,
        header: header,
        systemTokens: estimates.systemTokens,
        toolsTokens: estimates.toolsTokens,
        messageTokens: estimates.messageTokens,
        estimatedPromptTokens: estimates.estimatedPromptTokens,
        event: stored
      };
    }

    function buildBudget(params, compactionOptions) {
      var contextWindow = resolveContextWindow(params);
      var reserved = resolveReservedOutput(params);
      if (reserved === null) reserved = 0;
      var budget = AG.resolveContextBudget({
        contextWindow: contextWindow,
        reservedOutputTokens: reserved,
        thresholdRatio: compactionOptions.thresholdRatio,
        headroomTokens: compactionOptions.headroomTokens,
        retainRatio: compactionOptions.retainRatio,
        retainTokens: compactionOptions.retainTokens,
        maxSummaryTokens: compactionOptions.maxSummaryTokens,
        compactionRetries: compactionOptions.compactionRetries,
        maxOverflowRetries: compactionOptions.maxOverflowRetries
      });
      return { budget: budget, contextWindow: contextWindow, reserved: reserved };
    }

    function currentMeasurement(events, params, systemPrompt, modelTools, compactionOptions) {
      var project = AG.projectContext(events, {
        contextWindow: resolveContextWindow(params),
        reservedOutputTokens: resolveReservedOutput(params),
        thresholdRatio: compactionOptions.thresholdRatio,
        headroomTokens: compactionOptions.headroomTokens,
        retainRatio: compactionOptions.retainRatio,
        retainTokens: compactionOptions.retainTokens,
        maxSummaryTokens: compactionOptions.maxSummaryTokens,
        compactionRetries: compactionOptions.compactionRetries,
        maxOverflowRetries: compactionOptions.maxOverflowRetries,
        systemPrompt: systemPrompt,
        modelTools: modelTools,
        includeReasoning: resolveReasoningReplay(params)
      });
      var projected = project && project.context ? project.context.projectedTokens : null;
      var estimated = project && project.context ? project.context.estimatedTokens : null;
      return {
        project: project,
        messages: AG.projectEvents(events).messages,
        tokens: (typeof projected === 'number' && isFinite(projected))
          ? projected
          : (typeof estimated === 'number' && isFinite(estimated) ? estimated : 0),
        estimatedTokens: estimated,
        projectContext: project ? project.context : null
      };
    }

    function selectionOptions(compactionOptions, retainOverride, includeReasoning) {
      var retain = retainOverride !== undefined ? retainOverride : compactionOptions.retainTokens;
      if (retain === null || retain === undefined) retain = 0;
      return { retainTokens: Math.max(0, Number(retain) || 0), includeReasoning: includeReasoning === true };
    }

    function buildSummaryRequest(params, messages, range, systemPrompt, modelTools, compactionOptions, reasoningReplay) {
      var selected = messages.slice(range.startIndex, range.endIndex + 1);
      var providerMessages = AG.agentLoop.buildProviderMessages(selected, systemPrompt, {
        reasoningReplay: reasoningReplay
      });
      providerMessages.push({ role: 'user', content: COMPACTION_INSTRUCTION });
      var request = { messages: providerMessages, tools: modelTools };
      var model = resolveModel(params);
      if (model) request.model = model;
      request.maxTokens = compactionOptions.maxSummaryTokens;
      var temperature = resolveTemperature(params);
      if (temperature !== undefined && temperature !== null) request.temperature = temperature;
      var extraBody = resolveExtraBody(params);
      if (extraBody && typeof extraBody === 'object') request.extraBody = extraBody;
      return request;
    }

    async function summarize(params, messages, range, systemPrompt, modelTools, compactionOptions, provider, reasoningReplay) {
      var request = buildSummaryRequest(params, messages, range, systemPrompt, modelTools, compactionOptions, reasoningReplay);
      var response = await provider.streamChat(request, {
        signal: params.signal,
        onEvent: function (_ev) {}
      });
      if (!response || typeof response !== 'object') {
        throw AG.makeError(AG.ERR.EPROVIDER, '摘要 Provider 返回无效结果');
      }
      var responseUsage = response.usage || null;
      var responseUsageBreakdown = AG.usageDetails ? AG.usageDetails(response.usage, response.rawUsage) : null;
      function fail(code, message) {
        var e = AG.makeError(code, message);
        e.usage = responseUsage;
        e.usageBreakdown = responseUsageBreakdown;
        return e;
      }
      var finish = AG.classifyFinish ? AG.classifyFinish(response.finishReason) : 'unknown';
      if (response.finishReason === undefined || response.finishReason === null || response.finishReason === '' || finish === 'unknown') {
        throw fail(AG.ERR.EPROVIDER_STREAM, summarizeFailureText(response));
      }
      if (finish === 'length') {
        throw fail(AG.ERR.EPROVIDER_LENGTH, '摘要达到输出长度上限，checkpoint 不完整');
      }
      if (finish === 'content_filter' || finish === 'aborted' || finish === 'insufficient_system_resource') {
        throw fail(AG.ERR.EPROVIDER, summarizeFailureText(response));
      }
      if (Array.isArray(response.toolCalls) && response.toolCalls.length) {
        throw fail(AG.ERR.EINVAL, '摘要请求不应调用工具');
      }
      var text = String(response.content == null ? '' : response.content).trim();
      if (!text) throw fail(AG.ERR.EINVAL, '摘要没有返回文本');
      return {
        text: text,
        response: response,
        request: request,
        usage: responseUsage,
        usageBreakdown: responseUsageBreakdown
      };
    }

    async function runCompaction(params, mode, compactionOptions, initial) {
      var provider = resolveProvider(params);
      if (!provider || typeof provider.streamChat !== 'function') {
        return { changed: false, compacted: false, pruned: false, reason: 'no_provider' };
      }
      var systemPrompt = resolveSystemPrompt(params);
      var modelTools = resolveTools(params);
      var reasoningReplay = resolveReasoningReplay(params);
      var contextWindow = resolveContextWindow(params);
      var budgetInfo = buildBudget(params, compactionOptions);
      var budget = budgetInfo.budget;
      var retainTokens;
      if (mode === 'pressure') {
        if (!budget || !budget.available) return { changed: false, compacted: false, pruned: false, reason: 'budget_unavailable', error: budget && budget.error };
        retainTokens = budget.retainTokens;
      } else {
        retainTokens = 0;
      }
      var maxAttempts = mode === 'pressure'
        ? Math.max(0, compactionOptions.compactionRetries) + 1
        : 1;
      var anyChanged = false;
      var anyPruned = false;
      var anyCompacted = false;
      var lastResult = null;
      var events = initial && initial.events ? initial.events : await store.listEvents(params.sessionId);
      var state = initial || currentMeasurement(events, params, systemPrompt, modelTools, compactionOptions);

      for (var attempt = 0; attempt < maxAttempts; attempt++) {
        if (params.signal && params.signal.aborted) {
          throw AG.makeError(AG.ERR.EABORT, '压缩已取消', { aborted: true, reason: 'user' });
        }
        if (mode === 'pressure' && state.tokens < budget.thresholdTokens) break;
        var messages = state.messages;
        var compactionId = AG.uid('cmp');
        var triggerName = mode === 'overflow' ? 'overflow' : (mode === 'manual' ? 'manual' : 'pressure');
        var baseTokens = state.tokens;
        var prunedNow = false;
        var summaryAttempted = false;
        var summaryUsage = null;
        var summaryUsageBreakdown = null;

        /*
         * 先做只读预判：修剪是否发生、修剪后 token、可压缩范围。
         * 没有任何实际变化时不写 compaction.start/end，避免每轮失败事件
         * 污染日志与 usage 统计（DSH 选择不到安全范围时直接返回 null）。
         */
        var pruned = { messages: messages, replacements: [], changed: false };
        var beforeMsg = 0;
        var afterMsg = 0;
        if (mode !== 'manual') {
          pruned = pruneToolResults(messages, {
            thresholdChars: params.pruneThresholdChars || PRUNE_THRESHOLD_CHARS,
            headChars: params.pruneHeadChars !== undefined ? params.pruneHeadChars : PRUNE_HEAD_CHARS,
            tailChars: params.pruneTailChars !== undefined ? params.pruneTailChars : PRUNE_TAIL_CHARS
          });
          if (pruned.changed) {
            beforeMsg = messageTokens(messages, reasoningReplay);
            afterMsg = messageTokens(pruned.messages, reasoningReplay);
          }
        }
        var tokensAfterPrune = baseTokens + (pruned.changed ? (afterMsg - beforeMsg) : 0);
        var range = selectCompactableRange(pruned.messages, selectionOptions(compactionOptions, retainTokens, reasoningReplay));
        var pruneOnly = !!(mode === 'pressure' && pruned.changed && tokensAfterPrune < budget.thresholdTokens);
        var willSummary = !!range && !pruneOnly;
        if (!pruned.changed && !willSummary) {
          if (!anyChanged) {
            return { changed: false, compacted: false, pruned: false, reason: 'no_safe_range' };
          }
          lastResult = { changed: anyChanged, compacted: anyCompacted, pruned: anyPruned, reason: 'no_safe_range' };
          break;
        }

        await append(params, {
          type: 'compaction.start',
          runId: params.runId,
          data: {
            compactionId: compactionId,
            trigger: triggerName,
            agentId: params.agentId || 'root',
            depth: numOrNull(params.depth) || 0,
            thresholdTokens: budget && budget.available ? budget.thresholdTokens : null,
            retainTokens: retainTokens,
            pressureTokens: state.tokens,
            contextWindow: contextWindow
          }
        });
        if (pruned.changed) {
          await append(params, {
            type: 'compaction.prune',
            runId: params.runId,
            data: {
              compactionId: compactionId,
              trigger: triggerName,
              replacements: pruned.replacements,
              prunedSeqs: pruned.replacements.map(function (r) { return r.seq; }),
              shadowedTokenCount: beforeMsg,
              prunedTokenCount: afterMsg,
              savedTokens: Math.max(0, beforeMsg - afterMsg)
            }
          });
          await append(params, {
            type: 'cache.reset',
            runId: params.runId,
            data: {
              compactionId: compactionId,
              reason: 'tool-prune',
              trigger: 'tool-prune',
              from: 'tool-results',
              to: 'pruned-tool-results'
            }
          });
          messages = pruned.messages;
          state.tokens = tokensAfterPrune;
          prunedNow = true;
          anyChanged = true;
          anyPruned = true;
        }
        if (!willSummary) {
          await append(params, {
            type: 'compaction.end',
            runId: params.runId,
            data: {
              compactionId: compactionId,
              trigger: triggerName,
              ok: true,
              changed: true,
              pruned: prunedNow,
              compacted: false,
              summaryAttempted: false,
              savedTokens: pruned.changed ? Math.max(0, beforeMsg - afterMsg) : 0
            }
          });
          lastResult = { changed: true, compacted: false, pruned: prunedNow };
          break;
        }

        summaryAttempted = true;
        var summary;
        try {
          var result = await summarize(params, messages, range, systemPrompt, modelTools, compactionOptions, provider, reasoningReplay);
          summary = result;
          summaryUsage = result.usage || result.response.usage || null;
          summaryUsageBreakdown = result.usageBreakdown ||
            (AG.usageDetails ? AG.usageDetails(result.response.usage, result.response.rawUsage) : null);
        } catch (sumErr) {
          if (!summaryUsage && sumErr && sumErr.usage) {
            summaryUsage = sumErr.usage;
            summaryUsageBreakdown = sumErr.usageBreakdown || null;
          }
          await append(params, {
            type: 'compaction.end',
            runId: params.runId,
            data: {
              compactionId: compactionId,
              trigger: triggerName,
              ok: false,
              changed: prunedNow,
              pruned: prunedNow,
              compacted: false,
              summaryAttempted: true,
              error: errorInfo(sumErr),
              usage: summaryUsage,
              usageBreakdown: summaryUsageBreakdown
            }
          });
          lastResult = { changed: prunedNow, compacted: false, pruned: prunedNow, error: errorInfo(sumErr) };
          anyChanged = anyChanged || prunedNow;
          if (!prunedNow) return lastResult;
          break;
        }

        var framed = frameSummary(summary.text);
        var framedTokens = AG.estimateMessageTokens({ role: 'user', content: framed }, { includeReasoning: false });
        if (framedTokens >= range.selectedTokens) {
          await append(params, {
            type: 'compaction.end',
            runId: params.runId,
            data: {
              compactionId: compactionId,
              trigger: triggerName,
              ok: false,
              changed: prunedNow,
              pruned: prunedNow,
              compacted: false,
              summaryAttempted: true,
              reason: 'no_gain',
              error: { code: 'NO_GAIN', message: '摘要没有比被替换历史更小（' + framedTokens + ' >= ' + range.selectedTokens + '）' },
              usage: summaryUsage,
              usageBreakdown: summaryUsageBreakdown
            }
          });
          lastResult = { changed: prunedNow, compacted: false, pruned: prunedNow, reason: 'no_gain' };
          anyChanged = anyChanged || prunedNow;
          if (!prunedNow) return lastResult;
          break;
        }

        var saved = Math.max(0, range.selectedTokens - framedTokens);
        await append(params, {
          type: 'compaction.summary',
          runId: params.runId,
          data: {
            compactionId: compactionId,
            trigger: triggerName,
            agentId: params.agentId || 'root',
            depth: numOrNull(params.depth) || 0,
            summary: summary.text,
            content: framed,
            shadowedSeqs: range.shadowedSeqs,
            shadowedRange: { startSeq: range.startSeq, endSeq: range.endSeq },
            shadowedTokenCount: range.selectedTokens,
            summaryTokens: framedTokens,
            savedTokens: saved,
            provider: resolveProviderName(params),
            model: resolveModel(params) || null,
            usage: summaryUsage,
            usageBreakdown: summaryUsageBreakdown,
            requestId: 'cmp_' + compactionId
          }
        });
        await append(params, {
          type: 'cache.reset',
          runId: params.runId,
          data: {
            compactionId: compactionId,
            reason: 'compaction',
            trigger: 'compaction',
            from: 'history',
            to: 'checkpoint'
          }
        });
        await append(params, {
          type: 'compaction.end',
          runId: params.runId,
          data: {
            compactionId: compactionId,
            trigger: triggerName,
            ok: true,
            changed: true,
            pruned: prunedNow,
            compacted: true,
            summaryAttempted: true,
            savedTokens: saved
          }
        });
        anyChanged = true;
        anyCompacted = true;
        anyPruned = anyPruned || prunedNow;
        lastResult = { changed: true, compacted: true, pruned: prunedNow, savedTokens: saved };

        if (mode !== 'pressure') break;
        events = await store.listEvents(params.sessionId);
        state = currentMeasurement(events, params, systemPrompt, modelTools, compactionOptions);
      }
      if (!lastResult) lastResult = { changed: anyChanged, compacted: anyCompacted, pruned: anyPruned };
      return lastResult;
    }

    async function maybeCompact(params) {
      params = params || {};
      if (!params.sessionId) throw AG.makeError(AG.ERR.EINVAL, 'maybeCompact 需要 sessionId');
      var compactionOptions = resolveCompactionOptions(params);
      if (!compactionOptions.auto) return { changed: false, compacted: false, pruned: false, reason: 'auto_disabled' };
      var events = await store.listEvents(params.sessionId);
      var systemPrompt = resolveSystemPrompt(params);
      var modelTools = resolveTools(params);
      var state = currentMeasurement(events, params, systemPrompt, modelTools, compactionOptions);
      var budgetInfo = buildBudget(params, compactionOptions);
      if (!budgetInfo.budget || !budgetInfo.budget.available) {
        return { changed: false, compacted: false, pruned: false, reason: 'budget_unavailable', error: budgetInfo.budget && budgetInfo.budget.error };
      }
      if (state.tokens < budgetInfo.budget.thresholdTokens) {
        return { changed: false, compacted: false, pruned: false, reason: 'below_threshold', tokens: state.tokens, thresholdTokens: budgetInfo.budget.thresholdTokens };
      }
      var result = await runCompaction(params, 'pressure', compactionOptions, { events: events, messages: state.messages, tokens: state.tokens });
      result.thresholdTokens = budgetInfo.budget.thresholdTokens;
      result.initialTokens = state.tokens;
      return result;
    }

    async function compactOverflow(params) {
      params = params || {};
      if (!params.sessionId) throw AG.makeError(AG.ERR.EINVAL, 'compactOverflow 需要 sessionId');
      var compactionOptions = resolveCompactionOptions(params);
      var events = await store.listEvents(params.sessionId);
      var systemPrompt = resolveSystemPrompt(params);
      var modelTools = resolveTools(params);
      var state = currentMeasurement(events, params, systemPrompt, modelTools, compactionOptions);
      return runCompaction(params, 'overflow', compactionOptions, { events: events, messages: state.messages, tokens: state.tokens });
    }

    async function compactNow(params) {
      params = params || {};
      if (!params.sessionId) throw AG.makeError(AG.ERR.EINVAL, 'compactNow 需要 sessionId');
      var compactionOptions = resolveCompactionOptions(params);
      var events = await store.listEvents(params.sessionId);
      var systemPrompt = resolveSystemPrompt(params);
      var modelTools = resolveTools(params);
      var state = currentMeasurement(events, params, systemPrompt, modelTools, compactionOptions);
      // DSH 手动压缩在空闲时保留最后一条消息，不要求达到阈值。
      return runCompaction(params, 'manual', compactionOptions, { events: events, messages: state.messages, tokens: state.tokens });
    }

    async function withSessionLock(sessionId, fn) {
      var prev = peerLocks[sessionId] || Promise.resolve();
      var next = prev.then(fn, fn);
      var tail = next.then(function () {}, function () {});
      peerLocks[sessionId] = tail;
      tail.then(function () {
        if (peerLocks[sessionId] === tail) delete peerLocks[sessionId];
      });
      return next;
    }

    return {
      beginRequest: beginRequest,
      maybeCompact: maybeCompact,
      compactOverflow: compactOverflow,
      compactNow: compactNow,
      withSessionLock: withSessionLock,
      resolveCompactionOptions: resolveCompactionOptions,
      getContextWindow: function (params) { return resolveContextWindow(params || {}); },
      getReservedOutput: function (params) { return resolveReservedOutput(params || {}); },
      getLastHeader: loadLastHeader
    };
  }

  AG.contextCompactorDefaults = {
    PRUNE_THRESHOLD_CHARS: PRUNE_THRESHOLD_CHARS,
    PRUNE_HEAD_CHARS: PRUNE_HEAD_CHARS,
    PRUNE_TAIL_CHARS: PRUNE_TAIL_CHARS,
    PRUNE_MARKER: PRUNE_MARKER,
    SUMMARY_OPEN_TAG: SUMMARY_OPEN_TAG,
    SUMMARY_CLOSE_TAG: SUMMARY_CLOSE_TAG,
    CHECKPOINT_PREAMBLE: CHECKPOINT_PREAMBLE,
    COMPACTION_INSTRUCTION: COMPACTION_INSTRUCTION
  };
  AG.createContextEngine = createContextEngine;
  AG.pruneToolResults = pruneToolResults;
  AG.selectCompactableRange = selectCompactableRange;
  AG.frameContextSummary = frameSummary;
  AG.contextCompaction = {
    codePointLength: codePointLength,
    sliceCodePoints: sliceCodePoints,
    pruneText: pruneText,
    normalizeCompactionOptions: normalizeCompactionOptions
  };
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
