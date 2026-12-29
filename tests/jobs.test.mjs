import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE = path.join(ROOT, 'src/app/core');
const UI = path.join(ROOT, 'src/app/ui');
const J = (v) => JSON.parse(JSON.stringify(v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadRuntime() {
  const DT = {};
  const ctx = {
    DT, console, setTimeout, clearTimeout, setInterval, clearInterval,
    AbortController, TextEncoder, TextDecoder, btoa, atob, structuredClone, Buffer
  };
  vm.createContext(ctx);
  for (const f of ['util.js', 'db.js', 'workspace.js', 'jobs.js']) {
    vm.runInContext(fs.readFileSync(path.join(CORE, f), 'utf8'), ctx, { filename: 'core/' + f });
  }
  vm.runInContext(fs.readFileSync(path.join(UI, 'testrunner.js'), 'utf8'), ctx, { filename: 'ui/testrunner.js' });
  return DT;
}

async function makeEnv() {
  const DT = loadRuntime();
  const db = DT.createMemoryDB();
  const ws = new DT.Workspace({ db });
  await ws.init();
  const logs = { entries: [], append(kind, entry) { this.entries.push({ kind, entry: J(entry) }); return 1; } };
  const map = new Map();
  const tools = {
    register(def) { map.set(def.id, def); return { id: def.id }; },
    has(id) { return map.has(id); },
    unregister(id) { return map.delete(id); },
    list() { return Array.from(map.values()).map((d) => ({ id: d.id, title: d.title, group: d.group, risk: d.risk })); },
    get(id) { return map.get(id) || null; }
  };
  DT.Jobs.reset();
  return { DT, db, ws, logs, tools, map };
}

async function waitFor(fn, timeout = 2000, interval = 5) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error('waitFor timeout');
    await sleep(interval);
  }
}

async function waitDone(mgr, jobId, timeout = 2000) {
  return waitFor(() => {
    const r = mgr.result(jobId);
    return r && r.done ? r : null;
  }, timeout);
}

/* ============================== Jobs 管理器 ============================== */

test('jobs: submit -> running -> done; result/get/list; independent manager isolated from singleton', async () => {
  const DT = loadRuntime();
  const mgr = new DT.JobManager({ maxConcurrent: 2 });
  let ctxSeen = null;
  const s = mgr.submit({
    kind: 'demo',
    timeoutMs: 1000,
    run: async (ctx) => { ctxSeen = ctx; await sleep(10); return { a: 1, b: '中文' }; }
  });
  assert.match(s.jobId, /^job_/);
  assert.equal(s.state, 'queued');
  assert.equal(s.kind, 'demo');
  assert.equal(s.timeoutMs, 1000);
  const early = mgr.get(s.jobId);
  assert.ok(early.state === 'queued' || early.state === 'running', 'early state=' + early.state);
  const r = await waitDone(mgr, s.jobId);
  assert.equal(r.state, 'done');
  assert.equal(r.ok, true);
  assert.equal(r.done, true);
  assert.equal(r.hasResult, true);
  assert.equal(r.cancelled, false);
  assert.equal(r.timedOut, false);
  assert.equal(r.error, null);
  assert.deepEqual(J(r.result), { a: 1, b: '中文' });
  assert.ok(r.durationMs >= 0);
  assert.equal(ctxSeen.jobId, s.jobId);
  assert.equal(ctxSeen.kind, 'demo');
  assert.equal(ctxSeen.timeoutMs, 1000);
  assert.ok(ctxSeen.signal && typeof ctxSeen.signal.aborted === 'boolean');
  assert.equal(ctxSeen.signal.aborted, false);
  assert.equal(mgr.get(s.jobId).state, 'done');
  const list = mgr.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].jobId, s.jobId);
  assert.equal(list[0].state, 'done');
  assert.equal(list[0].ok, undefined); // list 是 meta，不含 result/ok 主体
  assert.equal(mgr.get('nope'), null);
  assert.equal(mgr.result('nope'), null);
  assert.equal(mgr.cancel('nope'), null);
  assert.equal(DT.Jobs.list().length, 0); // 单例未被这个独立 manager 影响
});

test('jobs: throwing run -> error state with code/message; late settle after error ignored', async () => {
  const DT = loadRuntime();
  const mgr = new DT.JobManager();
  let lateResolve = null;
  const s1 = mgr.submit({ kind: 'fail', run: async () => { const e = new Error('boom'); e.code = 'EIO'; throw e; } });
  const r1 = await waitDone(mgr, s1.jobId);
  assert.equal(r1.state, 'error');
  assert.equal(r1.ok, false);
  assert.equal(r1.done, true);
  assert.equal(r1.errorCode, 'EIO');
  assert.match(r1.error, /boom/);
  assert.equal(r1.timedOut, false);
  assert.equal(r1.result, null);
  assert.equal(r1.hasResult, false);

  const s2 = mgr.submit({ kind: 'late', timeoutMs: 5000, run: () => new Promise((resolve) => { lateResolve = resolve; }) });
  await waitFor(() => mgr.get(s2.jobId).state === 'running');
  mgr.reset();
  lateResolve('late-value');
  await sleep(20);
  assert.equal(mgr.get(s2.jobId), null);
  assert.equal(mgr.list().length, 0);
});

test('jobs: timeout aborts signal, marks ETIMEOUT/timedOut; late resolve ignored', async () => {
  const DT = loadRuntime();
  const mgr = new DT.JobManager();
  let aborted = false;
  let reason = null;
  let lateResolve = null;
  const s = mgr.submit({
    kind: 'hang',
    timeoutMs: 40,
    run: (ctx) => new Promise((resolve) => {
      lateResolve = resolve;
      ctx.signal.addEventListener('abort', () => {
        aborted = true;
        reason = ctx.signal.reason || null;
      });
    })
  });
  const r = await waitDone(mgr, s.jobId, 3000);
  assert.equal(r.state, 'error');
  assert.equal(r.ok, false);
  assert.equal(r.done, true);
  assert.equal(r.timedOut, true);
  assert.equal(r.errorCode, 'ETIMEOUT');
  assert.match(r.error, /超时/);
  assert.equal(r.result, null);
  assert.equal(aborted, true);
  assert.equal(reason && reason.code, 'ETIMEOUT');
  assert.equal(typeof reason.message, 'string');
  lateResolve('late');
  await sleep(20);
  const r2 = mgr.result(s.jobId);
  assert.equal(r2.state, 'error');
  assert.equal(r2.timedOut, true);
  assert.equal(r2.result, null);
  assert.equal(r2.errorCode, 'ETIMEOUT');
});

test('jobs: cancel running -> cancelled/ECANCEL + abort; late settle ignored; cancel done is no-op', async () => {
  const DT = loadRuntime();
  const mgr = new DT.JobManager();
  let aborted = false;
  const s = mgr.submit({
    kind: 'long',
    timeoutMs: 5000,
    run: (ctx) => new Promise((resolve) => {
      ctx.signal.addEventListener('abort', () => { aborted = true; resolve('late'); });
    })
  });
  await waitFor(() => mgr.get(s.jobId).state === 'running');
  const c = mgr.cancel(s.jobId);
  assert.equal(c.jobId, s.jobId);
  assert.equal(c.state, 'cancelled');
  assert.equal(c.cancelled, true);
  assert.equal(c.cancelRequested, true);
  assert.equal(c.errorCode, 'ECANCEL');
  assert.equal(aborted, true);
  await sleep(20);
  const r = mgr.result(s.jobId);
  assert.equal(r.state, 'cancelled');
  assert.equal(r.done, true);
  assert.equal(r.ok, false);
  assert.equal(r.cancelled, true);
  assert.equal(r.result, null);
  assert.equal(r.timedOut, false);
  // 再次 cancel 幂等返回 cancelled
  const c2 = mgr.cancel(s.jobId);
  assert.equal(c2.state, 'cancelled');
  assert.equal(c2.cancelled, true);
  // 已完成的 job cancel 不再改状态
  const d = mgr.submit({ kind: 'quick', run: async () => 'ok' });
  const rd = await waitDone(mgr, d.jobId);
  assert.equal(rd.state, 'done');
  const c3 = mgr.cancel(d.jobId);
  assert.equal(c3.state, 'done');
  assert.equal(c3.cancelled, false);
  assert.equal(c3.result, 'ok');
});

test('jobs: maxConcurrent queues extra jobs; queued cancel never executes; running completes', async () => {
  const DT = loadRuntime();
  const mgr = new DT.JobManager({ maxConcurrent: 1 });
  let releaseA;
  const gate = new Promise((resolve) => { releaseA = resolve; });
  let ranB = false;
  const a = mgr.submit({ kind: 'a', timeoutMs: 1000, run: async () => { await gate; return 'A'; } });
  const b = mgr.submit({ kind: 'b', timeoutMs: 1000, run: async () => { ranB = true; return 'B'; } });
  const c = mgr.submit({ kind: 'c', timeoutMs: 1000, run: async () => 'C' });
  await waitFor(() => mgr.get(a.jobId).state === 'running');
  assert.equal(mgr.get(b.jobId).state, 'queued');
  assert.equal(mgr.get(c.jobId).state, 'queued');
  const cb = mgr.cancel(b.jobId);
  assert.equal(cb.state, 'cancelled');
  assert.equal(cb.cancelled, true);
  releaseA();
  const ra = await waitDone(mgr, a.jobId);
  assert.equal(ra.state, 'done');
  assert.equal(ra.result, 'A');
  const rc = await waitDone(mgr, c.jobId);
  assert.equal(rc.state, 'done');
  assert.equal(rc.result, 'C');
  assert.equal(ranB, false);
  assert.equal(mgr.get(b.jobId).state, 'cancelled');
  assert.equal(mgr.list().length, 3);
});

test('jobs: cancelAll cancels running+queued, keeps done; reset clears and allows reuse', async () => {
  const DT = loadRuntime();
  const mgr = new DT.JobManager({ maxConcurrent: 1 });
  const doneJob = mgr.submit({ kind: 'done', run: async () => 1 });
  await waitDone(mgr, doneJob.jobId);
  const abortedIds = [];
  const r1 = mgr.submit({
    kind: 'r1',
    timeoutMs: 5000,
    run: (ctx) => new Promise(() => { ctx.signal.addEventListener('abort', () => abortedIds.push(ctx.jobId)); })
  });
  const r2 = mgr.submit({ kind: 'r2', timeoutMs: 5000, run: async () => 2 });
  await waitFor(() => mgr.get(r1.jobId).state === 'running');
  assert.equal(mgr.get(r2.jobId).state, 'queued');
  const ca = mgr.cancelAll('test-reason');
  assert.equal(ca.reason, 'test-reason');
  assert.equal(ca.cancelled, 2);
  assert.ok(ca.jobIds.includes(r1.jobId));
  assert.ok(ca.jobIds.includes(r2.jobId));
  assert.equal(mgr.get(doneJob.jobId).state, 'done');
  assert.equal(mgr.get(r1.jobId).state, 'cancelled');
  assert.equal(mgr.get(r2.jobId).state, 'cancelled');
  assert.ok(abortedIds.includes(r1.jobId));
  assert.equal(mgr.list().length, 3);
  const rr = mgr.reset();
  assert.equal(rr.ok, true);
  assert.equal(rr.removed, 3);
  assert.equal(mgr.list().length, 0);
  assert.equal(mgr.result(doneJob.jobId), null);
  const again = mgr.submit({ kind: 'again', run: async () => 'ok2' });
  const res = await waitDone(mgr, again.jobId);
  assert.equal(res.state, 'done');
  assert.equal(res.result, 'ok2');
});

test('jobs: reset aborts active run; late settle cannot resurrect; default/clamped timeout; invalid spec', async () => {
  const DT = loadRuntime();
  const mgr = new DT.JobManager();
  const def = mgr.submit({ kind: 'def', run: async () => 1 });
  assert.equal(def.timeoutMs, DT.JobManager.DEFAULT_TIMEOUT_MS);
  await waitDone(mgr, def.jobId);
  const huge = mgr.submit({ kind: 'huge', timeoutMs: 999999999, run: async () => 2 });
  assert.equal(huge.timeoutMs, DT.JobManager.MAX_TIMEOUT_MS);
  await waitDone(mgr, huge.jobId);
  const zero = mgr.submit({ kind: 'zero', timeoutMs: 0, run: async () => 3 });
  assert.equal(zero.timeoutMs, DT.JobManager.DEFAULT_TIMEOUT_MS);
  await waitDone(mgr, zero.jobId);

  assert.throws(() => mgr.submit({ kind: 'bad' }), /run 函数/);
  assert.throws(() => mgr.submit(null), /Job 参数/);
  assert.throws(() => new DT.JobManager().submit({ kind: 'x', run: 'nope' }), /run 函数/);

  let resolveLate = null;
  let aborted = false;
  const s = mgr.submit({
    kind: 'late-reset',
    timeoutMs: 5000,
    run: (ctx) => new Promise((resolve) => {
      resolveLate = resolve;
      ctx.signal.addEventListener('abort', () => { aborted = true; });
    })
  });
  await waitFor(() => mgr.get(s.jobId).state === 'running');
  const rr = mgr.reset();
  assert.equal(rr.ok, true);
  assert.equal(rr.cancelled, 1);
  assert.equal(rr.removed, 4);
  assert.equal(aborted, true);
  assert.equal(mgr.get(s.jobId), null);
  resolveLate('late');
  await sleep(20);
  assert.equal(mgr.get(s.jobId), null);
  assert.equal(mgr.list().length, 0);
  const s2 = mgr.submit({ kind: 'after-reset', run: async () => 'ok' });
  assert.notEqual(s2.jobId, s.jobId);
  const r2 = await waitDone(mgr, s2.jobId);
  assert.equal(r2.state, 'done');
});

/* ============================== TestRunner + jobs.* 工具 ============================== */

test('testrunner: init registers 5 read-only tools (test.run + jobs.*); idempotent; dispose unregisters; re-init works', async () => {
  const { DT, ws, logs, tools } = await makeEnv();
  const r1 = DT.TestRunner.init({ tools, workspace: ws, logs, jobs: DT.Jobs });
  assert.equal(r1.ok, true);
  assert.equal(r1.count, 5);
  assert.deepEqual(J(r1.tools).sort(), ['jobs.cancel', 'jobs.list', 'jobs.result', 'jobs.status', 'test.run']);
  const list = tools.list();
  assert.equal(list.length, 5);
  for (const t of list) assert.equal(t.risk, 'read', t.id + ' risk');
  assert.equal(tools.get('test.run').group, 'test');
  for (const id of ['jobs.list', 'jobs.status', 'jobs.result', 'jobs.cancel']) assert.equal(tools.get(id).group, 'jobs');
  // 幂等
  const r2 = DT.TestRunner.init({ tools, workspace: ws, logs, jobs: DT.Jobs });
  assert.equal(r2.already, true);
  assert.equal(tools.list().length, 5);
  // dispose 注销
  const d = DT.TestRunner.dispose();
  assert.equal(d.disposed, true);
  assert.equal(tools.list().length, 0);
  // 再次 init
  const r3 = DT.TestRunner.init({ tools, workspace: ws, logs, jobs: DT.Jobs });
  assert.equal(r3.count, 5);
  assert.equal(tools.list().length, 5);
  DT.TestRunner.dispose();
});

test('testrunner: test.run discovery/validation -> ENOENT/EINVAL; valid JS without DOM -> EIO; each attempt logged as tests', async () => {
  const { DT, ws, logs, tools } = await makeEnv();
  DT.TestRunner.init({ tools, workspace: ws, logs, jobs: DT.Jobs });
  const run = tools.get('test.run').run;

  // 1) 默认 pattern 无匹配
  await assert.rejects(() => run({ ws: 'default' }, {}), (e) => e.code === 'ENOENT' && /未找到测试文件/.test(e.message));
  assert.equal(logs.entries.length, 1);
  assert.equal(logs.entries[0].kind, 'tests');
  assert.equal(logs.entries[0].entry.ok, false);
  assert.match(logs.entries[0].entry.error, /未找到测试文件/);

  // 2) 显式非 JS 文件
  await ws.write('default', '/README.md', '# hi');
  await assert.rejects(() => run({ ws: 'default', paths: ['/README.md'] }, {}), (e) => e.code === 'EINVAL' && /\.js/.test(e.message));
  assert.equal(logs.entries.length, 2);

  // 3) 二进制/非文本 .js 文件
  await ws.write('default', '/bin.test.js', 'data:application/octet-stream;base64,AAEC', { encoding: 'dataurl', mime: 'application/octet-stream' });
  await assert.rejects(() => run({ ws: 'default', paths: ['/bin.test.js'] }, {}), (e) => e.code === 'EINVAL' && /不是文本/.test(e.message));
  assert.equal(logs.entries.length, 3);

  // 4) 合法 JS 测试文件：Node 无 DOM -> EIO（不执行测试）
  await ws.write('default', '/a.test.js', "test('ok', function () { assert.equal(1, 1); });\n");
  await assert.rejects(() => run({ ws: 'default', path: '/a.test.js' }, {}), (e) => e.code === 'EIO' && /DOM/.test(e.message));
  assert.equal(logs.entries.length, 4);
  assert.equal(logs.entries[3].entry.ok, false);
  assert.match(logs.entries[3].entry.error, /DOM/);
  assert.equal(logs.entries[3].entry.ws, 'default');

  // 5) pattern 只匹配到非 JS
  await assert.rejects(() => run({ ws: 'default', pattern: '**/*.md' }, {}), (e) => e.code === 'EINVAL' && /非 JS/.test(e.message));
  assert.equal(logs.entries.length, 5);

  // 6) paths 非数组被工具参数校验/自身校验拦住
  await assert.rejects(() => run({ ws: 'default', paths: '/a.test.js' }, {}), (e) => e.code === 'EINVAL');
  DT.TestRunner.dispose();
});

test('testrunner: async test.run returns jobId via Jobs; jobs.list/status/result/cancel tools work; logs carry jobId; unknown -> ENOENT', async () => {
  const { DT, ws, logs, tools } = await makeEnv();
  DT.TestRunner.init({ tools, workspace: ws, logs, jobs: DT.Jobs });
  await ws.write('default', '/a.test.js', "test('x', () => {});\n");
  const submitted = await tools.get('test.run').run({ ws: 'default', path: '/a.test.js', async: true, timeoutMs: 2000 }, {});
  assert.equal(submitted.ok, true);
  assert.match(submitted.jobId, /^job_/);
  assert.equal(submitted.kind, 'test.run');

  // jobs.list 工具能看到
  const listed = await tools.get('jobs.list').run({}, {});
  assert.equal(listed.ok, true);
  assert.ok(listed.jobs.some((j) => j.jobId === submitted.jobId));

  // 等 job 结束（Node 无 DOM -> error EIO）
  const final = await waitFor(() => {
    const r = DT.Jobs.result(submitted.jobId);
    return r && r.done ? r : null;
  }, 3000);
  assert.equal(final.state, 'error');
  assert.equal(final.errorCode, 'EIO');
  assert.match(final.error, /DOM/);

  // jobs.status：不返回 result 主体
  const st = await tools.get('jobs.status').run({ jobId: submitted.jobId }, {});
  assert.equal(st.state, 'error');
  assert.equal(st.ok, false);
  assert.equal(st.done, true);
  assert.equal(st.hasResult, false);
  assert.equal('result' in st, false);
  assert.equal(st.errorCode, 'EIO');

  // jobs.result：含 result(null)/error/errorCode
  const res = await tools.get('jobs.result').run({ jobId: submitted.jobId }, {});
  assert.equal(res.state, 'error');
  assert.equal(res.ok, false);
  assert.equal(res.result, null);
  assert.equal(res.errorCode, 'EIO');
  assert.match(res.error, /DOM/);

  // jobs.cancel：已结束原样返回
  const c = await tools.get('jobs.cancel').run({ jobId: submitted.jobId }, {});
  assert.equal(c.state, 'error');
  assert.equal(c.cancelled, false);

  // 未知 job -> ENOENT
  await assert.rejects(async () => tools.get('jobs.status').run({ jobId: 'job_nope' }, {}), (e) => e.code === 'ENOENT');
  await assert.rejects(async () => tools.get('jobs.result').run({ jobId: 'job_nope' }, {}), (e) => e.code === 'ENOENT');
  await assert.rejects(async () => tools.get('jobs.cancel').run({ jobId: 'job_nope' }, {}), (e) => e.code === 'ENOENT');

  // 运行日志 tests 摘要带 jobId/async
  const tlogs = logs.entries.filter((x) => x.kind === 'tests');
  assert.ok(tlogs.length >= 1);
  const last = tlogs[tlogs.length - 1].entry;
  assert.equal(last.async, true);
  assert.equal(last.jobId, submitted.jobId);
  assert.equal(last.ok, false);
  assert.match(last.error, /DOM/);
  DT.TestRunner.dispose();
  DT.Jobs.reset();
});

test('testrunner: pre-existing foreign tool with same id is not overwritten or removed on dispose', async () => {
  const { DT, ws, logs, tools } = await makeEnv();
  tools.register({
    id: 'jobs.list', title: '外部 jobs.list', group: 'jobs', risk: 'read',
    run: () => ({ ok: true, jobs: [], from: 'foreign' })
  });
  const r = DT.TestRunner.init({ tools, workspace: ws, logs, jobs: DT.Jobs });
  assert.deepEqual(J(r.tools).sort(), ['jobs.cancel', 'jobs.result', 'jobs.status', 'test.run']);
  assert.equal(tools.get('jobs.list').run({}).from, 'foreign');
  DT.TestRunner.dispose();
  assert.deepEqual(tools.list().map((t) => t.id), ['jobs.list']);
  assert.equal(tools.get('jobs.list').run({}).from, 'foreign');
});

test('安全: test_run 文档前置 CSP（阻断 fetch/iframe/form/beacon），保留 inline/eval 以运行测试', () => {
  const DT = loadRuntime();
  const doc = DT.TestRunner.buildDoc('/a.test.js', 'test("x", function(){ assert.ok(true); });');
  assert.match(doc, /Content-Security-Policy/);
  assert.match(doc, /script-src 'unsafe-inline' 'unsafe-eval'/);
  assert.match(doc, /connect-src 'none'/);
  assert.match(doc, /frame-src 'none'/);
  assert.match(doc, /object-src 'none'/);
  assert.match(doc, /form-action 'none'/);
  assert.match(doc, /worker-src 'none'/);
  assert.ok(doc.indexOf('Content-Security-Policy') < doc.indexOf('function dtTestHarness'), 'CSP 必须前置于 harness/测试代码');
});

test('testrunner: scripts 被 base64 注入且先于测试 harness 执行', () => {
  const DT = loadRuntime();
  const source = 'window.LibValue = 42;';
  const doc = DT.TestRunner.buildDoc('/a.test.js', 'test("x", function(){ assert.equal(window.LibValue, 42); });', [
    { path: '/js/lib.js', content: source }
  ]);
  assert.match(doc, /dtTestScripts/);
  const b64 = Buffer.from(source, 'utf8').toString('base64');
  assert.ok(doc.indexOf(b64) !== -1, '脚本内容应以 base64 注入');
  assert.ok(doc.indexOf('dtTestScripts') < doc.indexOf('function dtTestHarness'), 'scripts 应先于 test harness');
  assert.match(doc, /Content-Security-Policy/);
  assert.match(doc, /script-src 'unsafe-inline' 'unsafe-eval'/);
});
