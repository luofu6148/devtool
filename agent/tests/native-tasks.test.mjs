import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const J = (v) => JSON.parse(JSON.stringify(v));

async function setup() {
  const { AG } = loadAgent(['util.js', 'session-store.js', 'tools/native/tasks.js']);
  const store = AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const session = await store.createSession({ title: '任务测试' });
  const defs = AG.createTaskTools({ store });
  const byId = Object.fromEntries(defs.map((d) => [d.id, d]));
  const root = { sessionId: session.id, origin: 'agent', depth: 0 };
  return { AG, store, session, byId, root };
}

function expectCode(fn, code) {
  return assert.rejects(fn, (e) => e && e.code === code);
}

test('todo_write: 整表替换、计数、事件投影；子代理也可改自己的 todo', async () => {
  const { store, session, byId, root } = await setup();
  const r = await byId.todo_write.run({ todos: [
    { content: '读文件', status: 'completed' },
    { content: '改代码', status: 'in_progress' },
    { content: '测试', status: 'pending' }
  ] }, { ...root, origin: 'subagent', depth: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.count, 3);
  assert.equal(r.completed, 1);
  assert.equal(r.inProgress, 1);
  const proj = await store.getProjection(session.id);
  assert.equal(proj.todos.length, 3);
  assert.equal(proj.todos[1].status, 'in_progress');
  assert.ok(proj.todos[0].id.startsWith('todo_'));
  const r2 = await byId.todo_write.run({ todos: [{ content: '只剩一项', status: 'pending' }] }, root);
  assert.equal(r2.count, 1);
  assert.equal((await store.getProjection(session.id)).todos.length, 1);
  await expectCode(() => byId.todo_write.run({ todos: [{ content: 'x', status: 'bad' }] }, root), 'EINVAL');
  await expectCode(() => byId.todo_write.run({ todos: 'x' }, root), 'EINVAL');
});

test('goal: create/get/update 生命周期、revision、状态迁移', async () => {
  const { store, session, byId, root } = await setup();
  let r = await byId.get_goal.run({}, root);
  assert.equal(r.goal, null);
  r = await byId.create_goal.run({ objective: '完成 M1', max_goal_rounds: 5 }, root);
  assert.equal(r.goal.status, 'active');
  assert.equal(r.goal.revision, 1);
  assert.equal(r.goal.max_goal_rounds, 5);
  const gid = r.goal.goal_id;
  await expectCode(() => byId.create_goal.run({ objective: '重复' }, root), 'EEXIST');

  r = await byId.update_goal.run({ goal_id: gid, revision: 1, action: 'edit', objective: '完成 M1 垂直切片' }, root);
  assert.equal(r.goal.objective, '完成 M1 垂直切片');
  assert.equal(r.goal.revision, 2);

  await expectCode(() => byId.update_goal.run({ goal_id: gid, revision: 1, action: 'pause' }, root), 'STALE_VERSION');
  r = await byId.update_goal.run({ goal_id: gid, revision: 2, action: 'pause' }, root);
  assert.equal(r.goal.status, 'paused');
  assert.equal(r.goal.revision, 3);
  r = await byId.update_goal.run({ goal_id: gid, revision: 3, action: 'resume' }, root);
  assert.equal(r.goal.status, 'active');
  r = await byId.update_goal.run({ goal_id: gid, revision: 4, action: 'blocked', blocked_reason: '等用户 API Key' }, root);
  assert.equal(r.goal.status, 'blocked');
  assert.equal(r.goal.blocked_reason, '等用户 API Key');
  r = await byId.update_goal.run({ goal_id: gid, revision: 5, action: 'complete' }, root);
  assert.equal(r.goal.status, 'complete');
  assert.equal(r.goal.revision, 6);
  const proj = await store.getProjection(session.id);
  assert.equal(proj.goal.status, 'complete');
  assert.equal(proj.goal.goal_id, gid);
  // 完成后允许新目标
  r = await byId.create_goal.run({ objective: '新目标' }, root);
  assert.notEqual(r.goal.goal_id, gid);
});

test('goal: 子代理禁止 create/update；字段校验与错误', async () => {
  const { session, byId, root } = await setup();
  const sub = { sessionId: session.id, origin: 'subagent', depth: 1 };
  await expectCode(() => byId.create_goal.run({ objective: '子代理目标' }, sub), 'EINVAL');
  await expectCode(() => byId.create_goal.run({ objective: '' }, root), 'EINVAL');
  await expectCode(() => byId.create_goal.run({ objective: 'x', max_goal_rounds: 0 }, root), 'EINVAL');
  await expectCode(() => byId.update_goal.run({ goal_id: 'g', revision: 1, action: 'bad' }, root), 'EINVAL');
  await expectCode(() => byId.update_goal.run({ goal_id: 'g', revision: 1, action: 'edit' }, root), 'ENOENT');
  const g = await byId.create_goal.run({ objective: '校验用' }, root);
  await expectCode(() => byId.update_goal.run({ goal_id: g.goal.goal_id, revision: 1, action: 'edit' }, root), 'EINVAL');
  await expectCode(() => byId.update_goal.run({ goal_id: g.goal.goal_id, revision: 1, action: 'blocked' }, root), 'EINVAL');
});

test('get_goal: 缺少 sessionId 时拒绝', async () => {
  const { byId } = await setup();
  await expectCode(() => byId.get_goal.run({}, {}), 'EINVAL');
});
