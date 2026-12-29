import test from 'node:test';
// 模块在 vm 上下文里运行，返回的数组/对象来自另一个 realm；
// 因此 deepEqual 使用 node:assert 的非 strict 版本（忽略原型差异），
// 其余值断言仍是精确比较。
import assert from 'node:assert';
import { loadAgent } from './_load-agent.mjs';

const { AG } = loadAgent(['util.js', 'session-store.js']);

function makeStore() {
  return AG.createSessionStore({ backend: 'memory' });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isIso(v) {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v));
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err && err.code, code);
    assert.equal(err.isAgentError, true);
    return true;
  });
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.keys(value).forEach((k) => deepFreeze(value[k]));
  }
  return value;
}

test('createSession 默认值、显式 id、父会话推导与重复 id', async () => {
  const store = makeStore();

  const a = await store.createSession();
  assert.match(a.id, /^sess_/);
  assert.equal(a.title, '新会话');
  assert.equal(a.status, 'idle');
  assert.equal(a.pinned, false);
  assert.equal(a.archived, false);
  assert.equal(a.parentSessionId, null);
  assert.equal(a.depth, 0);
  assert.equal(a.rootSessionId, a.id);
  assert.equal(a.lastSeq, 0);
  assert.ok(isIso(a.createdAt));
  assert.equal(a.createdAt, a.updatedAt);

  const b = await store.createSession({
    id: 'fixed-id',
    title: '固定会话',
    pinned: true,
    archived: true,
    status: 'waiting-approval',
    provider: 'p',
    model: 'm',
    workspaceId: 'w',
    runId: 'r',
    meta: { k: 1 }
  });
  assert.equal(b.id, 'fixed-id');
  assert.equal(b.title, '固定会话');
  assert.equal(b.pinned, true);
  assert.equal(b.archived, true);
  assert.equal(b.status, 'waiting-approval');
  assert.equal(b.provider, 'p');
  assert.equal(b.model, 'm');
  assert.equal(b.workspaceId, 'w');
  assert.equal(b.runId, 'r');
  assert.deepEqual(b.meta, { k: 1 });
  assert.equal(b.depth, 0);
  assert.equal(b.rootSessionId, 'fixed-id');

  await rejectsWith(store.createSession({ id: 'fixed-id' }), 'EEXIST');

  const child = await store.createSession({ parentSessionId: a.id });
  assert.equal(child.depth, 1);
  assert.equal(child.rootSessionId, a.id);
  assert.equal(child.parentSessionId, a.id);
  assert.equal(child.status, 'idle');
  assert.equal(child.title, '新会话');

  const grand = await store.createSession({ parentSessionId: child.id });
  assert.equal(grand.depth, 2);
  assert.equal(grand.rootSessionId, a.id);

  const explicit = await store.createSession({
    parentSessionId: a.id,
    depth: 7,
    rootSessionId: 'root-x',
    title: '显式'
  });
  assert.equal(explicit.depth, 7);
  assert.equal(explicit.rootSessionId, 'root-x');

  // 父会话不存在时仍创建子会话记录，但无法推导 root/depth。
  const orphan = await store.createSession({ parentSessionId: 'no-such-parent' });
  assert.equal(orphan.parentSessionId, 'no-such-parent');
  assert.equal(orphan.depth, 0);
  assert.equal(orphan.rootSessionId, orphan.id);

  // 输入对象后续被修改，不影响存储。
  const meta = { nested: { v: 1 } };
  const m = await store.createSession({ meta });
  meta.nested.v = 99;
  assert.equal((await store.getSession(m.id)).meta.nested.v, 1);

  const kids = await store.listChildren(a.id);
  assert.deepEqual(kids.map((k) => k.id).sort(), [child.id, explicit.id].sort());
  assert.deepEqual(await store.listChildren('missing'), []);

  assert.throws(() => AG.createSessionStore({ backend: 'sqlite' }), (err) => err.code === 'EINVAL');
});

test('listSessions 默认过滤归档/子代理并按置顶、updatedAt 排序', async () => {
  const store = makeStore();

  const a = await store.createSession({ title: 'A' });
  await sleep(5);
  const b = await store.createSession({ title: 'B' });
  await sleep(5);
  const c = await store.createSession({ title: 'C' });
  await sleep(5);
  await store.updateSession(a.id, { title: 'A2' });
  await sleep(5);
  await store.updateSession(b.id, { pinned: true });
  await sleep(5);
  const child = await store.createSession({ parentSessionId: a.id, title: 'CH' });
  await sleep(5);
  const arch = await store.createSession({ title: 'ARCH' });
  await sleep(5);
  await store.updateSession(arch.id, { archived: true });

  // 默认：排除 archived 与子会话；pinned 优先，再 updatedAt 倒序。
  assert.deepEqual((await store.listSessions()).map((s) => s.id), [b.id, a.id, c.id]);

  // includeArchived：arch 最新（t7），排在 pin 的 b 之后、a 之前。
  assert.deepEqual(
    (await store.listSessions({ includeArchived: true })).map((s) => s.id),
    [b.id, arch.id, a.id, c.id]
  );

  // includeSubagents：child（t5）在 a 之前；arch 仍被排除。
  assert.deepEqual(
    (await store.listSessions({ includeSubagents: true })).map((s) => s.id),
    [b.id, child.id, a.id, c.id]
  );

  assert.deepEqual(
    (await store.listSessions({ includeArchived: true, includeSubagents: true })).map((s) => s.id),
    [b.id, arch.id, child.id, a.id, c.id]
  );

  // listChildren 直接子会话，包含归档状态无关的子会话（此处 child 未归档）。
  assert.deepEqual((await store.listChildren(a.id)).map((s) => s.id), [child.id]);

  // 返回克隆：修改列表项不影响存储。
  const list = await store.listSessions();
  list[0].title = 'HACK';
  list[0].pinned = false;
  const storedB = await store.getSession(b.id);
  assert.equal(storedB.title, 'B');
  assert.equal(storedB.pinned, true);
});

test('updateSession 白名单、字段校验与 lastSeq 保护', async () => {
  const store = makeStore();
  const s = await store.createSession({ title: 'orig', provider: 'p-old' });
  const before = await store.getSession(s.id);
  await sleep(3);

  const updated = await store.updateSession(s.id, {
    title: '新标题',
    pinned: true,
    archived: true,
    status: 'waiting-approval',
    provider: 'p',
    model: 'm',
    workspaceId: 'w',
    runId: 'r',
    meta: { a: { b: 1 } },
    // 以下全部应被忽略/不生效
    id: 'evil',
    createdAt: '2000-01-01T00:00:00.000Z',
    updatedAt: '2000-01-01T00:00:00.000Z',
    rootSessionId: 'evil-root',
    parentSessionId: 'evil-parent',
    depth: 99,
    lastSeq: 999,
    seq: 999,
    unknown: 'x'
  });

  assert.equal(updated.id, s.id);
  assert.equal(updated.title, '新标题');
  assert.equal(updated.pinned, true);
  assert.equal(updated.archived, true);
  assert.equal(updated.status, 'waiting-approval');
  assert.equal(updated.provider, 'p');
  assert.equal(updated.model, 'm');
  assert.equal(updated.workspaceId, 'w');
  assert.equal(updated.runId, 'r');
  assert.deepEqual(updated.meta, { a: { b: 1 } });
  assert.equal(updated.createdAt, before.createdAt);
  assert.notEqual(updated.updatedAt, before.updatedAt);
  assert.equal(updated.rootSessionId, s.rootSessionId);
  assert.equal(updated.parentSessionId, null);
  assert.equal(updated.depth, 0);
  assert.equal(updated.lastSeq, 0);
  assert.equal('unknown' in updated, false);

  updated.meta.a.b = 2;
  assert.equal((await store.getSession(s.id)).meta.a.b, 1);

  const cleared = await store.updateSession(s.id, { provider: null, meta: null });
  assert.equal('provider' in cleared, false);
  assert.equal('meta' in cleared, false);
  assert.equal(cleared.title, '新标题');

  // 只传内部字段：全部忽略，但仍是合法 touch。
  const ignored = await store.updateSession(s.id, { id: 'evil', lastSeq: 100, seq: 1 });
  assert.equal(ignored.id, s.id);
  assert.equal(ignored.title, '新标题');
  assert.equal(ignored.lastSeq, 0);

  await rejectsWith(store.updateSession(s.id, { title: 123 }), 'EINVAL');
  await rejectsWith(store.updateSession(s.id, { pinned: 'yes' }), 'EINVAL');
  await rejectsWith(store.updateSession(s.id, { archived: 1 }), 'EINVAL');
  await rejectsWith(store.updateSession(s.id, { status: '' }), 'EINVAL');
  await rejectsWith(store.updateSession(s.id, { meta: 'x' }), 'EINVAL');
  await rejectsWith(store.updateSession(s.id, null), 'EINVAL');
  await rejectsWith(store.updateSession('missing', { title: 'x' }), 'ENOENT');

  // 校验失败不改变原记录。
  const still = await store.getSession(s.id);
  assert.equal(still.title, '新标题');
  assert.equal(still.lastSeq, 0);
});

test('appendEvent seq 递增、未知类型、afterSeq、失败不改变 lastSeq、返回克隆', async () => {
  const store = makeStore();
  const s = await store.createSession({});

  const e1 = await store.appendEvent(s.id, { type: 'user.message', data: { content: 'hello' } });
  assert.equal(e1.seq, 1);
  assert.equal(e1.sessionId, s.id);
  assert.ok(isIso(e1.at));
  assert.deepEqual(e1.data, { content: 'hello' });

  const e2 = await store.appendEvent(s.id, {
    type: 'assistant.message',
    runId: 'r1',
    data: {
      content: 'hi',
      reasoning: 'think',
      toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }],
      finishReason: 'tool_calls',
      usage: { prompt_tokens: 3 }
    }
  });
  assert.equal(e2.seq, 2);
  assert.equal(e2.runId, 'r1');

  const e3 = await store.appendEvent(s.id, { type: 'future.event', data: { x: 1 } });
  assert.equal(e3.seq, 3);

  // seq/sessionId/at 由存储决定，不能被调用方覆盖；顶层字段优先于 data。
  const e4 = await store.appendEvent(s.id, {
    type: 'user.message',
    content: 'top',
    data: { content: 'data' },
    seq: 999,
    sessionId: 'evil',
    at: '2000-01-01T00:00:00.000Z'
  });
  assert.equal(e4.seq, 4);
  assert.equal(e4.sessionId, s.id);
  assert.ok(isIso(e4.at));
  assert.notEqual(e4.at, '2000-01-01T00:00:00.000Z');

  const events = await store.listEvents(s.id);
  assert.deepEqual(events.map((e) => e.seq), [1, 2, 3, 4]);
  assert.deepEqual(events.map((e) => e.type), [
    'user.message', 'assistant.message', 'future.event', 'user.message'
  ]);
  assert.deepEqual((await store.getProjection(s.id)).messages[2].content, 'top');
  assert.deepEqual((await store.listEvents(s.id, { afterSeq: 2 })).map((e) => e.seq), [3, 4]);
  assert.deepEqual(await store.listEvents(s.id, { afterSeq: 99 }), []);
  assert.deepEqual(await store.listEvents('missing'), []);

  let sess = await store.getSession(s.id);
  assert.equal(sess.lastSeq, 4);
  assert.ok(Date.parse(sess.updatedAt) >= Date.parse(s.updatedAt));

  // 失败不触碰 lastSeq / 事件日志。
  await rejectsWith(store.appendEvent(s.id, null), 'EINVAL');
  await rejectsWith(store.appendEvent(s.id, { type: '   ' }), 'EINVAL');
  await rejectsWith(store.appendEvent(s.id, { data: { content: 'no type' } }), 'EINVAL');
  await rejectsWith(store.appendEvent('missing', { type: 'user.message' }), 'ENOENT');
  sess = await store.getSession(s.id);
  assert.equal(sess.lastSeq, 4);
  assert.equal((await store.listEvents(s.id)).length, 4);

  // 返回值和输入对象均不与存储共享引用。
  e1.data.content = 'mutated-return';
  events[0].data.content = 'mutated-list';
  assert.equal((await store.listEvents(s.id))[0].data.content, 'hello');

  const input = { type: 'user.message', data: { content: 'later' } };
  const e5 = await store.appendEvent(s.id, input);
  assert.equal(e5.seq, 5);
  input.data.content = 'changed-after-append';
  assert.equal((await store.listEvents(s.id, { afterSeq: 4 }))[0].data.content, 'later');
});

test('并发 append 与 updateSession 不会产生重复 seq 或被旧 lastSeq 覆盖', async () => {
  const store = makeStore();
  const s = await store.createSession({});

  const N = 30;
  const ops = [];
  for (let i = 0; i < N; i++) {
    ops.push(store.appendEvent(s.id, { type: 'user.message', data: { i } }));
  }
  for (let j = 0; j < 5; j++) {
    // 故意带上旧值/内部字段：应被忽略，且不能覆盖并发 append 的 lastSeq。
    ops.push(store.updateSession(s.id, {
      title: 'race-' + j,
      status: 'running',
      id: 'evil',
      lastSeq: 9999
    }));
  }
  const results = await Promise.all(ops);
  const appended = results.slice(0, N);
  assert.deepEqual(
    appended.map((e) => e.seq).sort((a, b) => a - b),
    Array.from({ length: N }, (_, i) => i + 1)
  );

  const events = await store.listEvents(s.id);
  assert.equal(events.length, N);
  assert.deepEqual(events.map((e) => e.seq), Array.from({ length: N }, (_, i) => i + 1));

  const session = await store.getSession(s.id);
  assert.equal(session.lastSeq, N);
  assert.equal(session.id, s.id);
  assert.equal(session.status, 'running');
  assert.match(session.title, /^race-\d$/);

  // 多轮 update/append 交错，lastSeq 必须始终与事件数一致。
  for (let round = 0; round < 8; round++) {
    const st = await store.createSession({});
    await Promise.all([
      store.appendEvent(st.id, { type: 'user.message', data: { n: 1 } }),
      store.updateSession(st.id, { title: 't', status: 'running', lastSeq: 0 }),
      store.appendEvent(st.id, { type: 'user.message', data: { n: 2 } }),
      store.updateSession(st.id, { id: 'x', lastSeq: 0 })
    ]);
    const after = await store.getSession(st.id);
    assert.equal(after.id, st.id);
    assert.equal(after.lastSeq, 2);
    assert.equal(after.status, 'running');
    const evs = await store.listEvents(st.id);
    assert.deepEqual(evs.map((e) => e.seq), [1, 2]);
  }
});

test('projectEvents 纯函数：排序、消息结构、todos/goal/runs、无共享引用', async () => {
  const evs = [
    { seq: 1, type: 'run.started', at: '2026-01-01T00:00:01.000Z', runId: 'r1' },
    { seq: 2, type: 'user.message', at: '2026-01-01T00:00:02.000Z', data: { content: 'hi' } },
    {
      seq: 3,
      type: 'assistant.message',
      at: '2026-01-01T00:00:03.000Z',
      runId: 'r1',
      data: {
        content: 'hello',
        reasoning: 'think',
        toolCalls: [
          { id: 'c1', name: 'read', arguments: { path: 'a' } },
          { callId: 'c2', name: 'write', arguments: '{}' }
        ],
        finishReason: 'tool_calls',
        usage: { prompt_tokens: 10 }
      }
    },
    {
      seq: 4,
      type: 'tool.result',
      at: '2026-01-01T00:00:04.000Z',
      runId: 'r1',
      data: { callId: 'c1', name: 'read', content: 'file-content', data: { rows: [1, 2] }, ok: true }
    },
    {
      seq: 5,
      type: 'todo.updated',
      at: '2026-01-01T00:00:05.000Z',
      data: { todos: [{ id: 't1', content: 'do', status: 'pending' }] }
    },
    {
      seq: 6,
      type: 'goal.updated',
      at: '2026-01-01T00:00:06.000Z',
      data: { goal: { id: 'g1', title: 'G', revision: 2 } }
    },
    { seq: 7, type: 'mystery.event', data: { foo: 1 } },
    {
      seq: 8,
      type: 'run.finished',
      at: '2026-01-01T00:00:08.000Z',
      runId: 'r1',
      data: { status: 'completed' }
    }
  ];
  const originalOrder = evs.map((e) => e.seq);
  const p = AG.projectEvents(evs);

  assert.deepEqual(evs.map((e) => e.seq), originalOrder, 'projectEvents 不应修改入参');
  assert.equal(p.lastSeq, 8);
  assert.deepEqual(p.messages.map((m) => m.role), ['user', 'assistant', 'tool']);

  const user = p.messages[0];
  assert.equal(user.role, 'user');
  assert.equal(user.content, 'hi');
  assert.equal(user.seq, 2);
  assert.equal(user.at, '2026-01-01T00:00:02.000Z');

  const assistant = p.messages[1];
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.content, 'hello');
  assert.equal(assistant.reasoning, 'think');
  assert.equal(assistant.finishReason, 'tool_calls');
  assert.deepEqual(assistant.usage, { prompt_tokens: 10 });
  assert.equal(assistant.seq, 3);
  assert.equal(assistant.runId, 'r1');
  assert.equal(assistant.toolCalls.length, 2);
  assert.equal(assistant.toolCalls[0].callId, 'c1');
  assert.equal(assistant.toolCalls[0].name, 'read');
  assert.deepEqual(assistant.toolCalls[0].arguments, { path: 'a' });
  assert.equal(assistant.toolCalls[0].id, 'c1');
  assert.equal(assistant.toolCalls[1].callId, 'c2');
  assert.equal(assistant.toolCalls[1].name, 'write');

  const tool = p.messages[2];
  assert.equal(tool.role, 'tool');
  assert.equal(tool.toolCallId, 'c1');
  assert.equal(tool.name, 'read');
  assert.equal(tool.content, 'file-content');
  assert.deepEqual(tool.data, { rows: [1, 2] });
  assert.equal(tool.ok, true);
  assert.equal(tool.error, null);
  assert.equal(tool.seq, 4);
  assert.equal(tool.runId, 'r1');

  assert.deepEqual(p.todos, [{ id: 't1', content: 'do', status: 'pending' }]);
  assert.deepEqual(p.goal, { id: 'g1', title: 'G', revision: 2 });
  assert.deepEqual(p.runs, [{
    runId: 'r1',
    status: 'completed',
    startedAt: '2026-01-01T00:00:01.000Z',
    finishedAt: '2026-01-01T00:00:08.000Z',
    error: null
  }]);

  // 打乱输入顺序，输出仍按 seq 排序且完全一致。
  const shuffled = [
    evs[4], evs[0], evs[7], evs[2], evs[5], evs[1], evs[6], evs[3]
  ];
  deepFreeze(shuffled);
  const p2 = AG.projectEvents(shuffled);
  assert.deepEqual(p2, p);

  // run.error / run.cancelled 不关闭 run；只有 run.finished 关闭。
  const errRun = AG.projectEvents([
    { seq: 1, type: 'run.started', runId: 'rx', at: 't1' },
    { seq: 2, type: 'run.error', runId: 'rx', at: 't2', error: { code: 'EUNKNOWN' } },
    { seq: 3, type: 'run.cancelled', runId: 'rx', at: 't3' }
  ]);
  assert.equal(errRun.runs.length, 1);
  assert.equal(errRun.runs[0].status, 'cancelled');
  assert.deepEqual(errRun.runs[0].error, { code: 'EUNKNOWN' });
  assert.equal(errRun.runs[0].finishedAt, null);

  // 两种 tool.result 字段写法都接受。
  const topLevelData = AG.projectEvents([
    {
      seq: 1,
      type: 'assistant.message',
      data: { content: '', toolCalls: [{ callId: 'x', name: 'n', arguments: null }] }
    },
    {
      seq: 2,
      type: 'tool.result',
      callId: 'x',
      name: 'n',
      content: 'c',
      data: { v: 2 },
      ok: false,
      error: { code: 'E' }
    }
  ]);
  assert.deepEqual(topLevelData.messages[1].data, { v: 2 });
  assert.equal(topLevelData.messages[1].ok, false);
  assert.deepEqual(topLevelData.messages[1].error, { code: 'E' });
});

test('getProjection 返回克隆，结果变更不影响后续读取；空投影结构正确', async () => {
  const store = makeStore();
  const s = await store.createSession({ title: 'proj' });

  const empty = await store.getProjection(s.id);
  assert.equal(empty.session.id, s.id);
  assert.deepEqual(empty.messages, []);
  assert.deepEqual(empty.todos, []);
  assert.equal(empty.goal, null);
  assert.deepEqual(empty.runs, []);
  assert.equal(empty.lastSeq, 0);
  assert.equal(await store.getProjection('missing'), null);

  const input = [
    { type: 'run.started', runId: 'r1' },
    { type: 'user.message', data: { content: 'u' } },
    {
      type: 'assistant.message',
      runId: 'r1',
      data: {
        content: 'a',
        reasoning: 'r',
        toolCalls: [{ id: 'c1', name: 'read', arguments: { path: 'a' } }],
        finishReason: 'tool_calls',
        usage: { prompt_tokens: 1 }
      }
    },
    {
      type: 'tool.result',
      runId: 'r1',
      data: { callId: 'c1', name: 'read', content: 'c', data: { rows: [1, 2] }, ok: true }
    },
    { type: 'todo.updated', data: { todos: [{ id: 't1', content: 'do' }] } },
    { type: 'goal.updated', data: { goal: { id: 'g1', title: 'G' } } },
    { type: 'run.finished', runId: 'r1', data: { status: 'completed' } }
  ];
  for (const ev of input) await store.appendEvent(s.id, ev);

  const first = await store.getProjection(s.id);
  assert.equal(first.session.id, s.id);
  assert.equal(first.session.title, 'proj');
  assert.equal(first.lastSeq, 7);
  assert.equal(first.messages.length, 3);
  assert.equal(first.messages[2].toolCallId, 'c1');
  assert.deepEqual(first.todos, [{ id: 't1', content: 'do' }]);
  assert.deepEqual(first.goal, { id: 'g1', title: 'G' });
  assert.equal(first.runs.length, 1);
  assert.equal(first.runs[0].status, 'completed');

  first.session.title = 'HACK';
  first.messages[1].content = 'HACK';
  first.messages[1].reasoning = 'HACK';
  first.messages[1].toolCalls[0].arguments.path = 'HACK';
  first.messages[1].toolCalls[0].name = 'HACK';
  first.messages[1].usage.prompt_tokens = 999;
  first.messages[2].data.rows.push(3);
  first.todos[0].content = 'HACK';
  first.goal.title = 'HACK';
  first.runs[0].status = 'HACK';

  const second = await store.getProjection(s.id);
  assert.equal(second.session.title, 'proj');
  assert.equal(second.messages[1].content, 'a');
  assert.equal(second.messages[1].reasoning, 'r');
  assert.equal(second.messages[1].toolCalls[0].arguments.path, 'a');
  assert.equal(second.messages[1].toolCalls[0].name, 'read');
  assert.equal(second.messages[1].usage.prompt_tokens, 1);
  assert.deepEqual(second.messages[2].data, { rows: [1, 2] });
  assert.equal(second.todos[0].content, 'do');
  assert.equal(second.goal.title, 'G');
  assert.equal(second.runs[0].status, 'completed');

  // getSession 同样返回克隆。
  const sess = await store.getSession(s.id);
  sess.title = 'HACK';
  assert.equal((await store.getSession(s.id)).title, 'proj');
});

test('repair 关闭未闭合 run、归一状态、幂等且允许新 run 覆盖', async () => {
  const store = makeStore();
  const s = await store.createSession({});
  await store.appendEvent(s.id, { type: 'run.started', runId: 'r1' });
  await store.updateSession(s.id, { status: 'running', runId: 'r1' });

  const result = await store.repair(s.id);
  assert.equal(result.repaired, true);
  assert.equal(result.session.status, 'interrupted');
  assert.equal(result.session.lastSeq, 2);
  assert.deepEqual(result.actions, [
    { type: 'run.finished', runId: 'r1', seq: 2, status: 'interrupted' },
    { type: 'session.status', from: 'running', to: 'interrupted' }
  ]);

  const events = await store.listEvents(s.id);
  assert.equal(events.length, 2);
  const fin = events[1];
  assert.equal(fin.type, 'run.finished');
  assert.equal(fin.runId, 'r1');
  assert.equal(fin.status, 'interrupted');
  assert.deepEqual(fin.error, { code: 'EINTERRUPTED' });
  assert.equal(fin.seq, 2);
  assert.equal(fin.sessionId, s.id);
  assert.ok(isIso(fin.at));

  const proj = await store.getProjection(s.id);
  assert.equal(proj.runs.length, 1);
  assert.equal(proj.runs[0].runId, 'r1');
  assert.equal(proj.runs[0].status, 'interrupted');
  assert.deepEqual(proj.runs[0].error, { code: 'EINTERRUPTED' });
  assert.equal(proj.runs[0].finishedAt, fin.at);
  assert.equal(proj.runs[0].startedAt, events[0].at);

  const before = await store.getSession(s.id);
  const again = await store.repair(s.id);
  assert.equal(again.repaired, false);
  assert.deepEqual(again.actions, []);
  assert.deepEqual(await store.listEvents(s.id), events);
  assert.equal((await store.getSession(s.id)).updatedAt, before.updatedAt);

  // interrupted 可被下一次 run 正常覆盖。
  const running = await store.updateSession(s.id, { status: 'running', runId: 'r2' });
  assert.equal(running.status, 'running');
  assert.equal(running.runId, 'r2');
  await store.appendEvent(s.id, { type: 'run.started', runId: 'r2' });
  await store.appendEvent(s.id, { type: 'run.finished', runId: 'r2', data: { status: 'completed' } });
  const idle = await store.updateSession(s.id, { status: 'idle' });
  assert.equal(idle.status, 'idle');
  assert.equal((await store.repair(s.id)).repaired, false);

  const finalProj = await store.getProjection(s.id);
  assert.equal(finalProj.runs.length, 2);
  assert.equal(finalProj.runs[0].status, 'interrupted');
  assert.equal(finalProj.runs[1].status, 'completed');
  assert.equal(finalProj.runs[1].runId, 'r2');
});

test('repair 只关闭未闭合 run；已完成的 run 不重复收尾', async () => {
  const store = makeStore();
  const s = await store.createSession({});
  await store.appendEvent(s.id, { type: 'run.started', runId: 'r1' });
  await store.appendEvent(s.id, { type: 'run.started', runId: 'r2' });
  await store.appendEvent(s.id, { type: 'run.finished', runId: 'r1', data: { status: 'completed' } });

  const result = await store.repair(s.id);
  assert.equal(result.repaired, true);
  assert.deepEqual(result.actions.filter((a) => a.type === 'run.finished'), [
    { type: 'run.finished', runId: 'r2', seq: 4, status: 'interrupted' }
  ]);

  const events = await store.listEvents(s.id);
  assert.deepEqual(
    events.map((e) => [
      e.seq,
      e.type,
      e.runId,
      e.status !== undefined ? e.status : (e.data && e.data.status)
    ]),
    [
      [1, 'run.started', 'r1', undefined],
      [2, 'run.started', 'r2', undefined],
      [3, 'run.finished', 'r1', 'completed'],
      [4, 'run.finished', 'r2', 'interrupted']
    ]
  );
  const proj = await store.getProjection(s.id);
  assert.deepEqual(proj.runs.map((r) => [r.runId, r.status]), [
    ['r1', 'completed'],
    ['r2', 'interrupted']
  ]);
  assert.equal((await store.repair(s.id)).repaired, false);

  // 没有 runId 的 run.started 也能确定性收尾，且重复修复不会继续追加。
  const anon = await store.createSession({});
  await store.appendEvent(anon.id, { type: 'run.started' });
  await store.appendEvent(anon.id, { type: 'run.started' });
  const anonRepair = await store.repair(anon.id);
  assert.equal(anonRepair.repaired, true);
  const anonProj = await store.getProjection(anon.id);
  assert.deepEqual(anonProj.runs.map((r) => r.status), ['interrupted', 'interrupted']);
  assert.notEqual(anonProj.runs[0].runId, anonProj.runs[1].runId);
  assert.equal((await store.repair(anon.id)).repaired, false);
});

test('repair 归一 running/waiting-* 残留状态，不恢复流式；干净会话不动', async () => {
  const store = makeStore();
  for (const status of ['running', 'waiting-approval', 'waiting-tool']) {
    const s = await store.createSession({});
    await store.updateSession(s.id, { status });
    const result = await store.repair(s.id);
    assert.equal(result.repaired, true);
    assert.equal(result.session.status, 'interrupted');
    assert.deepEqual(result.actions, [
      { type: 'session.status', from: status, to: 'interrupted' }
    ]);
    assert.deepEqual(await store.listEvents(s.id), []);
    assert.equal((await store.repair(s.id)).repaired, false);
    assert.equal((await store.getSession(s.id)).status, 'interrupted');
  }

  // 干净会话：不追加事件、不改 updatedAt。
  const clean = await store.createSession({});
  await store.appendEvent(clean.id, { type: 'user.message', data: { content: 'ok' } });
  const before = await store.getSession(clean.id);
  const repaired = await store.repair(clean.id);
  assert.equal(repaired.repaired, false);
  assert.deepEqual(repaired.actions, []);
  const after = await store.getSession(clean.id);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(after.lastSeq, 1);

  // lastSeq 落后于日志时自愈。
  const broken = await store.createSession({});
  await store.appendEvent(broken.id, { type: 'user.message', data: { content: 'x' } });
  await store.appendEvent(broken.id, { type: 'user.message', data: { content: 'y' } });
  // 直接通过 updateSession 无法写 lastSeq；用一个新会话模拟：创建后不会出现，但这里检查 repair 不破坏正常值。
  assert.equal((await store.getSession(broken.id)).lastSeq, 2);
  assert.equal((await store.repair(broken.id)).repaired, false);
});

test('repair 补齐缺失 tool.result：只追加、按 call 顺序、ok:false、幂等', async () => {
  const store = makeStore();
  const s = await store.createSession({});
  await store.appendEvent(s.id, { type: 'user.message', data: { content: 'u1' } });
  await store.appendEvent(s.id, {
    type: 'assistant.message',
    data: {
      content: '',
      toolCalls: [
        { callId: 'c1', name: 'read', arguments: '{}' },
        { id: 'c2', name: 'write', arguments: '{}' },
        { callId: 'c3', name: 'search', arguments: '{"q":"x"}' }
      ]
    }
  });
  await store.appendEvent(s.id, {
    type: 'tool.result',
    data: { callId: 'c2', name: 'write', content: 'ok', ok: true }
  });

  const result = await store.repair(s.id);
  assert.equal(result.repaired, true);
  assert.equal(result.session.status, 'idle');
  assert.equal(result.session.lastSeq, 5);
  assert.deepEqual(result.actions, [
    { type: 'tool.result', callId: 'c1', name: 'read', seq: 4, recovered: true },
    { type: 'tool.result', callId: 'c3', name: 'search', seq: 5, recovered: true }
  ]);

  const events = await store.listEvents(s.id);
  assert.deepEqual(events.map((e) => e.seq), [1, 2, 3, 4, 5]);
  const expected = [
    [3, 'c1', 'read'],
    [4, 'c3', 'search']
  ];
  for (const [index, callId, name] of expected) {
    const ev = events[index];
    assert.equal(ev.type, 'tool.result');
    assert.equal(ev.callId, callId);
    assert.equal(ev.toolCallId, callId);
    assert.equal(ev.name, name);
    assert.equal(ev.ok, false);
    assert.equal(ev.recovered, true);
    assert.equal(ev.content, '工具调用结果缺失（会话中断，未自动重放）');
    assert.deepEqual(ev.error, {
      code: 'EUNKNOWN',
      message: '工具调用结果缺失（会话中断，未自动重放）'
    });
  }

  const proj = await store.getProjection(s.id);
  assert.deepEqual(proj.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'tool']);
  // 已有 c2 结果在 assistant 之后；恢复结果按追加顺序 (c1,c3) 接在工具块末尾。
  assert.deepEqual(proj.messages.slice(2).map((m) => m.toolCallId), ['c2', 'c1', 'c3']);
  assert.equal(proj.messages[3].recovered, true);
  assert.equal(proj.messages[3].ok, false);
  assert.equal(proj.messages[4].recovered, true);
  assert.equal(proj.messages[4].ok, false);

  const before = await store.getSession(s.id);
  const again = await store.repair(s.id);
  assert.equal(again.repaired, false);
  assert.deepEqual(again.actions, []);
  assert.equal((await store.listEvents(s.id)).length, 5);
  assert.equal((await store.getSession(s.id)).updatedAt, before.updatedAt);
});

test('repair 跨轮重复 callId：按出现顺序配对，只补后一条悬空调用', async () => {
  const store = makeStore();
  const s = await store.createSession({});
  await store.appendEvent(s.id, { type: 'user.message', data: { content: 'u1' } });
  await store.appendEvent(s.id, {
    type: 'assistant.message',
    data: { content: 'a1', toolCalls: [{ callId: 'call_0', name: 'workspace_read', arguments: '{"path":"/a"}' }], finishReason: 'tool_calls' }
  });
  await store.appendEvent(s.id, {
    type: 'tool.result',
    callId: 'call_0',
    name: 'workspace_read',
    ok: true,
    content: [{ type: 'text', text: 'a1-result' }],
    data: { result: { content: 'a1-result' }, meta: { toolId: 'workspace.read' } }
  });
  await store.appendEvent(s.id, {
    type: 'assistant.message',
    data: { content: 'a2', toolCalls: [{ callId: 'call_0', name: 'workspace_read', arguments: '{"path":"/b"}' }], finishReason: 'tool_calls' }
  });
  const result = await store.repair(s.id);
  assert.equal(result.repaired, true);
  const toolActions = result.actions.filter((a) => a.type === 'tool.result');
  assert.equal(toolActions.length, 1);
  assert.equal(toolActions[0].callId, 'call_0');
  const events = await store.listEvents(s.id);
  const recovered = events[events.length - 1];
  assert.equal(recovered.type, 'tool.result');
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.callId, 'call_0');
  assert.equal(recovered.assistantSeq, 4);
  const proj = await store.getProjection(s.id);
  assert.deepEqual(proj.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant', 'tool']);
  assert.equal(proj.messages[3].content, 'a2');
  assert.equal(proj.messages[4].toolCallId, 'call_0');
  assert.equal(proj.messages[4].assistantSeq, 4);
  assert.equal(proj.messages[4].recovered, true);
});

test('repair 产生的 tool.result 在投影中回到所属 assistant 之后', async () => {
  const store = makeStore();
  const s = await store.createSession({});
  await store.appendEvent(s.id, { type: 'user.message', data: { content: 'u1' } });
  await store.appendEvent(s.id, {
    type: 'assistant.message',
    data: {
      content: '',
      toolCalls: [
        { callId: 'cA', name: 'read', arguments: '{}' },
        { callId: 'cB', name: 'write', arguments: '{}' }
      ]
    }
  });
  await store.appendEvent(s.id, { type: 'user.message', data: { content: 'u2' } });

  const result = await store.repair(s.id);
  assert.deepEqual(result.actions.map((a) => [a.type, a.callId]), [
    ['tool.result', 'cA'],
    ['tool.result', 'cB']
  ]);

  // 事件日志仍是只追加：user, assistant, user, tool, tool。
  const events = await store.listEvents(s.id);
  assert.deepEqual(events.map((e) => e.type), [
    'user.message', 'assistant.message', 'user.message', 'tool.result', 'tool.result'
  ]);

  // 投影里恢复结果紧跟 assistant，位于后续 user 之前；普通事件顺序不变。
  const proj = await store.getProjection(s.id);
  assert.deepEqual(proj.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'user']);
  assert.deepEqual(proj.messages.slice(2, 4).map((m) => m.toolCallId), ['cA', 'cB']);
  assert.equal(proj.messages[4].content, 'u2');
  assert.equal((await store.repair(s.id)).repaired, false);
});

test('repair 为缺 callId 的 toolCalls 生成确定性 callId 并幂等补齐', async () => {
  const store = makeStore();
  const s = await store.createSession({});
  const assistant = await store.appendEvent(s.id, {
    type: 'assistant.message',
    data: { content: '', toolCalls: [{ name: 'read', arguments: '{}' }] }
  });

  const before = await store.getProjection(s.id);
  const synthetic = before.messages[0].toolCalls[0].callId;
  assert.equal(synthetic, 'call_' + assistant.seq + '_0');

  const result = await store.repair(s.id);
  assert.equal(result.repaired, true);
  const events = await store.listEvents(s.id);
  assert.equal(events.length, 2);
  assert.equal(events[1].callId, synthetic);
  assert.equal(events[1].recovered, true);
  assert.equal(events[1].ok, false);
  assert.equal((await store.repair(s.id)).repaired, false);
});

test('deleteSession 级联事件、保留子会话、运行中拒绝、cascade:false 保留日志', async () => {
  const store = makeStore();
  const parent = await store.createSession({ title: 'parent' });
  const child = await store.createSession({ parentSessionId: parent.id, title: 'child' });
  const grand = await store.createSession({ parentSessionId: child.id, title: 'grand' });
  await store.appendEvent(parent.id, { type: 'user.message', data: { content: 'P' } });
  await store.appendEvent(child.id, { type: 'user.message', data: { content: 'C' } });

  assert.equal(await store.deleteSession('missing'), false);

  assert.equal(await store.deleteSession(parent.id), true);
  assert.equal(await store.getSession(parent.id), null);
  assert.deepEqual(await store.listEvents(parent.id), []);
  assert.equal(await store.getProjection(parent.id), null);

  // 子会话不自动删除，parentSessionId 保留为历史引用。
  const childAfter = await store.getSession(child.id);
  assert.ok(childAfter);
  assert.equal(childAfter.parentSessionId, parent.id);
  assert.equal((await store.listEvents(child.id)).length, 1);
  assert.equal((await store.listEvents(grand.id)).length, 0);
  assert.deepEqual((await store.listChildren(parent.id)).map((s) => s.id), [child.id]);
  assert.deepEqual(
    (await store.listSessions({ includeSubagents: true })).map((s) => s.id).sort(),
    [child.id, grand.id].sort()
  );
  assert.deepEqual((await store.listSessions()).map((s) => s.id), []);

  // cascade:false 只删会话记录，保留事件日志。
  const tmp = await store.createSession({ title: 'tmp' });
  await store.appendEvent(tmp.id, { type: 'user.message', data: { content: 'T' } });
  assert.equal(await store.deleteSession(tmp.id, { cascade: false }), true);
  assert.equal(await store.getSession(tmp.id), null);
  assert.equal((await store.listEvents(tmp.id)).length, 1);
  assert.equal(await store.getProjection(tmp.id), null);

  // 运行中/等待中会话拒绝删除（默认与 cascade:false 都一样）。
  const running = await store.createSession({ title: 'running' });
  await store.appendEvent(running.id, { type: 'user.message', data: { content: 'R' } });
  await store.updateSession(running.id, { status: 'waiting-approval' });
  await rejectsWith(store.deleteSession(running.id), 'EINVAL');
  await rejectsWith(store.deleteSession(running.id, { cascade: false }), 'EINVAL');
  assert.ok(await store.getSession(running.id));
  assert.equal((await store.listEvents(running.id)).length, 1);

  await store.updateSession(running.id, { status: 'idle' });
  assert.equal(await store.deleteSession(running.id), true);
  assert.equal(await store.getSession(running.id), null);
  assert.deepEqual(await store.listEvents(running.id), []);

  await rejectsWith(store.deleteSession(child.id, { cascade: 'yes' }), 'EINVAL');
  assert.ok(await store.getSession(child.id));
});

test('open/close 可重入；关闭后方法自动重新打开且内存数据保留', async () => {
  const store = makeStore();
  assert.equal(await store.open(), store);
  const s = await store.createSession({});
  await store.appendEvent(s.id, { type: 'user.message', data: { content: 'a' } });

  assert.equal(await store.close(), store);
  assert.equal(await store.close(), store); // 幂等

  // 其他方法自动确保打开；memory 后端 close 不丢数据。
  assert.equal((await store.getSession(s.id)).id, s.id);
  const ev = await store.appendEvent(s.id, { type: 'user.message', data: { content: 'b' } });
  assert.equal(ev.seq, 2);
  assert.equal((await store.listEvents(s.id)).length, 2);
  assert.equal(await store.open(), store);
});
