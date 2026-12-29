import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const FILES = ['util.js', 'session-store.js', 'tools/native/team.js'];

async function setup(options = {}) {
  const { AG } = loadAgent(FILES);
  const store = AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const root = await store.createSession({ title: 'root' });
  const child = await store.createSession({
    title: 'child', parentSessionId: root.id,
    meta: { subagent: { agentId: 'sub1', jobId: 'job_1', state: 'running' } }
  });
  const child2 = await store.createSession({
    title: 'child2', parentSessionId: root.id,
    meta: { subagent: { agentId: 'sub2', jobId: 'job_2', state: 'running' } }
  });
  const defs = AG.createTeamTools({
    store,
    maxTasks: options.maxTasks
  });
  const byId = {};
  for (const d of defs) byId[d.id] = d;
  if (options.modeOn !== false) {
    await store.appendEvent(root.id, { type: 'team.mode', data: { enabled: true } });
  }
  return {
    AG, store, root, child, child2, byId,
    rootCtx: { sessionId: root.id, agentId: 'root' },
    childCtx: { sessionId: child.id, agentId: 'sub1' },
    child2Ctx: { sessionId: child2.id, agentId: 'sub2' }
  };
}

async function run(env, id, args, ctx) {
  return env.byId[id].run(args, ctx);
}

async function rejectsWith(promise, code, reason) {
  await assert.rejects(promise, (e) => {
    if (code && e.code !== code) return false;
    if (reason && e.reason !== reason) return false;
    return true;
  });
}

test('Team shared board: create/list/get/claim/complete + dependencies ready', async () => {
  const env = await setup();

  let r = await run(env, 'team.task.create', {
    subject: '实现 A', description: '完成 A 并验证'
  }, env.rootCtx);
  assert.equal(r.ok, true);
  const t1 = r.task;
  assert.equal(t1.status, 'pending');
  assert.equal(t1.revision, 1);
  assert.equal(t1.ready, true);

  r = await run(env, 'team.task.create', {
    subject: '实现 B', description: '依赖 A', blocked_by: [t1.taskId]
  }, env.rootCtx);
  const t2 = r.task;
  assert.equal(t2.ready, false);

  r = await run(env, 'team.task.list', {}, env.childCtx);
  assert.equal(r.ok, true);
  assert.equal(r.tasks.length, 2);
  assert.equal(r.tasks.find((t) => t.taskId === t2.taskId).ready, false);

  r = await run(env, 'team.task.update', {
    task_id: t1.taskId, expected_revision: 1, action: 'claim'
  }, env.childCtx);
  assert.equal(r.ok, true);
  assert.equal(r.task.status, 'in_progress');
  assert.equal(r.task.ownerName, 'sub1');
  assert.equal(r.task.revision, 2);

  r = await run(env, 'team.task.update', {
    task_id: t1.taskId, expected_revision: 2, action: 'complete'
  }, env.childCtx);
  assert.equal(r.ok, true);
  assert.equal(r.task.status, 'completed');
  assert.equal(r.task.revision, 3);

  r = await run(env, 'team.task.get', { task_id: t2.taskId }, env.rootCtx);
  assert.equal(r.ok, true);
  assert.equal(r.task.ready, true);

  r = await run(env, 'team.task.update', {
    task_id: t2.taskId, expected_revision: 1, action: 'claim'
  }, env.rootCtx);
  assert.equal(r.ok, true);
  assert.equal(r.task.ownerName, 'root');

  const proj = await env.store.getProjection(env.root.id);
  assert.equal(proj.teamTasks.length, 2);
  assert.equal(proj.teamMode, true);
});

test('Team mode: 默认关闭，运行期全部拒绝；根与队友继承；开关事件持久化', async () => {
  const env = await setup({ modeOn: false });

  for (const [id, args] of [
    ['team.task.create', { subject: 'T', description: 'D' }],
    ['team.task.list', {}],
    ['team.task.get', { task_id: 'tt_x' }],
    ['team.task.update', { task_id: 'tt_x', expected_revision: 1, action: 'claim' }]
  ]) {
    await rejectsWith(run(env, id, args, env.rootCtx), 'EINVAL', 'team_mode_disabled');
    await rejectsWith(run(env, id, args, env.childCtx), 'EINVAL', 'team_mode_disabled');
  }
  assert.equal((await env.store.getProjection(env.root.id)).teamMode, false);

  await env.store.appendEvent(env.root.id, { type: 'team.mode', data: { enabled: true } });
  let r = await run(env, 'team.task.create', { subject: 'T', description: 'D' }, env.childCtx);
  assert.equal(r.ok, true);
  assert.equal(r.task.createdByAgentId, 'sub1');
  assert.equal((await env.store.getProjection(env.root.id)).teamMode, true);

  await env.store.appendEvent(env.root.id, { type: 'team.mode', data: { enabled: false } });
  await rejectsWith(run(env, 'team.task.list', {}, env.rootCtx), 'EINVAL', 'team_mode_disabled');

  // 非布尔 payload 不改变当前模式。
  await env.store.appendEvent(env.root.id, { type: 'team.mode', data: { enabled: true } });
  await env.store.appendEvent(env.root.id, { type: 'team.mode', data: { enabled: 'yes' } });
  assert.equal((await env.store.getProjection(env.root.id)).teamMode, true);
});

test('Team shared board: stale revision, owner/root checks, reassign/delete', async () => {
  const env = await setup();
  const rctx = env.rootCtx;
  const cctx = env.childCtx;
  const c2ctx = env.child2Ctx;
  let r = await run(env, 'team.task.create', { subject: 'T', description: 'D' }, rctx);
  const t = r.task;

  await rejectsWith(run(env, 'team.task.update', {
    task_id: t.taskId, expected_revision: 99, action: 'claim'
  }, rctx), 'STALE_VERSION');

  await rejectsWith(run(env, 'team.task.update', {
    task_id: t.taskId, expected_revision: 1, action: 'reassign', owner: 'sub1'
  }, cctx), 'EINVAL', 'root_only');

  r = await run(env, 'team.task.update', {
    task_id: t.taskId, expected_revision: 1, action: 'reassign', owner: 'sub1'
  }, rctx);
  assert.equal(r.ok, true);
  assert.equal(r.task.ownerName, 'sub1');
  assert.equal(r.task.ownerId, env.child.id);
  assert.equal(r.task.status, 'in_progress');
  assert.equal(r.task.revision, 2);

  // 非 owner/非 root 不能改任务。
  await rejectsWith(run(env, 'team.task.update', {
    task_id: t.taskId, expected_revision: 2, action: 'edit', subject: '改'
  }, c2ctx), 'EINVAL', 'team_unauthorized');

  await rejectsWith(run(env, 'team.task.update', {
    task_id: t.taskId, expected_revision: 2, action: 'delete'
  }, cctx), 'EINVAL', 'root_only');

  r = await run(env, 'team.task.update', {
    task_id: t.taskId, expected_revision: 2, action: 'complete'
  }, cctx);
  assert.equal(r.task.status, 'completed');
  assert.equal(r.task.revision, 3);

  r = await run(env, 'team.task.update', {
    task_id: t.taskId, expected_revision: 3, action: 'reopen'
  }, cctx);
  assert.equal(r.task.status, 'pending');
  assert.equal(r.task.ownerId, null);
  assert.equal(r.task.ownerName, null);
  assert.equal(r.task.revision, 4);

  r = await run(env, 'team.task.update', {
    task_id: t.taskId, expected_revision: 4, action: 'delete'
  }, rctx);
  assert.equal(r.ok, true);
  assert.equal(r.deleted, true);
  const proj = await env.store.getProjection(env.root.id);
  assert.equal(proj.teamTasks.length, 0);
});

test('Team shared board: per-root 串行化，并发 claim 只有一个成功', async () => {
  const env = await setup();
  const created = await run(env, 'team.task.create', { subject: '并发', description: 'D' }, env.rootCtx);
  const taskId = created.task.taskId;

  const results = await Promise.allSettled([
    run(env, 'team.task.update', { task_id: taskId, expected_revision: 1, action: 'claim' }, env.rootCtx),
    run(env, 'team.task.update', { task_id: taskId, expected_revision: 1, action: 'claim' }, env.childCtx)
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  const failed = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason.code, 'STALE_VERSION');

  const winnerName = ok[0].value.task.ownerName;
  assert.ok(winnerName === 'root' || winnerName === 'sub1');
  const got = await run(env, 'team.task.get', { task_id: taskId }, env.rootCtx);
  assert.equal(got.task.ownerName, winnerName);
  assert.equal(got.task.revision, 2);
  const events = await env.store.listEvents(env.root.id);
  assert.equal(events.filter((e) => e.type === 'team.task.updated').length, 2);
});

test('Team shared board: 状态机收紧 + 依赖环/删除守卫', async () => {
  const env = await setup();
  const rctx = env.rootCtx;
  const cctx = env.childCtx;

  const a = (await run(env, 'team.task.create', { subject: 'A', description: 'a' }, rctx)).task;
  const b = (await run(env, 'team.task.create', { subject: 'B', description: 'b', blocked_by: [a.taskId] }, rctx)).task;

  // 未认领的 pending 任务不能直接 complete / release / reopen。
  await rejectsWith(run(env, 'team.task.update', {
    task_id: b.taskId, expected_revision: 1, action: 'complete'
  }, rctx), 'EINVAL', 'invalid_transition');
  await rejectsWith(run(env, 'team.task.update', {
    task_id: b.taskId, expected_revision: 1, action: 'release'
  }, rctx), 'EINVAL', 'invalid_transition');
  await rejectsWith(run(env, 'team.task.update', {
    task_id: b.taskId, expected_revision: 1, action: 'reopen'
  }, rctx), 'EINVAL', 'invalid_transition');

  // blocked 的 pending 不能 claim / reassign。
  await rejectsWith(run(env, 'team.task.update', {
    task_id: b.taskId, expected_revision: 1, action: 'claim'
  }, cctx), 'EINVAL', 'task_blocked');
  await rejectsWith(run(env, 'team.task.update', {
    task_id: b.taskId, expected_revision: 1, action: 'reassign', owner: 'sub1'
  }, rctx), 'EINVAL', 'task_blocked');

  // 空 edit / set_dependencies 缺字段拒绝。
  await rejectsWith(run(env, 'team.task.update', {
    task_id: a.taskId, expected_revision: 1, action: 'edit'
  }, rctx), 'EINVAL', 'empty_edit');
  await rejectsWith(run(env, 'team.task.update', {
    task_id: a.taskId, expected_revision: 1, action: 'set_dependencies'
  }, rctx), 'EINVAL', 'missing_blocked_by');

  // A 先 claim 再 complete；B 的 ready 由派生得到。
  let r = await run(env, 'team.task.update', { task_id: a.taskId, expected_revision: 1, action: 'claim' }, rctx);
  assert.equal(r.task.status, 'in_progress');
  r = await run(env, 'team.task.update', { task_id: a.taskId, expected_revision: 2, action: 'complete' }, rctx);
  assert.equal(r.task.status, 'completed');
  assert.equal((await run(env, 'team.task.get', { task_id: b.taskId }, rctx)).task.ready, true);

  // 已认领任务再次 claim（即使是 owner）拒绝。
  r = await run(env, 'team.task.update', { task_id: b.taskId, expected_revision: 1, action: 'claim' }, cctx);
  assert.equal(r.task.status, 'in_progress');
  await rejectsWith(run(env, 'team.task.update', {
    task_id: b.taskId, expected_revision: 2, action: 'claim'
  }, cctx), 'EINVAL', 'task_already_claimed');

  // 依赖环：D -> C -> D 拒绝；自依赖拒绝。
  const c = (await run(env, 'team.task.create', { subject: 'C', description: 'c' }, rctx)).task;
  const d = (await run(env, 'team.task.create', { subject: 'D', description: 'd' }, rctx)).task;
  await rejectsWith(run(env, 'team.task.update', {
    task_id: c.taskId, expected_revision: 1, action: 'set_dependencies', blocked_by: [c.taskId]
  }, rctx), 'EINVAL', 'dependency_cycle');
  r = await run(env, 'team.task.update', {
    task_id: c.taskId, expected_revision: 1, action: 'set_dependencies', blocked_by: [d.taskId]
  }, rctx);
  assert.equal(r.task.ready, false);
  await rejectsWith(run(env, 'team.task.update', {
    task_id: d.taskId, expected_revision: 1, action: 'set_dependencies', blocked_by: [c.taskId]
  }, rctx), 'EINVAL', 'dependency_cycle');
  await rejectsWith(run(env, 'team.task.create', {
    subject: 'dup', description: 'dup', blocked_by: [a.taskId, a.taskId]
  }, rctx), 'EINVAL');

  // 删除守卫：A 仍被（已完成但未删除的）B 引用，拒绝；B 删除后 A 可删。
  await rejectsWith(run(env, 'team.task.update', {
    task_id: a.taskId, expected_revision: 3, action: 'delete'
  }, rctx), 'EINVAL', 'has_dependents');
  r = await run(env, 'team.task.update', { task_id: b.taskId, expected_revision: 2, action: 'complete' }, cctx);
  assert.equal(r.task.status, 'completed');
  r = await run(env, 'team.task.update', { task_id: b.taskId, expected_revision: 3, action: 'delete' }, rctx);
  assert.equal(r.deleted, true);
  r = await run(env, 'team.task.update', { task_id: a.taskId, expected_revision: 3, action: 'delete' }, rctx);
  assert.equal(r.deleted, true);

  // completed 才能 reopen；reopen 后 pending 不能直接 complete。
  const e = (await run(env, 'team.task.create', { subject: 'E', description: 'e' }, rctx)).task;
  r = await run(env, 'team.task.update', { task_id: e.taskId, expected_revision: 1, action: 'claim' }, rctx);
  r = await run(env, 'team.task.update', { task_id: e.taskId, expected_revision: 2, action: 'complete' }, rctx);
  r = await run(env, 'team.task.update', { task_id: e.taskId, expected_revision: 3, action: 'reopen' }, rctx);
  assert.equal(r.task.status, 'pending');
  await rejectsWith(run(env, 'team.task.update', {
    task_id: e.taskId, expected_revision: 4, action: 'complete'
  }, rctx), 'EINVAL', 'invalid_transition');
});

test('Team shared board: owner 身份从会话推导、重派目标与终端/归档校验', async () => {
  const env = await setup();
  const rctx = env.rootCtx;
  // ctx.agentId 故意传错：ownerName/createdByAgentId 仍以会话 meta 为准。
  const wrongCtx = { sessionId: env.child.id, agentId: 'root' };
  let r = await run(env, 'team.task.create', { subject: 'T', description: 'D' }, wrongCtx);
  const t = r.task;
  assert.equal(t.createdByAgentId, 'sub1');
  assert.equal(t.createdBySessionId, env.child.id);

  r = await run(env, 'team.task.update', {
    task_id: t.taskId, expected_revision: 1, action: 'claim'
  }, wrongCtx);
  assert.equal(r.task.ownerName, 'sub1');
  assert.equal(r.task.ownerId, env.child.id);

  // 取消 owner 回到 pending。
  r = await run(env, 'team.task.update', {
    task_id: t.taskId, expected_revision: 2, action: 'reassign'
  }, rctx);
  assert.equal(r.task.status, 'pending');
  assert.equal(r.task.ownerId, null);

  // 重派给根代理。
  r = await run(env, 'team.task.update', {
    task_id: t.taskId, expected_revision: 3, action: 'reassign', owner: 'root'
  }, rctx);
  assert.equal(r.task.ownerId, env.root.id);
  assert.equal(r.task.ownerName, 'root');
  assert.equal(r.task.status, 'in_progress');

  // completed 任务不能 reassign。
  r = await run(env, 'team.task.update', { task_id: t.taskId, expected_revision: 4, action: 'complete' }, rctx);
  await rejectsWith(run(env, 'team.task.update', {
    task_id: t.taskId, expected_revision: 5, action: 'reassign', owner: 'root'
  }, rctx), 'EINVAL', 'invalid_transition');

  // 已终结 / 已归档的队友不能重派。
  const doneChild = await env.store.createSession({
    title: 'done', parentSessionId: env.root.id,
    meta: { subagent: { agentId: 'sub_done', jobId: 'job_done', state: 'done' } }
  });
  const archivedChild = await env.store.createSession({
    title: 'archived', parentSessionId: env.root.id, archived: true,
    meta: { subagent: { agentId: 'sub_arch', jobId: 'job_arch', state: 'running' } }
  });
  const t2 = (await run(env, 'team.task.create', { subject: 'T2', description: 'D2' }, rctx)).task;
  await rejectsWith(run(env, 'team.task.update', {
    task_id: t2.taskId, expected_revision: 1, action: 'reassign', owner: 'sub_done'
  }, rctx), 'EINVAL', 'owner_terminal');
  await rejectsWith(run(env, 'team.task.update', {
    task_id: t2.taskId, expected_revision: 1, action: 'reassign', owner: 'sub_arch'
  }, rctx), 'EINVAL');
  await rejectsWith(run(env, 'team.task.update', {
    task_id: t2.taskId, expected_revision: 1, action: 'reassign', owner: 'no_such_agent'
  }, rctx), 'ENOENT');
  assert.ok(doneChild && archivedChild);

  // 运行中的队友可以重派。
  r = await run(env, 'team.task.update', {
    task_id: t2.taskId, expected_revision: 1, action: 'reassign', owner: 'sub1'
  }, rctx);
  assert.equal(r.task.ownerName, 'sub1');
  assert.equal(r.task.status, 'in_progress');
});

test('Team shared board: maxTasks 上限、ready 不落事件、list 类型校验与过滤', async () => {
  const env = await setup({ maxTasks: 2 });
  const rctx = env.rootCtx;

  const a = (await run(env, 'team.task.create', { subject: 'A', description: 'a' }, rctx)).task;
  const b = (await run(env, 'team.task.create', { subject: 'B', description: 'b', blocked_by: [a.taskId] }, rctx)).task;
  await rejectsWith(run(env, 'team.task.create', { subject: 'C', description: 'c' }, rctx), 'ELIMIT', 'team_task_limit');

  // ready 是派生字段，不写入事件。
  const events = await env.store.listEvents(env.root.id);
  for (const ev of events.filter((e) => e.type === 'team.task.updated')) {
    assert.equal(Object.prototype.hasOwnProperty.call(ev.data.task, 'ready'), false);
  }
  assert.equal(b.ready, false);
  assert.equal(a.ready, true);

  // list 过滤与类型校验。
  let r = await run(env, 'team.task.list', { unowned: true }, rctx);
  assert.equal(r.tasks.length, 2);
  r = await run(env, 'team.task.list', { ready: true }, rctx);
  assert.equal(r.tasks.length, 1);
  assert.equal(r.tasks[0].taskId, a.taskId);
  r = await run(env, 'team.task.list', { limit: 1 }, rctx);
  assert.equal(r.tasks.length, 1);
  assert.equal(r.nextCursor, 1);
  await rejectsWith(run(env, 'team.task.list', { status: 'bogus' }, rctx), 'EINVAL');
  await rejectsWith(run(env, 'team.task.list', { unowned: 'yes' }, rctx), 'EINVAL');
  await rejectsWith(run(env, 'team.task.list', { owner: 'root', unowned: true }, rctx), 'EINVAL');
  await rejectsWith(run(env, 'team.task.list', { owner: '' }, rctx), 'EINVAL');
  await rejectsWith(run(env, 'team.task.list', { limit: 0 }, rctx), 'EINVAL');
  await rejectsWith(run(env, 'team.task.list', { cursor: -1 }, rctx), 'EINVAL');

  // 删掉一个有依赖的：拒绝；删 B 后 A 可删，再建新任务恢复名额。
  await rejectsWith(run(env, 'team.task.update', { task_id: a.taskId, expected_revision: 1, action: 'delete' }, rctx), 'EINVAL', 'has_dependents');
  r = await run(env, 'team.task.update', { task_id: b.taskId, expected_revision: 1, action: 'delete' }, rctx);
  assert.equal(r.deleted, true);
  r = await run(env, 'team.task.update', { task_id: a.taskId, expected_revision: 1, action: 'delete' }, rctx);
  assert.equal(r.deleted, true);
  r = await run(env, 'team.task.create', { subject: 'C', description: 'c' }, rctx);
  assert.equal(r.ok, true);
  assert.equal((await env.store.getProjection(env.root.id)).teamTasks.length, 1);
});
