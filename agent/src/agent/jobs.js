(function (AG) {
  'use strict';

  /*
   * agent 侧 Job 管理：复用 devtool 的 DT.Jobs（页内共享 Job 管理器）。
   * - 不另造 jobId / 状态机：submit / result / list / cancel 全部走 host.getServices().jobs；
   *   Agent 的后台工具与命令台 jobs.* 共用同一批 job（同一个 DT.Jobs）；
   *   但 Agent 工具通过 sessionId 只暴露本会话提交的 job。
   * - 只补充 agent 自己的 owner 信息、完成通知、job_output 读取与取消语义。
   * - 支持按调用方 sessionId 收紧可见性：Agent 工具只操作本会话提交的 job；
   *   不传 sessionId 的旧调用保持“全部可见”（命令台/用户侧 DT.Jobs 不受影响）。
   * - 不写会话事件、不启动/唤醒 run：这些由 service.notifyJobFinished / cancelJobNotice 负责。
   * - 页内 Job 仅当前页面有效：刷新 / 关页 / 切 App 后任务与结果都会消失，不持久化。
   *
   * 公开接口：
   *  - AG.createAgentJobManager({ host, tools, getService, pollMs? })
   *  - available()
   *  - submitToolJob({ toolId, args, ctx, timeoutMs, kind, label })
   *  - listJobs({ sessionId }?) / getJob(jobId, { sessionId }?)   （不包含完整 result）
   *  - waitForJob(jobId, { wait, timeoutMs, signal, pollMs?, sessionId? })
   *  - readJobOutput(jobId, opts)            （包含 result；opts.sessionId 收紧到本会话）
   *  - cancelJob(jobId, { reason, byModel, sessionId? })
   *  - markJobRead(jobId, { sessionId }?)
   *  - 传入 sessionId（即使为空）即进入收紧模式：只有 owner.sessionId 严格相等的 job 可见；
   *    无 owner（命令台/其他工具提交）、其他会话、父/子代理会话均不可见、不可读、不可取消。
   *  - buildNotice(jobId, snapshot)
   *  - _poll() / dispose()
   */

  var TERMINAL = { done: true, error: true, cancelled: true };
  var DEFAULT_POLL_MS = 100;
  var DEFAULT_WAIT_MS = 30 * 1000;
  var MAX_WAIT_MS = 10 * 60 * 1000;
  var DEFAULT_JOB_TIMEOUT_MS = 120 * 1000;
  var MAX_JOB_TIMEOUT_MS = 10 * 60 * 1000;
  var TIMEOUT_GRACE_MS = 5 * 1000;
  var MAX_NOTICE_CHARS = 2048;
  var JOB_NOTE = '页内异步 job：仅当前页面有效且仅本会话可见，刷新/关页即失；用 job_output 读取进度或结果，用 job_kill 取消。';

  function mkError(codeKey, message) {
    var code = (AG.ERR && AG.ERR[codeKey]) || codeKey;
    return AG.makeError(code, message);
  }

  function isPlainObject(v) {
    if (typeof AG.isPlainObject === 'function') return AG.isPlainObject(v);
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  function hasOwn(obj, key) {
    return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
  }

  function positiveNumber(v) {
    var n = Number(v);
    if (!isFinite(n) || n <= 0) return null;
    return n;
  }

  function resolveInterval(v, fallback) {
    var n = Number(v);
    if (isFinite(n) && n > 0) return Math.max(1, Math.floor(n));
    return fallback;
  }

  function resolveWaitTimeout(v) {
    var n = Number(v);
    if (!isFinite(n) || n <= 0) return DEFAULT_WAIT_MS;
    n = Math.round(n);
    if (n < 1) n = 1;
    if (n > MAX_WAIT_MS) n = MAX_WAIT_MS;
    return n;
  }

  function normalizeDepth(v) {
    var n = Number(v);
    if (!isFinite(n) || n < 0) return 0;
    return Math.floor(n);
  }

  function normalizeText(v, fallback) {
    if (v == null) return fallback;
    var s = String(v).trim();
    return s || fallback;
  }

  function normalizeJobId(jobId) {
    return jobId == null ? '' : String(jobId);
  }

  function normalizeSessionId(v) {
    if (v == null) return '';
    return String(v);
  }

  /*
   * 是否启用会话收紧：调用方显式传了 sessionId（对象属性或字符串）才收紧。
   * 完全不传时保持旧的“全部可见”，命令台/用户侧直接使用 DT.Jobs 或旧调用不回归。
   */
  function readScope(opts) {
    if (typeof opts === 'string') return { scoped: true, sessionId: normalizeSessionId(opts) };
    if (opts && typeof opts === 'object' && hasOwn(opts, 'sessionId')) {
      return { scoped: true, sessionId: normalizeSessionId(opts.sessionId) };
    }
    return { scoped: false, sessionId: null };
  }

  /* 父子代理各有独立 sessionId，按 sessionId 严格相等判断，不做同根树放宽。 */
  function ownerMatchesSession(owner, sessionId) {
    if (!owner || !sessionId) return false;
    var ownSid = normalizeSessionId(owner.sessionId);
    return !!ownSid && ownSid === sessionId;
  }

  function assertOwnerAccess(owner, sessionId, jobId) {
    if (!sessionId) {
      throw mkError('EINVAL', '缺少会话身份（sessionId），无法操作后台 job');
    }
    if (!ownerMatchesSession(owner, sessionId)) {
      throw mkError('ENOENT', 'job 不存在或不属于当前会话: ' + jobId);
    }
  }

  function nowIso() {
    try {
      if (typeof AG.nowIso === 'function') return AG.nowIso();
    } catch (_e) {}
    return new Date().toISOString();
  }

  function safeStringify(value) {
    try {
      var s = JSON.stringify(value);
      if (typeof s === 'string') return s;
    } catch (_e) {}
    try { return String(value); } catch (_e2) { return ''; }
  }

  function errText(e) {
    if (e == null) return '';
    if (typeof e === 'string') return e;
    if (typeof e === 'object') {
      var code = e.code ? '[' + e.code + '] ' : '';
      var msg;
      if (e.message != null) msg = String(e.message);
      else if (e.error != null) msg = String(e.error);
      else msg = safeStringify(e);
      return code + msg;
    }
    return String(e);
  }

  function contentToText(content) {
    if (typeof content === 'string') return content;
    if (content == null) return '';
    if (!Array.isArray(content)) return safeStringify(content);
    var parts = [];
    for (var i = 0; i < content.length; i++) {
      var b = content[i];
      if (b == null) continue;
      if (typeof b === 'string') { parts.push(b); continue; }
      if (typeof b === 'object' && b.type === 'text') {
        parts.push(String(b.text == null ? '' : b.text));
      } else if (typeof b === 'object' && b.text != null) {
        parts.push(String(b.text));
      } else if (typeof b === 'object') {
        parts.push('[' + (b.type || 'block') + ']');
      } else {
        parts.push(String(b));
      }
    }
    return parts.join('\n');
  }

  /* 最终 result 若是 agent tool result（ok/content/error），优先取 content 文本。 */
  function extractResultText(result) {
    if (result == null) return '';
    if (typeof result === 'string') return result;
    if (typeof result !== 'object') return String(result);
    if (Array.isArray(result.content)) return contentToText(result.content);
    if (typeof result.content === 'string') return result.content;
    if (result.content != null) return contentToText(result.content);
    if (result.ok !== undefined || result.error !== undefined) {
      if (result.error) return errText(result.error);
      if (result.data !== undefined) return safeStringify(result.data);
      return '';
    }
    if (result.text != null) return String(result.text);
    if (result.error) return errText(result.error);
    return safeStringify(result);
  }

  function isDoneResult(res) {
    if (!res || typeof res !== 'object') return false;
    if (res.done === true) return true;
    return TERMINAL[res.state] === true;
  }

  function ownerPublic(owner) {
    if (!owner) return null;
    return {
      sessionId: owner.sessionId == null ? null : owner.sessionId,
      agentId: owner.agentId == null ? null : owner.agentId,
      depth: owner.depth == null ? 0 : owner.depth,
      toolId: owner.toolId == null ? null : owner.toolId,
      label: owner.label == null ? (owner.toolId == null ? null : owner.toolId) : owner.label
    };
  }

  /*
   * 把 DT.Jobs 的 meta / result 与 agent owner 合并成快照。
   * includeResult=false 时去掉完整 result（listJobs / getJob / cancelJob 用）。
   */
  function makeSnapshot(meta, owner, includeResult) {
    var out = {};
    var state;
    var src = (meta && typeof meta === 'object') ? meta : {};
    Object.keys(src).forEach(function (k) {
      if (k === 'owner') return;
      if (!includeResult && k === 'result') return;
      out[k] = src[k];
    });
    var jobId = out.jobId != null ? out.jobId : null;
    if (jobId != null) out.jobId = String(jobId);

    state = out.state;
    if (state == null || state === '') state = 'unknown';
    out.state = state;

    if (out.kind == null || out.kind === '') {
      out.kind = (owner && (owner.kind || owner.toolId)) || src.kind || null;
    }
    if (out.done === undefined) out.done = TERMINAL[state] === true;
    if (out.ok === undefined) out.ok = state === 'done';
    if (out.cancelled === undefined) out.cancelled = state === 'cancelled';
    if (out.timedOut === undefined) out.timedOut = false;
    if (out.errorCode === undefined) out.errorCode = null;
    if (out.error === undefined) out.error = null;
    if (out.createdAt === undefined) out.createdAt = null;
    if (out.startedAt === undefined) out.startedAt = null;
    if (out.finishedAt === undefined) out.finishedAt = null;
    if (out.durationMs === undefined) out.durationMs = 0;
    if (out.timeoutMs === undefined) out.timeoutMs = owner && owner.timeoutMs != null ? owner.timeoutMs : null;
    if (includeResult && !hasOwn(out, 'result')) out.result = null;
    out.owner = ownerPublic(owner);
    return out;
  }

  function computeJobTimeout(explicit, args) {
    var n = positiveNumber(explicit);
    if (n != null) return Math.max(1, Math.round(n));
    var toolTimeout = positiveNumber(args && args.timeoutMs);
    if (toolTimeout != null) {
      var withGrace = Math.round(toolTimeout) + TIMEOUT_GRACE_MS;
      return Math.min(MAX_JOB_TIMEOUT_MS, Math.max(1, withGrace));
    }
    return DEFAULT_JOB_TIMEOUT_MS;
  }

  function waitTick(ms, signal) {
    return new Promise(function (resolve) {
      var settled = false;
      var timer = null;
      function cleanup() {
        if (timer) { clearTimeout(timer); timer = null; }
        if (signal && typeof signal.removeEventListener === 'function') {
          try { signal.removeEventListener('abort', onAbort); } catch (_e) {}
        }
      }
      function finish() {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      }
      function onAbort() { finish(); }
      timer = setTimeout(finish, Math.max(0, Number(ms) || 0));
      if (signal && typeof signal.addEventListener === 'function') {
        try { signal.addEventListener('abort', onAbort); } catch (_e) {}
        if (signal.aborted) finish();
      }
    });
  }

  function createAgentJobManager(options) {
    options = options || {};
    var host = options.host || null;
    var tools = options.tools || null;
    var getServiceOption = options.getService;
    var pollMs = resolveInterval(options.pollMs, DEFAULT_POLL_MS);

    var owners = Object.create(null);
    var timer = null;
    var disposed = false;

    function resolveService() {
      if (typeof getServiceOption === 'function') {
        try { return getServiceOption() || null; } catch (_e) { return null; }
      }
      return getServiceOption && typeof getServiceOption === 'object' ? getServiceOption : null;
    }

    function jobsManager() {
      try {
        if (!host || typeof host.getServices !== 'function') return null;
        var services = host.getServices();
        var jobs = services && services.jobs;
        if (jobs &&
            typeof jobs.submit === 'function' &&
            typeof jobs.result === 'function' &&
            typeof jobs.list === 'function') {
          return jobs;
        }
      } catch (_e) {}
      return null;
    }

    function requireJobs() {
      var js = jobsManager();
      if (!js) {
        throw mkError('EIO', 'DT.Jobs 不可用：host.getServices().jobs 缺少 submit/result/list，无法使用后台 job');
      }
      return js;
    }

    function ownerFor(jobId) {
      return owners[normalizeJobId(jobId)] || null;
    }

    function armPoll() {
      if (disposed || timer || pollMs <= 0) return;
      timer = setTimeout(function () {
        timer = null;
        pollOnce();
      }, pollMs);
      try {
        if (timer && typeof timer.unref === 'function') timer.unref();
      } catch (_e) {}
    }

    function stopPoll() {
      if (!timer) return;
      try { clearTimeout(timer); } catch (_e) {}
      timer = null;
    }

    function tryCancelJobNotice(owner, jobId) {
      if (!owner || owner.sessionId == null || owner.sessionId === '') return false;
      var svc = resolveService();
      if (!svc || typeof svc.cancelJobNotice !== 'function') return false;
      try {
        var ret = svc.cancelJobNotice(owner.sessionId, jobId);
        if (ret && typeof ret.then === 'function') ret.then(function () {}, function () {});
        return true;
      } catch (_e) {
        return false;
      }
    }

    /*
     * 生成短完成通知：完整内容不超过 MAX_NOTICE_CHARS 时内联输出；
     * 否则只提示用 job_output 读取，绝不把大结果塞进通知。
     */
    function buildNotice(jobId, snapshot) {
      var id = normalizeJobId(jobId);
      var snap = snapshot;
      if (!snap || typeof snap !== 'object') {
        var js = jobsManager();
        snap = null;
        if (js) {
          try { snap = js.result(id); } catch (_e) { snap = null; }
        }
        if (!snap || typeof snap !== 'object') snap = {};
      } else if (!hasOwn(snap, 'result') && hasOwn(snap, 'state')) {
        /* 传入的是 listJobs/getJob 的无 result 快照时，尽量补取一次完整结果用于输出。 */
        var js2 = jobsManager();
        if (js2) {
          try {
            var full = js2.result(id);
            if (full && typeof full === 'object') snap = full;
          } catch (_e2) {}
        }
      }
      if (!id && snap.jobId != null) id = String(snap.jobId);
      var own = ownerFor(id);
      var kindRaw = snap.kind != null && String(snap.kind) !== ''
        ? String(snap.kind)
        : ((own && (own.kind || own.toolId)) ? (own.kind || own.toolId) : 'job');
      var labelRaw = (own && (own.label || own.toolId)) ? (own.label || own.toolId) : kindRaw;
      var state = snap.state != null && String(snap.state) !== ''
        ? String(snap.state)
        : (snap.done === true ? (snap.ok === true ? 'done' : 'error') : 'running');
      if (snap.cancelled === true) state = 'cancelled';
      var kind = String(kindRaw).slice(0, 80);
      var label = String(labelRaw).slice(0, 120);

      var head = 'background job ' + id + ' (' + kind + ': ' + label + ') finished [status: ' + state + ']';
      if (snap.timedOut === true) head += ' (timed out)';
      head += '.';

      var errorText = snap.error != null && snap.error !== '' ? errText(snap.error) : '';
      if (!errorText && snap.result && typeof snap.result === 'object' && snap.result.ok === false && snap.result.error) {
        errorText = errText(snap.result.error);
      }
      var lines = [head];
      if (errorText) lines.push('Error: ' + resetLineError(errorText));

      var outputText = extractResultText(snap.result);
      if (!outputText) {
        if (state === 'done') lines.push('Output: (empty)');
        return lines.join('\n');
      }
      var base = lines.join('\n');
      var candidate = base + '\nOutput:\n' + outputText;
      if (candidate.length <= MAX_NOTICE_CHARS) return candidate;
      return base + '\nRead its output with job_output.';
    }

    function resetLineError(text) {
      var s = String(text == null ? '' : text);
      if (s.length > 800) s = s.slice(0, 800) + '…';
      return s;
    }

    function deliverNotice(jobId, result, owner) {
      try {
        var svc = resolveService();
        var sessionId = owner && owner.sessionId;
        if (!sessionId || !svc || typeof svc.notifyJobFinished !== 'function') return;
        var kind = result && result.kind != null && String(result.kind) !== ''
          ? String(result.kind)
          : ((owner && (owner.kind || owner.toolId)) || 'job');
        var label = (owner && (owner.label || owner.toolId)) ? (owner.label || owner.toolId) : kind;
        var text = buildNotice(jobId, result);
        var payload = {
          sessionId: sessionId,
          agentId: owner.agentId == null ? null : owner.agentId,
          depth: owner.depth == null ? 0 : owner.depth,
          jobId: jobId,
          kind: kind,
          label: label,
          toolId: owner.toolId == null ? null : owner.toolId,
          state: result && result.state != null ? result.state : null,
          ok: !!(result && result.ok === true),
          error: result && result.error != null ? result.error : null,
          errorCode: result && result.errorCode != null ? result.errorCode : null,
          cancelled: !!(result && result.cancelled === true),
          timedOut: !!(result && result.timedOut === true),
          text: text
        };
        try {
          var ret = svc.notifyJobFinished(payload);
          if (ret && typeof ret.then === 'function') ret.then(function () {}, function () {});
        } catch (_e) {}
      } catch (_e2) {
      } finally {
        if (owner) owner.notified = true;
      }
    }

    function pollOnce() {
      if (disposed) return;
      var js = jobsManager();
      if (!js) return;
      var active = false;
      var ids = Object.keys(owners);
      for (var i = 0; i < ids.length; i++) {
        var id = ids[i];
        var owner = owners[id];
        if (!owner || owner.notified || owner.read || owner.suppressNotify || owner.gone) continue;
        var res = null;
        try {
          res = js.result(id);
        } catch (_e) {
          res = null;
        }
        if (!res) {
          owner.gone = true;
          continue;
        }
        if (!isDoneResult(res)) {
          active = true;
          continue;
        }
        try {
          deliverNotice(id, res, owner);
        } catch (_e2) {
          owner.notified = true;
        }
      }
      if (active && !disposed) armPoll();
    }

    function available() {
      return !!jobsManager();
    }

    function submitToolJob(spec) {
      if (disposed) throw mkError('EIO', 'agent job 管理器已释放，不能再提交后台 job');
      if (!isPlainObject(spec)) throw mkError('EINVAL', 'submitToolJob 参数必须是对象');
      var toolId = typeof spec.toolId === 'string' ? spec.toolId.trim() : '';
      if (!toolId) throw mkError('EINVAL', 'submitToolJob 需要非空字符串 toolId');
      var args = spec.args == null ? {} : spec.args;
      if (!isPlainObject(args)) throw mkError('EINVAL', 'tool args 必须是对象');
      var ctx = spec.ctx == null ? {} : spec.ctx;
      if (!isPlainObject(ctx)) throw mkError('EINVAL', 'tool ctx 必须是对象');

      var js = requireJobs();
      if (!tools || typeof tools.call !== 'function') {
        throw mkError('EIO', 'Job 管理器缺少 tools.call，无法在后台执行工具');
      }

      var kind = normalizeText(spec.kind, toolId);
      var label = normalizeText(spec.label, toolId);
      var requestedTimeout = computeJobTimeout(spec.timeoutMs, args);
      var depth = normalizeDepth(ctx.depth);

      var run = function (jctx) {
        var jobCtx = {};
        Object.keys(ctx).forEach(function (k) {
          if (k === 'signal') return;
          jobCtx[k] = ctx[k];
        });
        if (jctx && jctx.jobId != null) jobCtx.jobId = jctx.jobId;
        jobCtx.signal = jctx ? jctx.signal : undefined;
        jobCtx.background = true;
        return tools.call(toolId, args, jobCtx);
      };

      var submitted = js.submit({ kind: kind, run: run, timeoutMs: requestedTimeout });
      if (!submitted || submitted.jobId == null || String(submitted.jobId) === '') {
        throw mkError('EIO', 'DT.Jobs.submit 未返回 jobId');
      }
      var id = String(submitted.jobId);
      var actualKind = normalizeText(submitted.kind, kind);
      var actualTimeout = positiveNumber(submitted.timeoutMs);
      if (actualTimeout == null) actualTimeout = requestedTimeout;
      else actualTimeout = Math.max(1, Math.round(actualTimeout));
      var ownerSessionId = normalizeSessionId(ctx.sessionId);

      owners[id] = {
        sessionId: ownerSessionId || null,
        agentId: ctx.agentId != null ? ctx.agentId : null,
        depth: depth,
        runId: ctx.runId != null ? ctx.runId : null,
        toolId: toolId,
        kind: actualKind,
        label: label,
        timeoutMs: actualTimeout,
        createdAt: submitted.createdAt != null ? submitted.createdAt : nowIso(),
        notified: false,
        read: false,
        suppressNotify: false,
        gone: false
      };
      armPoll();
      return {
        ok: true,
        jobId: id,
        state: submitted.state != null ? submitted.state : 'queued',
        kind: actualKind,
        timeoutMs: actualTimeout,
        note: JOB_NOTE
      };
    }

    /*
     * 不传 sessionId 时返回所有 DT.Jobs 的 job（含命令台/其他工具提交的），合并 owner；
     * 传 { sessionId } 时只返回该会话自己提交的 job，无 owner/其他会话的 job 不可见。
     * 两种情况都不返回完整 result。
     */
    function listJobs(arg) {
      var scope = readScope(arg);
      var js = requireJobs();
      var list = js.list();
      if (!Array.isArray(list)) list = [];
      var out = [];
      for (var i = 0; i < list.length; i++) {
        var meta = list[i];
        if (!meta || typeof meta !== 'object') continue;
        var id = meta.jobId != null ? String(meta.jobId) : '';
        if (!id) continue;
        var own = owners[id] || null;
        if (scope.scoped && (!scope.sessionId || !ownerMatchesSession(own, scope.sessionId))) continue;
        out.push(makeSnapshot(meta, own, false));
      }
      return out;
    }

    function getJob(jobId, opts) {
      var scope = readScope(opts);
      var id = normalizeJobId(jobId);
      var own = owners[id] || null;
      if (scope.scoped) assertOwnerAccess(own, scope.sessionId, id);
      var js = requireJobs();
      var res = js.result(id);
      if (!res) throw mkError('ENOENT', 'job 不存在: ' + id);
      return makeSnapshot(res, own, false);
    }

    async function waitForJob(jobId, opts) {
      opts = opts || {};
      var scope = readScope(opts);
      var js = requireJobs();
      var id = normalizeJobId(jobId);
      var owner = owners[id] || null;
      if (scope.scoped) assertOwnerAccess(owner, scope.sessionId, id);
      var wait = opts.wait === true;
      var timeoutMs = resolveWaitTimeout(opts.timeoutMs);
      var interval = resolveInterval(opts.pollMs, pollMs);
      var signal = opts.signal || null;

      function currentResult() {
        var r = js.result(id);
        if (!r) throw mkError('ENOENT', 'job 不存在: ' + id);
        return r;
      }

      var first = currentResult();
      var firstSnap = makeSnapshot(first, owners[id] || null, true);
      if (!wait || isDoneResult(first)) return firstSnap;

      var started = Date.now();
      for (;;) {
        if (signal && signal.aborted) {
          var abortedSnap = makeSnapshot(first, owners[id] || null, true);
          abortedSnap.waitInterrupted = 'aborted';
          return abortedSnap;
        }
        var elapsed = Date.now() - started;
        if (elapsed >= timeoutMs) {
          var timedSnap = makeSnapshot(first, owners[id] || null, true);
          timedSnap.waitTimedOut = true;
          return timedSnap;
        }
        await waitTick(Math.min(interval, timeoutMs - elapsed), signal);
        var cur = currentResult();
        var own = owners[id] || null;
        var snap = makeSnapshot(cur, own, true);
        if (isDoneResult(cur)) return snap;
        if (signal && signal.aborted) {
          snap.waitInterrupted = 'aborted';
          return snap;
        }
        first = cur;
      }
    }

    async function readJobOutput(jobId, opts) {
      opts = opts || {};
      var res = await waitForJob(jobId, opts);
      var id = normalizeJobId(jobId);
      var own = owners[id] || null;
      if (own && isDoneResult(res) && !own.suppressNotify) {
        own.read = true;
        own.notified = true;
        tryCancelJobNotice(own, id);
      }
      return res;
    }

    function markJobRead(jobId, opts) {
      var scope = readScope(opts);
      var id = normalizeJobId(jobId);
      var own = owners[id] || null;
      if (scope.scoped) assertOwnerAccess(own, scope.sessionId, id);
      var js = requireJobs();
      var res = js.result(id);
      if (!res) throw mkError('ENOENT', 'job 不存在: ' + id);
      if (own) {
        own.read = true;
        own.notified = true;
        tryCancelJobNotice(own, id);
      }
      return makeSnapshot(res, own, true);
    }

    function cancelJob(jobId, opts) {
      opts = opts || {};
      var scope = readScope(opts);
      var id = normalizeJobId(jobId);
      var own = owners[id] || null;
      /* 权限检查必须在 js.cancel 之前：被拒绝的调用不能取消他人 job 或影响其通知状态。 */
      if (scope.scoped) assertOwnerAccess(own, scope.sessionId, id);
      var js = requireJobs();
      if (typeof js.cancel !== 'function') {
        throw mkError('EIO', 'DT.Jobs 不支持 cancel，无法取消 job');
      }
      var res = js.cancel(id);
      if (!res) throw mkError('ENOENT', 'job 不存在: ' + id);
      if (own && opts.byModel === true) own.suppressNotify = true;
      return makeSnapshot(res, own, false);
    }

    /*
     * 按会话（可一次传整棵被删除会话树）清理页内 job：
     * - 取消仍运行的 job（已经终态的不重复取消）；
     * - 先抑制通知并撤销 pending job notice，再删除 owner 记录，避免会话删除后
     *   完成回调继续 notifyJobFinished 产生 session_missing / 幽灵通知；
     * - 只处理有匹配 owner.sessionId 的 agent job；命令台等无会话 owner 的 job 不动。
     */
    function cancelSessionJobs(sessionIds) {
      var list = Array.isArray(sessionIds) ? sessionIds : [sessionIds];
      var wanted = Object.create(null);
      for (var i = 0; i < list.length; i++) {
        if (list[i] === undefined || list[i] === null) continue;
        var sid = String(list[i]);
        if (sid) wanted[sid] = true;
      }
      var result = { cancelled: [], clearedOwners: [], skipped: [] };
      if (!Object.keys(wanted).length) return result;
      var js = null;
      try { js = jobsManager(); } catch (_eJobs) { js = null; }
      var ids = Object.keys(owners);
      for (var j = 0; j < ids.length; j++) {
        var id = ids[j];
        var own = owners[id];
        var ownSid = own && own.sessionId != null ? String(own.sessionId) : '';
        if (!ownSid || !wanted[ownSid]) continue;
        own.suppressNotify = true;
        own.gone = true;
        own.notified = true;
        tryCancelJobNotice(own, id);
        var snap = null;
        try { snap = js ? js.result(id) : null; } catch (_eRes) { snap = null; }
        if (snap && !isDoneResult(snap) && js && typeof js.cancel === 'function') {
          try {
            var cancelled = js.cancel(id);
            if (cancelled) result.cancelled.push(id);
            else result.skipped.push(id);
          } catch (_eCancel) {
            result.skipped.push(id);
          }
        } else {
          result.skipped.push(id);
        }
        delete owners[id];
        result.clearedOwners.push(id);
      }
      if (!Object.keys(owners).length) stopPoll();
      return result;
    }

    function _poll() {
      if (disposed) return;
      stopPoll();
      pollOnce();
    }

    function dispose() {
      disposed = true;
      stopPoll();
    }

    var manager = {
      pollMs: pollMs,
      available: available,
      submitToolJob: submitToolJob,
      listJobs: listJobs,
      getJob: getJob,
      waitForJob: waitForJob,
      readJobOutput: readJobOutput,
      cancelJob: cancelJob,
      cancelSessionJobs: cancelSessionJobs,
      markJobRead: markJobRead,
      buildNotice: buildNotice,
      _poll: _poll,
      dispose: dispose
    };
    return manager;
  }

  AG.createAgentJobManager = createAgentJobManager;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
