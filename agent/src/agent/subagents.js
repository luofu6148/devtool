(function (AG) {
  'use strict';

  /*
   * 子代理核心管理器（A2.1 / 2.0.0-beta.1）。
   *
   * 只做“子代理 job 的记录/预算/路由”：子会话、子 run 全部走同一个
   * session-store 和 AgentService/loop，不创建第二套执行器或审批。
   *
   * 公开接口：
   *  - AG.createSubagentManager({ store, service, maxDepth?, maxChildrenPerParent?,
   *      maxTurnsPerChild?, maxMessagesPerSession?, maxMessageChars?,
   *      maxMessagesPerPair?, maxTotalMessageChars?, timeBudgetMs?,
   *      tokenBudget?, maxTurnsPerChild?, pollMs?, cancelTimeoutMs?, resultSummaryMaxChars? })
   *      tokenBudget 按子代理会话累计的有效 tokens 计：
   *      uncachedInputTokens + outputTokens（缓存命中不占预算；默认 0=不限，只有显式配置才启用硬预算）。
   *      tokenBudget 会同步给 service/loop，在模型 step 边界检查并停止新请求。
   *  - spawn({ parentSessionId, parentAgentId, brief, title? })
   *  - fork({ parentSessionId, parentAgentId, brief, title? })
   *  - handleRunStart(payload) / handleRunFinish(payload)
   *  - cancel(jobId, opts?)              // opts.byModel 仅记录取消来源
   *  - sendMessage({ fromSessionId, fromAgentId, to, toSessionId?, content })
   *  - listTasks(parentSessionId?) / getTask(jobId) / getChildSessionId(jobId)
   *  - on(name, fn) / off(name, fn) / emit(name, payload)
   *  - dispose()
   *
   * 事件：
   *  - 父会话追加 subagent.started / subagent.updated，并 emit session:event；
   *  - 完成通知只调用 service.notifySubagentFinished（由 service 写 subagent.finished）；
   *  - AI 互聊只调用 service.notifyAgentMessage（由 service 写接收者消息）；
   *  - 管理器本地事件 task:update / task:finished 方便调用方观察，不参与持久化。
   */

  var ERR = AG.ERR;
  var TERMINAL = { done: true, error: true, cancelled: true };
  var DEFAULT_MAX_DEPTH = 1;
  // DSH 默认 maxActiveSubagents=8；当前 maxDepth=1，即每个会话树最多 8 个直接队友。
  var DEFAULT_MAX_CHILDREN = 8;
  // 轮次默认不限（0=不限）；只有显式 maxTurnsPerChild > 0 才按 run 次数限制。
  var DEFAULT_MAX_TURNS = 0;
  var DEFAULT_MAX_MESSAGES = 8;
  var DEFAULT_MAX_MESSAGE_CHARS = 4000;
  var DEFAULT_MAX_MESSAGES_PER_PAIR = 4;
  // 子代理默认不设时间上限（0=不限）；只有会话设置或显式 options.timeBudgetMs > 0 才计时。
  var DEFAULT_TIME_BUDGET_MS = 0;
  var MAX_TIME_BUDGET_MS = 86400000;
  var DEFAULT_TOKEN_BUDGET = 0;
  var DEFAULT_POLL_MS = 100;
  var DEFAULT_CANCEL_TIMEOUT_MS = 500;
  var DEFAULT_RESULT_SUMMARY_CHARS = 4000;
  var NOTICE_MAX_CHARS = 4000;
  var TITLE_MAX_CHARS = 60;

  function mkError(codeKey, message, extra) {
    var code = (ERR && ERR[codeKey]) || codeKey;
    return AG.makeError(code, message, extra);
  }

  function isPlainObject(v) {
    if (typeof AG.isPlainObject === 'function') return AG.isPlainObject(v);
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  function clone(v) {
    if (typeof AG.cloneJson === 'function') return AG.cloneJson(v);
    if (v == null) return v;
    try { return JSON.parse(JSON.stringify(v)); } catch (_e) { return v; }
  }

  function isNonNegInt(v) {
    return typeof v === 'number' && isFinite(v) && v >= 0 && Math.floor(v) === v;
  }

  function countOption(v, fallback, allowZero) {
    if (v === undefined || v === null || v === '') return fallback;
    var n = Number(v);
    if (!isFinite(n) || n < 0) return fallback;
    n = Math.floor(n);
    if (!allowZero && n <= 0) return fallback;
    return n;
  }

  /*
   * 时间上限：默认 0（不限）；显式 options.timeBudgetMs 用于兜底/测试，
   * 允许 0 或 1..86400000 的整数（会话设置对用户侧另有限制 1000..86400000）。
   */
  function normalizeTimeBudgetOption(v) {
    if (v === undefined || v === null || v === '') return DEFAULT_TIME_BUDGET_MS;
    if (typeof v !== 'number' || !isFinite(v) || Math.floor(v) !== v) {
      throw mkError('EINVAL', 'timeBudgetMs 必须是整数（0 或 1..' + MAX_TIME_BUDGET_MS + '）', { field: 'timeBudgetMs' });
    }
    if (v < 0 || v > MAX_TIME_BUDGET_MS) {
      throw mkError('EINVAL', 'timeBudgetMs 超出范围（0 或 1..' + MAX_TIME_BUDGET_MS + '）', { field: 'timeBudgetMs' });
    }
    return v;
  }

  function readSessionTimeLimit(meta) {
    if (!isPlainObject(meta)) return 0;
    var v = meta.subagentTimeLimitMs;
    if (typeof v !== 'number' || !isFinite(v) || Math.floor(v) !== v) return 0;
    if (v < 1000 || v > MAX_TIME_BUDGET_MS) return 0;
    return v;
  }

  function nowIso() {
    if (typeof AG.nowIso === 'function') return AG.nowIso();
    return new Date().toISOString();
  }

  function truncateText(text, maxChars) {
    var s = text == null ? '' : String(text);
    var max = Math.max(0, Number(maxChars) || 0);
    if (typeof AG.truncateText === 'function') return AG.truncateText(s, max).text;
    return s.length <= max ? s : s.slice(0, max);
  }

  function deriveTitleFromBrief(brief) {
    var s = String(brief == null ? '' : brief).replace(/\s+/g, ' ').trim();
    if (!s) return '子代理任务';
    if (s.length <= TITLE_MAX_CHARS) return s;
    return s.slice(0, TITLE_MAX_CHARS) + '…';
  }

  function snapshotError(err) {
    if (err == null) return null;
    if (typeof err === 'string') return { code: (ERR && ERR.EIO) || 'EIO', message: err };
    if (typeof err !== 'object') return { code: (ERR && ERR.EIO) || 'EIO', message: String(err) };
    var out = {
      code: err.code ? String(err.code) : ((ERR && ERR.EIO) || 'EIO'),
      message: err.message != null ? String(err.message) : describeError(err)
    };
    if (err.reason !== undefined) out.reason = err.reason;
    if (err.aborted !== undefined) out.aborted = err.aborted === true;
    if (err.timedOut !== undefined) out.timedOut = err.timedOut === true;
    if (err.budgetMs !== undefined) out.budgetMs = err.budgetMs;
    if (err.spentTokens !== undefined) out.spentTokens = err.spentTokens;
    if (err.budgetTokens !== undefined) out.budgetTokens = err.budgetTokens;
    if (err.budgetBasis !== undefined) out.budgetBasis = err.budgetBasis;
    if (err.uncachedInputTokens !== undefined) out.uncachedInputTokens = err.uncachedInputTokens;
    if (err.outputTokens !== undefined) out.outputTokens = err.outputTokens;
    if (err.rawTokens !== undefined) out.rawTokens = err.rawTokens;
    if (err.cacheReadTokens !== undefined) out.cacheReadTokens = err.cacheReadTokens;
    return out;
  }

  function describeError(err) {
    if (err == null) return '';
    if (typeof err === 'string') return err;
    if (typeof err !== 'object') return String(err);
    var code = err.code ? '[' + err.code + '] ' : '';
    var msg = err.message != null ? String(err.message) : '';
    if (!msg) {
      try { msg = JSON.stringify(err); } catch (_e) { msg = String(err); }
    }
    var reason = err.reason ? ' (' + err.reason + ')' : '';
    return code + msg + reason;
  }

  function isTerminalState(state) {
    return TERMINAL[state] === true;
  }

  function usageBudgetBreakdown(usage) {
    if (typeof AG.usageBudgetBreakdown === 'function') return AG.usageBudgetBreakdown(usage);
    return {
      budgetBasis: 'effective',
      effectiveTokens: 0,
      rawTokens: 0,
      promptTokens: null,
      outputTokens: null,
      uncachedInputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      uncachedSource: 'missing'
    };
  }

  function eventRunId(ev) {
    if (!ev || typeof ev !== 'object') return null;
    var v = ev.runId;
    if (v === undefined && ev.data && typeof ev.data === 'object') v = ev.data.runId;
    if (v === undefined || v === null || v === '') return null;
    return String(v);
  }

  /* 最后一个已 run.started 但尚未 run.finished 的 runId；会话串行时至多一个。 */
  function findOpenRunId(events) {
    var open = [];
    if (!Array.isArray(events)) return null;
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      if (!ev || typeof ev !== 'object') continue;
      if (ev.type === 'run.started') {
        var rid = eventRunId(ev);
        if (rid !== null) open.push(rid);
      } else if (ev.type === 'run.finished') {
        var rid2 = eventRunId(ev);
        if (rid2 !== null) {
          for (var j = open.length - 1; j >= 0; j--) {
            if (open[j] === rid2) { open.splice(j, 1); break; }
          }
        } else if (open.length) {
          open.pop();
        }
      }
    }
    return open.length ? open[open.length - 1] : null;
  }

  function seedEventForMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    if (msg.role === 'user') {
      var userData = { content: clone(msg.content) };
      var userKeys = ['synthetic', 'hidden', 'agentMessage', 'fromAgentId', 'fromSessionId',
        'messageId', 'jobId', 'compaction', 'compactionId'];
      for (var ui = 0; ui < userKeys.length; ui++) {
        var uk = userKeys[ui];
        if (msg[uk] !== undefined) userData[uk] = clone(msg[uk]);
      }
      userData.forked = true;
      return { type: 'user.message', forked: true, data: userData };
    }
    if (msg.role === 'assistant') {
      var assistantData = {
        content: clone(msg.content),
        reasoning: msg.reasoning === undefined || msg.reasoning === null ? '' : clone(msg.reasoning),
        toolCalls: Array.isArray(msg.toolCalls) ? clone(msg.toolCalls) : [],
        finishReason: msg.finishReason === undefined ? null : clone(msg.finishReason),
        usage: null,
        forked: true
      };
      return { type: 'assistant.message', forked: true, data: assistantData };
    }
    if (msg.role === 'tool') {
      var callId = msg.toolCallId !== undefined && msg.toolCallId !== null
        ? msg.toolCallId
        : (msg.callId !== undefined && msg.callId !== null ? msg.callId : '');
      return {
        type: 'tool.result',
        forked: true,
        callId: callId === '' ? '' : String(callId),
        name: msg.name == null ? '' : String(msg.name),
        content: clone(msg.content),
        ok: msg.ok === undefined ? true : msg.ok === true,
        error: msg.error === undefined ? null : clone(msg.error),
        data: null
      };
    }
    return null;
  }

  function createSubagentManager(options) {
    options = options || {};
    var store = options.store;
    var service = options.service;
    if (!store) throw mkError('EINVAL', 'createSubagentManager 需要 session store');
    if (!service) throw mkError('EINVAL', 'createSubagentManager 需要 agent service');

    var maxDepth = countOption(options.maxDepth, DEFAULT_MAX_DEPTH, true);
    var maxChildrenPerParent = countOption(options.maxChildrenPerParent, DEFAULT_MAX_CHILDREN, false);
    var maxTurnsPerChild = countOption(options.maxTurnsPerChild, DEFAULT_MAX_TURNS, true);
    var maxMessagesPerSession = countOption(options.maxMessagesPerSession, DEFAULT_MAX_MESSAGES, false);
    var maxMessageChars = countOption(options.maxMessageChars, DEFAULT_MAX_MESSAGE_CHARS, false);
    var maxMessagesPerPair = countOption(options.maxMessagesPerPair, DEFAULT_MAX_MESSAGES_PER_PAIR, false);
    var maxTotalMessageChars = countOption(options.maxTotalMessageChars,
      maxMessageChars * maxMessagesPerSession, false);
    var timeBudgetMs = normalizeTimeBudgetOption(options.timeBudgetMs);
    var tokenBudget = countOption(options.tokenBudget, DEFAULT_TOKEN_BUDGET, true);
    var pollMs = countOption(options.pollMs, DEFAULT_POLL_MS, false);
    var cancelTimeoutMs = countOption(options.cancelTimeoutMs, DEFAULT_CANCEL_TIMEOUT_MS, true);
    var resultSummaryMaxChars = countOption(options.resultSummaryMaxChars,
      DEFAULT_RESULT_SUMMARY_CHARS, false);

    var tasksById = Object.create(null);
    var tasksBySession = Object.create(null);
    var spawnLocks = new Map();
    var inboxCounts = Object.create(null);
    var inboxChars = Object.create(null);
    var activePairKey = null;
    var activePairCount = 0;
    var localListeners = Object.create(null);
    var offFns = [];
    var disposed = false;

    /* ------------------------------------------------------------------ *
     * 本地事件（只给调用方观察，不持久化）
     * ------------------------------------------------------------------ */

    function on(name, fn) {
      if (typeof fn !== 'function') return function () {};
      (localListeners[name] = localListeners[name] || []).push(fn);
      return function () { off(name, fn); };
    }

    function off(name, fn) {
      var arr = localListeners[name] || [];
      var i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    }

    function emitLocal(name, payload) {
      var arr = (localListeners[name] || []).slice();
      for (var i = 0; i < arr.length; i++) {
        try { arr[i](payload); } catch (_e) {}
      }
    }

    function emitServiceEvent(name, payload) {
      try {
        if (typeof service.emit === 'function') service.emit(name, payload);
      } catch (_e) {}
    }

    function emitServiceSessionEvent(sessionId, event) {
      emitServiceEvent('session:event', { sessionId: sessionId, event: event });
    }

    /* ------------------------------------------------------------------ *
     * 服务监听（run:start / run:finish）
     * ------------------------------------------------------------------ */

    function bindServiceEvent(name, fn) {
      if (!service || typeof service.on !== 'function') return;
      var offFn = null;
      try { offFn = service.on(name, fn); } catch (_e) { offFn = null; }
      if (typeof offFn === 'function') {
        offFns.push(offFn);
      } else if (typeof service.off === 'function') {
        offFns.push(function () {
          try { service.off(name, fn); } catch (_e2) {}
        });
      }
    }

    function onRunStart(payload) {
      handleRunStart(payload).catch(function () {});
    }

    function onRunFinish(payload) {
      handleRunFinish(payload).catch(function () {});
    }

    bindServiceEvent('run:start', onRunStart);
    bindServiceEvent('run:finish', onRunFinish);

    /* ------------------------------------------------------------------ *
     * 任务摘要 / 元数据
     * ------------------------------------------------------------------ */

    /*
     * 耗时口径：
     * - durationMs：现有字段（首轮 run 耗时；恢复续聊时约等于最后一轮）；
     * - lastRunDurationMs：最后一轮已完成 run 的耗时；
     * - totalDurationMs：从任务创建到结束（或当前时刻）的总跨度。
     */
    function taskLastRunDurationMs(task) {
      if (task && typeof task.lastRunDurationMs === 'number' &&
          isFinite(task.lastRunDurationMs) && task.lastRunDurationMs >= 0) {
        return task.lastRunDurationMs;
      }
      if (task && task.finishedAt) return Math.max(0, Number(task.durationMs) || 0);
      return 0;
    }

    function taskTotalDurationMs(task) {
      if (!task) return 0;
      var end = task.finishedAtMs || Date.now();
      var start = task.createdAtMs || 0;
      if (start > 0 && end >= start) return Math.max(0, end - start);
      return Math.max(0, Number(task.durationMs) || 0);
    }

    /*
     * 预算口径始终是子代理会话累计的有效 tokens，不按单轮重置：
     *   effective = uncachedInputTokens + outputTokens（缓存命中不占预算）。
     * 达到预算（>=）即视为超限；run 末与续跑前一致。
     */
    function tokenBudgetInfo(task) {
      var breakdown = usageBudgetBreakdown(task && task.usage);
      var used = breakdown.effectiveTokens;
      var exempt = !!(task && task.budgetExempt === true);
      var budget = (!exempt && tokenBudget > 0) ? tokenBudget : 0;
      var remaining = budget > 0 ? Math.max(0, budget - used) : null;
      var reason = task && task.error && task.error.reason ? String(task.error.reason) : '';
      var exceeded = !exempt && ((budget > 0 && used >= budget) || reason === 'token_budget');
      return {
        tokenBudget: budget,
        tokensUsed: used,
        tokensRemaining: remaining,
        budgetExceeded: exceeded,
        budgetBasis: 'effective'
      };
    }

    function taskHasResult(task) {
      return !!(task && task.resultSummary && String(task.resultSummary).trim());
    }

    /*
     * 面向队长（父模型）的脱敏视图：
     * - 不暴露 token 用量/预算/剩余/豁免字段（这些内部字段仍保留在 toSummary/UI/事件里）；
     * - 因 token 预算耗尽而停止的任务，在队长视图里只是“已停止”，提示可显式唤醒继续；
     * - 终态任务都可通过 send_message 显式唤醒（保留已有上下文）。
     */
    var LEADER_HIDDEN_KEYS = {
      usage: true,
      cache: true,
      tokenBudget: true,
      tokensUsed: true,
      tokensRemaining: true,
      budgetExceeded: true,
      budgetBasis: true,
      budgetExempt: true
    };
    var LEADER_RESUME_HINT = '可用 send_message 显式唤醒继续（保留已有上下文）';
    var LEADER_CONTINUE_HINT = '可用 send_message 发送消息继续（保留已有上下文）';
    var LEADER_STOPPED_MESSAGE = '子代理已停止；可用 send_message 显式唤醒继续（保留已有上下文）';

    function stripLeaderFields(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      var out = {};
      Object.keys(value).forEach(function (k) {
        if (LEADER_HIDDEN_KEYS[k] === true) return;
        out[k] = value[k];
      });
      return out;
    }

    function leaderError(error) {
      if (!error || typeof error !== 'object') return error;
      if (error.reason !== 'token_budget') return clone(error);
      return {
        code: error.code ? String(error.code) : ((ERR && ERR.EABORT) || 'EABORT'),
        message: LEADER_STOPPED_MESSAGE,
        reason: 'stopped'
      };
    }

    function leaderCanResume(summary) {
      if (!summary) return false;
      return summary.state === 'done' || summary.state === 'error' || summary.state === 'cancelled' ||
        summary.state === 'running' || summary.state === 'queued';
    }

    function toLeaderSummary(summary) {
      if (!summary || typeof summary !== 'object') return summary;
      var out = stripLeaderFields(clone(summary));
      out.error = leaderError(summary.error);
      var canResume = leaderCanResume(summary) ||
        !!(summary.error && summary.error.reason === 'token_budget');
      out.canResume = canResume;
      var terminal = summary.state === 'done' || summary.state === 'error' || summary.state === 'cancelled';
      out.resumeHint = canResume ? (terminal ? LEADER_RESUME_HINT : LEADER_CONTINUE_HINT) : '';
      return out;
    }

    function toLeaderResult(result) {
      return stripLeaderFields(result);
    }

    function leaderListTasks(parentSessionId) {
      return listTasks(parentSessionId).map(toLeaderSummary);
    }

    function leaderGetTask(jobId) {
      var summary = getTask(jobId);
      return summary ? toLeaderSummary(summary) : null;
    }

    async function leaderSendMessage(input) {
      try {
        return toLeaderResult(await sendMessage(input));
      } catch (err) {
        // 非父/非根发送者尝试唤醒预算耗尽子代理时，也不能向模型泄露预算口径。
        if (err && err.reason === 'token_budget') {
          throw mkError('ELIMIT', '当前无法唤醒该子代理；请由队长或用户显式唤醒', { reason: 'stopped' });
        }
        throw err;
      }
    }

    async function leaderSpawn(input) {
      return toLeaderResult(await spawn(input));
    }

    async function leaderFork(input) {
      return toLeaderResult(await fork(input));
    }

    function toSummary(task) {
      var durationMs = task.durationMs || 0;
      if (!task.finishedAt && task.createdAtMs) {
        durationMs = Math.max(0, Date.now() - (task.startedAtMs || task.createdAtMs));
      }
      var budget = tokenBudgetInfo(task);
      return {
        jobId: task.jobId,
        sessionId: task.sessionId,
        agentId: task.agentId,
        parentSessionId: task.parentSessionId,
        parentAgentId: task.parentAgentId,
        mode: task.mode,
        title: task.title,
        brief: task.brief,
        state: task.state,
        runId: task.runId || null,
        depth: task.depth,
        rootSessionId: task.rootSessionId,
        createdAt: task.createdAt,
        startedAt: task.startedAt || null,
        finishedAt: task.finishedAt || null,
        durationMs: durationMs,
        lastRunDurationMs: taskLastRunDurationMs(task),
        totalDurationMs: taskTotalDurationMs(task),
        resultSummary: task.resultSummary || '',
        error: task.error ? clone(task.error) : null,
        usage: task.usage ? clone(task.usage) : null,
        cache: task.cache ? clone(task.cache) : null,
        turns: task.turns || 0,
        timeBudgetMs: task.timeBudgetMs > 0 ? task.timeBudgetMs : 0,
        timeoutTriggered: task.timeoutTriggered === true,
        timedOut: taskTimedOut(task),
        tokenBudget: budget.tokenBudget,
        tokensUsed: budget.tokensUsed,
        tokensRemaining: budget.tokensRemaining,
        budgetExceeded: budget.budgetExceeded,
        budgetBasis: budget.budgetBasis,
        budgetExempt: task.budgetExempt === true,
        hasResult: taskHasResult(task),
        ok: task.state === 'done'
      };
    }

    function taskTimedOut(task) {
      if (!task) return false;
      return task.timedOut === true || task.timeoutTriggered === true ||
        !!(task.error && task.error.reason === 'timeout');
    }

    function emitTaskUpdate(task, eventName) {
      var summary = toSummary(task);
      emitLocal('task:update', summary);
      if (eventName) emitLocal(eventName, summary);
    }

    function mergeSubagentMeta(session, subPatch) {
      var meta = (session && isPlainObject(session.meta)) ? clone(session.meta) : {};
      var sub = (meta.subagent && isPlainObject(meta.subagent)) ? meta.subagent : {};
      Object.keys(subPatch).forEach(function (k) { sub[k] = subPatch[k]; });
      meta.subagent = sub;
      return meta;
    }

    function buildSubagentMeta(task) {
      var budget = tokenBudgetInfo(task);
      return {
        mode: task.mode,
        parentSessionId: task.parentSessionId,
        parentAgentId: task.parentAgentId,
        brief: task.brief,
        title: task.title,
        jobId: task.jobId,
        agentId: task.agentId,
        createdAt: task.createdAt,
        state: task.state,
        runId: task.runId || null,
        startedAt: task.startedAt || null,
        finishedAt: task.finishedAt || null,
        durationMs: task.durationMs || 0,
        lastRunDurationMs: taskLastRunDurationMs(task),
        totalDurationMs: taskTotalDurationMs(task),
        resultSummary: task.resultSummary || '',
        error: task.error ? clone(task.error) : null,
        usage: task.usage ? clone(task.usage) : null,
        cache: task.cache ? clone(task.cache) : null,
        turns: task.turns || 0,
        timeBudgetMs: task.timeBudgetMs > 0 ? task.timeBudgetMs : 0,
        timeoutTriggered: task.timeoutTriggered === true,
        timedOut: taskTimedOut(task),
        tokenBudget: budget.tokenBudget,
        tokensUsed: budget.tokensUsed,
        tokensRemaining: budget.tokensRemaining,
        budgetExceeded: budget.budgetExceeded,
        budgetBasis: budget.budgetBasis,
        budgetExempt: task.budgetExempt === true,
        hasResult: taskHasResult(task),
        ok: task.state === 'done'
      };
    }

    async function updateChildMeta(task) {
      if (!store || typeof store.updateSession !== 'function') return;
      var session = null;
      try { session = await store.getSession(task.sessionId); } catch (_e) { session = null; }
      if (!session) return;
      var meta = mergeSubagentMeta(session, buildSubagentMeta(task));
      try {
        await store.updateSession(task.sessionId, { meta: meta });
      } catch (_e2) {}
    }

    /* ------------------------------------------------------------------ *
     * 定时器 / 完成通知
     * ------------------------------------------------------------------ */

    function clearTaskTimer(task) {
      if (!task || !task.timeoutTimer) return;
      try { clearTimeout(task.timeoutTimer); } catch (_e) {}
      task.timeoutTimer = null;
    }

    function armTimeBudget(task) {
      if (disposed || !task) return;
      var budget = Number(task.timeBudgetMs);
      if (!(isFinite(budget) && budget > 0)) return;
      clearTaskTimer(task);
      task.timeoutTimer = setTimeout(function () {
        task.timeoutTimer = null;
        handleTimeout(task);
      }, budget);
    }

    function handleTimeout(task) {
      if (disposed || !task || task.finalized || isTerminalState(task.state)) return;
      task.timeoutTriggered = true;
      task.timedOut = true;
      var budget = Number(task.timeBudgetMs) > 0 ? Number(task.timeBudgetMs) : timeBudgetMs;
      var err = mkError('ETIMEOUT', '子代理超过用户设置的时间上限（' + budget + 'ms）', {
        reason: 'timeout',
        timedOut: true,
        budgetMs: budget
      });
      try {
        if (typeof service.stop === 'function') service.stop(task.sessionId);
      } catch (_e) {}
      finalizeTask(task, {
        state: 'error',
        error: err,
        finalText: '',
        resultSummary: ''
      }).catch(function () {});
    }

    function resolveWaiters(task) {
      var waiters = task.waiters || [];
      task.waiters = [];
      for (var i = 0; i < waiters.length; i++) {
        try { waiters[i](); } catch (_e) {}
      }
    }

    function waitForTaskFinalize(task, timeoutMs) {
      return new Promise(function (resolve) {
        if (task.finalized) { resolve(true); return; }
        if (!(timeoutMs > 0)) { resolve(false); return; }
        var done = false;
        var timer = null;
        function finish(ok) {
          if (done) return;
          done = true;
          if (timer) { clearTimeout(timer); timer = null; }
          var arr = task.waiters || [];
          var idx = arr.indexOf(finish);
          if (idx >= 0) arr.splice(idx, 1);
          resolve(ok);
        }
        task.waiters = task.waiters || [];
        task.waiters.push(function () { finish(true); });
        timer = setTimeout(function () { finish(false); }, timeoutMs);
      });
    }

    function buildFinishText(task) {
      var lines = [];
      lines.push('[子代理完成通知] ' + task.jobId + ' 状态: ' + task.state);
      lines.push('agentId: ' + task.agentId + '；标题: ' + task.title);
      if (task.error) lines.push('错误: ' + describeError(task.error));
      if (task.resultSummary) {
        lines.push('结果摘要:');
        lines.push(task.resultSummary);
      } else if (task.state === 'done') {
        lines.push('结果摘要: (空)');
      }
      var text = lines.join('\n');
      if (text.length > NOTICE_MAX_CHARS) text = text.slice(0, NOTICE_MAX_CHARS) + '…';
      return text;
    }

    function callNotifyFinished(task) {
      if (disposed || !service || typeof service.notifySubagentFinished !== 'function') {
        return Promise.resolve();
      }
      // 会话树被删除/清理时抑制完成通知，避免父会话删除后补发 session_missing。
      if (task.suppressNotify === true) return Promise.resolve();
      if (task.notified) return Promise.resolve();
      task.notified = true;
      var budget = tokenBudgetInfo(task);
      var notice = {
        parentSessionId: task.parentSessionId,
        parentAgentId: task.parentAgentId,
        jobId: task.jobId,
        childSessionId: task.sessionId,
        agentId: task.agentId,
        mode: task.mode,
        title: task.title,
        state: task.state,
        ok: task.state === 'done',
        error: task.error ? clone(task.error) : null,
        resultSummary: task.resultSummary || '',
        usage: task.usage ? clone(task.usage) : null,
        cache: task.cache ? clone(task.cache) : null,
        startedAt: task.startedAt || null,
        finishedAt: task.finishedAt || null,
        durationMs: task.durationMs || 0,
        lastRunDurationMs: taskLastRunDurationMs(task),
        totalDurationMs: taskTotalDurationMs(task),
        turns: task.turns || 0,
        timeBudgetMs: task.timeBudgetMs > 0 ? task.timeBudgetMs : 0,
        timeoutTriggered: task.timeoutTriggered === true,
        timedOut: taskTimedOut(task),
        tokenBudget: budget.tokenBudget,
        tokensUsed: budget.tokensUsed,
        tokensRemaining: budget.tokensRemaining,
        budgetExceeded: budget.budgetExceeded,
        budgetBasis: budget.budgetBasis,
        hasResult: taskHasResult(task),
        text: buildFinishText(task)
      };
      try {
        var ret = service.notifySubagentFinished(notice);
        if (ret && typeof ret.then === 'function') return ret;
        return Promise.resolve(ret);
      } catch (_e) {
        return Promise.resolve();
      }
    }

    /*
     * 子代理以非 done 结束（超时/取消/token 预算/自然失败）后：
     * - 清掉该子会话待处理的收件箱通知与排队消息，避免迟到通知再次唤醒；
     * - 标记 stopped：service 的 inbox 调度只允许显式 agent-message 唤醒它，
     *   纯 job/队友完成通知不再自动启动 run；
     * - 新一轮 run（用户/队长显式消息）开始时由 handleRunStart 清除 stopped。
     */
    function stopChildRuntime(task, state) {
      var sid = task && task.sessionId;
      if (!sid || !service) return;
      var reason = state === 'cancelled' ? 'subagent_cancelled' : 'subagent_stopped';
      try {
        if (typeof service.clearInboxSession === 'function') service.clearInboxSession(sid, reason);
      } catch (_eInbox) {}
      try {
        if (typeof service.clearSessionQueue === 'function') service.clearSessionQueue(sid, reason);
      } catch (_eQueue) {}
      try {
        if (typeof service.markSubagentStopped === 'function') service.markSubagentStopped(sid, true);
      } catch (_eStopped) {}
    }

    function finalizeTask(task, info) {
      if (!task || task.finalized) return Promise.resolve(false);
      info = info || {};
      task.finalized = true;
      clearTaskTimer(task);
      var state = info.state || task.state || 'error';
      task.state = state;
      if (info.runId !== undefined && info.runId !== null && info.runId !== '') {
        task.runId = String(info.runId);
      }
      var summary = info.resultSummary;
      if (summary === undefined) summary = truncateText(info.finalText || '', resultSummaryMaxChars);
      task.resultSummary = summary || '';
      task.error = info.error ? snapshotError(info.error) : null;
      if (state !== 'done') task.timedOut = taskTimedOut(task);
      if (info.usage !== undefined) task.usage = info.usage ? clone(info.usage) : null;
      if (info.cache !== undefined) task.cache = info.cache ? clone(info.cache) : null;
      task.finishedAtMs = Date.now();
      task.finishedAt = new Date(task.finishedAtMs).toISOString();
      task.durationMs = Math.max(0, task.finishedAtMs - (task.startedAtMs || task.createdAtMs));
      // 超时/取消兜底等没有收到 run:finish 的收尾：用当前轮开始时间补最后一轮耗时。
      if (!(task.lastRunDurationMs > 0) && task.currentRunStartedAtMs) {
        task.lastRunDurationMs = Math.max(0, task.finishedAtMs - task.currentRunStartedAtMs);
      }
      task.currentRunStartedAtMs = null;
      task.ok = state === 'done';

      var work;
      if (disposed) {
        work = Promise.resolve();
      } else {
        work = Promise.resolve()
          .then(function () { return updateChildMeta(task); })
          .catch(function () {})
          .then(function () {
            if (state !== 'done') stopChildRuntime(task, state);
          })
          .then(function () { if (!disposed) return callNotifyFinished(task); })
          .catch(function () {});
      }
      task.finalizePromise = work;
      resolveWaiters(task);
      emitTaskUpdate(task, 'task:finished');
      return work.then(function () { return true; });
    }

    /* ------------------------------------------------------------------ *
     * 创建子会话 / spawn / fork
     * ------------------------------------------------------------------ */

    function countUnfinishedChildren(parentSessionId) {
      var n = 0;
      var ids = Object.keys(tasksById);
      var pid = String(parentSessionId);
      for (var i = 0; i < ids.length; i++) {
        var t = tasksById[ids[i]];
        if (!t) continue;
        if (String(t.parentSessionId) !== pid) continue;
        if (t.finalized || isTerminalState(t.state)) continue;
        n++;
      }
      return n;
    }

    function withParentLock(parentSessionId, fn) {
      var prev = spawnLocks.get(parentSessionId) || Promise.resolve();
      var next = prev.then(function () { return fn(); }, function () { return fn(); });
      var tail = next.then(function () {}, function () {});
      spawnLocks.set(parentSessionId, tail);
      tail.then(function () {
        if (spawnLocks.get(parentSessionId) === tail) spawnLocks.delete(parentSessionId);
      });
      return next;
    }

    async function appendEventAndEmit(sessionId, event) {
      var stored = await store.appendEvent(sessionId, event);
      emitServiceSessionEvent(sessionId, stored);
      return stored;
    }

    async function buildForkSeedEvents(parentSessionId) {
      var events = await store.listEvents(parentSessionId);
      var openRunId = findOpenRunId(events);
      var projection = null;
      if (typeof AG.projectEvents === 'function') {
        try { projection = AG.projectEvents(events); } catch (_e) { projection = null; }
      }
      var messages = projection && Array.isArray(projection.messages) ? projection.messages : [];
      var out = [];
      for (var i = 0; i < messages.length; i++) {
        var msg = messages[i];
        if (!msg || typeof msg !== 'object') continue;
        if (openRunId !== null && msg.runId !== undefined && msg.runId !== null &&
            String(msg.runId) === openRunId) {
          continue;
        }
        var seed = seedEventForMessage(msg);
        if (seed) out.push(seed);
      }
      return out;
    }

    async function startChild(input, mode) {
      if (disposed) throw mkError('EIO', '子代理管理器已释放');
      var parentSessionId = String(input.parentSessionId);
      var brief = typeof input.brief === 'string' ? input.brief : '';
      if (!brief.trim()) {
        throw mkError('EINVAL', '子代理 brief 不能为空', { reason: 'brief_empty' });
      }
      var parentSession = null;
      try { parentSession = await store.getSession(parentSessionId); } catch (_e) { parentSession = null; }
      if (!parentSession) {
        throw mkError('ENOENT', '父会话不存在: ' + parentSessionId, {
          reason: 'parent_missing',
          id: parentSessionId
        });
      }
      var parentWorkspaceBinding = null;
      var parentWorkspaceGrants = [];
      try {
        if (service && typeof service.getWorkspaceBinding === 'function') {
          parentWorkspaceBinding = await service.getWorkspaceBinding(parentSessionId);
        }
      } catch (_eWorkspace) {}
      try {
        if (service && typeof service.getWorkspaceGrants === 'function') {
          parentWorkspaceGrants = await service.getWorkspaceGrants(parentSessionId);
        }
      } catch (_eWorkspaceGrants) {}
      var parentDepth = isNonNegInt(parentSession.depth) ? parentSession.depth : 0;
      if (parentDepth >= maxDepth) {
        throw mkError('EINVAL', '子代理深度超限（parentDepth=' + parentDepth + ', maxDepth=' + maxDepth + '）', {
          reason: 'max_depth',
          depth: parentDepth,
          maxDepth: maxDepth
        });
      }
      if (countUnfinishedChildren(parentSessionId) >= maxChildrenPerParent) {
        throw mkError('ELIMIT', '该父会话的子代理数量已达上限（' + maxChildrenPerParent + '）', {
          reason: 'subagent_limit',
          limit: maxChildrenPerParent
        });
      }
      var title = input.title === undefined || input.title === null ? '' : String(input.title).trim();
      if (!title) title = deriveTitleFromBrief(brief);
      var parentAgentId = input.parentAgentId === undefined || input.parentAgentId === null
        ? ''
        : String(input.parentAgentId).trim();
      if (!parentAgentId) {
        if (parentSession.meta && parentSession.meta.subagent && parentSession.meta.subagent.agentId) {
          parentAgentId = String(parentSession.meta.subagent.agentId);
        } else {
          parentAgentId = 'root';
        }
      }

      /*
       * 父会话生效的 subagentTimeLimitMs 作为本次子任务的 timeBudgetMs：
       * - 会话设置 > 0 优先；
       * - 无会话设置（或为 0=不限）时退回 manager 显式 options.timeBudgetMs（测试/兜底）；
       * - inheritTimeLimit 决定子代理会话是否把该上限与继承标记复制给自己的再派生子代理，
       *   供嵌套时使用；不影响本子任务自身的时间上限。
       */
      var parentMeta = isPlainObject(parentSession.meta) ? parentSession.meta : {};
      var parentTimeLimitMs = readSessionTimeLimit(parentMeta);
      var parentInheritTimeLimit = parentMeta.subagentInheritTimeLimit === true;
      var effectiveTimeBudgetMs = parentTimeLimitMs > 0 ? parentTimeLimitMs : timeBudgetMs;

      var jobId = typeof AG.uid === 'function' ? AG.uid('subjob') : ('subjob_' + Date.now());
      var agentId = typeof AG.uid === 'function' ? AG.uid('sub') : ('sub_' + Date.now());
      var createdAtMs = Date.now();
      var createdAt = nowIso();
      var task = {
        jobId: jobId,
        sessionId: null,
        agentId: agentId,
        parentSessionId: parentSessionId,
        parentAgentId: parentAgentId,
        mode: mode,
        title: title,
        brief: brief,
        depth: null,
        rootSessionId: parentSession.rootSessionId || parentSession.id || parentSessionId,
        state: 'queued',
        createdAt: createdAt,
        createdAtMs: createdAtMs,
        startedAt: null,
        startedAtMs: null,
        finishedAt: null,
        finishedAtMs: null,
        durationMs: 0,
        lastRunDurationMs: 0,
        currentRunStartedAtMs: null,
        resultSummary: '',
        error: null,
        usage: null,
        cache: null,
        turns: 0,
        pendingTurns: 1,
        finalized: false,
        notified: false,
        timeoutTimer: null,
        waiters: [],
        finishInFlight: false,
        lastStartedRunId: null,
        timeBudgetMs: effectiveTimeBudgetMs,
        timeoutTriggered: false,
        timedOut: false,
        budgetExempt: false
      };
      var initialSubMeta = {
        mode: mode,
        parentSessionId: parentSessionId,
        parentAgentId: parentAgentId,
        brief: brief,
        title: title,
        jobId: jobId,
        agentId: agentId,
        createdAt: createdAt,
        state: 'queued'
      };
      var childMeta = {
        subagent: initialSubMeta,
        subagentTimeLimitMs: parentInheritTimeLimit ? parentTimeLimitMs : 0,
        subagentInheritTimeLimit: parentInheritTimeLimit === true
      };
      var childInput = {
        parentSessionId: parentSessionId,
        title: title,
        meta: childMeta
      };
      if (parentWorkspaceBinding) {
        childMeta.agentWorkspace = parentWorkspaceBinding;
        childInput.workspaceId = parentWorkspaceBinding.spaceId;
      }
      childMeta.agentWorkspaceGrants = (Array.isArray(parentWorkspaceGrants) ? parentWorkspaceGrants : []).map(function (g) {
        return { spaceId: g.spaceId, rootPath: g.rootPath, mode: 'read' };
      });
      var child = await store.createSession(childInput);
      task.sessionId = child.id;
      task.depth = isNonNegInt(child.depth) ? child.depth : (parentDepth + 1);
      task.rootSessionId = child.rootSessionId || task.rootSessionId;
      tasksById[jobId] = task;
      tasksBySession[String(child.id)] = task;
      armTimeBudget(task);
      emitTaskUpdate(task, 'task:created');

      try {
        if (mode === 'fork') {
          var seeds = await buildForkSeedEvents(parentSessionId);
          for (var si = 0; si < seeds.length; si++) {
            await appendEventAndEmit(child.id, seeds[si]);
          }
          if (task.finalized) {
            throw task.error || mkError('EIO', '子代理任务已终结');
          }
        }
        await appendEventAndEmit(parentSessionId, {
          type: 'subagent.started',
          data: {
            jobId: jobId,
            sessionId: child.id,
            agentId: agentId,
            parentSessionId: parentSessionId,
            parentAgentId: parentAgentId,
            mode: mode,
            title: title,
            brief: brief,
            depth: task.depth,
            timeBudgetMs: task.timeBudgetMs || 0,
            timeoutTriggered: false,
            timedOut: false,
            createdAt: createdAt
          }
        });
        if (task.finalized) {
          throw task.error || mkError('EIO', '子代理任务已终结');
        }
        if (disposed) throw mkError('EIO', '子代理管理器已释放');
        var res = await service.sendMessage(child.id, brief, {
          agentId: agentId,
          depth: task.depth,
          subagent: true
        });
        if (!task.finalized) {
          if (res && res.queued === true) {
            task.state = 'queued';
          } else {
            task.state = 'running';
            if (res && res.runId !== undefined && res.runId !== null && res.runId !== '') {
              task.runId = String(res.runId);
            }
            if (!task.startedAt) {
              task.startedAtMs = Date.now();
              task.startedAt = new Date(task.startedAtMs).toISOString();
            }
          }
          emitTaskUpdate(task, 'task:started');
        }
        return {
          ok: true,
          jobId: jobId,
          sessionId: child.id,
          agentId: agentId,
          mode: mode,
          title: title,
          state: task.state,
          depth: task.depth,
          parentSessionId: parentSessionId,
          parentAgentId: parentAgentId
        };
      } catch (err) {
        var snap = snapshotError(err);
        if (snap && !snap.reason) snap.reason = 'send_failed';
        if (!task.finalized) {
          await finalizeTask(task, {
            state: 'error',
            error: snap,
            finalText: '',
            resultSummary: ''
          });
        }
        throw err;
      }
    }

    async function spawn(input) {
      if (disposed) throw mkError('EIO', '子代理管理器已释放');
      input = input || {};
      if (input.parentSessionId === undefined || input.parentSessionId === null || input.parentSessionId === '') {
        throw mkError('EINVAL', 'spawn 需要 parentSessionId', { reason: 'parent_missing' });
      }
      var parentId = String(input.parentSessionId);
      return withParentLock(parentId, function () { return startChild(input, 'spawn'); });
    }

    async function fork(input) {
      if (disposed) throw mkError('EIO', '子代理管理器已释放');
      input = input || {};
      if (input.parentSessionId === undefined || input.parentSessionId === null || input.parentSessionId === '') {
        throw mkError('EINVAL', 'fork 需要 parentSessionId', { reason: 'parent_missing' });
      }
      var parentId = String(input.parentSessionId);
      return withParentLock(parentId, function () { return startChild(input, 'fork'); });
    }

    /* ------------------------------------------------------------------ *
     * run:start / run:finish
     * ------------------------------------------------------------------ */

    async function handleRunStart(payload) {
      if (disposed) return;
      if (!payload || payload.sessionId === undefined || payload.sessionId === null) return;
      var task = tasksBySession[String(payload.sessionId)];
      var runId = payload.runId !== undefined && payload.runId !== null ? String(payload.runId) : '';
      if (!task) return;
      if (task.finishInFlight) return;
      // 新一轮 run 真正开始（用户/队长显式消息或续聊）后，清除 stopped 标记。
      try {
        if (typeof service.markSubagentStopped === 'function') {
          service.markSubagentStopped(task.sessionId, false);
        }
      } catch (_eUnstop) {}
      if (task.finalized || isTerminalState(task.state)) {
        // 用户直接进入已结束队友的对话并发消息时，在 run 真正开始时恢复任务（新一轮 run）。
        if (runId && task.lastStartedRunId === runId) return;
        /*
         * 预算耗尽后的显式唤醒（用户消息/队长 send_message）：
         * 一旦新 run 真正开始，本任务豁免后续 token 硬预算。
         */
        if (task.error && task.error.reason === 'token_budget' && task.budgetExempt !== true) {
          task.budgetExempt = true;
          try {
            if (service && typeof service.exemptSubagentBudget === 'function') {
              service.exemptSubagentBudget(task.sessionId, true);
            }
          } catch (_eBudgetWake) {}
        }
        resetTaskForResume(task);
        armTimeBudget(task);
        task.pendingTurns = 0;
      }
      if (runId && task.lastStartedRunId === runId) return;
      if (runId) task.lastStartedRunId = runId;
      if (task.pendingTurns > 0) task.pendingTurns -= 1;
      var runStartedAtMs = Date.now();
      task.currentRunStartedAtMs = runStartedAtMs;
      task.turns = (task.turns || 0) + 1;
      task.state = 'running';
      if (runId) task.runId = runId;
      if (!task.startedAt) {
        task.startedAtMs = runStartedAtMs;
        task.startedAt = new Date(task.startedAtMs).toISOString();
      }
      emitTaskUpdate(task, 'task:running');
      var runBudgetInfo = tokenBudgetInfo(task);
      try {
        var stored = await store.appendEvent(task.parentSessionId, {
          type: 'subagent.updated',
          data: {
            jobId: task.jobId,
            sessionId: task.sessionId,
            agentId: task.agentId,
            parentSessionId: task.parentSessionId,
            parentAgentId: task.parentAgentId,
            mode: task.mode,
            title: task.title,
            state: 'running',
            runId: task.runId || null,
            startedAt: task.startedAt,
            turns: task.turns,
            lastRunDurationMs: taskLastRunDurationMs(task),
            totalDurationMs: taskTotalDurationMs(task),
            timeBudgetMs: task.timeBudgetMs > 0 ? task.timeBudgetMs : 0,
            timeoutTriggered: task.timeoutTriggered === true,
            timedOut: taskTimedOut(task),
            tokenBudget: runBudgetInfo.tokenBudget,
            tokensUsed: runBudgetInfo.tokensUsed,
            tokensRemaining: runBudgetInfo.tokensRemaining,
            budgetExceeded: runBudgetInfo.budgetExceeded,
            budgetBasis: runBudgetInfo.budgetBasis,
            hasResult: taskHasResult(task)
          }
        });
        emitServiceSessionEvent(task.parentSessionId, stored);
      } catch (_e) {}
      if (!disposed) {
        try { await updateChildMeta(task); } catch (_e2) {}
      }
    }

    async function handleRunFinish(payload) {
      if (disposed) return;
      if (!payload || payload.sessionId === undefined || payload.sessionId === null) return;
      var task = tasksBySession[String(payload.sessionId)];
      if (!task || task.finalized) return;
      if (task.finishInFlight) return;
      task.finishInFlight = true;
      var turnsAtFinish = task.turns || 0;
      var pendingAtFinish = task.pendingTurns || 0;
      var runId = payload.runId !== undefined && payload.runId !== null ? String(payload.runId) : '';
      var runFinishedAtMs = Date.now();
      try {
        var runStartedAtMs = task.currentRunStartedAtMs || task.startedAtMs || task.createdAtMs || runFinishedAtMs;
        task.lastRunDurationMs = Math.max(0, runFinishedAtMs - runStartedAtMs);
        task.currentRunStartedAtMs = null;
        var status = typeof payload.status === 'string' && payload.status ? payload.status : 'done';
        var finalText = typeof payload.finalText === 'string' ? payload.finalText : '';
        var err = payload.error === undefined ? null : payload.error;
        var state;
        if (status === 'done') state = 'done';
        else if (status === 'cancelled') state = 'cancelled';
        else state = 'error';
        if (state === 'cancelled' && !err) {
          err = { code: ERR.EABORT, message: '子代理运行已取消', aborted: true, reason: 'cancelled' };
        }
        if (state === 'error' && !err) {
          err = { code: ERR.EIO, message: '子代理运行失败' };
        }

        var usage = null;
        var cache = null;
        if (service && typeof service.getContext === 'function') {
          try {
            var ctx = await service.getContext(task.sessionId);
            if (ctx && ctx.usage) {
              usage = ctx.usage.session !== undefined ? ctx.usage.session : ctx.usage;
            }
            if (ctx && ctx.cache) cache = ctx.cache;
          } catch (_eCtx) {
            usage = null;
            cache = null;
          }
        }
        if (task.finalized) return;

        var tokenError = null;
        if (tokenBudget > 0 && usage && task.budgetExempt !== true) {
          var breakdown = usageBudgetBreakdown(usage);
          var spent = breakdown.effectiveTokens;
          if (spent >= tokenBudget) {
            tokenError = {
              code: (ERR && ERR.ELIMIT) || 'ELIMIT',
              message: '子代理有效 token 预算超限（未命中缓存输入+输出）: ' + spent + ' >= ' + tokenBudget,
              reason: 'token_budget',
              budgetBasis: 'effective',
              spentTokens: spent,
              budgetTokens: tokenBudget,
              uncachedInputTokens: breakdown.uncachedInputTokens,
              outputTokens: breakdown.outputTokens,
              rawTokens: breakdown.rawTokens,
              cacheReadTokens: breakdown.cacheReadTokens
            };
          }
        }
        if (tokenError) {
          state = 'error';
          err = tokenError;
        }
        var resultSummary = truncateText(finalText, resultSummaryMaxChars);

        /*
         * 运行中收到队友消息时，2.3 的 owner inbox 会在当前 run 的下一 step 注入；
         * 若服务收件箱已无待处理 AI 消息，说明预留的消息已在本次 run 处理完，
         * 不再等待额外 run。仍按消息条数补记 turns，保持轮次预算口径；
         * 收件箱里还有消息（例如在收尾检查后才到）时才等下一次 run；
         * 错误/取消/超预算仍立即收尾。
         */
        var pendingAfterRun = pendingAtFinish;
        if (pendingAtFinish > 0 && service && typeof service.getInbox === 'function') {
          try {
            var inboxInfo = service.getInbox(task.sessionId);
            if (inboxInfo && typeof inboxInfo.agentMessageCount === 'number') {
              pendingAfterRun = Math.max(0, Math.floor(inboxInfo.agentMessageCount));
            }
          } catch (_eInbox) {}
        }
        if (pendingAfterRun > pendingAtFinish) pendingAfterRun = pendingAtFinish;
        var handledInRun = Math.max(0, pendingAtFinish - pendingAfterRun);
        if (handledInRun > 0) {
          task.turns = (task.turns || 0) + handledInRun;
          task.pendingTurns = pendingAfterRun;
        }
        if (state === 'done' && !tokenError && turnsAtFinish > 0 && pendingAfterRun > 0) {
          task.resultSummary = resultSummary;
          task.usage = usage ? clone(usage) : null;
          task.cache = cache ? clone(cache) : null;
          if (err) task.error = snapshotError(err);
          if (runId) task.runId = runId;
          emitTaskUpdate(task, 'task:running');
          return;
        }

        await finalizeTask(task, {
          state: state,
          runId: runId || task.runId,
          error: err,
          finalText: finalText,
          resultSummary: resultSummary,
          usage: usage,
          cache: cache
        });
      } finally {
        task.finishInFlight = false;
      }
    }

    /* ------------------------------------------------------------------ *
     * 取消
     * ------------------------------------------------------------------ */

    function findTaskByJobId(jobId) {
      if (jobId === undefined || jobId === null) return null;
      var id = String(jobId);
      return tasksById[id] || tasksBySession[id] || null;
    }

    function findTaskBySession(sessionId) {
      if (sessionId === undefined || sessionId === null) return null;
      return tasksBySession[String(sessionId)] || null;
    }

    async function cancel(jobId, opts) {
      opts = opts || {};
      var task = findTaskByJobId(jobId);
      if (!task) {
        throw mkError('ENOENT', '子任务不存在: ' + jobId, {
          reason: 'job_not_found',
          jobId: jobId === undefined || jobId === null ? null : String(jobId)
        });
      }
      if (disposed) {
        if (task.finalized || isTerminalState(task.state)) {
          return { ok: true, alreadyFinished: true, state: task.state, jobId: task.jobId };
        }
        throw mkError('EIO', '子代理管理器已释放');
      }
      if (task.finalized || isTerminalState(task.state)) {
        return { ok: true, alreadyFinished: true, state: task.state, jobId: task.jobId };
      }
      if (task.cancelPromise) {
        try { await task.cancelPromise; } catch (_e) {}
        return { ok: true, alreadyFinished: true, state: task.state, jobId: task.jobId };
      }
      var byModel = opts.byModel === true;
      var cancelReason = byModel ? 'model_cancel' : 'user_cancel';
      var work = (async function () {
        try {
          if (typeof service.stop === 'function') service.stop(task.sessionId);
        } catch (_eStop) {}
        if (task.finalized) return;
        if (task.state === 'queued') {
          await finalizeTask(task, {
            state: 'cancelled',
            error: {
              code: ERR.EABORT,
              message: '子代理在开始前被取消',
              aborted: true,
              reason: cancelReason
            },
            finalText: '',
            resultSummary: ''
          });
          return;
        }
        var finished = await waitForTaskFinalize(task, cancelTimeoutMs);
        if (!finished && !task.finalized) {
          await finalizeTask(task, {
            state: 'cancelled',
            error: {
              code: ERR.EABORT,
              message: '子代理运行已取消',
              aborted: true,
              reason: cancelReason
            },
            finalText: '',
            resultSummary: task.resultSummary || ''
          });
        }
        if (task.finalizePromise) {
          try { await task.finalizePromise; } catch (_e2) {}
        }
      })();
      task.cancelPromise = work;
      try {
        await work;
      } catch (e) {
        task.cancelPromise = null;
        throw e;
      }
      task.cancelPromise = null;
      return {
        ok: true,
        alreadyFinished: false,
        state: task.state,
        jobId: task.jobId
      };
    }

    /* ------------------------------------------------------------------ *
     * AI-to-AI 消息路由
     * ------------------------------------------------------------------ */

    async function resolveSender(fromSessionId, fromAgentId) {
      var sid = fromSessionId === undefined || fromSessionId === null ? '' : String(fromSessionId);
      if (!sid) throw mkError('EINVAL', 'sendMessage 需要 fromSessionId', { reason: 'from_missing' });
      var session = null;
      try { session = await store.getSession(sid); } catch (_e) { session = null; }
      if (!session) {
        throw mkError('ENOENT', '发送者会话不存在: ' + sid, {
          reason: 'from_session_missing',
          id: sid
        });
      }
      var task = findTaskBySession(sid);
      if (task && (task.finalized || isTerminalState(task.state))) {
        throw mkError('EINVAL', '子代理已结束，不能再发送消息', { reason: 'child_finished' });
      }
      var agentId = fromAgentId === undefined || fromAgentId === null ? '' : String(fromAgentId).trim();
      if (!agentId) {
        if (task) agentId = task.agentId;
        else if (session.meta && session.meta.subagent && session.meta.subagent.agentId) {
          agentId = String(session.meta.subagent.agentId);
        } else if (session.parentSessionId) {
          agentId = 'agent_' + sid.slice(-12);
        } else {
          agentId = 'root';
        }
      }
      var rootSessionId = session.rootSessionId ? String(session.rootSessionId) : sid;
      return {
        sessionId: sid,
        session: session,
        task: task,
        agentId: agentId,
        rootSessionId: rootSessionId
      };
    }

    async function resolveTarget(sender, input) {
      var senderRoot = sender.rootSessionId;
      var to = input.to === undefined || input.to === null ? '' : String(input.to).trim();
      var toSessionId = input.toSessionId === undefined || input.toSessionId === null
        ? ''
        : String(input.toSessionId).trim();

      function candidate(sessionId, agentId, task) {
        return {
          sessionId: String(sessionId),
          agentId: agentId === undefined || agentId === null ? null : String(agentId),
          task: task || null
        };
      }

      if (toSessionId) {
        var explicitSession = null;
        try { explicitSession = await store.getSession(toSessionId); } catch (_e) { explicitSession = null; }
        if (!explicitSession) {
          throw mkError('ENOENT', '目标会话不存在: ' + toSessionId, { reason: 'target_not_found' });
        }
        var explicitRoot = explicitSession.rootSessionId
          ? String(explicitSession.rootSessionId)
          : String(explicitSession.id);
        if (explicitRoot !== senderRoot) {
          throw mkError('ENOENT', '目标会话不在同一代理树中', { reason: 'cross_root' });
        }
        var explicitTask = findTaskBySession(toSessionId);
        var explicitAgent = explicitTask
          ? explicitTask.agentId
          : ((explicitSession.meta && explicitSession.meta.subagent && explicitSession.meta.subagent.agentId) ||
            (explicitSession.parentSessionId ? null : 'root'));
        return candidate(toSessionId, explicitAgent, explicitTask);
      }

      if (!to) throw mkError('EINVAL', 'sendMessage 需要 to', { reason: 'to_missing' });

      if (to === 'parent') {
        if (!sender.task) {
          throw mkError('ENOENT', '发送者没有父代理', { reason: 'parent_not_found' });
        }
        return candidate(sender.task.parentSessionId, sender.task.parentAgentId, null);
      }

      var ids = Object.keys(tasksById);
      var i;
      /* 1) 同一根树里的子代理 agentId（也覆盖兄弟/嵌套） */
      for (i = 0; i < ids.length; i++) {
        var tChild = tasksById[ids[i]];
        if (!tChild) continue;
        if (String(tChild.rootSessionId) !== senderRoot) continue;
        if (String(tChild.agentId) === to) {
          return candidate(tChild.sessionId, tChild.agentId, tChild);
        }
      }
      /* 2) 直接把 to 当 sessionId（子会话或父会话） */
      for (i = 0; i < ids.length; i++) {
        var tSid = tasksById[ids[i]];
        if (!tSid) continue;
        if (String(tSid.rootSessionId) !== senderRoot) continue;
        if (String(tSid.sessionId) === to) {
          return candidate(tSid.sessionId, tSid.agentId, tSid);
        }
        if (String(tSid.parentSessionId) === to) {
          return candidate(tSid.parentSessionId, tSid.parentAgentId, null);
        }
      }
      /* 3) 同一根树里的父代理 agentId */
      for (i = 0; i < ids.length; i++) {
        var tParent = tasksById[ids[i]];
        if (!tParent) continue;
        if (String(tParent.rootSessionId) !== senderRoot) continue;
        if (String(tParent.parentAgentId) === to) {
          return candidate(tParent.parentSessionId, tParent.parentAgentId, null);
        }
      }
      /* 4) 根会话常用别名 */
      if (to === 'root') {
        for (i = 0; i < ids.length; i++) {
          var tRoot = tasksById[ids[i]];
          if (!tRoot) continue;
          if (String(tRoot.rootSessionId) !== senderRoot) continue;
          if (String(tRoot.parentSessionId) === senderRoot) {
            return candidate(senderRoot, tRoot.parentAgentId, null);
          }
        }
        if (senderRoot === sender.sessionId) {
          return candidate(senderRoot, 'root', null);
        }
      }
      throw mkError('ENOENT', '目标代理不存在: ' + to, { reason: 'target_not_found' });
    }

    function messageTextFor(sender, content) {
      var role = sender.task ? '子代理' : '父代理';
      return '[来自' + role + ' <' + sender.agentId + '> 的消息；这是 AI 代理之间的消息，不是用户消息]\n' + content;
    }

    function snapshotTaskForResume(task) {
      return {
        finalized: task.finalized,
        notified: task.notified,
        state: task.state,
        ok: task.ok,
        runId: task.runId,
        error: task.error,
        resultSummary: task.resultSummary,
        usage: task.usage,
        cache: task.cache,
        startedAt: task.startedAt,
        startedAtMs: task.startedAtMs,
        finishedAt: task.finishedAt,
        finishedAtMs: task.finishedAtMs,
        durationMs: task.durationMs,
        lastRunDurationMs: task.lastRunDurationMs,
        currentRunStartedAtMs: task.currentRunStartedAtMs,
        timeoutTriggered: task.timeoutTriggered,
        timedOut: task.timedOut,
        finishInFlight: task.finishInFlight,
        finalizePromise: task.finalizePromise,
        pendingTurns: task.pendingTurns,
        lastStartedRunId: task.lastStartedRunId
      };
    }

    function resetTaskForResume(task) {
      var snap = snapshotTaskForResume(task);
      task.finalized = false;
      task.notified = false;
      task.state = 'queued';
      task.ok = false;
      task.runId = null;
      task.error = null;
      task.resultSummary = '';
      // usage 是子代理会话累计口径：续聊排队/运行期间保留上一轮累计值，
      // 新一轮 run 结束后由 handleRunFinish 用 service.getContext 的最新累计值覆盖。
      task.cache = null;
      task.startedAt = null;
      task.startedAtMs = null;
      task.finishedAt = null;
      task.finishedAtMs = null;
      task.durationMs = 0;
      task.lastRunDurationMs = 0;
      task.currentRunStartedAtMs = null;
      task.timeoutTriggered = false;
      task.timedOut = false;
      task.finishInFlight = false;
      task.finalizePromise = null;
      task.pendingTurns = 0;
      task.lastStartedRunId = null;
      return snap;
    }

    function restoreTaskSnapshot(task, snap) {
      if (!task || !snap) return;
      Object.keys(snap).forEach(function (k) { task[k] = snap[k]; });
    }

    async function sendMessage(input) {
      if (disposed) throw mkError('EIO', '子代理管理器已释放');
      input = input || {};
      var content = typeof input.content === 'string' ? input.content : '';
      if (!content.trim()) {
        throw mkError('EINVAL', '消息不能为空', { reason: 'empty_message' });
      }
      if (content.length > maxMessageChars) {
        throw mkError('ELIMIT', '消息长度超过上限（' + content.length + ' > ' + maxMessageChars + '）', {
          reason: 'message_too_long',
          length: content.length,
          limit: maxMessageChars
        });
      }
      var sender = await resolveSender(input.fromSessionId, input.fromAgentId);
      var target = await resolveTarget(sender, input);

      if (target.sessionId === sender.sessionId || target.agentId === sender.agentId) {
        throw mkError('EINVAL', '不能给自己发消息', { reason: 'self_message' });
      }

      var targetSession = null;
      try { targetSession = await store.getSession(target.sessionId); } catch (_e) { targetSession = null; }
      if (!targetSession) {
        throw mkError('ENOENT', '目标会话不存在: ' + target.sessionId, { reason: 'target_not_found' });
      }
      var targetRoot = targetSession.rootSessionId ? String(targetSession.rootSessionId) : String(targetSession.id);
      if (targetRoot !== sender.rootSessionId) {
        throw mkError('ENOENT', '目标不在同一代理树中', { reason: 'cross_root' });
      }

      var targetTask = target.task || findTaskBySession(target.sessionId);
      var resumeTaskPending = null;
      if (targetTask) {
        /*
         * 预算提前拒绝：token 预算按子代理会话累计；已达到预算时不再接受
         * 继续消息，避免新起一轮后才发现超预算。接近预算时由返回值/摘要
         * 报告 tokensRemaining。
         */
        if (tokenBudget > 0) {
          var targetBreakdown = usageBudgetBreakdown(targetTask.usage);
          var usedForBudget = targetBreakdown.effectiveTokens;
          if (usedForBudget === 0 && targetTask.error && targetTask.error.reason === 'token_budget') {
            usedForBudget = Number(targetTask.error.spentTokens) || 0;
          }
          if (usedForBudget >= tokenBudget && targetTask.budgetExempt !== true) {
            /*
             * 显式唤醒豁免：只有直接队长（父会话）或根会话可以唤醒已耗尽预算的
             * 子代理；一旦接受唤醒，后续该子代理的 token 硬预算对本任务豁免，
             * 避免下一轮立即再次 token_budget。用户从 UI 发消息走 service
             * （由 service.beginRun 识别 token_budget 并豁免）。
             */
            var canWakeBudget = String(sender.sessionId) === String(targetTask.parentSessionId) ||
              String(sender.sessionId) === String(targetTask.rootSessionId);
            if (canWakeBudget) {
              targetTask.budgetExempt = true;
              try {
                if (service && typeof service.exemptSubagentBudget === 'function') {
                  service.exemptSubagentBudget(targetTask.sessionId, true);
                }
              } catch (_eBudgetExempt) {}
            } else {
            var budgetErr = {
              reason: 'token_budget',
              budgetBasis: 'effective',
              spentTokens: usedForBudget,
              budgetTokens: tokenBudget,
              tokensUsed: usedForBudget,
              tokensRemaining: 0
            };
            if (targetBreakdown.uncachedInputTokens !== null) budgetErr.uncachedInputTokens = targetBreakdown.uncachedInputTokens;
            if (targetBreakdown.outputTokens !== null) budgetErr.outputTokens = targetBreakdown.outputTokens;
            if (targetBreakdown.rawTokens !== null) budgetErr.rawTokens = targetBreakdown.rawTokens;
            if (targetBreakdown.cacheReadTokens !== null) budgetErr.cacheReadTokens = targetBreakdown.cacheReadTokens;
            throw mkError('ELIMIT', '子代理有效 token 预算已用尽（未命中缓存输入+输出）: ' + usedForBudget + ' / ' + tokenBudget, budgetErr);
            }
          }
        }
        if (targetTask.finalized || isTerminalState(targetTask.state)) {
          if (targetTask.finishInFlight) {
            throw mkError('EINVAL', '子代理正在收尾，请稍后重试', { reason: 'child_finishing' });
          }
          if (maxTurnsPerChild > 0 && (targetTask.turns || 0) + (targetTask.pendingTurns || 0) >= maxTurnsPerChild) {
            throw mkError('ELIMIT', '子代理轮次预算已用尽（' + maxTurnsPerChild + '）', {
              reason: 'child_turn_limit',
              limit: maxTurnsPerChild
            });
          }
          resumeTaskPending = targetTask;
        }
        if (maxTurnsPerChild > 0 && !resumeTaskPending && (targetTask.turns || 0) + (targetTask.pendingTurns || 0) >= maxTurnsPerChild) {
          throw mkError('ELIMIT', '子代理轮次预算已用尽（' + maxTurnsPerChild + '）', {
            reason: 'child_turn_limit',
            limit: maxTurnsPerChild
          });
        }
      }
      var targetBudgetInfo = targetTask ? tokenBudgetInfo(targetTask) : null;

      var currentCount = inboxCounts[target.sessionId] || 0;
      if (currentCount >= maxMessagesPerSession) {
        throw mkError('ELIMIT', '接收会话的 AI 消息数量已达上限（' + maxMessagesPerSession + '）', {
          reason: 'message_limit',
          limit: maxMessagesPerSession
        });
      }
      var currentChars = inboxChars[target.sessionId] || 0;
      if (currentChars + content.length > maxTotalMessageChars) {
        throw mkError('ELIMIT', '接收会话的 AI 消息总长度已达上限（' + maxTotalMessageChars + '）', {
          reason: 'message_total_limit',
          limit: maxTotalMessageChars
        });
      }
      var pairKey = sender.agentId < (target.agentId || '')
        ? sender.agentId + '|' + (target.agentId || '')
        : (target.agentId || '') + '|' + sender.agentId;
      var prevPairKey = activePairKey;
      var prevPairCount = activePairCount;
      var nextPairCount = (prevPairKey === pairKey ? prevPairCount : 0) + 1;
      if (nextPairCount > maxMessagesPerPair) {
        throw mkError('ELIMIT', '同一对代理连续消息数量已达上限（' + maxMessagesPerPair + '）', {
          reason: 'message_pair_limit',
          limit: maxMessagesPerPair
        });
      }

      var messageId = typeof AG.uid === 'function' ? AG.uid('amsg') : ('amsg_' + Date.now());
      var text = messageTextFor(sender, content);
      var notice = {
        recipientSessionId: target.sessionId,
        fromAgentId: sender.agentId,
        fromSessionId: sender.sessionId,
        content: content,
        messageId: messageId,
        text: text
      };

      var prevCount = currentCount;
      var prevChars = currentChars;
      inboxCounts[target.sessionId] = prevCount + 1;
      inboxChars[target.sessionId] = prevChars + content.length;
      activePairKey = pairKey;
      activePairCount = nextPairCount;
      var reservedTurn = false;
      var resumeSnapshot = null;
      if (targetTask) {
        if (resumeTaskPending) {
          resumeSnapshot = resetTaskForResume(targetTask);
          armTimeBudget(targetTask);
        }
        targetTask.pendingTurns = (targetTask.pendingTurns || 0) + 1;
        reservedTurn = true;
      }
      try {
        var ret = null;
        if (service && typeof service.notifyAgentMessage === 'function') {
          ret = await service.notifyAgentMessage(notice);
        }
        if (ret && ret.ok === false) {
          throw mkError('EIO', '接收者 AI 消息入队失败: ' + (ret.reason || 'unknown'), {
            reason: ret.reason || 'notify_failed'
          });
        }
      } catch (err) {
        inboxCounts[target.sessionId] = prevCount;
        inboxChars[target.sessionId] = prevChars;
        activePairKey = prevPairKey;
        activePairCount = prevPairCount;
        if (reservedTurn && targetTask) {
          targetTask.pendingTurns = Math.max(0, (targetTask.pendingTurns || 1) - 1);
        }
        if (resumeSnapshot && targetTask) {
          clearTaskTimer(targetTask);
          restoreTaskSnapshot(targetTask, resumeSnapshot);
        }
        throw err;
      }
      var sendResult = {
        ok: true,
        messageId: messageId,
        toAgentId: target.agentId,
        toSessionId: target.sessionId,
        delivery: 'queued'
      };
      if (targetBudgetInfo) {
        sendResult.tokenBudget = targetBudgetInfo.tokenBudget;
        sendResult.tokensUsed = targetBudgetInfo.tokensUsed;
        sendResult.tokensRemaining = targetBudgetInfo.tokensRemaining;
        sendResult.budgetBasis = targetBudgetInfo.budgetBasis;
        if (targetBudgetInfo.budgetExceeded) sendResult.budgetExceeded = true;
      }
      return sendResult;
    }

    /* ------------------------------------------------------------------ *
     * 查询 / dispose
     * ------------------------------------------------------------------ */

    function listTasks(parentSessionId) {
      var out = [];
      var filterParent = parentSessionId !== undefined && parentSessionId !== null && parentSessionId !== ''
        ? String(parentSessionId)
        : null;
      var ids = Object.keys(tasksById);
      var list = [];
      for (var i = 0; i < ids.length; i++) {
        var task = tasksById[ids[i]];
        if (!task) continue;
        if (filterParent !== null && String(task.parentSessionId) !== filterParent) continue;
        list.push(task);
      }
      list.sort(function (a, b) {
        return (a.createdAtMs || 0) - (b.createdAtMs || 0) ||
          String(a.jobId).localeCompare(String(b.jobId));
      });
      for (var j = 0; j < list.length; j++) out.push(toSummary(list[j]));
      return out;
    }

    function getTask(jobId) {
      var task = findTaskByJobId(jobId);
      return task ? toSummary(task) : null;
    }

    function getChildSessionId(jobId) {
      var task = findTaskByJobId(jobId);
      return task ? task.sessionId : null;
    }

    /*
     * 页面刷新后重建已存在的队友任务（内存任务状态丢失）。
     * terminated 任务用于继续/查询；刷新时仍未结束的任务标记为中断并补父事件，
     * 不自动启动新的 run（避免冷启动时擅自唤醒父代理）。
     */
    async function hydrate() {
      if (disposed || !store || typeof store.listSessions !== 'function') return { hydrated: 0 };
      var sessions = [];
      try {
        sessions = await store.listSessions({ includeArchived: true, includeSubagents: true });
      } catch (_eList) { sessions = []; }
      var count = 0;
      for (var i = 0; i < sessions.length; i++) {
        var session = sessions[i];
        if (!session || !session.meta || !session.meta.subagent) continue;
        var meta = session.meta.subagent;
        var jobId = meta.jobId === undefined || meta.jobId === null ? '' : String(meta.jobId);
        if (!jobId || tasksById[jobId] || tasksBySession[String(session.id)]) continue;
        var rawState = meta.state || 'done';
        var wasActive = rawState === 'queued' || rawState === 'running';
        var state = wasActive ? 'error' : rawState;
        var error = meta.error ? clone(meta.error) : null;
        if (wasActive) {
          error = {
            code: (ERR && ERR.EABORT) || 'EABORT',
            message: '页面刷新或关闭，队友运行已中断',
            aborted: true,
            reason: 'interrupted'
          };
        }
        var createdAt = meta.createdAt || session.createdAt || nowIso();
        var startedAt = meta.startedAt || null;
        var finishedAt = meta.finishedAt || (wasActive ? nowIso() : null);
        var createdAtMs = Date.parse(createdAt);
        if (!isFinite(createdAtMs)) createdAtMs = Date.now();
        var startedAtMs = startedAt ? Date.parse(startedAt) : 0;
        if (!isFinite(startedAtMs)) startedAtMs = 0;
        var finishedAtMs = finishedAt ? Date.parse(finishedAt) : 0;
        if (!isFinite(finishedAtMs)) finishedAtMs = 0;
        var parentSessionId = session.parentSessionId || meta.parentSessionId || null;
        /*
         * 预算/usage 恢复口径：
         * - meta.usage 存在时优先保留 meta 口径（正常收尾会写入累计 usage）；
         * - meta 缺 usage（首次 run 中途刷新/旧数据）时，仅对子代理会话回退读取
         *   service.getContext(sessionId) 的会话累计 usage（来自子会话事件），
         *   并把同样的 usage 带入中断事件与预算字段；失败/模块缺失时静默降级为空。
         * 不改变正在运行路径，只在 hydrate 时使用。
         */
        var hydratedUsage = null;
        var hydratedCache = null;
        if (meta.usage) {
          hydratedUsage = clone(meta.usage);
          hydratedCache = meta.cache ? clone(meta.cache) : null;
        } else if (service && typeof service.getContext === 'function') {
          try {
            var hydratedCtx = await service.getContext(String(session.id));
            if (hydratedCtx && hydratedCtx.usage) {
              var hydratedCtxUsage = hydratedCtx.usage.session !== undefined
                ? hydratedCtx.usage.session
                : hydratedCtx.usage;
              if (hydratedCtxUsage && typeof hydratedCtxUsage === 'object') {
                hydratedUsage = clone(hydratedCtxUsage);
              }
            }
            if (hydratedCtx && hydratedCtx.cache && typeof hydratedCtx.cache === 'object') {
              hydratedCache = clone(hydratedCtx.cache);
            }
          } catch (_eHydrateUsage) {}
        }
        var task = {
          jobId: jobId,
          sessionId: String(session.id),
          agentId: meta.agentId || (String(session.id).slice(0, 28)),
          parentSessionId: parentSessionId,
          parentAgentId: meta.parentAgentId || 'root',
          mode: meta.mode || 'spawn',
          title: meta.title || meta.brief || jobId,
          brief: meta.brief || '',
          depth: isNonNegInt(session.depth) ? session.depth : 1,
          rootSessionId: session.rootSessionId || parentSessionId || String(session.id),
          state: state,
          runId: meta.runId || null,
          createdAt: createdAt,
          createdAtMs: createdAtMs,
          startedAt: startedAt,
          startedAtMs: startedAtMs,
          finishedAt: finishedAt,
          finishedAtMs: finishedAtMs,
          durationMs: (typeof meta.durationMs === 'number' && isFinite(meta.durationMs)) ? meta.durationMs : Math.max(0, (finishedAtMs || Date.now()) - (startedAtMs || createdAtMs)),
          lastRunDurationMs: (typeof meta.lastRunDurationMs === 'number' && isFinite(meta.lastRunDurationMs) && meta.lastRunDurationMs >= 0)
            ? meta.lastRunDurationMs
            : ((typeof meta.durationMs === 'number' && isFinite(meta.durationMs)) ? meta.durationMs : 0),
          currentRunStartedAtMs: null,
          resultSummary: meta.resultSummary || '',
          error: error,
          usage: hydratedUsage,
          cache: hydratedCache,
          turns: meta.turns || 0,
          pendingTurns: 0,
          finalized: true,
          notified: true,
          timeoutTimer: null,
          waiters: [],
          finishInFlight: false,
          lastStartedRunId: null,
          timeoutTriggered: meta.timeoutTriggered === true,
          timedOut: meta.timedOut === true ||
            (meta.error && meta.error.reason === 'timeout') || false,
          budgetExempt: meta.budgetExempt === true,
          timeBudgetMs: (typeof meta.timeBudgetMs === 'number' && isFinite(meta.timeBudgetMs) &&
            meta.timeBudgetMs >= 0 && Math.floor(meta.timeBudgetMs) === meta.timeBudgetMs)
            ? meta.timeBudgetMs
            : readSessionTimeLimit(session.meta),
          ok: state === 'done',
          finalizePromise: null
        };
        tasksById[jobId] = task;
        tasksBySession[task.sessionId] = task;
        count++;
        if (wasActive) {
          var hydratedBudget = tokenBudgetInfo(task);
          try { await updateChildMeta(task); } catch (_eMeta) {}
          if (parentSessionId) {
            try {
              await appendEventAndEmit(String(parentSessionId), {
                type: 'subagent.finished',
                data: {
                  parentSessionId: String(parentSessionId),
                  parentAgentId: task.parentAgentId,
                  jobId: task.jobId,
                  sessionId: task.sessionId,
                  agentId: task.agentId,
                  mode: task.mode,
                  title: task.title,
                  state: 'error',
                  ok: false,
                  error: clone(task.error),
                  resultSummary: '',
                  usage: task.usage ? clone(task.usage) : null,
                  cache: task.cache ? clone(task.cache) : null,
                  startedAt: task.startedAt,
                  finishedAt: task.finishedAt,
                  durationMs: task.durationMs,
                  lastRunDurationMs: taskLastRunDurationMs(task),
                  totalDurationMs: taskTotalDurationMs(task),
                  turns: task.turns || 0,
                  timeBudgetMs: task.timeBudgetMs > 0 ? task.timeBudgetMs : 0,
                  timeoutTriggered: task.timeoutTriggered === true,
                  timedOut: taskTimedOut(task),
                  tokenBudget: hydratedBudget.tokenBudget,
                  tokensUsed: hydratedBudget.tokensUsed,
                  tokensRemaining: hydratedBudget.tokensRemaining,
                  budgetExceeded: hydratedBudget.budgetExceeded,
                  budgetBasis: hydratedBudget.budgetBasis,
                  hasResult: taskHasResult(task),
                  text: buildFinishText(task)
                }
              });
            } catch (_eParentEvent) {}
          }
        }
      }
      return { hydrated: count };
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      for (var i = 0; i < offFns.length; i++) {
        try { offFns[i](); } catch (_e) {}
      }
      offFns = [];
      var ids = Object.keys(tasksById);
      for (var j = 0; j < ids.length; j++) {
        var disposedTask = tasksById[ids[j]];
        clearTaskTimer(disposedTask);
        try {
          if (disposedTask && disposedTask.sessionId && service &&
              typeof service.markSubagentStopped === 'function') {
            service.markSubagentStopped(disposedTask.sessionId, false);
          }
        } catch (_eStoppedDispose) {}
      }
      /* 不自动取消已运行子代理：由 lead/boot 决定。 */
    }

    /*
     * 删除会话（含级联子树）时移除内存子代理任务与 owner：
     * - 覆盖 sessionId 属于被删集合的任务，以及父会话属于被删集合的任务；
     * - 清除超时定时器、抑制完成通知、唤醒 waiters，并从 tasksById/tasksBySession
     *   和消息配额计数中删除，之后 run:finish 找不到任务，不会补发 session_missing；
     * - 运行中的子会话 run 由 service.deleteSession 统一 stop，本方法不重复停止。
     */
    function discardSessions(sessionIds) {
      var list = Array.isArray(sessionIds) ? sessionIds : [sessionIds];
      var wanted = Object.create(null);
      for (var w = 0; w < list.length; w++) {
        if (list[w] === undefined || list[w] === null) continue;
        var sid = String(list[w]);
        if (sid) wanted[sid] = true;
      }
      var result = { removed: [], clearedInbox: [] };
      if (!Object.keys(wanted).length) return result;
      var ids = Object.keys(tasksById);
      for (var i = 0; i < ids.length; i++) {
        var jobId = ids[i];
        var task = tasksById[jobId];
        if (!task) continue;
        var ownSid = task.sessionId == null ? '' : String(task.sessionId);
        var parentSid = task.parentSessionId == null ? '' : String(task.parentSessionId);
        if (!wanted[ownSid] && !wanted[parentSid]) continue;
        task.suppressNotify = true;
        task.notified = true;
        task.cancelPromise = null;
        clearTaskTimer(task);
        if (!task.finalized) {
          task.finalized = true;
          task.state = task.state === 'done' ? 'done' : 'cancelled';
        }
        try { resolveWaiters(task); } catch (_eWaiters) {}
        delete tasksById[jobId];
        if (task.sessionId !== undefined && task.sessionId !== null) {
          delete tasksBySession[String(task.sessionId)];
          try {
            if (service && typeof service.markSubagentStopped === 'function') {
              service.markSubagentStopped(task.sessionId, false);
            }
          } catch (_eStoppedDiscardTask) {}
        }
        result.removed.push(jobId);
      }
      for (var s = 0; s < list.length; s++) {
        if (list[s] === undefined || list[s] === null) continue;
        var discardKey = String(list[s]);
        if (!discardKey) continue;
        try {
          if (service && typeof service.markSubagentStopped === 'function') {
            service.markSubagentStopped(discardKey, false);
          }
        } catch (_eStoppedDiscard) {}
      }
      for (var s2 = 0; s2 < list.length; s2++) {
        if (list[s2] === undefined || list[s2] === null) continue;
        var key = String(list[s2]);
        if (!key) continue;
        if (Object.prototype.hasOwnProperty.call(inboxCounts, key)) {
          delete inboxCounts[key];
          result.clearedInbox.push(key);
        }
        if (Object.prototype.hasOwnProperty.call(inboxChars, key)) delete inboxChars[key];
      }
      return result;
    }

    /*
     * 把 manager 的 tokenBudget 传给 service/loop：子代理 run 的模型 step 才能在
     * 达到/超过预算后停止发起新请求；根会话不传预算，不受影响。
     * tokenBudget=0 表示不限，同样同步给 service 关闭检查。
     */
    if (typeof service.setSubagentTokenBudget === 'function') {
      try { service.setSubagentTokenBudget(tokenBudget); } catch (_eBudgetSync) {}
    }

    var manager = {
      store: store,
      service: service,
      pollMs: pollMs,
      tokenBudget: tokenBudget,
      on: on,
      off: off,
      emit: emitLocal,
      spawn: spawn,
      fork: fork,
      handleRunStart: handleRunStart,
      handleRunFinish: handleRunFinish,
      cancel: cancel,
      discardSessions: discardSessions,
      sendMessage: sendMessage,
      listTasks: listTasks,
      getTask: getTask,
      toLeaderSummary: toLeaderSummary,
      leaderListTasks: leaderListTasks,
      leaderGetTask: leaderGetTask,
      leaderSendMessage: leaderSendMessage,
      leaderSpawn: leaderSpawn,
      leaderFork: leaderFork,
      getChildSessionId: getChildSessionId,
      hydrate: hydrate,
      dispose: dispose
    };
    return manager;
  }

  AG.createSubagentManager = createSubagentManager;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
