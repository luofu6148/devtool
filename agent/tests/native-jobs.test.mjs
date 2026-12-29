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
  makeTools
} from './_jobs-fixtures.mjs';

/*
 * Agent 原生 job 工具（job_list / job_output / job_kill）会话隔离测试。
 * 通过真实的 AG.createJobTools + AG.createAgentJobManager + 内存 DT.Jobs 验证：
 * 只操作本会话提交的页内 job；其他会话/父子代理/无 owner job 默认不可见不可读不可取消。
 */
function setupNative(opts = {}) {
  const AG = loadAgent(['util.js', 'jobs.js', 'tools/native/jobs.js']).AG;
  const fakeJobs = opts.fakeJobs || makeFakeJobs();
  const service = opts.service || makeService();
  const tools = opts.tools || makeTools(opts.handler);
  const host = opts.host || { getServices() { return { jobs: fakeJobs }; } };
  const jobRef = { manager: null };
  const defs = AG.createJobTools({ jobRef });
  const byId = Object.fromEntries(defs.map((d) => [d.id, d]));
  const manager = AG.createAgentJobManager({
    host,
    tools,
    getService: opts.getService !== undefined ? opts.getService : () => service,
    pollMs: opts.pollMs === undefined ? 5 : opts.pollMs
  });
  jobRef.manager = manager;
  return { AG, fakeJobs, service, tools, host, jobRef, defs, byId, manager };
}

test('job 工具描述声明只操作本会话的页内 job', () => {
  const h = setupNative();
  h.manager.dispose();
  const listDesc = h.byId['job.list'].description;
  const outputDesc = h.byId['job.output'].description;
  const killDesc = h.byId['job.kill'].description;
  assert.match(listDesc, /本会话/);
  assert.match(listDesc, /不可见/);
  assert.match(outputDesc, /本会话/);
  assert.match(outputDesc, /不存在/);
  assert.match(killDesc, /本会话/);
  assert.match(killDesc, /不会被取消/);
});

test('本会话 job_list/output/kill 正常：wait 不取消 job，kill 不发完成通知', async (t) => {
  const h = setupNative({ pollMs: 5 });
  t.after(() => h.manager.dispose());
  const ctx = makeCtx('s-own', { agentId: 'agent_own' });

  const d = deferred();
  h.tools.handler = () => d.promise;
  const started = h.manager.submitToolJob({ toolId: 'sandbox.run', args: {}, ctx });
  await waitUntil(() => h.tools.calls.length === 1);

  const runningList = h.byId['job.list'].run({}, ctx);
  assert.equal(runningList.ok, true);
  assert.equal(runningList.count, 1);
  assert.equal(runningList.jobs[0].jobId, started.jobId);
  assert.equal(runningList.jobs[0].owner.sessionId, 's-own');
  assert.ok(runningList.note.includes('本会话'));

  const running = await h.byId['job.output'].run({ jobId: started.jobId, wait: false }, ctx);
  assert.equal(running.state, 'running');
  assert.equal(h.fakeJobs.result(started.jobId).state, 'running');
  assert.equal(h.service.cancels.length, 0);

  const waitPromise = h.byId['job.output'].run({ jobId: started.jobId, wait: true, timeoutMs: 1000 }, ctx);
  d.resolve({ ok: true, content: [{ type: 'text', text: 'own-native-output' }] });
  const done = await waitPromise;
  assert.equal(done.state, 'done');
  assert.equal(done.done, true);
  assert.equal(done.result.content[0].text, 'own-native-output');
  assert.equal(done.owner.sessionId, 's-own');
  assert.equal(h.fakeJobs.result(started.jobId).cancelled, false);

  // job_kill 取消本会话自己的新 job；byModel 抑制完成通知。
  const noticesBeforeKill = h.service.notices.length;
  const d2 = deferred();
  h.tools.handler = () => d2.promise;
  const killTarget = h.manager.submitToolJob({ toolId: 'preview.run', args: {}, ctx });
  await waitUntil(() => h.tools.calls.length === 2);
  const killed = h.byId['job.kill'].run({ jobId: killTarget.jobId, reason: 'model kill' }, ctx);
  assert.equal(killed.state, 'cancelled');
  assert.equal(killed.cancelled, true);
  assert.equal(killed.done, true);
  assert.equal(killed.owner.toolId, 'preview.run');
  await sleep(30);
  assert.equal(h.service.notices.length, noticesBeforeKill);
  h.manager._poll();
  assert.equal(h.service.notices.length, noticesBeforeKill);
  assert.equal(h.service.notices.some((n) => n.jobId === killTarget.jobId), false);

  d2.resolve({ ok: true, content: [{ type: 'text', text: 'late' }] });
  await sleep(10);
});

test('本会话 job_output 读取终态会撤销 pending notice（不取消 job）', async (t) => {
  const h = setupNative({ pollMs: 1000 });
  t.after(() => h.manager.dispose());
  const ctx = makeCtx('s-own-read', { agentId: 'agent_own' });

  const d = deferred();
  h.tools.handler = () => d.promise;
  const started = h.manager.submitToolJob({ toolId: 'test.run', args: {}, ctx });
  await waitUntil(() => h.tools.calls.length === 1);
  d.resolve({ ok: true, content: [{ type: 'text', text: 'done-read' }] });
  await waitUntil(() => h.fakeJobs.result(started.jobId).done);

  // 读取时 job 已是终态，wait:true 立即返回；此时轮询器（pollMs=1000）还没发通知。
  const snap = await h.byId['job.output'].run({ jobId: started.jobId, wait: true, timeoutMs: 1000 }, ctx);
  assert.equal(snap.state, 'done');
  assert.equal(snap.result.content[0].text, 'done-read');
  assert.equal(h.service.notices.length, 0);
  assert.equal(h.service.cancels.length, 1);
  assert.equal(h.service.cancels[0].sessionId, 's-own-read');
  assert.equal(h.service.cancels[0].jobId, started.jobId);
  assert.equal(h.fakeJobs.result(started.jobId).cancelled, false);
});

test('跨会话与父子会话隔离：job_list 不显示，job_output/job_kill 拒绝且不读结果/不取消 job/不影响通知', async (t) => {
  const h = setupNative({ pollMs: 5 });
  t.after(() => h.manager.dispose());

  const dExt = deferred();
  const ext = h.fakeJobs.submit({ kind: 'console.run', timeoutMs: 1000, run: () => dExt.promise });
  const dParent = deferred();
  const dChild = deferred();
  h.tools.handler = (toolId, args, ctx) => (ctx.sessionId === 's-parent' ? dParent.promise : dChild.promise);
  const parentCtx = makeCtx('s-parent', { agentId: 'root' });
  const childCtx = makeCtx('s-child', { agentId: 'agent_child', depth: 1, origin: 'subagent' });
  const parent = h.manager.submitToolJob({ toolId: 'sandbox.run', args: {}, ctx: parentCtx });
  const child = h.manager.submitToolJob({ toolId: 'sandbox.run', args: {}, ctx: childCtx });
  await waitUntil(() => h.tools.calls.length === 2);

  // 子代理与父会话各自只看到自己的 job；console job 也不可见。
  assert.deepEqual(h.byId['job.list'].run({}, childCtx).jobs.map((j) => j.jobId), [child.jobId]);
  assert.deepEqual(h.byId['job.list'].run({}, parentCtx).jobs.map((j) => j.jobId), [parent.jobId]);

  // 子代理读/杀父会话 job：拒绝且不读结果、不取消。
  await assert.rejects(
    () => h.byId['job.output'].run({ jobId: parent.jobId, wait: true, timeoutMs: 1000 }, childCtx),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  await assert.rejects(
    () => h.byId['job.output'].run({ jobId: parent.jobId, wait: false }, childCtx),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  assert.throws(
    () => h.byId['job.kill'].run({ jobId: parent.jobId, reason: 'child kill' }, childCtx),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  // 父会话同样不能读/杀子会话 job。
  await assert.rejects(
    () => h.byId['job.output'].run({ jobId: child.jobId, wait: false }, parentCtx),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  assert.throws(
    () => h.byId['job.kill'].run({ jobId: child.jobId, reason: 'parent kill' }, parentCtx),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  // 无 owner 的 console job：Agent 不可读、不可取消。
  await assert.rejects(
    () => h.byId['job.output'].run({ jobId: ext.jobId, wait: false }, parentCtx),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  assert.throws(
    () => h.byId['job.kill'].run({ jobId: ext.jobId }, parentCtx),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );

  assert.equal(h.fakeJobs.result(parent.jobId).state, 'running');
  assert.equal(h.fakeJobs.result(parent.jobId).cancelled, false);
  assert.equal(h.fakeJobs.result(parent.jobId).result, null);
  assert.equal(h.fakeJobs.result(child.jobId).state, 'running');
  assert.equal(h.fakeJobs.result(child.jobId).cancelled, false);
  assert.equal(h.fakeJobs.result(ext.jobId).state, 'running');
  assert.equal(h.fakeJobs.result(ext.jobId).cancelled, false);
  assert.equal(h.service.cancels.length, 0);
  assert.equal(h.service.notices.length, 0);

  // 被拒绝的读取/取消不影响 owner 的通知：父 job 完成后仍只通知父会话。
  dParent.resolve({ ok: true, content: [{ type: 'text', text: 'parent-output' }] });
  await waitUntil(() => h.service.notices.length === 1);
  assert.equal(h.service.notices[0].sessionId, 's-parent');
  assert.equal(h.service.notices[0].jobId, parent.jobId);
  assert.equal(h.service.notices[0].cancelled, false);
  assert.equal(h.service.cancels.length, 0);

  dChild.resolve({ ok: true, content: [{ type: 'text', text: 'child-output' }] });
  dExt.resolve('ext-late');
  await sleep(10);
});

test('无 owner 的 console/其他工具 job 对 Agent 不可见、不可读、不可取消；控制台 DT.Jobs 仍可见全部', async (t) => {
  const h = setupNative({ pollMs: 1000 });
  t.after(() => h.manager.dispose());

  const dExt = deferred();
  const ext = h.fakeJobs.submit({ kind: 'console.run', timeoutMs: 1000, run: () => dExt.promise });
  const ctx = makeCtx('s-agent');
  const dOwn = deferred();
  h.tools.handler = () => dOwn.promise;
  const own = h.manager.submitToolJob({ toolId: 'sandbox.run', args: {}, ctx });
  await waitUntil(() => h.tools.calls.length === 1);

  // 控制台/用户侧：DT.Jobs.list 仍看到全部（含 agent job）；manager 旧无参调用也不回归。
  assert.deepEqual(h.fakeJobs.list().map((j) => j.jobId), [ext.jobId, own.jobId]);
  assert.deepEqual(h.manager.listJobs().map((j) => j.jobId), [ext.jobId, own.jobId]);

  // Agent 工具层只看到本会话 job，console job 不可见。
  const listed = h.byId['job.list'].run({}, ctx);
  assert.deepEqual(listed.jobs.map((j) => j.jobId), [own.jobId]);

  await assert.rejects(
    () => h.byId['job.output'].run({ jobId: ext.jobId, wait: false }, ctx),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  assert.throws(
    () => h.byId['job.kill'].run({ jobId: ext.jobId }, ctx),
    (e) => e && e.code === 'ENOENT' && /不属于当前会话/.test(e.message)
  );
  assert.equal(h.fakeJobs.result(ext.jobId).state, 'running');
  assert.equal(h.fakeJobs.result(ext.jobId).cancelled, false);

  dOwn.resolve({ ok: true, content: [{ type: 'text', text: 'own' }] });
  dExt.resolve('ext');
  await waitUntil(() => h.fakeJobs.result(ext.jobId).done);
});

test('缺少 ctx/sessionId 时明确报 EINVAL，不退回“全部可见”', async (t) => {
  const h = setupNative({ pollMs: 1000 });
  t.after(() => h.manager.dispose());

  const ext = h.fakeJobs.submit({ kind: 'console.run', timeoutMs: 1000, run: () => Promise.resolve('ext') });
  await waitUntil(() => h.fakeJobs.result(ext.jobId).done);

  const isMissingSid = (e) => e && e.code === 'EINVAL' && /sessionId/.test(e.message);
  assert.throws(() => h.byId['job.list'].run({}, {}), isMissingSid);
  assert.throws(() => h.byId['job.list'].run({}, { sessionId: '' }), isMissingSid);
  assert.throws(() => h.byId['job.list'].run({}, null), isMissingSid);
  await assert.rejects(() => h.byId['job.output'].run({ jobId: ext.jobId }, {}), isMissingSid);
  await assert.rejects(() => h.byId['job.output'].run({ jobId: ext.jobId }, { sessionId: '' }), isMissingSid);
  assert.throws(() => h.byId['job.kill'].run({ jobId: ext.jobId }, null), isMissingSid);
  assert.throws(() => h.byId['job.kill'].run({ jobId: ext.jobId }, { sessionId: '' }), isMissingSid);

  // 没有因为缺 sessionId 而取消或读取任何 job。
  assert.equal(h.fakeJobs.result(ext.jobId).state, 'done');
  assert.equal(h.fakeJobs.result(ext.jobId).cancelled, false);
});
