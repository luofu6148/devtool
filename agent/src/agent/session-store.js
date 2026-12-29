(function (AG) {
  'use strict';

  /*
   * devtool-agent 会话存储（M1）。
   *
   * 事件日志是唯一事实来源；sessions 只存会话元数据。
   *  - memory 后端：纯内存 + 每会话 Promise 锁（单页/测试）。
   *  - idb 后端：IndexedDB，db 默认 devtool-agent / version 1；
   *    sessions(keyPath id) + events(out-of-line key [sessionId, seq])。
   *    不建立布尔索引（IDB 不能把 false 作为有效索引键）。
   *
   * 约定：
   *  - 事件输入 {type, data?, runId?, ...}；存储时补 sessionId/seq/at。
   *    类型专属字段优先读事件顶层，其次读 data；未知 type 原样保存。
   *  - 工具调用规范化：{callId, name, arguments, ...原字段}。
   *  - repair 只追加事件，不调用模型、不重放工具；重复执行幂等。
   */

  var ERR = AG.ERR;

  var DEFAULT_DB_NAME = 'devtool-agent';
  var DB_VERSION = 1;
  var STORE_SESSIONS = 'sessions';
  var STORE_EVENTS = 'events';
  var DEFAULT_TITLE = '新会话';
  var ACTIVE_STATUS = /^(running|waiting-.*)$/;
  var MISSING_TOOL_RESULT_MESSAGE = '工具调用结果缺失（会话中断，未自动重放）';

  /* ------------------------------------------------------------------ *
   * 基础小工具
   * ------------------------------------------------------------------ */

  function isNonNegInt(v) {
    return typeof v === 'number' && isFinite(v) && v >= 0 && Math.floor(v) === v;
  }

  function sessionIdOf(id) {
    if (typeof id === 'string') return id || null;
    if (typeof id === 'number' && isFinite(id)) return String(id);
    return null;
  }

  function optionalIdOf(v, label) {
    if (v === undefined || v === null || v === '') return null;
    var s = sessionIdOf(v);
    if (!s) throw AG.makeError(ERR.EINVAL, label + ' 必须是非空字符串');
    return s;
  }

  function requireSessionId(id) {
    var s = sessionIdOf(id);
    if (!s) throw AG.makeError(ERR.EINVAL, '会话 id 必须是非空字符串');
    return s;
  }

  function timeValue(v) {
    if (typeof v === 'number' && isFinite(v)) return v;
    if (typeof v === 'string') {
      var t = Date.parse(v);
      if (isFinite(t)) return t;
    }
    return 0;
  }

  function isActiveStatus(status) {
    return typeof status === 'string' && ACTIVE_STATUS.test(status);
  }

  function isSubagentSession(session) {
    return !!(session && session.parentSessionId !== undefined &&
      session.parentSessionId !== null && session.parentSessionId !== '');
  }

  function compareSessions(a, b) {
    var pa = a && a.pinned ? 0 : 1;
    var pb = b && b.pinned ? 0 : 1;
    if (pa !== pb) return pa - pb;
    var ua = timeValue(a && a.updatedAt);
    var ub = timeValue(b && b.updatedAt);
    if (ua !== ub) return ub - ua;
    var ca = timeValue(a && a.createdAt);
    var cb = timeValue(b && b.createdAt);
    if (ca !== cb) return cb - ca;
    var ia = String((a && a.id) || '');
    var ib = String((b && b.id) || '');
    if (ia < ib) return -1;
    if (ia > ib) return 1;
    return 0;
  }

  function selectSessions(all, includeArchived, includeSubagents) {
    var out = [];
    for (var i = 0; i < all.length; i++) {
      var s = all[i];
      if (!s || typeof s !== 'object') continue;
      if (!includeArchived && s.archived === true) continue;
      if (!includeSubagents && isSubagentSession(s)) continue;
      out.push(AG.cloneJson(s));
    }
    out.sort(compareSessions);
    return out;
  }

  /* ------------------------------------------------------------------ *
   * 事件/投影纯函数
   * ------------------------------------------------------------------ */

  function normalizeEventList(events) {
    if (!Array.isArray(events)) return [];
    var items = [];
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      if (ev && typeof ev === 'object') items.push({ ev: ev, i: i });
    }
    var allSeq = items.length > 0;
    for (var j = 0; j < items.length; j++) {
      if (typeof items[j].ev.seq !== 'number' || !isFinite(items[j].ev.seq)) {
        allSeq = false;
        break;
      }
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

  function eventPayload(ev) {
    return (ev && AG.isPlainObject(ev.data)) ? ev.data : {};
  }

  function pickField(ev, payload, names) {
    var i;
    for (i = 0; i < names.length; i++) {
      var k = names[i];
      if (ev[k] !== undefined) return ev[k];
    }
    if (payload) {
      for (i = 0; i < names.length; i++) {
        var k2 = names[i];
        if (payload[k2] !== undefined) return payload[k2];
      }
    }
    return undefined;
  }

  function normalizeRunId(v) {
    if (v === undefined || v === null || v === '') return null;
    return typeof v === 'string' ? v : String(v);
  }

  function anonRunId(seq, index) {
    var suffix = (typeof seq === 'number' && isFinite(seq)) ? String(seq) : ('i' + index);
    return '__anon_run_' + suffix;
  }

  function findOpenRun(runs, runId) {
    var hasId = runId !== null && runId !== undefined;
    for (var i = runs.length - 1; i >= 0; i--) {
      var r = runs[i];
      if (!r._open) continue;
      if (hasId) {
        if (r.runId === runId) return r;
      } else {
        return r;
      }
    }
    return null;
  }

  function analyzeRuns(events) {
    var runs = [];
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      if (!ev || typeof ev !== 'object') continue;
      var type = ev.type;
      if (type !== 'run.started' && type !== 'run.finished' &&
        type !== 'run.error' && type !== 'run.cancelled') continue;

      var payload = eventPayload(ev);
      var seq = (typeof ev.seq === 'number' && isFinite(ev.seq)) ? ev.seq : null;
      var at = (typeof ev.at === 'string') ? ev.at : null;
      var rid = normalizeRunId(pickField(ev, payload, ['runId']));
      var run;

      if (type === 'run.started') {
        if (rid === null) rid = anonRunId(seq, i);
        var status = pickField(ev, payload, ['status']);
        runs.push({
          runId: rid,
          status: (typeof status === 'string' && status) ? status : 'running',
          startedAt: at,
          finishedAt: null,
          error: null,
          _open: true
        });
      } else if (type === 'run.finished') {
        run = findOpenRun(runs, rid);
        var fstatus = pickField(ev, payload, ['status']);
        var ferror = pickField(ev, payload, ['error']);
        var normStatus = (typeof fstatus === 'string' && fstatus) ? fstatus : 'finished';
        var normError = ferror === undefined ? undefined : (ferror === null ? null : AG.cloneJson(ferror));
        if (run) {
          run.status = normStatus;
          run.finishedAt = at;
          if (normError !== undefined) run.error = normError;
          run._open = false;
        } else {
          runs.push({
            runId: rid,
            status: normStatus,
            startedAt: null,
            finishedAt: at,
            error: normError === undefined ? null : normError,
            _open: false
          });
        }
      } else if (type === 'run.error') {
        run = findOpenRun(runs, rid);
        if (run) {
          var eerr = pickField(ev, payload, ['error']);
          if (eerr !== undefined) run.error = eerr === null ? null : AG.cloneJson(eerr);
          run.status = 'error';
          // 仍保持 _open：关闭运行只认 run.finished（repair 规则明确按 run.finished 配对）。
        }
      } else { // run.cancelled
        run = findOpenRun(runs, rid);
        if (run) run.status = 'cancelled';
      }
    }
    return { runs: runs };
  }

  function publicRun(run) {
    return {
      runId: run.runId === undefined ? null : run.runId,
      status: run.status,
      startedAt: run.startedAt === undefined ? null : run.startedAt,
      finishedAt: run.finishedAt === undefined ? null : run.finishedAt,
      error: run.error === undefined ? null : AG.cloneJson(run.error)
    };
  }

  function normalizeToolCalls(rawCalls, seq) {
    var out = [];
    if (!Array.isArray(rawCalls)) return out;
    var baseSeq = (typeof seq === 'number' && isFinite(seq)) ? seq : 0;
    for (var i = 0; i < rawCalls.length; i++) {
      var raw = rawCalls[i];
      var isObj = !!(raw && typeof raw === 'object' && !Array.isArray(raw));
      var fn = (isObj && raw.function && typeof raw.function === 'object') ? raw.function : null;
      var callId;
      var name;
      var args;
      if (isObj) {
        if (raw.callId !== undefined && raw.callId !== null && raw.callId !== '') callId = raw.callId;
        else if (raw.id !== undefined && raw.id !== null && raw.id !== '') callId = raw.id;
        else if (raw.toolCallId !== undefined && raw.toolCallId !== null && raw.toolCallId !== '') callId = raw.toolCallId;

        if (raw.name !== undefined && raw.name !== null) name = raw.name;
        else if (fn && fn.name !== undefined && fn.name !== null) name = fn.name;
        else if (raw.toolName !== undefined && raw.toolName !== null) name = raw.toolName;

        if (raw.arguments !== undefined) args = raw.arguments;
        else if (raw.args !== undefined) args = raw.args;
        else if (fn && fn.arguments !== undefined) args = fn.arguments;
      }
      if (callId === undefined) callId = 'call_' + baseSeq + '_' + i;

      var entry = {};
      if (isObj) {
        var cloned = AG.cloneJson(raw);
        if (cloned && typeof cloned === 'object') {
          Object.keys(cloned).forEach(function (k) { entry[k] = cloned[k]; });
        }
      }
      entry.callId = String(callId);
      entry.name = (name === undefined || name === null) ? '' : String(name);
      entry.arguments = args === undefined ? null : AG.cloneJson(args);
      out.push(entry);
    }
    return out;
  }

  function projectUserMessage(ev, payload, seq, at) {
    var content = pickField(ev, payload, ['content', 'text']);
    var msg = {
      role: 'user',
      content: content === undefined || content === null
        ? ''
        : (typeof content === 'string' ? content : AG.cloneJson(content)),
      at: at,
      seq: seq
    };
    var runId = normalizeRunId(pickField(ev, payload, ['runId']));
    if (runId !== null) msg.runId = runId;
    // 续传/系统注入的 user 消息用于模型输入，但 UI 可据此隐藏或折叠。
    if (pickField(ev, payload, ['synthetic']) === true) msg.synthetic = true;
    if (pickField(ev, payload, ['hidden']) === true) msg.hidden = true;
    var jobId = pickField(ev, payload, ['jobId']);
    if (jobId !== undefined && jobId !== null && jobId !== '') msg.jobId = String(jobId);
    if (pickField(ev, payload, ['agentMessage']) === true) msg.agentMessage = true;
    var fromAgentId = pickField(ev, payload, ['fromAgentId']);
    if (fromAgentId !== undefined && fromAgentId !== null && fromAgentId !== '') msg.fromAgentId = String(fromAgentId);
    var fromSessionId = pickField(ev, payload, ['fromSessionId']);
    if (fromSessionId !== undefined && fromSessionId !== null && fromSessionId !== '') msg.fromSessionId = String(fromSessionId);
    var messageId = pickField(ev, payload, ['messageId']);
    if (messageId !== undefined && messageId !== null && messageId !== '') msg.messageId = String(messageId);
    // 工作区指令消息：模型可见的 user 角色基线/变更，UI 可隐藏，服务据此做确定性对账。
    if (pickField(ev, payload, ['instructions']) === true) msg.instructions = true;
    var instructionsMeta = pickField(ev, payload, ['instructionsMeta']);
    if (instructionsMeta && typeof instructionsMeta === 'object' && !Array.isArray(instructionsMeta)) {
      msg.instructionsMeta = AG.cloneJson(instructionsMeta);
    }
    return msg;
  }

  function projectAssistantMessage(ev, payload, seq, at) {
    var content = pickField(ev, payload, ['content']);
    var reasoning = pickField(ev, payload, ['reasoning', 'reasoning_content', 'reasoningContent']);
    var toolCalls = pickField(ev, payload, ['toolCalls', 'tool_calls']);
    var finishReason = pickField(ev, payload, ['finishReason', 'finish_reason']);
    var usage = pickField(ev, payload, ['usage']);
    var requestId = pickField(ev, payload, ['requestId']);
    var usageBreakdown = pickField(ev, payload, ['usageBreakdown']);
    var msg = {
      role: 'assistant',
      content: content === undefined || content === null
        ? ''
        : (typeof content === 'string' ? content : AG.cloneJson(content)),
      reasoning: reasoning === undefined || reasoning === null
        ? ''
        : (typeof reasoning === 'string' ? reasoning : AG.cloneJson(reasoning)),
      toolCalls: normalizeToolCalls(toolCalls, seq),
      finishReason: finishReason === undefined || finishReason === null
        ? null
        : (typeof finishReason === 'string' ? finishReason : AG.cloneJson(finishReason)),
      usage: usage === undefined || usage === null ? null : AG.cloneJson(usage),
      at: at,
      seq: seq
    };
    if (requestId !== undefined && requestId !== null && requestId !== '') msg.requestId = String(requestId);
    if (usageBreakdown !== undefined && usageBreakdown !== null) msg.usageBreakdown = AG.cloneJson(usageBreakdown);
    var runId = normalizeRunId(pickField(ev, payload, ['runId']));
    if (runId !== null) msg.runId = runId;
    return msg;
  }

  function projectToolMessage(ev, payload, seq, at) {
    // 两种常见写法：
    //  a) {type:'tool.result', runId, data:{callId,name,content,data:{...},ok}}
    //     event.data 是事件信封，信封里再带工具结果 data。
    //  b) {type:'tool.result', callId, name, content, data:{...}, ok}
    //     顶层是信封，event.data 本身就是工具结果 data。
    // 顶层出现信封字段时按 b) 解释，否则按 a) 解释；这样工具 data 里
    // 恰好也有 content/name 等字段时不会被误当成信封。
    var topEnvelopeKeys = ['callId', 'toolCallId', 'name', 'toolName', 'tool',
      'content', 'text', 'output', 'ok', 'success', 'error'];
    var topHasEnvelope = false;
    for (var ti = 0; ti < topEnvelopeKeys.length; ti++) {
      if (ev[topEnvelopeKeys[ti]] !== undefined) { topHasEnvelope = true; break; }
    }
    function toolPick(names) {
      for (var ni = 0; ni < names.length; ni++) {
        if (ev[names[ni]] !== undefined) return ev[names[ni]];
      }
      if (!topHasEnvelope) {
        for (var pi = 0; pi < names.length; pi++) {
          if (payload[names[pi]] !== undefined) return payload[names[pi]];
        }
      }
      return undefined;
    }

    var callIdRaw = toolPick(['callId', 'toolCallId']);
    var toolCallId = callIdRaw === undefined || callIdRaw === null ? '' : String(callIdRaw);
    var name = toolPick(['name', 'toolName', 'tool']);
    var errorRaw = toolPick(['error']);
    var content = toolPick(['content', 'text', 'output']);
    if (content === undefined) {
      if (!topHasEnvelope && typeof payload.result === 'string') content = payload.result;
      else content = '';
    }

    var rawData = ev.data;
    var toolData;
    if (topHasEnvelope) {
      toolData = rawData === undefined ? null : AG.cloneJson(rawData);
    } else {
      toolData = payload.data === undefined ? null : AG.cloneJson(payload.data);
    }

    var okVal = toolPick(['ok', 'success']);
    var error = errorRaw === undefined ? null : (errorRaw === null ? null : AG.cloneJson(errorRaw));
    var ok;
    if (typeof okVal === 'boolean') ok = okVal;
    else if (errorRaw !== undefined && errorRaw !== null) ok = false;
    else ok = true;

    var recovered = toolPick(['recovered']) === true;
    var assistantSeq = ev.assistantSeq !== undefined ? ev.assistantSeq : payload.assistantSeq;
    var msg = {
      role: 'tool',
      toolCallId: toolCallId,
      name: name === undefined || name === null ? '' : String(name),
      content: content === undefined || content === null
        ? ''
        : (typeof content === 'string' ? content : AG.cloneJson(content)),
      data: toolData,
      error: error,
      ok: ok,
      at: at,
      seq: seq
    };
    var runId = normalizeRunId(toolPick(['runId']));
    if (runId !== null) msg.runId = runId;
    if (recovered) msg.recovered = true;
    if (assistantSeq !== undefined && assistantSeq !== null) msg.assistantSeq = assistantSeq;
    return msg;
  }

  function projectTodos(ev, payload) {
    var v = pickField(ev, payload, ['todos']);
    if (v === undefined && Array.isArray(ev.data)) v = ev.data;
    if (Array.isArray(v)) return AG.cloneJson(v);
    if (v === null) return [];
    return undefined;
  }

  function projectGoal(ev, payload) {
    if (ev.goal !== undefined) return AG.cloneJson(ev.goal);
    if (payload.goal !== undefined) return AG.cloneJson(payload.goal);
    if (Array.isArray(ev.data)) return AG.cloneJson(ev.data);
    if (payload && typeof payload === 'object' && Object.keys(payload).length > 0) {
      return AG.cloneJson(payload);
    }
    return undefined;
  }

  function findAssistantOwner(messages, toolMsg, beforeIndex) {
    if (!toolMsg.toolCallId) return null;
    if (toolMsg.assistantSeq !== undefined && toolMsg.assistantSeq !== null) {
      for (var s = 0; s < messages.length; s++) {
        var sm = messages[s];
        if (sm.role === 'assistant' && sm.seq === toolMsg.assistantSeq) return sm;
      }
    }
    for (var i = beforeIndex - 1; i >= 0; i--) {
      var m = messages[i];
      if (m.role !== 'assistant' || !Array.isArray(m.toolCalls)) continue;
      for (var c = 0; c < m.toolCalls.length; c++) {
        if (m.toolCalls[c] && m.toolCalls[c].callId === toolMsg.toolCallId) return m;
      }
    }
    return null;
  }

  /*
   * repair 追加的 tool.result 在日志末尾，但投影需要把它们放回对应
   * assistant.message 之后（模型协议要求 tool 消息紧跟 tool_calls）。
   * 普通事件保持事件顺序；只有 recovered:true 的 tool 消息会被搬回。
   */
  function relocateRecovered(messages) {
    var owned = [];
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      if (m.role !== 'tool' || m.recovered !== true) continue;
      var owner = findAssistantOwner(messages, m, i);
      if (owner) owned.push({ msg: m, owner: owner });
    }
    if (owned.length === 0) return messages;

    var ownedMsgs = [];
    for (var o = 0; o < owned.length; o++) ownedMsgs.push(owned[o].msg);
    var out = [];
    for (var k = 0; k < messages.length; k++) {
      if (ownedMsgs.indexOf(messages[k]) < 0) out.push(messages[k]);
    }
    for (var a = 0; a < owned.length; a++) {
      var entry = owned[a];
      var ownerIndex = out.indexOf(entry.owner);
      if (ownerIndex < 0) {
        out.push(entry.msg);
        continue;
      }
      var insertAt = ownerIndex + 1;
      while (insertAt < out.length && out[insertAt].role === 'tool') insertAt++;
      out.splice(insertAt, 0, entry.msg);
    }
    return out;
  }

  /*
   * 压缩事件对“当前模型可见表面”的投影：
   * - compaction.prune：按 seq 替换旧 tool 结果正文，保留工具名/配对/错误；
   * - compaction.summary：移除被遮蔽的消息，并在原位置插入一个模型可见、
   *   UI 隐藏的 checkpoint user 消息。
   * 日志原文永不改写；这些替换只影响投影。未知/已被更早压缩遮蔽的 seq 直接忽略。
   */
  function applyPruneEvent(messages, payload) {
    var replacements = payload && Array.isArray(payload.replacements) ? payload.replacements : [];
    if (!replacements.length) return;
    for (var r = 0; r < replacements.length; r++) {
      var rep = replacements[r];
      if (!rep || typeof rep !== 'object') continue;
      var seq = rep.seq;
      if (typeof seq !== 'number' || !isFinite(seq)) continue;
      for (var i = 0; i < messages.length; i++) {
        var m = messages[i];
        if (!m || m.seq !== seq) continue;
        if (rep.content !== undefined) m.content = AG.cloneJson(rep.content);
        m.pruned = true;
        break;
      }
    }
  }

  function shadowSetForSummary(payload) {
    var set = new Set();
    var list = payload && Array.isArray(payload.shadowedSeqs) ? payload.shadowedSeqs : [];
    for (var i = 0; i < list.length; i++) {
      if (typeof list[i] === 'number' && isFinite(list[i])) set.add(list[i]);
    }
    var range = payload && payload.shadowedRange && typeof payload.shadowedRange === 'object'
      ? payload.shadowedRange
      : null;
    if (range && typeof range.startSeq === 'number' && typeof range.endSeq === 'number' &&
        isFinite(range.startSeq) && isFinite(range.endSeq)) {
      for (var s = range.startSeq; s <= range.endSeq; s++) set.add(s);
    }
    return set;
  }

  function applySummaryEvent(messages, payload, ev, seq, at) {
    var shadowed = shadowSetForSummary(payload);
    var first = -1;
    var kept = [];
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      if (m && typeof m.seq === 'number' && shadowed.has(m.seq)) {
        if (first < 0) first = kept.length;
        continue;
      }
      kept.push(m);
    }
    var content = payload && payload.content !== undefined
      ? payload.content
      : (payload && payload.summary !== undefined ? payload.summary : '');
    var summaryMessage = {
      role: 'user',
      content: content === undefined || content === null
        ? ''
        : (typeof content === 'string' ? content : AG.cloneJson(content)),
      synthetic: true,
      hidden: true,
      compaction: true,
      at: at,
      seq: seq
    };
    if (payload && payload.compactionId) summaryMessage.compactionId = String(payload.compactionId);
    if (first < 0) kept.push(summaryMessage);
    else kept.splice(first, 0, summaryMessage);
    messages.length = 0;
    for (var k = 0; k < kept.length; k++) messages.push(kept[k]);
  }

  /**
   * 纯事件投影。不读写存储，不修改入参。
   * 返回 {messages, todos, goal, runs, lastSeq}；每次调用都是新对象。
   */
  function projectEvents(events) {
    var list = normalizeEventList(events);
    var messages = [];
    var todos = [];
    var goal = null;
    var subagents = [];
    var teamTasks = [];
    var teamTaskMap = Object.create(null);
    var teamMode = false;
    var subagentMap = Object.create(null);
    var lastSeq = 0;
    var runInfo = analyzeRuns(list);

    function upsertSubagent(payload) {
      if (!payload || typeof payload !== 'object') return;
      var jobId = payload.jobId;
      if (jobId === undefined || jobId === null || jobId === '') return;
      var key = String(jobId);
      var entry = subagentMap[key];
      if (!entry) {
        entry = { jobId: key };
        subagentMap[key] = entry;
        subagents.push(entry);
      }
      ['sessionId', 'agentId', 'parentSessionId', 'parentAgentId', 'mode', 'title', 'brief',
        'depth', 'state', 'runId', 'ok', 'error', 'resultSummary', 'usage', 'cache',
        'createdAt', 'startedAt', 'finishedAt', 'durationMs', 'lastRunDurationMs',
        'totalDurationMs', 'turns', 'timeBudgetMs', 'timeoutTriggered', 'timedOut',
        'tokenBudget', 'tokensUsed', 'tokensRemaining',
        'budgetExceeded', 'budgetBasis', 'budgetExempt', 'hasResult', 'text'].forEach(function (k) {
        if (payload[k] !== undefined) entry[k] = AG.cloneJson(payload[k]);
      });
    }

    function upsertTeamTask(payload) {
      var task = payload && payload.task;
      if (!task || typeof task !== 'object' || !task.taskId) return;
      var key = String(task.taskId);
      var entry = teamTaskMap[key];
      if (!entry) {
        entry = {};
        teamTaskMap[key] = entry;
        teamTasks.push(entry);
      }
      Object.keys(task).forEach(function (k) { entry[k] = AG.cloneJson(task[k]); });
    }

    for (var i = 0; i < list.length; i++) {
      var ev = list[i];
      var seqVal = (typeof ev.seq === 'number' && isFinite(ev.seq)) ? ev.seq : null;
      if (seqVal !== null && seqVal > lastSeq) lastSeq = seqVal;
      var payload = eventPayload(ev);
      var at = (typeof ev.at === 'string') ? ev.at : null;

      if (ev.type === 'user.message') {
        messages.push(projectUserMessage(ev, payload, seqVal, at));
      } else if (ev.type === 'assistant.message') {
        messages.push(projectAssistantMessage(ev, payload, seqVal, at));
      } else if (ev.type === 'tool.result') {
        messages.push(projectToolMessage(ev, payload, seqVal, at));
      } else if (ev.type === 'compaction.prune') {
        applyPruneEvent(messages, payload);
      } else if (ev.type === 'compaction.summary') {
        applySummaryEvent(messages, payload, ev, seqVal, at);
      } else if (ev.type === 'todo.updated') {
        var nextTodos = projectTodos(ev, payload);
        if (nextTodos !== undefined) todos = nextTodos;
      } else if (ev.type === 'goal.updated') {
        var nextGoal = projectGoal(ev, payload);
        if (nextGoal !== undefined) goal = nextGoal;
      } else if (ev.type === 'subagent.started' || ev.type === 'subagent.updated' || ev.type === 'subagent.finished') {
        upsertSubagent(payload);
      } else if (ev.type === 'team.task.updated') {
        upsertTeamTask(payload);
      } else if (ev.type === 'team.task.deleted') {
        var delId = payload && payload.taskId ? String(payload.taskId) : '';
        if (delId) {
          delete teamTaskMap[delId];
          for (var tt = teamTasks.length - 1; tt >= 0; tt--) {
            if (teamTasks[tt] && String(teamTasks[tt].taskId) === delId) {
              teamTasks.splice(tt, 1);
              break;
            }
          }
        }
      } else if (ev.type === 'team.mode') {
        if (payload && typeof payload.enabled === 'boolean') teamMode = payload.enabled;
      }
      // 其他类型（含未知类型）不进入消息投影，但仍是日志事实。
    }

    var relocated = relocateRecovered(messages);
    var runs = [];
    for (var r = 0; r < runInfo.runs.length; r++) runs.push(publicRun(runInfo.runs[r]));

    return {
      messages: relocated,
      todos: todos,
      goal: goal,
      subagents: subagents,
      teamTasks: teamTasks,
      teamMode: teamMode,
      runs: runs,
      lastSeq: lastSeq
    };
  }

  /* ------------------------------------------------------------------ *
   * repair 计划（纯函数）
   * ------------------------------------------------------------------ */

  /**
   * 根据当前会话/事件生成确定性修复计划。
   * 只追加事件；不改写/删除已有事件；不调用模型；不重放工具。
   */
  function planRepair(session, events, nowIso) {
    var list = normalizeEventList(events);
    var maxSeq = 0;
    for (var i = 0; i < list.length; i++) {
      var sv = list[i].seq;
      if (typeof sv === 'number' && isFinite(sv) && sv > maxSeq) maxSeq = sv;
    }

    var originalRaw = session.lastSeq;
    var originalLastSeq = isNonNegInt(originalRaw) ? originalRaw : 0;
    var baseSeq = Math.max(originalLastSeq, maxSeq);
    var seq = baseSeq;

    var actions = [];
    var appended = [];

    // 1) 未闭合 run（只认 run.finished）。
    var runInfo = analyzeRuns(list);
    var openRuns = [];
    for (var r = 0; r < runInfo.runs.length; r++) {
      if (runInfo.runs[r]._open) openRuns.push(runInfo.runs[r]);
    }
    for (var oi = 0; oi < openRuns.length; oi++) {
      var run = openRuns[oi];
      seq += 1;
      appended.push({
        type: 'run.finished',
        sessionId: session.id,
        seq: seq,
        at: nowIso,
        runId: run.runId,
        status: 'interrupted',
        error: { code: ERR.EINTERRUPTED }
      });
      actions.push({ type: 'run.finished', runId: run.runId, seq: seq, status: 'interrupted' });
    }

    // 2) assistant.message 的 toolCalls 缺 tool.result：按 call 顺序补未知结果。
    //    不自动判成功，也不重放工具。
    var proj = projectEvents(list);
    var pendingByCall = Object.create(null);
    var expected = [];
    for (var mi = 0; mi < proj.messages.length; mi++) {
      var m = proj.messages[mi];
      if (m.role === 'assistant' && Array.isArray(m.toolCalls)) {
        for (var ci = 0; ci < m.toolCalls.length; ci++) {
          var call = m.toolCalls[ci];
          var callId = call && call.callId;
          if (!callId) continue;
          var entry = {
            callId: callId,
            name: call.name || '',
            runId: m.runId,
            assistantSeq: m.seq,
            resolved: false
          };
          expected.push(entry);
          if (!pendingByCall[callId]) pendingByCall[callId] = [];
          pendingByCall[callId].push(entry);
        }
      } else if (m.role === 'tool' && m.toolCallId) {
        var stack = pendingByCall[m.toolCallId];
        if (stack && stack.length) {
          var matched = stack.pop();
          matched.resolved = true;
        }
      }
    }
    for (var ei = 0; ei < expected.length; ei++) {
      var item = expected[ei];
      if (item.resolved) continue;
      seq += 1;
      var resultEvent = {
        type: 'tool.result',
        sessionId: session.id,
        seq: seq,
        at: nowIso,
        callId: item.callId,
        toolCallId: item.callId,
        name: item.name,
        ok: false,
        content: MISSING_TOOL_RESULT_MESSAGE,
        error: { code: ERR.EUNKNOWN, message: MISSING_TOOL_RESULT_MESSAGE },
        recovered: true,
        assistantSeq: item.assistantSeq
      };
      if (item.runId !== undefined && item.runId !== null) resultEvent.runId = item.runId;
      appended.push(resultEvent);
      actions.push({
        type: 'tool.result',
        callId: item.callId,
        name: item.name,
        seq: seq,
        recovered: true
      });
    }

    // 3) 活跃/残留状态归一：不恢复流式，不伪造运行。
    //    选择 'interrupted' 作为统一的可显示状态；下一次新 run 由调用方
    //    updateSession 覆盖成 running。
    var nextStatus = session.status;
    if ((openRuns.length > 0 || isActiveStatus(session.status)) && nextStatus !== 'interrupted') {
      actions.push({ type: 'session.status', from: session.status, to: 'interrupted' });
      nextStatus = 'interrupted';
    }

    // lastSeq 自愈：若 session.lastSeq 落后于实际最大 seq，至少抬到 baseSeq。
    var newLastSeq = seq;
    if (originalLastSeq !== baseSeq) {
      actions.push({ type: 'session.lastSeq', from: originalRaw, to: newLastSeq });
    } else if (appended.length === 0 && originalRaw !== newLastSeq) {
      actions.push({ type: 'session.lastSeq', from: originalRaw, to: newLastSeq });
    }

    return {
      appended: appended,
      actions: actions,
      lastSeq: newLastSeq,
      status: nextStatus
    };
  }

  /* ------------------------------------------------------------------ *
   * 会话记录校验/构造
   * ------------------------------------------------------------------ */

  function buildSessionRecord(input, now, parent) {
    var id;
    if (input.id !== undefined && input.id !== null) {
      id = optionalIdOf(input.id, 'id');
      if (!id) throw AG.makeError(ERR.EINVAL, '会话 id 不能为空');
    } else {
      id = AG.uid('sess');
    }

    var title = input.title === undefined || input.title === null ? DEFAULT_TITLE : input.title;
    if (typeof title !== 'string') throw AG.makeError(ERR.EINVAL, 'title 必须是字符串');

    var pinned = input.pinned === undefined ? false : input.pinned;
    if (typeof pinned !== 'boolean') throw AG.makeError(ERR.EINVAL, 'pinned 必须是布尔值');

    var archived = input.archived === undefined ? false : input.archived;
    if (typeof archived !== 'boolean') throw AG.makeError(ERR.EINVAL, 'archived 必须是布尔值');

    var parentSessionId = optionalIdOf(input.parentSessionId, 'parentSessionId');

    var depth;
    if (input.depth !== undefined && input.depth !== null) {
      if (!isNonNegInt(input.depth)) throw AG.makeError(ERR.EINVAL, 'depth 必须是非负整数');
      depth = input.depth;
    } else if (parent) {
      depth = (isNonNegInt(parent.depth) ? parent.depth : 0) + 1;
    } else {
      depth = 0;
    }

    var rootSessionId = optionalIdOf(input.rootSessionId, 'rootSessionId');
    if (!rootSessionId) {
      rootSessionId = parent
        ? String(parent.rootSessionId || parent.id || id)
        : id;
    }

    var status = input.status === undefined || input.status === null ? 'idle' : input.status;
    if (typeof status !== 'string' || !status) throw AG.makeError(ERR.EINVAL, 'status 必须是非空字符串');

    var rec = {
      id: id,
      title: title,
      createdAt: now,
      updatedAt: now,
      pinned: pinned,
      archived: archived,
      rootSessionId: rootSessionId,
      parentSessionId: parentSessionId,
      depth: depth,
      status: status,
      lastSeq: 0
    };

    var optionalStringFields = ['runId', 'provider', 'model', 'workspaceId'];
    for (var i = 0; i < optionalStringFields.length; i++) {
      var key = optionalStringFields[i];
      var val = input[key];
      if (val === undefined || val === null) continue;
      if (typeof val !== 'string') throw AG.makeError(ERR.EINVAL, key + ' 必须是字符串');
      rec[key] = val;
    }

    if (input.meta !== undefined && input.meta !== null) {
      if (!AG.isPlainObject(input.meta)) throw AG.makeError(ERR.EINVAL, 'meta 必须是对象');
      rec.meta = AG.cloneJson(input.meta);
    }

    return rec;
  }

  function applySessionPatch(current, patch, now) {
    if (!AG.isPlainObject(patch)) throw AG.makeError(ERR.EINVAL, 'patch 必须是对象');
    var next = AG.cloneJson(current);

    if (patch.title !== undefined) {
      if (typeof patch.title !== 'string') throw AG.makeError(ERR.EINVAL, 'title 必须是字符串');
      next.title = patch.title;
    }
    if (patch.pinned !== undefined) {
      if (typeof patch.pinned !== 'boolean') throw AG.makeError(ERR.EINVAL, 'pinned 必须是布尔值');
      next.pinned = patch.pinned;
    }
    if (patch.archived !== undefined) {
      if (typeof patch.archived !== 'boolean') throw AG.makeError(ERR.EINVAL, 'archived 必须是布尔值');
      next.archived = patch.archived;
    }
    if (patch.status !== undefined) {
      if (typeof patch.status !== 'string' || !patch.status) {
        throw AG.makeError(ERR.EINVAL, 'status 必须是非空字符串');
      }
      next.status = patch.status;
    }

    var optionalStringFields = ['provider', 'model', 'workspaceId', 'runId'];
    for (var i = 0; i < optionalStringFields.length; i++) {
      var key = optionalStringFields[i];
      if (patch[key] === undefined) continue;
      if (patch[key] === null) {
        delete next[key];
        continue;
      }
      if (typeof patch[key] !== 'string') throw AG.makeError(ERR.EINVAL, key + ' 必须是字符串或 null');
      next[key] = patch[key];
    }

    if (patch.meta !== undefined) {
      if (patch.meta === null) {
        delete next.meta;
      } else {
        if (!AG.isPlainObject(patch.meta)) throw AG.makeError(ERR.EINVAL, 'meta 必须是对象或 null');
        next.meta = AG.cloneJson(patch.meta);
      }
    }
    /*
     * 原子合并写入 meta：在当前事务里读取最新 meta 后浅合并单个/多个键，
     * 避免调用方 read-modify-write 覆盖并发写入的工作区绑定、授权或会话级开关。
     */
    if (patch.metaPatch !== undefined) {
      if (!AG.isPlainObject(patch.metaPatch)) {
        throw AG.makeError(ERR.EINVAL, 'metaPatch 必须是对象');
      }
      var mergedMeta = AG.isPlainObject(next.meta) ? AG.cloneJson(next.meta) : {};
      var metaPatchKeys = Object.keys(patch.metaPatch);
      for (var mpi = 0; mpi < metaPatchKeys.length; mpi++) {
        var mpk = metaPatchKeys[mpi];
        if (patch.metaPatch[mpk] === undefined) continue;
        mergedMeta[mpk] = AG.cloneJson(patch.metaPatch[mpk]);
      }
      next.meta = mergedMeta;
    }

    // 内部字段永不接受覆盖；lastSeq 用当前事务里的值，避免旧的补丁覆盖并发 append。
    next.lastSeq = isNonNegInt(current.lastSeq) ? current.lastSeq : 0;
    next.id = current.id;
    next.createdAt = current.createdAt;
    next.rootSessionId = current.rootSessionId;
    next.parentSessionId = current.parentSessionId;
    next.depth = current.depth;
    next.updatedAt = now;
    return next;
  }

  function prepareEvent(sessionId, event, seq, at) {
    if (!AG.isPlainObject(event)) throw AG.makeError(ERR.EINVAL, 'event 必须是对象');
    if (typeof event.type !== 'string' || !event.type.trim()) {
      throw AG.makeError(ERR.EINVAL, 'event.type 必须是非空字符串');
    }
    var ev = AG.cloneJson(event);
    ev.sessionId = sessionId;
    ev.seq = seq;
    ev.at = at;
    return ev;
  }

  function normalizeAfterSeq(v) {
    var n = Number(v);
    if (!isFinite(n) || n <= 0) return 0;
    return Math.floor(n);
  }

  /* ------------------------------------------------------------------ *
   * IndexedDB 小工具
   * ------------------------------------------------------------------ */

  function idbRequest(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () {
        reject(request.error || AG.makeError(ERR.EIO, 'IndexedDB 请求失败'));
      };
    });
  }

  /*
   * 在一个事务里执行 fn(tx)。fn 里只 await IDB 请求（不要 await 定时器/
   * fetch 等非 IDB Promise，否则事务会提前提交）。
   */
  function runTx(db, stores, mode, fn) {
    return new Promise(function (resolve, reject) {
      var tx;
      try {
        tx = db.transaction(stores, mode);
      } catch (e) {
        reject(AG.asError(e));
        return;
      }
      var settled = false;
      var result;
      function fail(err) {
        if (settled) return;
        settled = true;
        reject(AG.asError(err));
      }
      tx.oncomplete = function () {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      tx.onabort = function () {
        if (settled) return;
        settled = true;
        reject(AG.asError(tx.error || AG.makeError(ERR.EIO, 'IndexedDB 事务中止')));
      };
      // 单个请求的错误通过 promise 传播；事务会自行 abort。
      tx.onerror = function () {};
      Promise.resolve().then(function () {
        return fn(tx);
      }).then(function (value) {
        result = value;
      }, function (err) {
        try { tx.abort(); } catch (_e) { /* already completed */ }
        fail(err);
      });
    });
  }

  /*
   * 读某会话事件，按 [sessionId, seq] 升序。
   *
   * 注意：openCursor(query) 的 query 是“范围”；直接传 key 只匹配那一个 key，
   * 不会从该 key 往后遍历。因此优先用 IDBKeyRange.lowerBound 建范围；
   * 注入环境没有 IDBKeyRange 时退化为全表游标并跳过其他会话。
   */
  function readSessionEvents(store, sessionId, afterSeq, keyRange) {
    var after = normalizeAfterSeq(afterSeq);
    var query = null;
    if (keyRange && typeof keyRange.lowerBound === 'function') {
      try { query = keyRange.lowerBound([sessionId, after + 1]); } catch (_e) { query = null; }
    }
    return new Promise(function (resolve, reject) {
      var out = [];
      var request;
      try {
        request = query ? store.openCursor(query) : store.openCursor();
      } catch (e) {
        reject(e);
        return;
      }
      var usedRange = !!query;
      var started = false;
      request.onsuccess = function () {
        var cursor = request.result;
        if (!cursor) { resolve(out); return; }
        var key = cursor.key;
        if (!Array.isArray(key)) { cursor.continue(); return; }
        if (key[0] !== sessionId) {
          if (usedRange || started) { resolve(out); return; }
          cursor.continue();
          return;
        }
        started = true;
        if (typeof key[1] !== 'number' || key[1] <= after) {
          cursor.continue();
          return;
        }
        out.push(cursor.value);
        cursor.continue();
      };
      request.onerror = function () {
        reject(request.error || AG.makeError(ERR.EIO, '读取会话事件失败'));
      };
    });
  }

  function deleteSessionEvents(store, sessionId, keyRange) {
    var query = null;
    if (keyRange && typeof keyRange.lowerBound === 'function') {
      try { query = keyRange.lowerBound([sessionId]); } catch (_e) { query = null; }
    }
    return new Promise(function (resolve, reject) {
      var request;
      try {
        request = query ? store.openCursor(query) : store.openCursor();
      } catch (e) {
        reject(e);
        return;
      }
      var usedRange = !!query;
      request.onerror = function () {
        reject(request.error || AG.makeError(ERR.EIO, '删除会话事件失败'));
      };
      request.onsuccess = function () {
        var cursor = request.result;
        if (!cursor) { resolve(); return; }
        var key = cursor.key;
        if (!Array.isArray(key)) { cursor.continue(); return; }
        if (key[0] !== sessionId) {
          if (usedRange) { resolve(); return; }
          cursor.continue();
          return;
        }
        var delReq;
        try {
          delReq = cursor.delete();
        } catch (e) {
          reject(e);
          return;
        }
        delReq.onsuccess = function () { cursor.continue(); };
        delReq.onerror = function () {
          reject(delReq.error || AG.makeError(ERR.EIO, '删除会话事件失败'));
        };
      };
    });
  }

  /* ------------------------------------------------------------------ *
   * SessionStore
   * ------------------------------------------------------------------ */

  function SessionStore(backend, dbName, idb, keyRange) {
    this._backend = backend;
    this._dbName = dbName;
    this._indexedDB = idb || null;
    this._keyRange = keyRange || null;
    this._db = null;
    this._opening = null;
    this._opened = false;
    this._sessions = backend === 'memory' ? new Map() : null;
    this._events = backend === 'memory' ? new Map() : null;
    this._locks = backend === 'memory' ? new Map() : null;
    if (backend === 'memory') {
      // 按会话串行化 append/update/delete/repair/create 同一 id。
      this._lockRun = function (key, fn) {
        var self = this;
        var table = this._locks;
        var prev = table.get(key) || Promise.resolve();
        var next = prev.then(function () { return fn(); }, function () { return fn(); });
        var tail = next.then(function () {}, function () {});
        table.set(key, tail);
        tail.then(function () {
          if (table.get(key) === tail) table.delete(key);
        });
        return next;
      };
    }
  }

  SessionStore.prototype._ensureDb = function () {
    if (this._db) return Promise.resolve(this._db);
    if (this._opening) return this._opening;
    var self = this;
    var idb = this._indexedDB;
    if (!idb || typeof idb.open !== 'function') {
      return Promise.reject(AG.makeError(ERR.EIO,
        'IndexedDB 不可用：idb 后端需要 indexedDB，不会静默退化为内存'));
    }
    var p = new Promise(function (resolve, reject) {
      var request;
      try {
        request = idb.open(self._dbName, DB_VERSION);
      } catch (e) {
        reject(AG.asError(e));
        return;
      }
      var settled = false;

      request.onupgradeneeded = function () {
        try {
          var db = request.result;
          if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
            db.createObjectStore(STORE_SESSIONS, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(STORE_EVENTS)) {
            db.createObjectStore(STORE_EVENTS);
          }
        } catch (e) {
          try {
            if (request.transaction) request.transaction.abort();
          } catch (_e) { /* ignore */ }
          if (!settled) {
            settled = true;
            self._opening = null;
            reject(AG.asError(e));
          }
        }
      };

      request.onsuccess = function () {
        var db = request.result;
        if (settled) {
          try { db.close(); } catch (_e) { /* ignore */ }
          return;
        }
        settled = true;
        if (!db.objectStoreNames.contains(STORE_SESSIONS) ||
          !db.objectStoreNames.contains(STORE_EVENTS)) {
          try { db.close(); } catch (_e) { /* ignore */ }
          self._opening = null;
          reject(AG.makeError(ERR.EIO,
            'IndexedDB 库 ' + self._dbName + ' 缺少 sessions/events 存储，拒绝继续'));
          return;
        }
        self._db = db;
        self._opening = null;
        try {
          db.onversionchange = function () {
            try { db.close(); } catch (_e) { /* ignore */ }
            if (self._db === db) self._db = null;
          };
          db.onclose = function () {
            if (self._db === db) self._db = null;
          };
        } catch (_e) { /* ignore */ }
        resolve(db);
      };

      request.onerror = function () {
        if (settled) return;
        settled = true;
        self._opening = null;
        reject(AG.asError(request.error || AG.makeError(ERR.EIO, '无法打开 IndexedDB')));
      };

      // 其他标签页占着旧版本时会 blocked；明确失败，不悬挂。
      request.onblocked = function () {
        if (settled) return;
        settled = true;
        self._opening = null;
        reject(AG.makeError(ERR.EIO,
          'IndexedDB 打开被阻塞（请关闭占用该数据库的其他页面后重试）'));
      };
    });
    this._opening = p;
    p.catch(function () {
      if (self._opening === p) self._opening = null;
    });
    return p;
  };

  SessionStore.prototype._ready = async function () {
    if (this._backend === 'memory') {
      this._opened = true;
      return null;
    }
    return this._ensureDb();
  };

  SessionStore.prototype.open = async function () {
    await this._ready();
    return this;
  };

  SessionStore.prototype.close = async function () {
    if (this._backend === 'memory') {
      this._opened = false;
      return this;
    }
    var opening = this._opening;
    if (opening) {
      try { await opening; } catch (_e) { /* 打开失败时只需清理状态 */ }
    }
    var db = this._db;
    this._db = null;
    if (db) {
      try { db.close(); } catch (_e) { /* ignore */ }
    }
    return this;
  };

  SessionStore.prototype.createSession = async function (input) {
    if (input === undefined || input === null) input = {};
    if (!AG.isPlainObject(input)) throw AG.makeError(ERR.EINVAL, 'createSession input 必须是对象');
    var inputCopy = AG.cloneJson(input);
    var id = optionalIdOf(inputCopy.id, 'id') || AG.uid('sess');
    inputCopy.id = id;

    await this._ready();

    if (this._backend === 'memory') {
      var self = this;
      return this._lockRun(id, async function () {
        if (self._sessions.has(id)) {
          throw AG.makeError(ERR.EEXIST, '会话已存在: ' + id, { id: id });
        }
        var parent = null;
        if (inputCopy.parentSessionId !== undefined &&
          inputCopy.parentSessionId !== null && inputCopy.parentSessionId !== '') {
          parent = self._sessions.get(String(inputCopy.parentSessionId)) || null;
        }
        var rec = buildSessionRecord(inputCopy, AG.nowIso(), parent);
        self._sessions.set(rec.id, rec);
        if (!self._events.has(rec.id)) self._events.set(rec.id, []);
        return AG.cloneJson(rec);
      });
    }

    var db = await this._ready();
    return runTx(db, [STORE_SESSIONS], 'readwrite', async function (tx) {
      var store = tx.objectStore(STORE_SESSIONS);
      var existing = await idbRequest(store.get(id));
      if (existing) throw AG.makeError(ERR.EEXIST, '会话已存在: ' + id, { id: id });
      var parent = null;
      if (inputCopy.parentSessionId !== undefined &&
        inputCopy.parentSessionId !== null && inputCopy.parentSessionId !== '') {
        parent = await idbRequest(store.get(String(inputCopy.parentSessionId)));
        if (parent === undefined) parent = null;
      }
      var rec = buildSessionRecord(inputCopy, AG.nowIso(), parent);
      await idbRequest(store.add(rec));
      return AG.cloneJson(rec);
    });
  };

  SessionStore.prototype.getSession = async function (id) {
    var sid = sessionIdOf(id);
    await this._ready();
    if (!sid) return null;
    if (this._backend === 'memory') {
      var s = this._sessions.get(sid);
      return s ? AG.cloneJson(s) : null;
    }
    var db = this._db;
    return runTx(db, [STORE_SESSIONS], 'readonly', async function (tx) {
      var rec = await idbRequest(tx.objectStore(STORE_SESSIONS).get(sid));
      return rec ? AG.cloneJson(rec) : null;
    });
  };

  SessionStore.prototype.listSessions = async function (opts) {
    if (opts === undefined || opts === null) opts = {};
    if (!AG.isPlainObject(opts)) throw AG.makeError(ERR.EINVAL, 'listSessions opts 必须是对象');
    var includeArchived = opts.includeArchived === true;
    var includeSubagents = opts.includeSubagents === true;
    await this._ready();
    if (this._backend === 'memory') {
      return selectSessions(Array.from(this._sessions.values()), includeArchived, includeSubagents);
    }
    var db = this._db;
    return runTx(db, [STORE_SESSIONS], 'readonly', async function (tx) {
      var all = await idbRequest(tx.objectStore(STORE_SESSIONS).getAll());
      return selectSessions(all, includeArchived, includeSubagents);
    });
  };

  SessionStore.prototype.listChildren = async function (id) {
    var sid = sessionIdOf(id);
    await this._ready();
    if (!sid) return [];
    var all;
    if (this._backend === 'memory') {
      all = Array.from(this._sessions.values());
    } else {
      var db = this._db;
      all = await runTx(db, [STORE_SESSIONS], 'readonly', async function (tx) {
        return await idbRequest(tx.objectStore(STORE_SESSIONS).getAll());
      });
    }
    var out = [];
    for (var i = 0; i < all.length; i++) {
      var s = all[i];
      if (s && s.parentSessionId === sid) out.push(AG.cloneJson(s));
    }
    out.sort(compareSessions);
    return out;
  };

  SessionStore.prototype.updateSession = async function (id, patch) {
    var sid = requireSessionId(id);
    if (!AG.isPlainObject(patch)) throw AG.makeError(ERR.EINVAL, 'updateSession patch 必须是对象');
    await this._ready();

    if (this._backend === 'memory') {
      var self = this;
      var patchCopy = AG.cloneJson(patch);
      return this._lockRun(sid, async function () {
        var current = self._sessions.get(sid);
        if (!current) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sid, { id: sid });
        var next = applySessionPatch(current, patchCopy, AG.nowIso());
        self._sessions.set(sid, next);
        return AG.cloneJson(next);
      });
    }

    var db = this._db;
    return runTx(db, [STORE_SESSIONS], 'readwrite', async function (tx) {
      var store = tx.objectStore(STORE_SESSIONS);
      var current = await idbRequest(store.get(sid));
      if (!current) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sid, { id: sid });
      var next = applySessionPatch(current, patch, AG.nowIso());
      await idbRequest(store.put(next));
      return AG.cloneJson(next);
    });
  };

  SessionStore.prototype.deleteSession = async function (id, opts) {
    var sid = sessionIdOf(id);
    if (!sid) return false;
    if (opts === undefined || opts === null) opts = {};
    if (!AG.isPlainObject(opts)) throw AG.makeError(ERR.EINVAL, 'deleteSession opts 必须是对象');
    if (opts.cascade !== undefined && typeof opts.cascade !== 'boolean') {
      throw AG.makeError(ERR.EINVAL, 'cascade 必须是布尔值');
    }
    var cascade = opts.cascade !== false;

    await this._ready();

    if (this._backend === 'memory') {
      var self = this;
      return this._lockRun(sid, async function () {
        var current = self._sessions.get(sid);
        if (!current) return false;
        if (isActiveStatus(current.status)) {
          throw AG.makeError(ERR.EINVAL,
            '会话正在运行或等待，不能删除；请先停止/修复会话', { id: sid, status: current.status });
        }
        if (cascade) self._events.delete(sid);
        self._sessions.delete(sid);
        return true;
      });
    }

    var db = this._db;
    var keyRange = this._keyRange;
    return runTx(db, [STORE_SESSIONS, STORE_EVENTS], 'readwrite', async function (tx) {
      var sessions = tx.objectStore(STORE_SESSIONS);
      var events = tx.objectStore(STORE_EVENTS);
      var current = await idbRequest(sessions.get(sid));
      if (!current) return false;
      if (isActiveStatus(current.status)) {
        throw AG.makeError(ERR.EINVAL,
          '会话正在运行或等待，不能删除；请先停止/修复会话', { id: sid, status: current.status });
      }
      if (cascade) await deleteSessionEvents(events, sid, keyRange);
      await idbRequest(sessions.delete(sid));
      return true;
    });
  };

  SessionStore.prototype.appendEvent = async function (sessionId, event) {
    var sid = requireSessionId(sessionId);
    // 输入校验先做，失败不触碰任何记录。
    if (!AG.isPlainObject(event)) throw AG.makeError(ERR.EINVAL, 'event 必须是对象');
    if (typeof event.type !== 'string' || !event.type.trim()) {
      throw AG.makeError(ERR.EINVAL, 'event.type 必须是非空字符串');
    }
    var eventCopy = AG.cloneJson(event);
    await this._ready();

    if (this._backend === 'memory') {
      var self = this;
      return this._lockRun(sid, async function () {
        var session = self._sessions.get(sid);
        if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sid, { id: sid });
        var seq = (isNonNegInt(session.lastSeq) ? session.lastSeq : 0) + 1;
        var at = AG.nowIso();
        var ev = prepareEvent(sid, eventCopy, seq, at);
        var list = self._events.get(sid);
        if (!list) {
          list = [];
          self._events.set(sid, list);
        }
        list.push(ev);
        session.lastSeq = seq;
        session.updatedAt = at;
        return AG.cloneJson(ev);
      });
    }

    var db = this._db;
    return runTx(db, [STORE_SESSIONS, STORE_EVENTS], 'readwrite', async function (tx) {
      var sessions = tx.objectStore(STORE_SESSIONS);
      var events = tx.objectStore(STORE_EVENTS);
      var session = await idbRequest(sessions.get(sid));
      if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sid, { id: sid });
      var seq = (isNonNegInt(session.lastSeq) ? session.lastSeq : 0) + 1;
      var at = AG.nowIso();
      var ev = prepareEvent(sid, eventCopy, seq, at);
      // 先写事件再写会话；同一事务内任一步失败都会整体回滚，
      // 所以 appendEvent 失败不会留下更大的 lastSeq。
      await idbRequest(events.add(ev, [sid, seq]));
      session.lastSeq = seq;
      session.updatedAt = at;
      await idbRequest(sessions.put(session));
      return AG.cloneJson(ev);
    });
  };

  SessionStore.prototype.listEvents = async function (sessionId, opts) {
    var sid = sessionIdOf(sessionId);
    if (opts === undefined || opts === null) opts = {};
    var afterSeq = normalizeAfterSeq(opts.afterSeq);
    await this._ready();
    if (!sid) return [];

    if (this._backend === 'memory') {
      var all = this._events.get(sid) || [];
      var out = [];
      for (var i = 0; i < all.length; i++) {
        var ev = all[i];
        if (!ev || typeof ev.seq !== 'number' || !isFinite(ev.seq) || ev.seq <= afterSeq) continue;
        out.push(AG.cloneJson(ev));
      }
      out.sort(function (a, b) { return a.seq - b.seq; });
      return out;
    }

    var db = this._db;
    var keyRange = this._keyRange;
    return runTx(db, [STORE_EVENTS], 'readonly', async function (tx) {
      var events = await readSessionEvents(tx.objectStore(STORE_EVENTS), sid, afterSeq, keyRange);
      var result = [];
      for (var j = 0; j < events.length; j++) result.push(AG.cloneJson(events[j]));
      return result;
    });
  };

  SessionStore.prototype.getProjection = async function (sessionId) {
    var sid = sessionIdOf(sessionId);
    await this._ready();
    if (!sid) return null;

    if (this._backend === 'memory') {
      var session = this._sessions.get(sid);
      if (!session) return null;
      var events = this._events.get(sid) || [];
      var projection = projectEvents(events);
      return {
        session: AG.cloneJson(session),
        messages: projection.messages,
        todos: projection.todos,
        goal: projection.goal,
        subagents: projection.subagents,
        teamTasks: projection.teamTasks,
        teamMode: projection.teamMode,
        runs: projection.runs,
        lastSeq: projection.lastSeq
      };
    }

    var db = this._db;
    var keyRange = this._keyRange;
    return runTx(db, [STORE_SESSIONS, STORE_EVENTS], 'readonly', async function (tx) {
      var session = await idbRequest(tx.objectStore(STORE_SESSIONS).get(sid));
      if (!session) return null;
      var events = await readSessionEvents(tx.objectStore(STORE_EVENTS), sid, 0, keyRange);
      var projection = projectEvents(events);
      return {
        session: AG.cloneJson(session),
        messages: projection.messages,
        todos: projection.todos,
        goal: projection.goal,
        subagents: projection.subagents,
        teamTasks: projection.teamTasks,
        teamMode: projection.teamMode,
        runs: projection.runs,
        lastSeq: projection.lastSeq
      };
    });
  };

  SessionStore.prototype.repair = async function (sessionId) {
    var sid = requireSessionId(sessionId);
    await this._ready();

    if (this._backend === 'memory') {
      var self = this;
      return this._lockRun(sid, async function () {
        var session = self._sessions.get(sid);
        if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sid, { id: sid });
        var events = self._events.get(sid) || [];
        var now = AG.nowIso();
        var plan = planRepair(session, events, now);
        if (plan.actions.length === 0) {
          return { session: AG.cloneJson(session), repaired: false, actions: [] };
        }
        var next = AG.cloneJson(session);
        next.lastSeq = plan.lastSeq;
        next.status = plan.status;
        next.updatedAt = now;
        if (plan.appended.length > 0) {
          var list = self._events.get(sid);
          if (!list) {
            list = [];
            self._events.set(sid, list);
          }
          for (var i = 0; i < plan.appended.length; i++) list.push(plan.appended[i]);
        }
        self._sessions.set(sid, next);
        return {
          session: AG.cloneJson(next),
          repaired: true,
          actions: plan.actions
        };
      });
    }

    var db = this._db;
    var keyRange = this._keyRange;
    return runTx(db, [STORE_SESSIONS, STORE_EVENTS], 'readwrite', async function (tx) {
      var sessions = tx.objectStore(STORE_SESSIONS);
      var eventsStore = tx.objectStore(STORE_EVENTS);
      var session = await idbRequest(sessions.get(sid));
      if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sid, { id: sid });
      var events = await readSessionEvents(eventsStore, sid, 0, keyRange);
      var now = AG.nowIso();
      var plan = planRepair(session, events, now);
      if (plan.actions.length === 0) {
        return { session: AG.cloneJson(session), repaired: false, actions: [] };
      }
      var next = AG.cloneJson(session);
      next.lastSeq = plan.lastSeq;
      next.status = plan.status;
      next.updatedAt = now;
      for (var i = 0; i < plan.appended.length; i++) {
        var ev = plan.appended[i];
        await idbRequest(eventsStore.add(ev, [sid, ev.seq]));
      }
      await idbRequest(sessions.put(next));
      return {
        session: AG.cloneJson(next),
        repaired: true,
        actions: plan.actions
      };
    });
  };

  /* ------------------------------------------------------------------ *
   * 导出
   * ------------------------------------------------------------------ */

  function createSessionStore(opts) {
    if (opts === undefined || opts === null) opts = {};
    if (!AG.isPlainObject(opts)) throw AG.makeError(ERR.EINVAL, 'createSessionStore opts 必须是对象');
    var backend = opts.backend === undefined || opts.backend === null ? 'idb' : opts.backend;
    if (backend !== 'idb' && backend !== 'memory') {
      throw AG.makeError(ERR.EINVAL, "backend 必须是 'idb' 或 'memory'", { backend: opts.backend });
    }
    var dbName = (typeof opts.dbName === 'string' && opts.dbName) ? opts.dbName : DEFAULT_DB_NAME;
    var idb = null;
    var keyRange = null;
    if (backend === 'idb') {
      idb = opts.indexedDB !== undefined
        ? opts.indexedDB
        : (typeof globalThis !== 'undefined' ? globalThis.indexedDB : undefined);
      if (!idb || typeof idb.open !== 'function') {
        throw AG.makeError(ERR.EIO,
          'IndexedDB 不可用：idb 后端需要 indexedDB（不会静默退化为内存）');
      }
      keyRange = opts.IDBKeyRange !== undefined
        ? opts.IDBKeyRange
        : (typeof globalThis !== 'undefined' ? globalThis.IDBKeyRange : undefined);
      if (!keyRange || typeof keyRange.lowerBound !== 'function') keyRange = null;
    }
    return new SessionStore(backend, dbName, idb, keyRange);
  }

  AG.createSessionStore = createSessionStore;
  AG.projectEvents = projectEvents;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
