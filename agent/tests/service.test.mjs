import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const FILES = [
  'util.js',
  'instructions.js',
  'session-store.js',
  'providers/openai.js',
  'tools/registry.js',
  'tools/catalog.js',
  'prompt.js',
  'loop.js',
  'service.js'
];

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function makeFakeProvider(fn) {
  const calls = [];
  const provider = {
    kind: 'fake',
    async streamChat(request, options) {
      calls.push({ request, options });
      return fn(request, options, calls.length);
    }
  };
  return { provider, calls };
}

function makeResponse(content, extra = {}) {
  return {
    ok: true,
    id: 'resp',
    model: 'test-model',
    content,
    reasoning: '',
    toolCalls: [],
    finishReason: 'stop',
    usage: null,
    rawUsage: null,
    responseHeaders: {},
    ...extra
  };
}

function setup(providerFn, opts = {}) {
  const { AG } = loadAgent(FILES);
  const host = opts.host || { activeWorkspaceId: () => 'default', callTool: async () => ({ ok: true }) };
  const tools = AG.createToolRegistry({ host, defs: AG.AGENT_TOOL_DEFS, resolveWorkspaceId: () => (opts.resolveWorkspaceId ? opts.resolveWorkspaceId() : 'default') });
  const fake = makeFakeProvider(providerFn);
  const store = AG.createSessionStore({ backend: 'memory' });
  const events = [];
  const service = AG.createAgentService({
    store,
    tools,
    provider: fake.provider,
    model: 'test-model',
    maxOutputTokens: 100,
    loopOptions: { emptyRetryDelayMs: 0, resourceRetryBaseMs: 0, maxRetryDelayMs: 1 },
    ...opts
  });
  for (const name of ['run:start', 'run:finish', 'queue:add', 'queue:clear', 'queue:remove', 'session:update', 'session:event', 'session:repaired', 'session:deleted', 'run:retry', 'run:continuation', 'queue:error']) {
    service.on(name, (payload) => events.push({ name, payload }));
  }
  return { AG, store, service, fake, host, tools, events };
}

function makeInstructionHost(initial = {}) {
  const state = {
    global: initial.global === undefined ? '' : initial.global,
    wsContent: initial.workspace === undefined ? '' : initial.workspace,
    wsError: null,
    wsEncoding: 'utf8',
    wsId: initial.workspaceId || 'ws-inst',
    reads: []
  };
  const host = {
    activeWorkspaceId: () => state.wsId,
    callTool: async () => ({ ok: true }),
    getServices: () => ({
      workspace: {
        read: async (wsId, path) => {
          state.reads.push({ wsId, path });
          if (state.wsError) throw state.wsError;
          return { content: state.wsContent, encoding: state.wsEncoding, path };
        }
      }
    })
  };
  return { host, state };
}

async function init(env, input = {}) {
  await env.store.open();
  const session = await env.store.createSession({ title: '新会话', ...input });
  return session;
}

async function waitFor(fn, timeoutMs = 1500) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (fn()) return true;
    await sleep(5);
  }
  return false;
}

test('service: 普通发送、自动标题、run 完成后 idle', async () => {
  const env = setup(async () => makeResponse('你好'));
  const session = await init(env);
  const res = await env.service.sendMessage(session.id, '第一行\n第二行内容');
  assert.equal(res.queued, false);
  const r = await res.promise;
  assert.equal(r.status, 'done');
  const s = await env.store.getSession(session.id);
  assert.equal(s.title, '第一行 第二行内容');
  assert.equal(s.status, 'idle');
  const proj = await env.service.getProjection(session.id);
  assert.equal(proj.messages.length, 2);
  assert.equal(proj.messages[0].content, '第一行\n第二行内容');
  assert.equal(proj.messages[1].content, '你好');
  assert.equal(env.service.isActive(session.id), false);
  assert.ok(env.events.some((e) => e.name === 'session:update' && e.payload.reason === 'title'));
});

test('service: 已有标题不覆盖，空响应错误后状态 error', async () => {
  const env = setup(async () => makeResponse('', { finishReason: 'stop' }));
  const session = await init(env, { title: '我的会话' });
  const res = await env.service.sendMessage(session.id, '你好');
  const r = await res.promise;
  assert.equal(r.status, 'error');
  assert.equal(r.error.code, 'EPROVIDER_EMPTY');
  const s = await env.store.getSession(session.id);
  assert.equal(s.title, '我的会话');
  assert.equal(s.status, 'error');
});

test('service: 同会话串行排队并在完成后自动开始下一轮', async () => {
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const env = setup(async (request, options, n) => {
    if (n === 1) { await firstGate; return makeResponse('第一轮'); }
    return makeResponse('第二轮');
  });
  const session = await init(env);
  const p1 = await env.service.sendMessage(session.id, '第一条');
  assert.equal(p1.queued, false);
  assert.ok(await waitFor(() => env.fake.calls.length >= 1));
  const p2 = await env.service.sendMessage(session.id, '第二条');
  assert.equal(p2.queued, true);
  assert.equal(p2.position, 1);
  assert.ok(env.events.some((e) => e.name === 'queue:add'));
  assert.equal(env.fake.calls.length, 1);
  releaseFirst();
  const r1 = await p1.promise;
  assert.equal(r1.status, 'done');
  assert.ok(await waitFor(() => env.events.filter((e) => e.name === 'run:finish').length >= 2), '第二轮未自动开始');
  const proj = await env.store.getProjection(session.id);
  assert.equal(proj.messages.length, 4);
  assert.deepEqual(JSON.parse(JSON.stringify(proj.messages.filter((m) => m.role === 'user').map((m) => m.content))), ['第一条', '第二条']);
  assert.deepEqual(JSON.parse(JSON.stringify(proj.messages.filter((m) => m.role === 'assistant').map((m) => m.content))), ['第一轮', '第二轮']);
  assert.equal(env.service.isActive(session.id), false);
});

test('service: stop 取消当前 run 并丢弃排队消息', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const env = setup(async (request, options) => {
    await gate;
    options.onEvent({ type: 'text-delta', text: '部分文本' });
    return makeResponse('部分文本');
  });
  const session = await init(env);
  const p1 = await env.service.sendMessage(session.id, '第一条');
  assert.ok(await waitFor(() => env.fake.calls.length >= 1));
  const p2 = await env.service.sendMessage(session.id, '第二条');
  assert.equal(p2.queued, true);
  const stopped = env.service.stop(session.id);
  assert.equal(stopped, true);
  assert.ok(env.events.some((e) => e.name === 'queue:clear' && e.payload.reason === 'stop'));
  release();
  const r = await p1.promise;
  assert.equal(r.status, 'cancelled');
  const proj = await env.store.getProjection(session.id);
  const assistant = proj.messages.find((m) => m.role === 'assistant');
  assert.equal(assistant.content, '部分文本');
  assert.equal(proj.runs[proj.runs.length - 1].status, 'cancelled');
  assert.equal(env.service.isActive(session.id), false);
  // 不应有第二条用户消息被写入
  assert.equal(proj.messages.filter((m) => m.role === 'user').length, 1);
  assert.equal(env.fake.calls.length, 1);
});

test('service: 不同会话可以同时在途（异步协作式并发）', async () => {
  const releases = [];
  const gates = [];
  const env = setup(async (request, options, n) => {
    await new Promise((resolve) => { gates[n] = resolve; releases[n] = resolve; });
    return makeResponse('会话回复' + n);
  });
  const s1 = await init(env);
  const s2 = await init(env);
  const p1 = await env.service.sendMessage(s1.id, 'a');
  const p2 = await env.service.sendMessage(s2.id, 'b');
  assert.equal(p1.queued, false);
  assert.equal(p2.queued, false);
  assert.ok(await waitFor(() => env.fake.calls.length === 2));
  assert.ok(await waitFor(() => typeof releases[1] === 'function' && typeof releases[2] === 'function'));
  releases[1]();
  releases[2]();
  const [r1, r2] = await Promise.all([p1.promise, p2.promise]);
  assert.equal(r1.status, 'done');
  assert.equal(r2.status, 'done');
  const proj1 = await env.store.getProjection(s1.id);
  const proj2 = await env.store.getProjection(s2.id);
  assert.equal(proj1.messages[1].content, '会话回复1');
  assert.equal(proj2.messages[1].content, '会话回复2');
});

test('service: 未配置 Provider 时拒绝发送且不写事件', async () => {
  const env = setup(async () => makeResponse('x'));
  const session = await init(env);
  env.service.configure({ provider: null });
  await assert.rejects(env.service.sendMessage(session.id, '你好'), (e) => e.code === 'EPROVIDER');
  const proj = await env.store.getProjection(session.id);
  assert.equal(proj.messages.length, 0);
  await assert.rejects(env.service.sendMessage(session.id, '   '), (e) => e.code === 'EINVAL');
});

test('service: 运行中禁止归档；删除会先停止再删；openSession 修复未闭合 run', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const env = setup(async (request, options) => {
    await gate;
    return makeResponse('x');
  });
  const session = await init(env);
  const p1 = await env.service.sendMessage(session.id, '消息');
  assert.ok(await waitFor(() => env.fake.calls.length >= 1));
  await assert.rejects(env.service.updateSession(session.id, { archived: true }), (e) => e.code === 'EINVAL');
  release();
  await p1.promise;
  const ok = await env.service.deleteSession(session.id);
  assert.equal(ok, true);
  assert.equal(await env.store.getSession(session.id), null);
  assert.ok(env.events.some((e) => e.name === 'session:deleted'));

  // 模拟一条未闭合 run；openSession 会 repair 并关闭它
  const s2 = await init(env);
  await env.store.appendEvent(s2.id, { type: 'run.started', runId: 'stale', data: {} });
  await env.store.updateSession(s2.id, { status: 'running', runId: 'stale' });
  const proj = await env.service.openSession(s2.id);
  assert.equal(proj.runs[0].status, 'interrupted');
  assert.equal(proj.session.status, 'interrupted');
  assert.ok(env.events.some((e) => e.name === 'session:repaired'));
});

test('service: 删除父会话会级联停止并删除队友子会话', async () => {
  const env = setup(async () => makeResponse('ok'));
  const root = await init(env, { title: 'root' });
  const child = await env.store.createSession({ parentSessionId: root.id, title: 'child' });
  const grand = await env.store.createSession({ parentSessionId: child.id, title: 'grand' });
  await env.store.appendEvent(child.id, { type: 'user.message', data: { content: 'child' } });
  await env.store.appendEvent(grand.id, { type: 'user.message', data: { content: 'grand' } });

  const ok = await env.service.deleteSession(root.id);
  assert.equal(ok, true);
  assert.equal(await env.store.getSession(root.id), null);
  assert.equal(await env.store.getSession(child.id), null);
  assert.equal(await env.store.getSession(grand.id), null);
  assert.equal((await env.store.listEvents(child.id)).length, 0);
  assert.equal((await env.store.listEvents(grand.id)).length, 0);
  assert.ok(env.events.some((e) => e.name === 'session:deleted' && e.payload.sessionId === child.id));
  assert.ok(env.events.some((e) => e.name === 'session:deleted' && e.payload.sessionId === grand.id));
});

test('service: 归档/取消归档父会话会级联整棵会话树', async () => {
  const env = setup(async () => makeResponse('ok'));
  const root = await init(env, { title: 'root' });
  const child = await env.store.createSession({ parentSessionId: root.id, title: 'child' });
  const grand = await env.store.createSession({ parentSessionId: child.id, title: 'grand' });

  await env.service.updateSession(root.id, { archived: true });
  assert.equal((await env.store.getSession(root.id)).archived, true);
  assert.equal((await env.store.getSession(child.id)).archived, true);
  assert.equal((await env.store.getSession(grand.id)).archived, true);
  assert.ok(env.events.some((e) => e.name === 'session:update' && e.payload.reason === 'archive_cascade'));

  await env.service.updateSession(root.id, { archived: false });
  assert.equal((await env.store.getSession(root.id)).archived, false);
  assert.equal((await env.store.getSession(child.id)).archived, false);
  assert.equal((await env.store.getSession(grand.id)).archived, false);
});

test('service: 队列可单独移除；重复 send 不并发同会话', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const env = setup(async () => {
    await gate;
    return makeResponse('ok');
  });
  const session = await init(env);
  const p1 = await env.service.sendMessage(session.id, '一');
  assert.ok(await waitFor(() => env.fake.calls.length >= 1));
  const p2 = await env.service.sendMessage(session.id, '二');
  const rq = env.service.getQueue(session.id);
  assert.equal(rq.length, 1);
  assert.equal(env.service.removeQueued(session.id, p2.queueId), true);
  assert.equal(env.service.getQueue(session.id).length, 0);
  release();
  await p1.promise;
  await sleep(20);
  assert.equal(env.fake.calls.length, 1);
  const proj = await env.store.getProjection(session.id);
  assert.equal(proj.messages.filter((m) => m.role === 'user').length, 1);
});

test('service: stop 后立即发送的新消息不丢失，旧 run 收尾后自动开始', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const env = setup(async (request, options, n) => {
    if (n === 1) {
      await gate;
      options.onEvent({ type: 'text-delta', text: '旧轮部分' });
      return makeResponse('旧轮部分');
    }
    return makeResponse('停止后的新回复');
  });
  const session = await init(env);
  const p1 = await env.service.sendMessage(session.id, '第一条');
  assert.ok(await waitFor(() => env.fake.calls.length >= 1));
  env.service.stop(session.id);
  const p2 = await env.service.sendMessage(session.id, '停止后新消息');
  assert.equal(p2.queued, true);
  release();
  const r1 = await p1.promise;
  assert.equal(r1.status, 'cancelled');
  assert.ok(await waitFor(() => env.events.filter((e) => e.name === 'run:finish').length >= 2));
  const proj = await env.store.getProjection(session.id);
  const users = proj.messages.filter((m) => m.role === 'user').map((m) => m.content);
  assert.deepEqual(JSON.parse(JSON.stringify(users)), ['第一条', '停止后新消息']);
  const assistants = proj.messages.filter((m) => m.role === 'assistant').map((m) => m.content);
  assert.deepEqual(JSON.parse(JSON.stringify(assistants)), ['旧轮部分', '停止后的新回复']);
  assert.equal(env.fake.calls.length, 2);
  assert.equal(env.service.isActive(session.id), false);
});

test('service: run 出错时，排队中的用户消息仍会继续启动而不是被清空', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const env = setup(async (request, options, n) => {
    if (n === 1) {
      await gate;
      throw Object.assign(new Error('unauthorized'), { name: 'AgentError', isAgentError: true, code: 'EPROVIDER_HTTP', status: 401 });
    }
    return makeResponse('排队轮成功');
  });
  const session = await init(env);
  const p1 = await env.service.sendMessage(session.id, '失败轮');
  assert.ok(await waitFor(() => env.fake.calls.length >= 1));
  const p2 = await env.service.sendMessage(session.id, '排队消息');
  assert.equal(p2.queued, true);
  release();
  const r1 = await p1.promise;
  assert.equal(r1.status, 'error');
  assert.ok(await waitFor(() => env.events.filter((e) => e.name === 'run:finish').length >= 2));
  const proj = await env.store.getProjection(session.id);
  const users = proj.messages.filter((m) => m.role === 'user').map((m) => m.content);
  assert.deepEqual(JSON.parse(JSON.stringify(users)), ['失败轮', '排队消息']);
  assert.equal(proj.messages.find((m) => m.role === 'assistant').content, '排队轮成功');
  assert.equal(env.fake.calls.length, 2);
});

test('service: 全局活跃 run 上限（maxActiveRuns=1）时，新会话消息排队并自动续跑', async () => {
  const releases = [];
  const env = setup(async (request, options, n) => {
    await new Promise((resolve) => { releases[n] = resolve; });
    return makeResponse('回复' + n);
  }, { maxActiveRuns: 1 });
  const s1 = await init(env);
  const s2 = await init(env);
  const p1 = await env.service.sendMessage(s1.id, '第一条');
  assert.equal(p1.queued, false);
  assert.ok(await waitFor(() => env.fake.calls.length >= 1));
  const p2 = await env.service.sendMessage(s2.id, '第二条');
  assert.equal(p2.queued, true);
  assert.equal(env.fake.calls.length, 1);
  releases[1]();
  const r1 = await p1.promise;
  assert.equal(r1.status, 'done');
  assert.ok(await waitFor(() => env.fake.calls.length >= 2));
  releases[2]();
  assert.ok(await waitFor(() => env.events.filter((e) => e.name === 'run:finish').length >= 2));
  const proj2 = await env.store.getProjection(s2.id);
  assert.equal(proj2.messages[1].content, '回复2');
  assert.equal(env.service.isActive(s1.id), false);
  assert.equal(env.service.isActive(s2.id), false);
});

test('service: 后台 job 完成写入 job.finished，并唤醒空闲会话的隐藏 synthetic run', async () => {
  let seenRequest = null;
  const env = setup(async (request) => {
    seenRequest = request;
    return makeResponse('后台 job 结果已收到');
  });
  const session = await init(env, { title: 'job notice' });
  const notice = {
    sessionId: session.id,
    agentId: 'root',
    depth: 0,
    jobId: 'job_notice_1',
    kind: 'test.run',
    label: '运行测试',
    toolId: 'test.run',
    state: 'done',
    ok: true,
    text: 'background job job_notice_1 (test.run: 运行测试) finished [status: done].\nRead its output with job_output.'
  };
  const r = await env.service.notifyJobFinished(notice);
  assert.equal(r.ok, true);
  assert.ok(await waitFor(() => env.events.filter((e) => e.name === 'run:finish').length >= 1), 'job notice run did not finish');
  assert.equal(env.fake.calls.length, 1);
  const lastUser = seenRequest.messages.filter((m) => m.role === 'user').pop();
  assert.match(lastUser.content, /job_notice_1/);
  assert.match(lastUser.content, /job_output/);
  const events = await env.store.listEvents(session.id);
  assert.ok(events.some((e) => e.type === 'job.finished' && e.data.jobId === 'job_notice_1' && e.data.ok === true));
  const proj = await env.service.getProjection(session.id);
  const hidden = proj.messages.find((m) => m.jobId === 'job_notice_1');
  assert.ok(hidden);
  assert.equal(hidden.role, 'user');
  assert.equal(hidden.synthetic, true);
  assert.equal(hidden.hidden, true);
  assert.ok(proj.messages.some((m) => m.role === 'assistant' && m.content === '后台 job 结果已收到'));
  assert.equal(env.service.isActive(session.id), false);
});

test('service: AI 消息唤醒接收者，保留发送者身份且模型可见', async () => {
  let seenRequest = null;
  const env = setup(async (request) => {
    seenRequest = request;
    return makeResponse('收到队友消息');
  });
  const session = await init(env, { title: 'agent inbox' });
  const r = await env.service.notifyAgentMessage({
    recipientSessionId: session.id,
    fromAgentId: 'sub_sender',
    fromSessionId: 'child_session',
    content: '请检查 A 文件',
    text: '[来自子代理 sub_sender] 请检查 A 文件',
    messageId: 'msg_1'
  });
  assert.equal(r.ok, true);
  assert.ok(await waitFor(() => env.events.filter((e) => e.name === 'run:finish').length >= 1));
  const lastUser = seenRequest.messages.filter((m) => m.role === 'user').pop();
  assert.match(lastUser.content, /sub_sender/);
  assert.match(lastUser.content, /请检查 A 文件/);
  const proj = await env.service.getProjection(session.id);
  const msg = proj.messages.find((m) => m.agentMessage === true);
  assert.ok(msg);
  assert.equal(msg.fromAgentId, 'sub_sender');
  assert.equal(msg.fromSessionId, 'child_session');
  assert.equal(msg.messageId, 'msg_1');
  assert.equal(msg.synthetic, true);
  assert.equal(msg.hidden, true);
  assert.ok(proj.messages.some((m) => m.role === 'assistant' && m.content === '收到队友消息'));
});

test('service: 子代理完成写入 subagent.finished 投影任务卡并唤醒父会话', async () => {
  let seenRequest = null;
  const env = setup(async (request) => {
    seenRequest = request;
    return makeResponse('父代理已处理子任务结果');
  });
  const session = await init(env, { title: 'parent' });
  const r = await env.service.notifySubagentFinished({
    parentSessionId: session.id,
    parentAgentId: 'root',
    jobId: 'subjob_1',
    childSessionId: 'child_1',
    agentId: 'sub_1',
    mode: 'spawn',
    title: '检查 A 文件',
    state: 'done',
    ok: true,
    resultSummary: 'A 文件没有问题',
    text: '子代理 sub_1 完成：A 文件没有问题'
  });
  assert.equal(r.ok, true);
  assert.ok(await waitFor(() => env.events.filter((e) => e.name === 'run:finish').length >= 1));
  const lastUser = seenRequest.messages.filter((m) => m.role === 'user').pop();
  assert.match(lastUser.content, /sub_1/);
  const events = await env.store.listEvents(session.id);
  assert.ok(events.some((e) => e.type === 'subagent.finished' && e.data.jobId === 'subjob_1' && e.data.state === 'done'));
  const proj = await env.service.getProjection(session.id);
  assert.equal(proj.subagents.length, 1);
  assert.equal(proj.subagents[0].jobId, 'subjob_1');
  assert.equal(proj.subagents[0].state, 'done');
  assert.equal(proj.subagents[0].resultSummary, 'A 文件没有问题');
  assert.ok(proj.messages.some((m) => m.role === 'assistant' && m.content === '父代理已处理子任务结果'));
});

test('service: 工作区切换授权默认关，可按会话开启/撤销并持久化在 meta', async () => {
  const env = setup(async () => makeResponse('ok'));
  const session = await init(env, { title: 'ws switch' });
  assert.equal(await env.service.getWorkspaceSwitch(session.id), false);
  assert.equal(await env.service.setWorkspaceSwitch(session.id, true), true);
  assert.equal(await env.service.getWorkspaceSwitch(session.id), true);
  assert.equal((await env.store.getSession(session.id)).meta.agentWorkspaceSwitch, true);
  assert.equal(await env.service.setWorkspaceSwitch(session.id, false), false);
  assert.equal(await env.service.getWorkspaceSwitch(session.id), false);
  assert.equal((await env.store.getSession(session.id)).meta.agentWorkspaceSwitch, false);
});

test('service: 首 run 在用户消息前注入指令基线且模型可见；第二次 run 不重复', async () => {
  const ws = makeInstructionHost({ global: 'GLOBAL RULES', workspace: 'PROJECT RULES' });
  const env = setup(async () => makeResponse('ok'), {
    host: ws.host,
    getGlobalInstructions: () => ws.state.global
  });
  const session = await init(env);
  const res = await env.service.sendMessage(session.id, '第一条');
  const r = await res.promise;
  assert.equal(r.status, 'done');

  const proj = await env.store.getProjection(session.id);
  assert.equal(proj.messages[0].role, 'user');
  assert.equal(proj.messages[0].synthetic, true);
  assert.equal(proj.messages[0].hidden, true);
  assert.equal(proj.messages[0].instructions, true);
  assert.equal(proj.messages[0].instructionsMeta.mode, 'baseline');
  assert.equal(proj.messages[1].content, '第一条');
  assert.equal(proj.messages[1].instructions, undefined);
  assert.ok(env.fake.calls[0].request.messages[0].content.includes('PROJECT RULES') === false,
    '指令不进入 system prompt');
  assert.ok(env.fake.calls[0].request.messages[1].content.includes('<system-reminder>'));
  assert.ok(env.fake.calls[0].request.messages[1].content.includes('GLOBAL RULES'));
  assert.ok(env.fake.calls[0].request.messages[1].content.includes('PROJECT RULES'));
  assert.equal(env.fake.calls[0].request.messages[2].content, '第一条');
  assert.ok(env.events.some((e) => e.name === 'session:event' &&
    e.payload.event && e.payload.event.type === 'user.message' &&
    e.payload.event.data && e.payload.event.data.instructions === true));
  const status = env.service.getInstructions(session.id);
  assert.equal(status.injected, true);
  assert.equal(status.mode, 'baseline');

  const res2 = await env.service.sendMessage(session.id, '第二条');
  await res2.promise;
  const proj2 = await env.store.getProjection(session.id);
  assert.equal(proj2.messages.filter((m) => m.instructions === true).length, 1);
  assert.equal(env.fake.calls.length, 2);
  const secondUsers = env.fake.calls[1].request.messages.filter((m) => m.role === 'user');
  assert.equal(secondUsers.length, 3);
  assert.equal(secondUsers.filter((m) => m.content.includes('Instructions from:')).length, 1);
});

test('service: /AGENTS.md 变化只注入 update；全局清空发 removed', async () => {
  const ws = makeInstructionHost({ global: 'GLOBAL RULES', workspace: 'PROJECT V1' });
  const env = setup(async () => makeResponse('ok'), {
    host: ws.host,
    getGlobalInstructions: () => ws.state.global
  });
  const session = await init(env);
  await (await env.service.sendMessage(session.id, 'one')).promise;

  ws.state.wsContent = 'PROJECT V2';
  await (await env.service.sendMessage(session.id, 'two')).promise;
  let proj = await env.store.getProjection(session.id);
  let instrs = proj.messages.filter((m) => m.instructions === true);
  assert.equal(instrs.length, 2);
  assert.equal(instrs[1].instructionsMeta.mode, 'update');
  assert.ok(instrs[1].content.includes('Updated instructions from: /AGENTS.md'));
  assert.ok(instrs[1].content.includes('PROJECT V2'));
  assert.equal(instrs[1].content.includes('GLOBAL RULES'), false);

  ws.state.global = '';
  await (await env.service.sendMessage(session.id, 'three')).promise;
  proj = await env.store.getProjection(session.id);
  instrs = proj.messages.filter((m) => m.instructions === true);
  assert.equal(instrs.length, 3);
  assert.ok(instrs[2].content.includes('Instructions removed: 全局 AGENTS.md（Agent 设置）'));
  assert.equal(instrs[2].content.includes('Instructions removed: /AGENTS.md'), false);
  assert.equal(instrs[2].instructionsMeta.hashes.global, null);
  assert.equal(instrs[2].instructionsMeta.hashes.workspace, instrs[1].instructionsMeta.hashes.workspace);
});

test('service: 无全局且 /AGENTS.md 缺失时不追加指令消息', async () => {
  const ws = makeInstructionHost({ global: '', workspace: '' });
  const env = setup(async () => makeResponse('ok'), {
    host: ws.host,
    getGlobalInstructions: () => ws.state.global
  });
  const session = await init(env);
  await (await env.service.sendMessage(session.id, 'hi')).promise;
  const proj = await env.store.getProjection(session.id);
  assert.equal(proj.messages.some((m) => m.instructions === true), false);
  assert.equal(proj.messages[0].content, 'hi');
  assert.equal(env.service.getInstructions(session.id).injected, false);
});

test('service: 压缩阴影掉基线后 ensureInstructions 重发 baseline；可见基线不重复', async () => {
  const ws = makeInstructionHost({ global: 'GLOBAL RULES', workspace: 'PROJECT RULES' });
  const env = setup(async () => makeResponse('ok'), {
    host: ws.host,
    getGlobalInstructions: () => ws.state.global
  });
  const session = await init(env);
  await (await env.service.sendMessage(session.id, 'first')).promise;
  let proj = await env.store.getProjection(session.id);
  const baseline = proj.messages.find((m) => m.instructions === true);
  assert.ok(baseline);

  await env.store.appendEvent(session.id, {
    type: 'compaction.summary',
    data: { compactionId: 'cmp-x', summary: 'SUMMARY', content: 'SUMMARY', shadowedSeqs: [baseline.seq] }
  });
  proj = await env.store.getProjection(session.id);
  assert.equal(proj.messages.some((m) => m.instructions === true), false);

  const status = await env.service.ensureInstructions(session.id, { runId: 'r-recheck' });
  assert.equal(status.injected, true);
  assert.equal(status.mode, 'baseline');
  proj = await env.store.getProjection(session.id);
  const rebaseline = proj.messages.filter((m) => m.instructions === true);
  assert.equal(rebaseline.length, 1);
  assert.equal(rebaseline[0].instructionsMeta.mode, 'baseline');
  assert.ok(rebaseline[0].content.includes('Instructions from: /AGENTS.md'));
  assert.ok(rebaseline[0].content.includes('PROJECT RULES'));

  const again = await env.service.ensureInstructions(session.id, { runId: 'r-recheck-2' });
  assert.equal(again.injected, false);
  assert.equal(again.reason, 'unchanged');
  proj = await env.store.getProjection(session.id);
  assert.equal(proj.messages.filter((m) => m.instructions === true).length, 1);
});

const SERVICE_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

function imageHost(state) {
  return {
    activeWorkspaceId: () => 'default',
    callTool: async () => ({ ok: true }),
    getServices: () => ({
      workspace: {
        read: async (ws, p) => {
          state.reads.push({ ws, p });
          if (state.throw) throw state.throw;
          if (p === '/img/a.png') {
            return {
              ws,
              path: p,
              version: state.version === undefined ? 5 : state.version,
              encoding: 'dataurl',
              mime: 'image/png',
              content: SERVICE_PNG_DATA_URL,
              size: SERVICE_PNG_DATA_URL.length
            };
          }
          if (p === '/img/b.txt') {
            return { ws, path: p, version: 2, encoding: 'utf8', mime: 'text/plain', content: 'hello' };
          }
          return { ws, path: p, version: 1, encoding: 'utf8', mime: 'text/plain', content: '' };
        }
      }
    })
  };
}

test('service: resolveImage 读 host workspace、校验版本、按 ws|path|version 缓存、失败返回 null', async () => {
  const state = { reads: [], throw: null, version: 5 };
  const env = setup(async () => makeResponse('ok'), { host: imageHost(state) });
  const ref = { ws: 'default', path: '/img/a.png', version: 5, mime: 'image/png' };
  const r1 = await env.service.resolveImage(ref);
  assert.equal(r1.dataUrl, SERVICE_PNG_DATA_URL);
  assert.equal(r1.mime, 'image/png');
  assert.equal(state.reads.length, 1);

  const r2 = await env.service.resolveImage(ref);
  assert.equal(r2.dataUrl, SERVICE_PNG_DATA_URL);
  assert.equal(state.reads.length, 1, '同 ws|path|version 命中内存缓存');
  assert.equal(Object.prototype.hasOwnProperty.call(r2, 'dataUrl'), true);

  // 版本不匹配必须返回 null，且不污染缓存。
  const mismatch = await env.service.resolveImage({ ws: 'default', path: '/img/a.png', version: 4, mime: 'image/png' });
  assert.equal(mismatch, null);
  assert.equal(state.reads.length, 2);

  // 非图片/非 dataurl/读取失败都返回 null，不抛。
  assert.equal(await env.service.resolveImage({ ws: 'default', path: '/img/b.txt', version: 2 }), null);
  assert.equal(await env.service.resolveImage({ ws: 'default', path: '/missing', version: 1 }), null);
  assert.equal(await env.service.resolveImage(null), null);
  const noVersion = await env.service.resolveImage({ ws: 'default', path: '/img/a.png' });
  assert.equal(noVersion.dataUrl, SERVICE_PNG_DATA_URL);
  state.throw = new Error('disk failure');
  assert.equal(await env.service.resolveImage({ ws: 'default', path: '/img/a.png', version: 9 }), null);
  state.throw = null;

  const callsAfter = state.reads.length;
  await env.service.resolveImage(ref);
  assert.equal(state.reads.length, callsAfter, '缓存命中不重复读');
});

test('service: supportsImages 进入 runtime/configure，并由 beginRun 传给 loop 注入图片', async () => {
  const logs = [];
  const state = { reads: [], throw: null, version: 5 };
  const env = setup(async (request) => {
    logs.push(request);
    return makeResponse('ok');
  }, { host: imageHost(state), supportsImages: true });
  assert.equal(env.service.getRuntime().supportsImages, true);
  assert.equal(env.service.getRuntime().maxImagesPerRequest, 8);
  assert.equal(env.service.configure({ maxImagesPerRequest: 12 }).maxImagesPerRequest, 12);
  assert.equal(env.service.getRuntime().maxImagesPerRequest, 12);
  assert.equal(env.service.configure({ maxImagesPerRequest: null }).maxImagesPerRequest, 8);
  assert.throws(() => env.service.configure({ maxImagesPerRequest: 0 }), (e) => e.code === 'EINVAL');
  assert.throws(() => env.service.configure({ maxImagesPerRequest: 33 }), (e) => e.code === 'EINVAL');
  assert.equal(env.service.configure({ supportsImages: false }).supportsImages, false);
  assert.equal(env.service.configure({ supportsImages: true }).supportsImages, true);
  assert.equal(env.service.getRuntime().supportsImages, true);
  assert.throws(() => env.service.configure({ supportsImages: 'yes' }), (e) => e.code === 'EINVAL');
  await env.store.open();
  const session = await env.store.createSession({ title: '图片' });
  await env.store.appendEvent(session.id, {
    type: 'assistant.message',
    runId: 'run_img_prev',
    data: {
      content: '',
      reasoning: '',
      toolCalls: [{ callId: 'call_svc_img', name: 'read_image', arguments: '{}' }],
      finishReason: 'tool_calls',
      usage: null
    }
  });
  await env.store.appendEvent(session.id, {
    type: 'tool.result',
    runId: 'run_img_prev',
    callId: 'call_svc_img',
    name: 'read_image',
    content: [
      { type: 'text', text: '<path>default:/img/a.png</path>\n<type>image</type>' },
      {
        type: 'image',
        image: {
          ws: 'default', path: '/img/a.png', version: 5, mime: 'image/png', format: 'png',
          rawSize: 68, storedSize: SERVICE_PNG_DATA_URL.length, width: 1, height: 1, size: 68
        }
      }
    ],
    ok: true,
    error: null,
    data: { result: { format: 'png' }, meta: { toolId: 'read_image' }, toolId: 'read_image' }
  });
  const sent = await env.service.sendMessage(session.id, '看看图');
  const result = await sent.promise;
  assert.equal(result.status, 'done');
  assert.equal(logs.length, 1);
  const messages = logs[0].messages;
  const tool = messages.find((m) => m.role === 'tool');
  assert.equal(tool.tool_call_id, 'call_svc_img');
  assert.equal(tool.content.includes('image_url'), false);
  const imageUser = messages.find((m) => m.role === 'user' && Array.isArray(m.content));
  assert.ok(imageUser);
  assert.equal(imageUser.content[1].type, 'image_url');
  assert.equal(imageUser.content[1].image_url.url, SERVICE_PNG_DATA_URL);

  const proj = await env.store.getProjection(session.id);
  const loggedImage = proj.messages.find((m) => m.role === 'tool').content.find((b) => b.type === 'image');
  assert.equal(Object.prototype.hasOwnProperty.call(loggedImage, 'dataUrl'), false);
  assert.equal(JSON.stringify(loggedImage).includes('base64'), false);
});
