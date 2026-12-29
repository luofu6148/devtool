/* devtool core · 页内 Job 管理器（运行任务 / 超时 / 取消 / 结果查询）
 *
 * 定位：给「页面内的长任务」（test.run 等）一个 jobId + 状态机 + 超时/取消 + 结果查询。
 * 边界（重要，别夸大）：
 *  - 只在当前页面/当前 tab 内有效：不写 IDB、不持久化；刷新 / 关页 / 切 App 后任务与结果都消失。
 *  - 浏览器单线程：async 只是交错，不是真并行；不提供 OS 进程、shell 后台或 daemon。
 *  - 真正的后台执行（Node/npm/Python/真实进程）属于宿主侧执行器，不在本模块。
 *  - 可靠持久化记录请看 audit / 运行日志空间（logs），job 表本身不落盘。
 *
 * 状态机：queued -> running -> done | error | cancelled
 *  - done：run 正常返回，result 为返回值，ok=true
 *  - error：run 抛错，或超时（errorCode='ETIMEOUT'，timedOut=true）；error 为错误文本
 *  - cancelled：cancel()/cancelAll() 在完成前取消（errorCode='ECANCEL'）
 * 超时/取消时通过 AbortSignal 通知 run；run 之后的迟到 settle 会被忽略（不会复活 job）。
 *
 * 公开接口：
 *  - DT.JobManager / DT.createJobManager(opts?) / DT.Jobs（单例）
 *  - submit({kind?, run, timeoutMs?}) -> {jobId, state:'queued', kind, timeoutMs, createdAt}
 *  - get(jobId) -> meta | null
 *  - list() -> meta[]
 *  - result(jobId) -> {jobId, kind, state, done, ok, cancelled, timedOut, result, error, errorCode, ...} | null
 *  - cancel(jobId) -> result | null（已完成时原样返回，cancelled=false）
 *  - cancelAll(reason?) -> {cancelled, jobIds, reason}
 *  - reset() -> {ok, cancelled, removed}
 *  - run(ctx)：ctx = {jobId, kind, signal, timeoutMs, manager, startedAt}
 */
(function (DT) {
  'use strict';

  if (!DT || typeof DT !== 'object') throw new Error('devtool jobs.js requires DT');

  var DEFAULT_TIMEOUT_MS = 120 * 1000;
  var MAX_TIMEOUT_MS = 10 * 60 * 1000;
  var DEFAULT_MAX_CONCURRENT = 4;

  var TERMINAL = { done: 1, error: 1, cancelled: 1 };

  function mkErr(code, message, extra) {
    if (typeof DT.makeError === 'function') {
      try { return DT.makeError(code, message, extra); } catch (e) { /* fallthrough */ }
    }
    var err = new Error(message == null ? code : String(message));
    err.name = 'DevError';
    err.code = code;
    err.isDevError = true;
    if (extra && typeof extra === 'object') {
      Object.keys(extra).forEach(function (k) {
        if (k === 'name' || k === 'message' || k === 'stack' || k === 'code' || k === 'isDevError') return;
        try { err[k] = extra[k]; } catch (e2) {}
      });
    }
    return err;
  }

  function errText(e) {
    if (e == null) return '未知错误';
    if (typeof e === 'string') return e;
    var code = e && e.code ? '[' + e.code + '] ' : '';
    return code + (e && e.message != null ? String(e.message) : String(e));
  }

  function nowIso() {
    try { if (typeof DT.nowIso === 'function') return DT.nowIso(); } catch (e) {}
    return new Date().toISOString();
  }

  function normTimeout(v, def, max) {
    var n = Number(v);
    if (!isFinite(n) || n <= 0) n = Number(def) > 0 ? Number(def) : DEFAULT_TIMEOUT_MS;
    n = Math.round(n);
    if (n < 1) n = 1;
    if (max && n > max) n = max;
    return n;
  }

  /* AbortController 优先；个别环境没有时用最小兼容实现（仍带 aborted/reason/事件）。 */
  function makeAbort() {
    try {
      if (typeof AbortController !== 'undefined') {
        var ac = new AbortController();
        return {
          signal: ac.signal,
          abort: function (reason) {
            try {
              if (typeof ac.abort === 'function') {
                if (arguments.length > 0) ac.abort(reason);
                else ac.abort();
              }
            } catch (e) {}
          }
        };
      }
    } catch (e2) {}
    var listeners = [];
    var sig = {
      aborted: false,
      reason: undefined,
      addEventListener: function (type, fn) {
        if (type === 'abort' && typeof fn === 'function') listeners.push(fn);
      },
      removeEventListener: function (type, fn) {
        if (type !== 'abort') return;
        var i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      }
    };
    return {
      signal: sig,
      abort: function (reason) {
        if (sig.aborted) return;
        sig.aborted = true;
        sig.reason = reason;
        var copy = listeners.slice();
        for (var i = 0; i < copy.length; i++) {
          try { copy[i]({ type: 'abort', target: sig, reason: reason }); } catch (e) {}
        }
      }
    };
  }

  function genJobId() {
    try {
      if (typeof DT.uid === 'function') return DT.uid('job');
    } catch (e) {}
    return 'job_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
  }

  function JobManager(opts) {
    if (!(this instanceof JobManager)) return new JobManager(opts);
    opts = opts || {};
    var mc = Math.floor(Number(opts.maxConcurrent));
    this.maxConcurrent = (isFinite(mc) && mc >= 1) ? Math.min(mc, 16) : DEFAULT_MAX_CONCURRENT;
    this.defaultTimeoutMs = normTimeout(opts.defaultTimeoutMs, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
    this._jobs = new Map();
    this._queue = [];
    this._running = 0;
    this._pumpScheduled = false;
  }

  JobManager.prototype._schedulePump = function _schedulePump() {
    if (this._pumpScheduled) return;
    this._pumpScheduled = true;
    var self = this;
    Promise.resolve().then(function () {
      self._pumpScheduled = false;
      self._pump();
    });
  };

  JobManager.prototype._pump = function _pump() {
    while (this._running < this.maxConcurrent && this._queue.length) {
      var job = this._queue.shift();
      if (!job) continue;
      if (this._jobs.get(job.jobId) !== job) continue;
      if (job.state !== 'queued') continue;
      this._start(job);
    }
  };

  JobManager.prototype._start = function _start(job) {
    var self = this;
    job.state = 'running';
    job.startedAt = nowIso();
    job.startedAtMs = Date.now();
    this._running++;
    var ab = makeAbort();
    job.abort = ab;
    job.timer = setTimeout(function () {
      self._onTimeout(job);
    }, job.timeoutMs);
    var ctx = {
      jobId: job.jobId,
      kind: job.kind,
      signal: ab.signal,
      timeoutMs: job.timeoutMs,
      manager: this,
      startedAt: job.startedAt
    };
    Promise.resolve()
      .then(function () { return job.run(ctx); })
      .then(function (value) {
        self._settle(job, 'done', value, null);
      }, function (err) {
        self._settle(job, 'error', null, err);
      });
  };

  JobManager.prototype._onTimeout = function _onTimeout(job) {
    if (this._jobs.get(job.jobId) !== job || job.settled) return;
    job.timedOut = true;
    job.cancelRequested = false;
    var err = mkErr('ETIMEOUT', 'job 超时（' + job.timeoutMs + 'ms）', { timedOut: true });
    try { if (job.abort) job.abort.abort({ code: 'ETIMEOUT', message: err.message }); } catch (e) {}
    this._settle(job, 'error', null, err);
  };

  JobManager.prototype._settle = function _settle(job, state, value, err) {
    if (this._jobs.get(job.jobId) !== job) return;
    if (job.settled) return;
    job.settled = true;
    if (job.timer) { clearTimeout(job.timer); job.timer = null; }
    if (job.state === 'running') this._running = Math.max(0, this._running - 1);
    if (state === 'done') {
      job.state = 'done';
      job.hasResult = true;
      job.result = value;
      job.error = null;
      job.errorCode = null;
      job.timedOut = false;
    } else {
      job.state = 'error';
      job.hasResult = false;
      job.result = undefined;
      job.errorCode = (err && err.code) ? String(err.code) : 'EIO';
      job.error = errText(err);
      job.timedOut = !!(job.timedOut || (err && (err.code === 'ETIMEOUT' || err.timedOut === true)));
    }
    job.finishedAt = nowIso();
    job.finishedAtMs = Date.now();
    this._pump();
  };

  JobManager.prototype._meta = function _meta(job) {
    var durationMs = 0;
    if (job.startedAtMs) {
      var end = job.finishedAtMs || Date.now();
      durationMs = Math.max(0, end - job.startedAtMs);
    }
    return {
      jobId: job.jobId,
      kind: job.kind,
      state: job.state,
      cancelRequested: !!job.cancelRequested,
      cancelled: job.state === 'cancelled',
      timedOut: !!job.timedOut,
      errorCode: job.errorCode || null,
      error: job.error || null,
      timeoutMs: job.timeoutMs,
      createdAt: job.createdAt,
      startedAt: job.startedAt || null,
      finishedAt: job.finishedAt || null,
      durationMs: durationMs
    };
  };

  JobManager.prototype._result = function _result(job) {
    var m = this._meta(job);
    m.done = !!TERMINAL[job.state];
    m.ok = job.state === 'done';
    m.hasResult = job.state === 'done' && job.hasResult === true;
    m.result = job.state === 'done' ? job.result : null;
    m.note = '页内 job：仅当前页面有效，刷新/关页即失，不持久化';
    return m;
  };

  JobManager.prototype.submit = function submit(spec) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw mkErr('EINVAL', 'Job 参数必须是对象 {kind?, run, timeoutMs?}');
    }
    if (typeof spec.run !== 'function') throw mkErr('EINVAL', 'Job 缺少 run 函数');
    var kind = spec.kind == null ? 'generic' : String(spec.kind).trim();
    if (!kind) kind = 'generic';
    kind = kind.slice(0, 80);
    var timeoutMs = normTimeout(spec.timeoutMs, this.defaultTimeoutMs, MAX_TIMEOUT_MS);
    var jobId = genJobId();
    var job = {
      jobId: jobId,
      kind: kind,
      state: 'queued',
      createdAt: nowIso(),
      createdAtMs: Date.now(),
      startedAt: '',
      startedAtMs: 0,
      finishedAt: '',
      finishedAtMs: 0,
      timeoutMs: timeoutMs,
      run: spec.run,
      abort: null,
      timer: null,
      settled: false,
      cancelRequested: false,
      timedOut: false,
      result: undefined,
      hasResult: false,
      error: null,
      errorCode: null
    };
    this._jobs.set(jobId, job);
    this._queue.push(job);
    this._schedulePump();
    return {
      jobId: jobId,
      state: 'queued',
      kind: kind,
      timeoutMs: timeoutMs,
      createdAt: job.createdAt,
      note: '页内 job：仅当前页面有效，刷新/关页即失'
    };
  };

  JobManager.prototype.get = function get(jobId) {
    var job = this._jobs.get(String(jobId));
    return job ? this._meta(job) : null;
  };

  JobManager.prototype.list = function list() {
    var out = [];
    var self = this;
    this._jobs.forEach(function (job) { out.push(self._meta(job)); });
    return out;
  };

  JobManager.prototype.result = function result(jobId) {
    var job = this._jobs.get(String(jobId));
    return job ? this._result(job) : null;
  };

  JobManager.prototype.cancel = function cancel(jobId) {
    var job = this._jobs.get(String(jobId));
    if (!job) return null;
    if (TERMINAL[job.state] || job.settled) return this._result(job);
    job.cancelRequested = true;
    if (job.state === 'queued') {
      var idx = this._queue.indexOf(job);
      if (idx >= 0) this._queue.splice(idx, 1);
      job.settled = true;
      job.state = 'cancelled';
      job.errorCode = 'ECANCEL';
      job.error = '已取消';
      job.timedOut = false;
      job.hasResult = false;
      job.result = undefined;
      job.finishedAt = nowIso();
      job.finishedAtMs = Date.now();
    } else if (job.state === 'running') {
      if (job.timer) { clearTimeout(job.timer); job.timer = null; }
      try { if (job.abort) job.abort.abort({ code: 'ECANCEL', message: '已取消' }); } catch (e) {}
      job.settled = true;
      job.state = 'cancelled';
      job.errorCode = 'ECANCEL';
      job.error = '已取消';
      job.timedOut = false;
      job.hasResult = false;
      job.result = undefined;
      job.finishedAt = nowIso();
      job.finishedAtMs = Date.now();
      this._running = Math.max(0, this._running - 1);
      this._pump();
    }
    return this._result(job);
  };

  JobManager.prototype.cancelAll = function cancelAll(reason) {
    var rs = (reason == null || reason === '') ? 'cancelAll' : String(reason);
    var out = { cancelled: 0, jobIds: [], reason: rs };
    var ids = [];
    this._jobs.forEach(function (_job, id) { ids.push(id); });
    for (var i = 0; i < ids.length; i++) {
      var job = this._jobs.get(ids[i]);
      if (!job || TERMINAL[job.state] || job.settled) continue;
      var r = this.cancel(ids[i]);
      if (r && r.state === 'cancelled') {
        out.cancelled++;
        out.jobIds.push(ids[i]);
      }
    }
    this._queue.length = 0;
    return out;
  };

  JobManager.prototype.reset = function reset() {
    var c = this.cancelAll('reset');
    var removed = this._jobs.size;
    this._jobs.clear();
    this._queue.length = 0;
    this._running = 0;
    this._pumpScheduled = false;
    return { ok: true, cancelled: c.cancelled, removed: removed };
  };

  JobManager.DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
  JobManager.MAX_TIMEOUT_MS = MAX_TIMEOUT_MS;
  JobManager.DEFAULT_MAX_CONCURRENT = DEFAULT_MAX_CONCURRENT;
  JobManager.TERMINAL_STATES = TERMINAL;

  DT.JobManager = DT.JobManager || JobManager;
  DT.createJobManager = function createJobManager(opts) { return new JobManager(opts); };
  if (!DT.Jobs || typeof DT.Jobs.submit !== 'function') DT.Jobs = new JobManager();
})(DT);
