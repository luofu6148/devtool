import test from 'node:test';
import assert from 'node:assert';
import { loadAgent } from './_load-agent.mjs';
import {
  sleep,
  waitUntil,
  deferred,
  makeCtx,
  makeFakeJobs,
  makeService,
  makeTools,
  setupJobs
} from './_jobs-fixtures.mjs';

const setup = setupJobs;

test('submitToolJob: 用共享 DT.Jobs，tools.call 收到 signal/jobId/owner ctx，结果保留', async (t) => {
  const h = setup();
  t.after(() => h.manager.dispose());
  assert.equal(h.manager.available(), true);

  const rootSignal = new AbortController().signal;
  const d = deferred();
  h.tools.handler = () => d.promise;
  const args = { x: 1, timeoutMs: 1000 };
  const ctx = {
    sessionId: 's1',
    agentId: 'a1',
    depth: 0,
    runId: 'r1',
    origin: 'agent',
    actor: 'agent',
    requestId: 'req1',
    signal: rootSignal
  };

  const res = h.manager.submitToolJob({ toolId: 'test.run', args, ctx });
  assert.equal(res.ok, true);
  assert.equal(res.state, 'queued');
  assert.equal(res.kind, 'test.run');
  assert.equal(res.timeoutMs, 6000);
  assert.ok(res.jobId.startsWith('job_fake_'));
  assert.ok(res.note.indexOf('job_output') >= 0);

  // Agent 的 job 确实存在于共享管理器里，不是另一套 jobId。
  const raw = h.fakeJobs.result(res.jobId);
  assert.ok(raw);
  assert.equal(raw.kind, 'test.run');

  await waitUntil(() => h.tools.calls.length === 1);
  const call = h.tools.calls[0];
  assert.equal(call.toolId, 'test.run');
  assert.equal(call.args, args);
  assert.equal(call.ctx.sessionId, 's1');
  assert.equal(call.ctx.agentId, 'a1');
  assert.equal(call.ctx.depth, 0);
  assert.equal(call.ctx.runId, 'r1');
  assert.equal(call.ctx.origin, 'agent');
  assert.equal(call.ctx.actor, 'agent');
  assert.equal(call.ctx.requestId, 'req1');
  assert.equal(call.ctx.jobId, res.jobId);
  assert.notEqual(call.ctx.signal, rootSignal);
  const internal = h.fakeJobs.getInternal(res.jobId);
  assert.equal(call.ctx.signal, internal.runCtx.signal);

  const payload = { ok: true, data: { v: 1 }, content: [{ type: 'text', text: 'done small' }] };
  d.resolve(payload);
  const full = await h.manager.waitForJob(res.jobId, { wait: true, timeoutMs: 2000, pollMs: 2 });
  assert.equal(full.done, true);
  assert.equal(full.ok, true);
  assert.equal(full.state, 'done');
  assert.equal(full.result, payload);
  assert.equal(full.owner.sessionId, 's1');
  assert.equal(full.owner.toolId, 'test.run');
  assert.equal(full.owner.label, 'test.run');

  const listItem = h.manager.listJobs().find((j) => j.jobId === res.jobId);
  assert.ok(listItem);
  assert.equal(listItem.done, true);
  assert.equal(listItem.ok, true);
  assert.equal(listItem.timeoutMs, 6000);
  assert.equal('result' in listItem, false);
  assert.equal(listItem.owner.sessionId, 's1');
  assert.equal(listItem.owner.agentId, 'a1');
  assert.equal(listItem.owner.depth, 0);
  assert.equal(listItem.owner.toolId, 'test.run');
  assert.equal(listItem.owner.label, 'test.run');
  assert.equal(h.fakeJobs.result(res.jobId).result, payload);
});

test('listJobs: 包含命令台/非 agent job（owner:null）并与 agent job 合并，顺序保持', async (t) => {
  const h = setup();
  t.after(() => h.manager.dispose());

  const ext = h.fakeJobs.submit({
    kind: 'console.run',
    timeoutMs: 1000,
    run: () => Promise.resolve('ext-ok')
  });
  const d = deferred();
  h.tools.handler = () => d.promise;
  const agent = h.manager.submitToolJob({
    toolId: 'preview.run',
    args: { x: 1 },
    ctx: makeCtx('s1', { depth: 1, origin: 'subagent' })
  });
  d.resolve({ ok: true, content: [{ type: 'text', text: 'agent-out' }] });
  await h.manager.waitForJob(agent.jobId, { wait: true, timeoutMs: 1000, pollMs: 2 });
  await waitUntil(() => h.fakeJobs.result(ext.jobId).done);

  const list = h.manager.listJobs();
  assert.deepEqual(list.map((j) => j.jobId), [ext.jobId, agent.jobId]);
  const extItem = list[0];
  assert.equal(extItem.owner, null);
  assert.equal(extItem.kind, 'console.run');
  assert.equal(extItem.state, 'done');
  assert.equal(extItem.done, true);
  assert.equal(extItem.ok, true);
  assert.equal('result' in extItem, false);
  assert.equal(extItem.durationMs >= 0, true);

  const agentItem = list[1];
  assert.ok(agentItem.owner);
  assert.equal(agentItem.owner.sessionId, 's1');
  assert.equal(agentItem.owner.toolId, 'preview.run');
  assert.equal(agentItem.owner.label, 'preview.run');
  assert.equal(agentItem.owner.depth, 1);
  assert.equal(agentItem.owner.agentId, 'agent_1');
});

test('waitForJob: wait=false 返回当前状态；wait=true 等待完成；不取消 job', async (t) => {
  const h = setup({ pollMs: 1000 });
  t.after(() => h.manager.dispose());
  const d = deferred();
  h.tools.handler = () => d.promise;
  const res = h.manager.submitToolJob({ toolId: 'test.run', args: {}, ctx: makeCtx() });
  await waitUntil(() => h.tools.calls.length === 1);

  const cur = await h.manager.waitForJob(res.jobId, { wait: false });
  assert.equal(cur.done, false);
  assert.equal(cur.state, 'running');
  assert.equal(cur.owner.toolId, 'test.run');
  assert.equal(cur.owner.sessionId, 's1');
  assert.equal(h.fakeJobs.result(res.jobId).state, 'running');

  const waitPromise = h.manager.waitForJob(res.jobId, { wait: true, timeoutMs: 2000, pollMs: 2 });
  const payload = { ok: true, content: [{ type: 'text', text: 'waited' }] };
  d.resolve(payload);
  const done = await waitPromise;
  assert.equal(done.done, true);
  assert.equal(done.state, 'done');
  assert.equal(done.result, payload);
  assert.equal(done.owner.toolId, 'test.run');
});

test('waitForJob: timeout 返回 waitTimedOut，且不取消 job', async (t) => {
  const h = setup({ pollMs: 1000 });
  t.after(() => h.manager.dispose());
  const d = deferred();
  h.tools.handler = () => d.promise;
  const res = h.manager.submitToolJob({ toolId: 'sandbox.run', args: {}, ctx: makeCtx() });
  await waitUntil(() => h.tools.calls.length === 1);

  const timed = await h.manager.waitForJob(res.jobId, { wait: true, timeoutMs: 30, pollMs: 5 });
  assert.equal(timed.waitTimedOut, true);
  assert.equal(timed.waitInterrupted, undefined);
  assert.equal(timed.done, false);
  assert.equal(timed.owner.toolId, 'sandbox.run');
  const raw = h.fakeJobs.result(res.jobId);
  assert.equal(raw.state, 'running');
  assert.equal(raw.cancelled, false);

  // 清理：让它正常完成，确认超时等待没有留下副作用。
  d.resolve({ ok: true, content: [{ type: 'text', text: 'late' }] });
  const done = await h.manager.waitForJob(res.jobId, { wait: true, timeoutMs: 1000, pollMs: 2 });
  assert.equal(done.state, 'done');
});

test('waitForJob: signal.abort 返回 waitInterrupted，且不取消 job', async (t) => {
  const h = setup({ pollMs: 1000 });
  t.after(() => h.manager.dispose());
  const d = deferred();
  h.tools.handler = () => d.promise;
  const res = h.manager.submitToolJob({ toolId: 'test.run', args: {}, ctx: makeCtx() });
  await waitUntil(() => h.tools.calls.length === 1);

  const ac = new AbortController();
  const waitPromise = h.manager.waitForJob(res.jobId, {
    wait: true,
    timeoutMs: 5000,
    pollMs: 5,
    signal: ac.signal
  });
  setTimeout(() => ac.abort(), 15);
  const interrupted = await waitPromise;
  assert.equal(interrupted.waitInterrupted, 'aborted');
  assert.equal(interrupted.waitTimedOut, undefined);
  assert.equal(interrupted.done, false);
  const raw = h.fakeJobs.result(res.jobId);
  assert.equal(raw.state, 'running');
  assert.equal(raw.cancelled, false);

  d.resolve({ ok: true, content: [{ type: 'text', text: 'after-abort' }] });
  const done = await h.manager.waitForJob(res.jobId, { wait: true, timeoutMs: 1000, pollMs: 2 });
  assert.equal(done.state, 'done');
});

test('readJobOutput: 运行中不取消 job；终态读取会撤销 pending notice；不重复通知', async (t) => {
  const h = setup({ pollMs: 1000 });
  t.after(() => h.manager.dispose());
  const d = deferred();
  h.tools.handler = () => d.promise;
  const res = h.manager.submitToolJob({ toolId: 'test.run', args: {}, ctx: makeCtx('sess-read') });
  await waitUntil(() => h.tools.calls.length === 1);

  const running = await h.manager.readJobOutput(res.jobId, { wait: false });
  assert.equal(running.done, false);
  assert.equal(h.fakeJobs.result(res.jobId).state, 'running');
  assert.equal(h.service.cancels.length, 0);
  assert.equal(h.service.notices.length, 0);

  const waitPromise = h.manager.readJobOutput(res.jobId, {
    wait: true,
    timeoutMs: 2000,
    pollMs: 2
  });
  d.resolve({ ok: true, content: [{ type: 'text', text: 'output text' }] });
  const out = await waitPromise;
  assert.equal(out.state, 'done');
  assert.equal(out.done, true);
  assert.equal(out.result.content[0].text, 'output text');
  assert.equal(out.owner.toolId, 'test.run');
  assert.equal(h.service.cancels.length, 1);
  assert.equal(h.service.cancels[0].sessionId, 'sess-read');
  assert.equal(h.service.cancels[0].jobId, res.jobId);
  assert.equal(h.service.notices.length, 0);
  // 已 read/notified：即使再手动 poll，也不会再发完成通知。
  h.manager._poll();
  assert.equal(h.service.notices.length, 0);
});

test('markJobRead: 标记并撤销 pending notice，不取消 job', async (t) => {
  const h = setup({ pollMs: 1000 });
  t.after(() => h.manager.dispose());
  const d = deferred();
  h.tools.handler = () => d.promise;
  const res = h.manager.submitToolJob({ toolId: 'test.run', args: {}, ctx: makeCtx('sess-mark') });
  await waitUntil(() => h.tools.calls.length === 1);
  d.resolve({ ok: true, content: [{ type: 'text', text: 'marked' }] });
  await waitUntil(() => h.fakeJobs.result(res.jobId).done);

  const snap = h.manager.markJobRead(res.jobId);
  assert.equal(snap.state, 'done');
  assert.equal(snap.result.content[0].text, 'marked');
  assert.equal(h.service.cancels.length, 1);
  assert.equal(h.service.cancels[0].sessionId, 'sess-mark');
  assert.equal(h.service.cancels[0].jobId, res.jobId);
  h.manager._poll();
  assert.equal(h.service.notices.length, 0);
});

test('cancelJob byModel 不发通知；命令台取消由轮询发现并通知一次', async (t) => {
  const h = setup({ pollMs: 5 });
  t.after(() => h.manager.dispose());

  const d1 = deferred();
  h.tools.handler = () => d1.promise;
  const r1 = h.manager.submitToolJob({ toolId: 'sandbox.run', args: {}, ctx: makeCtx('s-model') });
  await waitUntil(() => h.tools.calls.length === 1);
  const cancelled = h.manager.cancelJob(r1.jobId, { reason: 'model kill', byModel: true });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.done, true);
  assert.equal(cancelled.owner.toolId, 'sandbox.run');
  assert.equal('result' in cancelled, false);

  await sleep(30);
  assert.equal(h.service.notices.length, 0);

  const d2 = deferred();
  h.tools.handler = () => d2.promise;
  const r2 = h.manager.submitToolJob({ toolId: 'preview.run', args: {}, ctx: makeCtx('s-console') });
  await waitUntil(() => h.tools.calls.length === 2);
  const rawCancel = h.fakeJobs.cancel(r2.jobId);
  assert.equal(rawCancel.cancelled, true);

  await waitUntil(() => h.service.notices.length === 1, 500);
  const notice = h.service.notices[0];
  assert.equal(notice.sessionId, 's-console');
  assert.equal(notice.jobId, r2.jobId);
  assert.equal(notice.kind, 'preview.run');
  assert.equal(notice.label, 'preview.run');
  assert.equal(notice.toolId, 'preview.run');
  assert.equal(notice.state, 'cancelled');
  assert.equal(notice.cancelled, true);
  assert.equal(notice.ok, false);
  assert.ok(notice.text.includes(r2.jobId));
  assert.ok(notice.text.includes('cancelled'));
  assert.equal('result' in notice, false);

  await sleep(30);
  assert.equal(h.service.notices.length, 1);
});

test('dispose 停止轮询：之后完成的 job 不再通知', async (t) => {
  const h = setup({ pollMs: 5 });
  t.after(() => h.manager.dispose());
  const d = deferred();
  h.tools.handler = () => d.promise;
  const res = h.manager.submitToolJob({ toolId: 'test.run', args: {}, ctx: makeCtx() });
  await waitUntil(() => h.tools.calls.length === 1);
  h.manager.dispose();
  d.resolve({ ok: true, content: [{ type: 'text', text: 'after-dispose' }] });
  await waitUntil(() => h.fakeJobs.result(res.jobId).done);
  await sleep(30);
  assert.equal(h.service.notices.length, 0);
  h.manager._poll();
  assert.equal(h.service.notices.length, 0);
});

test('完成通知：短结果内联；大结果只提示 job_output', async (t) => {
  const h = setup({ pollMs: 5 });
  t.after(() => h.manager.dispose());

  const d = deferred();
  h.tools.handler = () => d.promise;
  const r1 = h.manager.submitToolJob({
    toolId: 'test.run',
    label: 'unit',
    args: {},
    ctx: makeCtx('s-small')
  });
  await waitUntil(() => h.tools.calls.length === 1);
  d.resolve({ ok: true, content: [{ type: 'text', text: 'small-output-123' }] });
  await waitUntil(() => h.service.notices.length === 1);
  const n1 = h.service.notices[0];
  assert.equal(n1.jobId, r1.jobId);
  assert.equal(n1.kind, 'test.run');
  assert.equal(n1.label, 'unit');
  assert.equal(n1.state, 'done');
  assert.equal(n1.ok, true);
  assert.ok(n1.text.includes(r1.jobId));
  assert.ok(n1.text.includes('test.run'));
  assert.ok(n1.text.includes('small-output-123'));
  assert.equal(n1.text.length <= 2048, true);
  assert.equal('result' in n1, false);

  const bigText = 'y'.repeat(5000);
  h.tools.handler = () => Promise.resolve({ ok: true, content: [{ type: 'text', text: bigText }] });
  const r2 = h.manager.submitToolJob({
    toolId: 'web.run',
    label: 'big',
    args: {},
    ctx: makeCtx('s-big')
  });
  await waitUntil(() => h.service.notices.length === 2, 1000);
  const n2 = h.service.notices[1];
  assert.equal(n2.jobId, r2.jobId);
  assert.equal(n2.state, 'done');
  assert.ok(n2.text.includes('job_output'));
  assert.equal(n2.text.includes('yyyyyyyy'), false);
  assert.equal(n2.text.length < 2048, true);
  assert.equal('result' in n2, false);
});

test('buildNotice: 包含 jobId/kind/label/状态/错误；timedOut 与 cancelled 有状态', () => {
  const { AG } = loadAgent(['util.js', 'jobs.js']);
  const manager = AG.createAgentJobManager({
    host: { getServices() { return {}; } },
    tools: { call() { return Promise.resolve({ ok: true }); } },
    getService: null,
    pollMs: 5
  });
  let text = manager.buildNotice('job_x', {
    jobId: 'job_x',
    kind: 'test.run',
    state: 'error',
    done: true,
    ok: false,
    error: 'boom',
    errorCode: 'EIO',
    timedOut: false,
    result: null
  });
  assert.ok(text.includes('job_x'));
  assert.ok(text.includes('test.run'));
  assert.ok(text.includes('error'));
  assert.ok(text.includes('boom'));

  text = manager.buildNotice('job_t', {
    state: 'error',
    timedOut: true,
    error: '超时'
  });
  assert.ok(text.includes('timed out'));
  assert.ok(text.includes('超时'));

  text = manager.buildNotice('job_c', {
    state: 'cancelled',
    cancelled: true,
    error: '已取消'
  });
  assert.ok(text.includes('cancelled'));
  assert.ok(text.includes('已取消'));
  manager.dispose();
});

test('无 DT.Jobs 时明确报 EIO；job 不存在报 ENOENT', async (t) => {
  const h = setup();
  t.after(() => h.manager.dispose());

  const noJobsHost = { getServices() { return { jobs: null }; } };
  const noJobs = h.AG.createAgentJobManager({
    host: noJobsHost,
    tools: h.tools,
    getService: null,
    pollMs: 5
  });
  assert.equal(noJobs.available(), false);
  assert.throws(
    () => noJobs.submitToolJob({ toolId: 'test.run', args: {}, ctx: makeCtx() }),
    (e) => e && e.code === 'EIO' && /DT\.Jobs/.test(e.message)
  );
  assert.throws(
    () => noJobs.listJobs(),
    (e) => e && e.code === 'EIO'
  );

  assert.equal(h.manager.available(), true);
  assert.throws(() => h.manager.getJob('missing'), (e) => e && e.code === 'ENOENT');
  assert.throws(() => h.manager.cancelJob('missing', { byModel: true }), (e) => e && e.code === 'ENOENT');
  assert.throws(() => h.manager.markJobRead('missing'), (e) => e && e.code === 'ENOENT');
  await assert.rejects(
    () => h.manager.waitForJob('missing', { wait: true }),
    (e) => e && e.code === 'ENOENT'
  );
  await assert.rejects(
    () => h.manager.readJobOutput('missing', { wait: true }),
    (e) => e && e.code === 'ENOENT'
  );
});

test('轮询器在 owner 全部结束后停止定时器', async () => {
  const active = new Set();
  const origSetTimeout = setTimeout;
  const origClearTimeout = clearTimeout;
  const trackedSetTimeout = (fn, ms) => {
    let handle = null;
    handle = origSetTimeout(() => {
      active.delete(handle);
      fn();
    }, ms);
    active.add(handle);
    return handle;
  };
  const trackedClearTimeout = (handle) => {
    active.delete(handle);
    return origClearTimeout(handle);
  };
  const AG = loadAgent(['util.js', 'jobs.js'], {
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout
  }).AG;
  const h = setup({ AG, pollMs: 5 });
  try {
    const d = deferred();
    h.tools.handler = () => d.promise;
    const res = h.manager.submitToolJob({ toolId: 'test.run', args: {}, ctx: makeCtx() });
    await waitUntil(() => h.tools.calls.length === 1);
    assert.ok(active.size >= 1);
    d.resolve({ ok: true, content: [{ type: 'text', text: 'idle' }] });
    await waitUntil(() => h.service.notices.length === 1);
    await sleep(20);
    assert.equal(active.size, 0);
    assert.equal(h.service.notices.length, 1);
  } finally {
    h.manager.dispose();
  }
});

test('listJobs({ sessionId }): 只返回本会话 owner 的 job；其他会话/父子代理/无 owner job 不可见', async (t) => {
  const h = setup({ pollMs: 1000 });
  t.after(() => h.manager.dispose());

  const ext = h.fakeJobs.submit({
    kind: 'console.run',
    timeoutMs: 1000,
    run: () => Promise.resolve('ext-ok')
  });
  const dParent = deferred();
  const dChild = deferred();
  h.tools.handler = (toolId, args, ctx) => (ctx.sessionId === 'sess-parent' ? dParent.promise : dChild.promise);
  const parent = h.manager.submitToolJob({
    toolId: 'sandbox.run',
    args: {},
    ctx: makeCtx('sess-parent', { agentId: 'root', depth: 0 })
  });
  const child = h.manager.submitToolJob({
    toolId: 'sandbox.run',
    args: {},
    ctx: makeCtx('sess-child', { agentId: 'agent_child', depth: 1, origin: 'subagent' })
  });
  const otherTree = h.manager.submitToolJob({
    toolId: 'web.run',
    args: {},
    ctx: makeCtx('sess-other-root', { agentId: 'root' })
  });

  // 不传 sessionId：保持旧“全部可见”，命令台/用户侧行为不回归。
  const all = h.manager.listJobs();
  assert.deepEqual(all.map((j) => j.jobId), [ext.jobId, parent.jobId, child.jobId, otherTree.jobId]);
  assert.equal(all[0].owner, null);

  const parentList = h.manager.listJobs({ sessionId: 'sess-parent' });
  assert.deepEqual(parentList.map((j) => j.jobId), [parent.jobId]);
  assert.equal(parentList[0].owner.sessionId, 'sess-parent');
  assert.equal('result' in parentList[0], false);

  // 子代理会话与父会话彼此隔离：不共享父会话 job。
  const childList = h.manager.listJobs({ sessionId: 'sess-child' });
  assert.deepEqual(childList.map((j) => j.jobId), [child.jobId]);
  assert.equal(childList[0].owner.depth, 1);

  // 其他根树会话只看得到自己的 job。
  assert.deepEqual(h.manager.listJobs({ sessionId: 'sess-other-root' }).map((j) => j.jobId), [otherTree.jobId]);
  // 未知/空会话看不到任何 job（包括无 owner 的 console job）。
  assert.deepEqual(h.manager.listJobs({ sessionId: 'sess-unknown' }), []);
  assert.deepEqual(h.manager.listJobs({ sessionId: '' }), []);
  // 也接受字符串形式的 sessionId。
  assert.deepEqual(h.manager.listJobs('sess-parent').map((j) => j.jobId), [parent.jobId]);

  dParent.resolve({ ok: true, content: [{ type: 'text', text: 'p' }] });
  dChild.resolve({ ok: true, content: [{ type: 'text', text: 'c' }] });
  await waitUntil(() => h.fakeJobs.result(ext.jobId).done);
  await h.manager.waitForJob(parent.jobId, { sessionId: 'sess-parent', wait: true, timeoutMs: 1000, pollMs: 2 });
  await h.manager.waitForJob(child.jobId, { sessionId: 'sess-child', wait: true, timeoutMs: 1000, pollMs: 2 });
  await h.manager.waitForJob(otherTree.jobId, { wait: true, timeoutMs: 1000, pollMs: 2 });
});

test('readJobOutput/waitForJob 按会话收紧：跨会话/父子/无 owner 被拒绝且不读结果、不影响 owner 通知', async (t) => {
  const h = setup({ pollMs: 5 });
  t.after(() => h.manager.dispose());

  // 命令台/其他工具直接提交：无 owner。
  const ext = h.fakeJobs.submit({
    kind: 'console.run',
    timeoutMs: 1000,
    run: () => Promise.resolve('ext-secret')
  });
  await waitUntil(() => h.fakeJobs.result(ext.jobId).done);

  const d = deferred();
  h.tools.handler = () => d.promise;
  const job = h.manager.submitToolJob({
    toolId: 'sandbox.run',
    args: {},
    ctx: makeCtx('sess-owner', { agentId: 'agent_owner' })
  });
  await waitUntil(() => h.tools.calls.length === 1);

  // 其他会话/子代理读取：立即拒绝，不等待、不读取 result。
  const started = Date.now();
  await assert.rejects(
    () => h.manager.readJobOutput(job.jobId, { sessionId: 'sess-child', wait: true, timeoutMs: 1000, pollMs: 2 }),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  assert.equal(Date.now() - started < 500, true);
  await assert.rejects(
    () => h.manager.waitForJob(job.jobId, { sessionId: 'sess-other', wait: false }),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  // 无 owner 的 job 对 Agent 会话不可读、不可 get。
  await assert.rejects(
    () => h.manager.readJobOutput(ext.jobId, { sessionId: 'sess-owner', wait: false }),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  assert.throws(
    () => h.manager.getJob(ext.jobId, { sessionId: 'sess-owner' }),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  assert.equal(h.service.cancels.length, 0);
  assert.equal(h.service.notices.length, 0);
  assert.equal(h.fakeJobs.result(job.jobId).state, 'running');
  assert.equal(h.fakeJobs.result(job.jobId).result, null);

  // 完成后仍只通知 owner；被拒绝的读取不能撤销或吞掉 owner 的通知。
  d.resolve({ ok: true, content: [{ type: 'text', text: 'owner-only-output' }] });
  await waitUntil(() => h.service.notices.length === 1);
  const notice = h.service.notices[0];
  assert.equal(notice.sessionId, 'sess-owner');
  assert.equal(notice.jobId, job.jobId);
  assert.ok(notice.text.includes('owner-only-output'));
  assert.equal(h.service.cancels.length, 0);
});

test('readJobOutput({ sessionId }): owner 读取本会话 job 正常，wait 不取消 job，终态读取撤销 pending notice', async (t) => {
  const h = setup({ pollMs: 1000 });
  t.after(() => h.manager.dispose());

  const d = deferred();
  h.tools.handler = () => d.promise;
  const job = h.manager.submitToolJob({
    toolId: 'test.run',
    args: {},
    ctx: makeCtx('sess-read-owner')
  });
  await waitUntil(() => h.tools.calls.length === 1);

  const running = await h.manager.readJobOutput(job.jobId, { sessionId: 'sess-read-owner', wait: false });
  assert.equal(running.state, 'running');
  assert.equal(h.service.cancels.length, 0);

  const waitPromise = h.manager.readJobOutput(job.jobId, {
    sessionId: 'sess-read-owner',
    wait: true,
    timeoutMs: 1000,
    pollMs: 2
  });
  d.resolve({ ok: true, content: [{ type: 'text', text: 'own-output' }] });
  const out = await waitPromise;
  assert.equal(out.state, 'done');
  assert.equal(out.done, true);
  assert.equal(out.result.content[0].text, 'own-output');
  assert.equal(out.owner.sessionId, 'sess-read-owner');
  assert.equal(h.service.cancels.length, 1);
  assert.equal(h.service.cancels[0].sessionId, 'sess-read-owner');
  assert.equal(h.service.cancels[0].jobId, job.jobId);
  assert.equal(h.fakeJobs.result(job.jobId).cancelled, false);
});

test('markJobRead/getJob 按会话收紧：只有 owner 能标记已读并撤销通知；缺少 sessionId 明确报 EINVAL', async (t) => {
  const h = setup({ pollMs: 1000 });
  t.after(() => h.manager.dispose());

  const d = deferred();
  h.tools.handler = () => d.promise;
  const job = h.manager.submitToolJob({
    toolId: 'test.run',
    args: {},
    ctx: makeCtx('sess-mark-owner')
  });
  await waitUntil(() => h.tools.calls.length === 1);
  d.resolve({ ok: true, content: [{ type: 'text', text: 'done-owner' }] });
  await waitUntil(() => h.fakeJobs.result(job.jobId).done);

  assert.throws(
    () => h.manager.markJobRead(job.jobId, { sessionId: 'sess-mark-other' }),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  assert.throws(
    () => h.manager.getJob(job.jobId, { sessionId: 'sess-mark-other' }),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  assert.equal(h.service.cancels.length, 0);

  const snap = h.manager.markJobRead(job.jobId, { sessionId: 'sess-mark-owner' });
  assert.equal(snap.state, 'done');
  assert.equal(snap.result.content[0].text, 'done-owner');
  assert.equal(h.service.cancels.length, 1);
  assert.equal(h.service.cancels[0].sessionId, 'sess-mark-owner');
  assert.equal(h.service.cancels[0].jobId, job.jobId);
  assert.equal(h.manager.getJob(job.jobId, { sessionId: 'sess-mark-owner' }).state, 'done');
  assert.throws(
    () => h.manager.getJob('does-not-exist', { sessionId: 'sess-mark-owner' }),
    (e) => e && e.code === 'ENOENT'
  );
  assert.throws(
    () => h.manager.markJobRead(job.jobId, { sessionId: '' }),
    (e) => e && e.code === 'EINVAL' && /sessionId/.test(e.message)
  );
});

test('cancelJob({ sessionId }): 跨会话/无 owner 取消被拒绝且不取消 job、不影响通知；owner 取消仍 byModel 抑制通知', async (t) => {
  const h = setup({ pollMs: 5 });
  t.after(() => h.manager.dispose());

  const dExt = deferred();
  const ext = h.fakeJobs.submit({
    kind: 'console.run',
    timeoutMs: 1000,
    run: () => dExt.promise
  });
  const d1 = deferred();
  h.tools.handler = () => d1.promise;
  const own = h.manager.submitToolJob({
    toolId: 'sandbox.run',
    args: {},
    ctx: makeCtx('sess-kill-owner')
  });
  await waitUntil(() => h.tools.calls.length === 1);

  // 其他会话想 byModel 取消别人的 job：拒绝，且 job 不能被取消。
  assert.throws(
    () => h.manager.cancelJob(own.jobId, { sessionId: 'sess-kill-other', byModel: true }),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  // 无 owner 的 console job：Agent 会话不可取消。
  assert.throws(
    () => h.manager.cancelJob(ext.jobId, { sessionId: 'sess-kill-owner', byModel: true }),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  assert.equal(h.fakeJobs.result(own.jobId).state, 'running');
  assert.equal(h.fakeJobs.result(own.jobId).cancelled, false);
  assert.equal(h.fakeJobs.result(ext.jobId).state, 'running');
  assert.equal(h.fakeJobs.result(ext.jobId).cancelled, false);

  // 被拒绝的取消不能影响 owner 的通知：命令台侧取消后仍通知 owner 一次。
  const rawCancel = h.fakeJobs.cancel(own.jobId);
  assert.equal(rawCancel.cancelled, true);
  await waitUntil(() => h.service.notices.length === 1);
  assert.equal(h.service.notices[0].sessionId, 'sess-kill-owner');
  assert.equal(h.service.notices[0].jobId, own.jobId);
  assert.equal(h.service.notices[0].cancelled, true);

  // owner 自己 byModel 取消：成功且不发完成通知。
  const d2 = deferred();
  h.tools.handler = () => d2.promise;
  const own2 = h.manager.submitToolJob({
    toolId: 'preview.run',
    args: {},
    ctx: makeCtx('sess-kill-owner')
  });
  await waitUntil(() => h.tools.calls.length === 2);
  const cancelled = h.manager.cancelJob(own2.jobId, { sessionId: 'sess-kill-owner', byModel: true });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.done, true);
  assert.equal(cancelled.owner.toolId, 'preview.run');
  assert.equal('result' in cancelled, false);
  await sleep(30);
  assert.equal(h.service.notices.length, 1);

  d1.resolve({ ok: true, content: [{ type: 'text', text: 'late-1' }] });
  d2.resolve({ ok: true, content: [{ type: 'text', text: 'late-2' }] });
  dExt.resolve('ext-late');
  await sleep(10);
});

test('cancelSessionJobs: 删除会话树时取消 job 并清 owner；其他会话/无 owner job 不动且不补发通知', async (t) => {
  const h = setup();
  t.after(() => h.manager.dispose());
  const dA = deferred();
  const dChild = deferred();
  const dB = deferred();
  h.tools.handler = (toolId, args, ctx) => {
    if (ctx.sessionId === 'sess-a') return dA.promise;
    if (ctx.sessionId === 'sess-a-child') return dChild.promise;
    return dB.promise;
  };
  const a = h.manager.submitToolJob({ toolId: 'test.run', args: {}, ctx: makeCtx('sess-a') });
  const child = h.manager.submitToolJob({
    toolId: 'test.run', args: {}, ctx: makeCtx('sess-a-child', { depth: 1, origin: 'subagent' })
  });
  const b = h.manager.submitToolJob({ toolId: 'test.run', args: {}, ctx: makeCtx('sess-b') });
  const ext = h.fakeJobs.submit({
    kind: 'console.run',
    timeoutMs: 1000,
    run: () => new Promise(() => {})
  });
  await waitUntil(() => h.tools.calls.length >= 3);

  const res = h.manager.cancelSessionJobs(['sess-a', 'sess-a-child']);
  assert.deepEqual(new Set(res.clearedOwners), new Set([a.jobId, child.jobId]));
  assert.equal(res.cancelled.length, 2);
  assert.equal(h.fakeJobs.result(a.jobId).state, 'cancelled');
  assert.equal(h.fakeJobs.result(child.jobId).state, 'cancelled');
  assert.notEqual(h.fakeJobs.result(b.jobId).state, 'cancelled');
  assert.equal(h.fakeJobs.result(ext.jobId).state, 'running');

  // owner 已清：按会话不可见，全局列表里也不再带原会话 owner。
  assert.deepEqual(h.manager.listJobs({ sessionId: 'sess-a' }), []);
  assert.deepEqual(h.manager.listJobs({ sessionId: 'sess-a-child' }), []);
  const after = h.manager.listJobs();
  assert.equal(after.find((j) => j.jobId === a.jobId).owner, null);
  assert.equal(after.find((j) => j.jobId === child.jobId).owner, null);
  assert.ok(after.find((j) => j.jobId === b.jobId).owner);
  assert.equal(after.find((j) => j.jobId === ext.jobId).owner, null);

  // 删除后不再补发完成通知。
  await sleep(40);
  h.manager._poll();
  await sleep(20);
  const notifiedIds = h.service.notices.map((n) => n.jobId);
  assert.equal(notifiedIds.includes(a.jobId), false);
  assert.equal(notifiedIds.includes(child.jobId), false);
  assert.equal(h.service.cancels.some((c) => c.jobId === a.jobId), true);

  // 其他会话保持原 owner，后续仍可读写。
  assert.equal(h.manager.getJob(b.jobId, { sessionId: 'sess-b' }).owner.sessionId, 'sess-b');
  dB.resolve({ ok: true, content: [{ type: 'text', text: 'b-done' }] });
  const bDone = await h.manager.waitForJob(b.jobId, { wait: true, timeoutMs: 1000, pollMs: 2 });
  assert.equal(bDone.state, 'done');
});
