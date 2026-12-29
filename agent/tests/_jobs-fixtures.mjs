import { loadAgent } from './_load-agent.mjs';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitUntil(fn, timeoutMs = 1000) {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitUntil timeout');
    await sleep(5);
  }
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function makeCtx(sessionId = 's1', extra = {}) {
  return Object.assign({
    sessionId,
    agentId: 'agent_1',
    depth: 0,
    runId: 'run_1',
    origin: 'agent',
    actor: 'agent',
    requestId: 'req_1',
    signal: new AbortController().signal
  }, extra);
}

/*
 * 内存版 DT.Jobs：只实现 jobs.js 用到的 submit/result/list/cancel。
 * list() 故意像 devtool 一样不返回 done/ok/result，以验证 agent 侧补全字段。
 */
export function makeFakeJobs() {
  let seq = 0;
  const jobs = new Map();
  const TERMINAL = { done: true, error: true, cancelled: true };

  function nowIso() { return new Date().toISOString(); }

  function meta(job, full) {
    const base = {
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
      durationMs: job.startedAtMs
        ? Math.max(0, (job.finishedAtMs || Date.now()) - job.startedAtMs)
        : 0
    };
    if (full) {
      base.done = TERMINAL[job.state] === true;
      base.ok = job.state === 'done';
      base.hasResult = job.state === 'done';
      base.result = job.state === 'done' ? job.result : null;
      base.note = 'fake job';
    }
    return base;
  }

  function settle(job, state, value, err) {
    if (job.settled) return;
    job.settled = true;
    if (state === 'done') {
      job.state = 'done';
      job.result = value;
      job.error = null;
      job.errorCode = null;
      job.timedOut = false;
    } else {
      job.state = 'error';
      job.result = undefined;
      job.errorCode = (err && err.code) || 'EIO';
      job.error = (err && err.message) ? '[' + job.errorCode + '] ' + err.message : String(err || 'error');
      job.timedOut = !!(err && (err.code === 'ETIMEOUT' || err.timedOut === true));
    }
    job.finishedAt = nowIso();
    job.finishedAtMs = Date.now();
  }

  function submit(spec) {
    const raw = Number(spec && spec.timeoutMs);
    const timeoutMs = (Number.isFinite(raw) && raw > 0)
      ? Math.min(600000, Math.round(raw))
      : 120000;
    const jobId = 'job_fake_' + (++seq);
    const job = {
      jobId,
      kind: (spec && spec.kind) || 'generic',
      state: 'queued',
      createdAt: nowIso(),
      timeoutMs,
      run: spec && spec.run,
      runCtx: null,
      controller: null,
      settled: false,
      cancelRequested: false,
      timedOut: false,
      result: undefined,
      error: null,
      errorCode: null,
      startedAt: null,
      startedAtMs: 0,
      finishedAt: null,
      finishedAtMs: 0
    };
    jobs.set(jobId, job);
    Promise.resolve().then(() => {
      if (job.state !== 'queued') return;
      job.state = 'running';
      job.startedAt = nowIso();
      job.startedAtMs = Date.now();
      const controller = new AbortController();
      job.controller = controller;
      const ctx = {
        jobId,
        kind: job.kind,
        signal: controller.signal,
        timeoutMs: job.timeoutMs,
        manager: api,
        startedAt: job.startedAt
      };
      job.runCtx = ctx;
      Promise.resolve()
        .then(() => job.run(ctx))
        .then((value) => settle(job, 'done', value, null),
          (err) => settle(job, 'error', null, err));
    });
    return {
      jobId,
      state: 'queued',
      kind: job.kind,
      timeoutMs,
      createdAt: job.createdAt
    };
  }

  function result(jobId) {
    const job = jobs.get(String(jobId));
    return job ? meta(job, true) : null;
  }

  function list() {
    const out = [];
    jobs.forEach((job) => out.push(meta(job, false)));
    return out;
  }

  function cancel(jobId) {
    const job = jobs.get(String(jobId));
    if (!job) return null;
    if (TERMINAL[job.state]) return meta(job, true);
    job.cancelRequested = true;
    job.settled = true;
    job.state = 'cancelled';
    job.errorCode = 'ECANCEL';
    job.error = '已取消';
    job.timedOut = false;
    job.result = undefined;
    job.finishedAt = nowIso();
    job.finishedAtMs = Date.now();
    if (job.controller) {
      try { job.controller.abort({ code: 'ECANCEL' }); } catch (_e) {}
    }
    return meta(job, true);
  }

  function getInternal(jobId) { return jobs.get(String(jobId)) || null; }

  const api = { submit, result, list, cancel, getInternal };
  return api;
}

export function makeService() {
  return {
    notices: [],
    cancels: [],
    notifyJobFinished(notice) { this.notices.push(notice); },
    cancelJobNotice(sessionId, jobId) { this.cancels.push({ sessionId, jobId }); }
  };
}

export function makeTools(handler) {
  const tools = {
    calls: [],
    handler: handler || (() => Promise.resolve({ ok: true, content: [{ type: 'text', text: 'ok' }] })),
    call(toolId, args, ctx) {
      tools.calls.push({ toolId, args, ctx });
      return tools.handler(toolId, args, ctx);
    }
  };
  return tools;
}

export function setupJobs(opts = {}) {
  const AG = opts.AG || loadAgent(['util.js', 'jobs.js']).AG;
  const fakeJobs = opts.fakeJobs || makeFakeJobs();
  const service = opts.service === undefined ? makeService() : opts.service;
  const tools = opts.tools || makeTools(opts.handler);
  const host = opts.host || { getServices() { return { jobs: fakeJobs }; } };
  const manager = AG.createAgentJobManager({
    host,
    tools,
    getService: opts.getService !== undefined ? opts.getService : () => service,
    pollMs: opts.pollMs === undefined ? 5 : opts.pollMs
  });
  return { AG, fakeJobs, service, tools, host, manager };
}
