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
  'service.js',
  'subagents.js',
  'tools/native/subagents.js'
];

const EVENTS = [
  'run:start', 'run:finish', 'session:event', 'session:deleted', 'queue:add', 'queue:remove',
  'subagent:finished', 'subagent:digest-queued', 'subagent:digest-error',
  'subagent:digest-dropped', 'job:finished', 'job:notice-error',
  'inbox:queued', 'inbox:delivered', 'inbox:wake-capped', 'inbox:wake-reset',
  'inbox:dropped', 'inbox:error'
];

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitFor(fn, timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await sleep(5);
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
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

function lastUserContent(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content.map((b) => (typeof b === 'string' ? b : ((b && b.text) || ''))).join('');
    }
    return String(m.content || '');
  }
  return '';
}

function allUserText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages
    .filter((m) => m && m.role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join('\n');
}

async function setup(handler, opts = {}) {
  const { AG } = loadAgent(opts.files || FILES);
  const store = AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const requests = [];
  const provider = {
    kind: 'fake',
    async streamChat(request) {
      requests.push(request);
      return handler(request, requests.length);
    }
  };
  const host = {
    activeWorkspaceId: () => 'default',
    callTool: async () => ({ ok: true })
  };
  const tools = AG.createToolRegistry({
    host,
    defs: AG.AGENT_TOOL_DEFS,
    resolveWorkspaceId: () => 'default'
  });
  const events = [];
  const service = AG.createAgentService({
    store,
    tools,
    host,
    provider,
    model: 'test-model',
    maxOutputTokens: 100,
    loopOptions: { emptyRetryDelayMs: 0, resourceRetryBaseMs: 0, maxRetryDelayMs: 1 },
    ...opts.serviceOptions
  });
  for (const name of EVENTS) {
    service.on(name, (payload) => events.push({ name, payload }));
  }
  const manager = AG.createSubagentManager(Object.assign({
    store,
    service,
    timeBudgetMs: 60000,
    tokenBudget: 1000000,
    cancelTimeoutMs: 100,
    maxChildrenPerParent: 8
  }, opts.managerOptions));
  return { AG, store, service, manager, provider, requests, events };
}

function cleanup(t, env) {
  t.after(() => {
    try { env.manager.dispose(); } catch (_e) {}
    try { env.service.dispose(); } catch (_e2) {}
  });
}

async function initRoot(env, input = {}) {
  return env.store.createSession(Object.assign({ title: '根会话' }, input));
}

function makeJobNotice(sessionId, jobId, overrides = {}) {
  const state = overrides.state || 'done';
  const ok = overrides.ok === undefined ? state === 'done' : overrides.ok;
  return Object.assign({
    sessionId,
    agentId: 'root',
    depth: 0,
    jobId,
    kind: 'test.run',
    label: '后台测试',
    toolId: 'test.run',
    state,
    ok,
    text: 'background job ' + jobId + ' (test.run: 后台测试) finished [status: ' + state + '].\nRead its output with job_output.'
  }, overrides);
}

function makeSubNotice(overrides = {}) {
  const now = new Date().toISOString();
  return Object.assign({
    parentAgentId: 'root',
    jobId: 'subjob_x',
    childSessionId: 'child_x',
    agentId: 'sub_x',
    mode: 'spawn',
    title: '任务',
    state: 'done',
    ok: true,
    error: null,
    resultSummary: '',
    usage: null,
    cache: null,
    startedAt: now,
    finishedAt: now,
    durationMs: 10,
    text: '[子代理完成通知]'
  }, overrides);
}

function runStarts(env, sessionId) {
  return env.events.filter((e) => e.name === 'run:start' && e.payload.sessionId === sessionId).length;
}

function runFinishes(env, sessionId) {
  return env.events.filter((e) => e.name === 'run:finish' && e.payload.sessionId === sessionId).length;
}

test('inbox: busy 父 run 中后台 job 完成 → 下一 step 注入当前 run，不额外启动 run', async (t) => {
  const gate = deferred();
  let first = true;
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u === '开始任务' && first) {
      first = false;
      await gate.promise;
      return makeResponse('', {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'call_job_list', name: 'job_list', arguments: '{}' }]
      });
    }
    if (u === '开始任务') return makeResponse('重复请求');
    if (u.includes('job_busy_1')) return makeResponse('已处理后台任务通知');
    return makeResponse('其他');
  }, { serviceOptions: { subagentDigestDelayMs: 30 } });
  cleanup(t, env);
  const root = await initRoot(env);

  const p = await env.service.sendMessage(root.id, '开始任务');
  assert.equal(p.queued, false);
  await waitFor(() => env.requests.length === 1);

  // 父 run 正在等待模型响应（busy）：后台 job 完成进入 inbox，不启动新 run
  const r = await env.service.notifyJobFinished(makeJobNotice(root.id, 'job_busy_1'));
  assert.equal(r.ok, true);
  await sleep(80);
  assert.equal(runStarts(env, root.id), 1);
  assert.equal(env.requests.length, 1);

  gate.resolve();
  const res = await p.promise;
  assert.equal(res.status, 'done');
  assert.equal(res.finalText, '已处理后台任务通知');

  // 第二个模型 step 在请求里看到注入的 hidden synthetic job 通知
  assert.equal(env.requests.length, 2);
  assert.ok(!lastUserContent(env.requests[0]).includes('job_busy_1'));
  const secondUser = lastUserContent(env.requests[1]);
  assert.match(secondUser, /job_busy_1/);
  assert.match(secondUser, /job_output/);

  // 同一 run 内闭合，未因通知额外启动 run
  assert.equal(runStarts(env, root.id), 1);
  assert.equal(runFinishes(env, root.id), 1);

  const proj = await env.service.getProjection(root.id);
  const injected = proj.messages.find((m) => m.role === 'user' && m.synthetic === true &&
    m.hidden === true && String(m.content).includes('job_busy_1'));
  assert.ok(injected);
  assert.equal(injected.jobId, 'job_busy_1');
  assert.ok(proj.messages.some((m) => m.role === 'assistant' && m.content === '已处理后台任务通知'));

  const delivered = env.events.filter((e) => e.name === 'inbox:delivered');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].payload.mode, 'inject');
  assert.equal(delivered[0].payload.jobCount, 1);
  assert.equal(delivered[0].payload.subagentCount, 0);
  assert.equal(env.service.getInbox(root.id).wakeCount, 0, 'busy 注入不递增 wake 次数');
  assert.equal(env.service.getInbox(root.id).pending, 0);
});

test('inbox: busy 父 run 最终答复前收到 job+队友通知 → 同 run 注入并增量处理，失败/停止不丢', async (t) => {
  const gate1 = deferred();
  const gate2 = deferred();
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u === '写验收报告') {
      await gate1.promise;
      return makeResponse('第一版验收报告');
    }
    if (u.startsWith('[收件箱]')) {
      await gate2.promise;
      return makeResponse('增量补充：已处理后台失败与队友停止');
    }
    return makeResponse('其他');
  }, { serviceOptions: { subagentDigestDelayMs: 30 } });
  cleanup(t, env);
  const root = await initRoot(env);

  const p = await env.service.sendMessage(root.id, '写验收报告');
  await waitFor(() => env.requests.length === 1);

  await env.service.notifyJobFinished(makeJobNotice(root.id, 'job_err_1', {
    state: 'error', ok: false, error: { code: 'EIO', message: 'job boom' },
    text: 'background job job_err_1 (test.run: 失败任务) finished [status: error].\nError: job boom'
  }));
  await env.service.notifyJobFinished(makeJobNotice(root.id, 'job_ok_1'));
  await env.service.notifySubagentFinished(makeSubNotice({
    parentSessionId: root.id,
    jobId: 'subjob_budget_1',
    agentId: 'sub_budget_1',
    title: '预算任务',
    state: 'error',
    ok: false,
    error: { code: 'ELIMIT', message: '超预算', reason: 'token_budget', spentTokens: 12, budgetTokens: 10 },
    resultSummary: '部分结果',
    tokenBudget: 10,
    tokensUsed: 12,
    budgetExceeded: true,
    hasResult: true
  }));
  await sleep(80);
  assert.equal(runStarts(env, root.id), 1, 'busy 时通知不额外启动 run');
  assert.equal(env.requests.length, 1);

  gate1.resolve();
  // 模型给出“第一版验收报告”后，loop 在收尾前发现 pending，注入并继续同一 run 的下一个 step
  await waitFor(() => env.requests.length === 2);
  const injected = lastUserContent(env.requests[1]);
  assert.ok(injected.startsWith('[收件箱]'));
  assert.match(injected, /job_err_1/);
  assert.match(injected, /job_ok_1/);
  assert.match(injected, /subjob_budget_1/);
  assert.match(injected, /job boom/);
  assert.match(injected, /\[已停止（可唤醒）\]/);
  assert.match(injected, /可用 send_message 显式唤醒继续/);
  assert.ok(!injected.includes('预算超限'));
  assert.ok(!injected.includes('12/10'));
  assert.match(injected, /部分结果/);

  gate2.resolve();
  const res = await p.promise;
  assert.equal(res.status, 'done');
  assert.equal(res.finalText, '第一版验收报告\n\n增量补充：已处理后台失败与队友停止');
  assert.equal(runStarts(env, root.id), 1);
  assert.equal(runFinishes(env, root.id), 1);

  const proj = await env.service.getProjection(root.id);
  const assistantContents = proj.messages.filter((m) => m.role === 'assistant').map((m) => m.content);
  assert.ok(assistantContents.includes('第一版验收报告'));
  assert.ok(assistantContents.some((c) => c.includes('增量补充')));
  const injectedMsg = proj.messages.find((m) => m.role === 'user' && m.synthetic === true &&
    m.hidden === true && String(m.content).includes('job_err_1'));
  assert.ok(injectedMsg);
  assert.ok(injectedMsg.content.includes('subjob_budget_1'));

  const delivered = env.events.filter((e) => e.name === 'inbox:delivered');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].payload.mode, 'inject');
  assert.equal(delivered[0].payload.count, 3);
  assert.equal(delivered[0].payload.jobCount, 2);
  assert.equal(delivered[0].payload.subagentCount, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(delivered[0].payload.jobIds)), ['job_err_1', 'job_ok_1']);
  assert.deepEqual(JSON.parse(JSON.stringify(delivered[0].payload.subagentJobIds)), ['subjob_budget_1']);
  assert.equal(env.service.getInbox(root.id).wakeCount, 0);

  const events = await env.store.listEvents(root.id);
  assert.ok(events.some((e) => e.type === 'job.finished' && e.data.jobId === 'job_err_1' && e.data.ok === false));
  assert.ok(events.some((e) => e.type === 'subagent.finished' && e.data.jobId === 'subjob_budget_1' &&
    e.data.budgetExceeded === true && e.data.hasResult === true));
});

test('inbox: idle 时后台 job、队友完成与队友消息合并成同一批 pending，一次 wake、一次 run', async (t) => {
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u.includes('job_mix_1') || u.includes('subjob_mix_1') || u.includes('来自子代理 sub_sender')) {
      return makeResponse('合并通知答复');
    }
    return makeResponse('其他');
  }, { serviceOptions: { subagentDigestDelayMs: 40 } });
  cleanup(t, env);
  const root = await initRoot(env);

  assert.equal((await env.service.notifyJobFinished(makeJobNotice(root.id, 'job_mix_1'))).ok, true);
  assert.equal((await env.service.notifySubagentFinished(makeSubNotice({
    parentSessionId: root.id,
    jobId: 'subjob_mix_1',
    agentId: 'sub_mix_1',
    title: '混合队友',
    resultSummary: '混合结果'
  }))).ok, true);
  assert.equal((await env.service.notifyAgentMessage({
    recipientSessionId: root.id,
    fromAgentId: 'sub_sender',
    fromSessionId: 'child_sender',
    content: '请检查 A',
    text: '[来自子代理 sub_sender] 请检查 A',
    messageId: 'msg_mix_1'
  })).ok, true);

  await waitFor(() => runFinishes(env, root.id) >= 1);
  await sleep(150);
  assert.equal(runStarts(env, root.id), 1);
  assert.equal(env.requests.length, 1);
  const text = lastUserContent(env.requests[0]);
  assert.ok(text.startsWith('[收件箱]'));
  assert.ok(text.includes('job_mix_1'));
  assert.ok(text.includes('subjob_mix_1'));
  assert.ok(text.includes('混合结果'));
  assert.ok(text.includes('来自子代理 sub_sender'));

  const delivered = env.events.filter((e) => e.name === 'inbox:delivered');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].payload.mode, 'wake');
  assert.equal(delivered[0].payload.count, 3);
  assert.equal(delivered[0].payload.jobCount, 1);
  assert.equal(delivered[0].payload.subagentCount, 1);
  assert.equal(delivered[0].payload.agentMessageCount, 1);
  assert.equal(delivered[0].payload.wakeCount, 1);
  assert.equal(env.service.getInbox(root.id).pending, 0);

  const events = await env.store.listEvents(root.id);
  assert.ok(events.some((e) => e.type === 'job.finished' && e.data.jobId === 'job_mix_1'));
  assert.ok(events.some((e) => e.type === 'subagent.finished' && e.data.jobId === 'subjob_mix_1'));
  const proj = await env.service.getProjection(root.id);
  assert.ok(proj.messages.some((m) => m.role === 'user' && m.synthetic === true &&
    m.hidden === true && String(m.content).includes('来自子代理 sub_sender')));
});

test('inbox: 运行中的队友收到 AI 消息 → 当前 run 下一 step 注入，turn 记入轮次预算且任务正常完成', async (t) => {
  const gate = deferred();
  const childCalls = [];
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u === '子任务') {
      childCalls.push(u);
      await gate.promise;
      return makeResponse('第一轮结果');
    }
    if (u.includes('补充指令')) {
      childCalls.push('补充指令');
      return makeResponse('第二轮结果');
    }
    if (u.includes('subjob_')) return makeResponse('父已处理摘要');
    return makeResponse('其他');
  }, { serviceOptions: { subagentDigestDelayMs: 20 } });
  cleanup(t, env);
  const root = await initRoot(env);

  const spawn = await env.manager.spawn({
    parentSessionId: root.id,
    parentAgentId: 'root',
    brief: '子任务',
    title: '运行中互聊'
  });
  await waitFor(() => childCalls.includes('子任务'));

  // 子代理运行中收到父代理消息：进入 inbox，不另行启动 run
  const sent = await env.manager.sendMessage({
    fromSessionId: root.id,
    fromAgentId: 'root',
    to: spawn.agentId,
    content: '补充指令'
  });
  assert.equal(sent.ok, true);
  assert.equal(sent.delivery, 'queued');
  await sleep(50);
  assert.equal(env.events.filter((e) =>
    e.name === 'run:start' && e.payload.sessionId === spawn.sessionId).length, 1);

  gate.resolve();
  await waitFor(() => childCalls.includes('补充指令'));
  await waitFor(() => env.events.some((e) =>
    e.name === 'subagent:finished' && e.payload.jobId === spawn.jobId));

  // 消息在当前 run 的下一 step 处理；只发生一次 run，turn 仍按消息数补记
  assert.equal(env.events.filter((e) =>
    e.name === 'run:start' && e.payload.sessionId === spawn.sessionId).length, 1);
  assert.equal(env.events.filter((e) =>
    e.name === 'run:finish' && e.payload.sessionId === spawn.sessionId).length, 1);
  const task = env.manager.getTask(spawn.jobId);
  assert.equal(task.state, 'done');
  assert.equal(task.turns, 2);
  assert.equal(task.ok, true);
  assert.ok(task.resultSummary.includes('第一轮结果'));
  assert.ok(task.resultSummary.includes('第二轮结果'));
});

test('inbox: maxConsecutiveWakes 达到上限后不自动唤醒，pending 保留；用户普通消息重置计数并注入 pending', async (t) => {
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u.includes('job_wake_1')) return makeResponse('处理1');
    if (u.includes('job_wake_2')) return makeResponse('处理2');
    if (u.includes('job_wake_3')) return makeResponse('处理3');
    return makeResponse('其他');
  }, { serviceOptions: { maxConsecutiveWakes: 2, subagentDigestDelayMs: 20 } });
  cleanup(t, env);
  const root = await initRoot(env);

  // 第 1 次 idle wake
  await env.service.notifyJobFinished(makeJobNotice(root.id, 'job_wake_1'));
  await waitFor(() => runFinishes(env, root.id) >= 1);
  await waitFor(async () => !env.service.isActive(root.id));
  assert.equal(env.service.getInbox(root.id).wakeCount, 1);

  // 第 2 次 idle wake
  await env.service.notifyJobFinished(makeJobNotice(root.id, 'job_wake_2'));
  await waitFor(() => runFinishes(env, root.id) >= 2);
  await waitFor(async () => !env.service.isActive(root.id));
  assert.equal(env.service.getInbox(root.id).wakeCount, 2);

  // 第 3 条 pending：达到 cap 后不自动唤醒，通知留在 inbox
  await env.service.notifyJobFinished(makeJobNotice(root.id, 'job_wake_3'));
  await waitFor(() => env.events.some((e) =>
    e.name === 'inbox:wake-capped' && e.payload.sessionId === root.id));
  await sleep(120);
  assert.equal(runStarts(env, root.id), 2);
  assert.equal(runFinishes(env, root.id), 2);
  assert.equal(env.requests.length, 2);

  const cappedEvent = env.events.find((e) =>
    e.name === 'inbox:wake-capped' && e.payload.sessionId === root.id);
  assert.equal(cappedEvent.payload.reason, 'max_consecutive_wakes');
  assert.equal(cappedEvent.payload.pending, 1);
  assert.equal(cappedEvent.payload.wakeCount, 2);
  assert.equal(cappedEvent.payload.maxConsecutiveWakes, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(cappedEvent.payload.jobIds)), ['job_wake_3']);

  const cappedInbox = env.service.getInbox(root.id);
  assert.equal(cappedInbox.pending, 1);
  assert.equal(cappedInbox.wakeCount, 2);
  assert.equal(cappedInbox.wakeCapped, true);
  assert.equal(cappedInbox.wakeScheduled, false);
  assert.deepEqual(JSON.parse(JSON.stringify(cappedInbox.jobIds)), ['job_wake_3']);
  assert.equal(cappedInbox.items.length, 1);

  // 用户发起普通消息：重置计数；pending 随本次 run 的第一步注入
  const sent = await env.service.sendMessage(root.id, '用户回来');
  assert.equal(sent.queued, false);
  const res = await sent.promise;
  assert.equal(res.status, 'done');
  assert.equal(runStarts(env, root.id), 3);
  assert.equal(runFinishes(env, root.id), 3);
  assert.ok(env.events.some((e) => e.name === 'inbox:wake-reset' && e.payload.sessionId === root.id &&
    e.payload.previousWakeCount === 2 && e.payload.reason === 'user_message'));

  const userReq = env.requests.find((r) => allUserText(r).includes('用户回来'));
  assert.ok(userReq);
  const allText = allUserText(userReq);
  assert.ok(allText.includes('job_wake_3'), '用户消息 run 应注入 cap 期间保留的 pending');
  assert.ok(allText.includes('用户回来'));

  const injectDelivered = env.events.filter((e) =>
    e.name === 'inbox:delivered' && e.payload.mode === 'inject');
  assert.equal(injectDelivered.length, 1);
  assert.equal(injectDelivered[0].payload.wakeCount, 0, 'busy/user 注入不递增 wake 次数');
  assert.equal(injectDelivered[0].payload.jobCount, 1);

  const afterInbox = env.service.getInbox(root.id);
  assert.equal(afterInbox.pending, 0);
  assert.equal(afterInbox.wakeCount, 0, '用户普通消息重置 wake 计数');
  assert.equal(afterInbox.wakeCapped, false);
});

test('inbox: maxConsecutiveWakes 默认 3；0 表示不限', async (t) => {
  const envDefault = await setup(async () => makeResponse('ok'));
  cleanup(t, envDefault);
  const rootDefault = await initRoot(envDefault);
  assert.equal(envDefault.service.getInbox(rootDefault.id).maxConsecutiveWakes, 3);

  const envUnlimited = await setup(async () => makeResponse('ok'), {
    serviceOptions: { maxConsecutiveWakes: 0, subagentDigestDelayMs: 5 }
  });
  cleanup(t, envUnlimited);
  const root = await initRoot(envUnlimited);
  assert.equal(envUnlimited.service.getInbox(root.id).maxConsecutiveWakes, 0);
  for (let i = 0; i < 4; i++) {
    await envUnlimited.service.notifyJobFinished(makeJobNotice(root.id, 'job_unlim_' + i));
    await waitFor(async () => runFinishes(envUnlimited, root.id) >= i + 1 && !envUnlimited.service.isActive(root.id));
  }
  assert.equal(runStarts(envUnlimited, root.id), 4);
  assert.equal(envUnlimited.service.getInbox(root.id).wakeCount, 4);
  assert.equal(envUnlimited.events.filter((e) => e.name === 'inbox:wake-capped').length, 0);
});

test('inbox: cancelJobNotice 从统一收件箱撤回 job 通知；同批队友通知仍正常唤醒', async (t) => {
  const env = await setup(async () => makeResponse('已处理'), {
    serviceOptions: { subagentDigestDelayMs: 60 }
  });
  cleanup(t, env);
  const root = await initRoot(env);

  await env.service.notifyJobFinished(makeJobNotice(root.id, 'job_cancel_1'));
  await env.service.notifySubagentFinished(makeSubNotice({
    parentSessionId: root.id,
    jobId: 'subjob_keep_1',
    agentId: 'sub_keep_1',
    title: '保留任务',
    resultSummary: '保留结果'
  }));
  assert.equal(env.service.cancelJobNotice(root.id, 'job_cancel_1'), true);
  await waitFor(() => runFinishes(env, root.id) >= 1);
  await sleep(100);
  assert.equal(runStarts(env, root.id), 1);
  const text = lastUserContent(env.requests[0]);
  assert.ok(!text.includes('job_cancel_1'));
  assert.ok(text.startsWith('[队友完成摘要]'));
  assert.ok(text.includes('subjob_keep_1'));
  const delivered = env.events.find((e) => e.name === 'inbox:delivered');
  assert.equal(delivered.payload.mode, 'wake');
  assert.equal(delivered.payload.jobCount, 0);
  assert.equal(delivered.payload.subagentCount, 1);

  // 仅 job 通知被撤回时，不应安排/触发 wake
  const root2 = await initRoot(env, { title: '第二次' });
  await env.service.notifyJobFinished(makeJobNotice(root2.id, 'job_cancel_2'));
  assert.equal(env.service.cancelJobNotice(root2.id, 'job_cancel_2'), true);
  assert.equal(env.service.cancelJobNotice(root2.id, 'job_cancel_2'), false);
  await sleep(100);
  assert.equal(runStarts(env, root2.id), 0);
  assert.equal(env.service.getInbox(root2.id).pending, 0);
});

test('stopped 子代理：超时后纯 job 通知不唤醒；队长 send_message 与用户普通消息仍可唤醒', async (t) => {
  const gate = deferred();
  const childTexts = [];
  const childAllTexts = [];
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    childTexts.push(u);
    childAllTexts.push(allUserText(request));
    if (u === '慢任务') {
      await gate.promise;
      return makeResponse('慢任务结果');
    }
    if (u.includes('继续')) return makeResponse('继续结果');
    if (u.includes('用户回来')) return makeResponse('用户消息结果');
    if (u.includes('job_child_1')) return makeResponse('已处理 job');
    return makeResponse('其他');
  }, {
    managerOptions: { timeBudgetMs: 80, cancelTimeoutMs: 20 },
    serviceOptions: { subagentDigestDelayMs: 20 }
  });
  cleanup(t, env);
  const root = await initRoot(env, { title: '停止测试根' });
  const child = await env.manager.spawn({
    parentSessionId: root.id,
    parentAgentId: 'root',
    brief: '慢任务',
    title: '超时子代理'
  });
  await waitFor(() => childTexts.includes('慢任务'));
  await waitFor(() => env.manager.getTask(child.jobId).state === 'error');
  const timedTask = env.manager.getTask(child.jobId);
  assert.equal(timedTask.error.reason, 'timeout');
  assert.equal(timedTask.timeBudgetMs, 80);
  assert.equal(timedTask.timeoutTriggered, true);
  assert.equal(timedTask.timedOut, true);
  assert.equal(env.service.isSubagentStopped(child.sessionId), true);
  assert.equal(env.service.getInbox(child.sessionId).pending, 0);
  const rootProj = await env.store.getProjection(root.id);
  const subEntry = rootProj.subagents.find((item) => item.jobId === child.jobId);
  assert.ok(subEntry);
  assert.equal(subEntry.timeBudgetMs, 80);
  assert.equal(subEntry.timeoutTriggered, true);
  assert.equal(subEntry.timedOut, true);
  const startsAfterTimeout = runStarts(env, child.sessionId);
  gate.resolve();
  await sleep(40);

  // 超时后给子会话投递纯 job 通知：保留在收件箱但不自动启动 run。
  const jobRes = await env.service.notifyJobFinished({
    sessionId: child.sessionId,
    agentId: child.agentId,
    depth: 1,
    jobId: 'job_child_1',
    kind: 'test.run',
    label: '后台测试',
    state: 'done',
    ok: true,
    text: 'background job job_child_1 (test.run) finished [status: done].'
  });
  assert.equal(jobRes.ok, true);
  await sleep(140);
  assert.equal(runStarts(env, child.sessionId), startsAfterTimeout, '纯 job 通知不得唤醒已 stopped 的子代理');
  const childInbox = env.service.getInbox(child.sessionId);
  assert.equal(childInbox.pending, 1);
  assert.equal(childInbox.jobCount, 1);
  assert.equal(childInbox.wakeScheduled, false);

  // 队长 send_message（agent-message）是显式唤醒：允许启动新一轮 run 并清除 stopped。
  const sent = await env.manager.sendMessage({
    fromSessionId: root.id,
    fromAgentId: 'root',
    to: child.agentId,
    content: '继续补充'
  });
  assert.equal(sent.ok, true);
  await waitFor(() => runStarts(env, child.sessionId) >= startsAfterTimeout + 1);
  await waitFor(() => env.manager.getTask(child.jobId).state === 'done');
  assert.equal(env.service.isSubagentStopped(child.sessionId), false);
  assert.equal(env.manager.getTask(child.jobId).timedOut, false);
  assert.ok(childTexts.some((text) => text.includes('继续补充')));
  assert.ok(childTexts.some((text) => text.includes('job_child_1')), '显式唤醒批次应带出保留的 job 通知');

  // 用户从 UI 发普通消息（非 synthetic）也能唤醒被标记 stopped 的子代理。
  env.service.markSubagentStopped(child.sessionId, true);
  await env.service.notifyJobFinished({
    sessionId: child.sessionId,
    agentId: child.agentId,
    depth: 1,
    jobId: 'job_child_2',
    kind: 'test.run',
    label: '后台测试',
    state: 'done',
    ok: true,
    text: 'background job job_child_2 (test.run) finished [status: done].'
  });
  const beforeUser = runStarts(env, child.sessionId);
  await sleep(120);
  assert.equal(runStarts(env, child.sessionId), beforeUser, '纯 job 通知不得唤醒 stopped 子代理');
  const userSent = await env.service.sendMessage(child.sessionId, '用户回来', { agentId: child.agentId, depth: 1, subagent: true });
  assert.equal(userSent.queued, false);
  const userResult = await userSent.promise;
  assert.equal(userResult.status, 'done');
  assert.equal(runStarts(env, child.sessionId), beforeUser + 1);
  assert.equal(env.service.isSubagentStopped(child.sessionId), false);
  assert.ok(childAllTexts.some((text) => text.includes('用户回来')));
});

test('prompt: 收尾规则要求检查/收集/取消后台 job 与队友任务，并限制最终验收措辞', () => {
  const { AG } = loadAgent(['util.js', 'prompt.js']);
  const prompt = AG.buildSystemPrompt();
  assert.match(prompt, /给最终答复前/);
  assert.match(prompt, /job_list/);
  assert.match(prompt, /job_output\(wait:true\)/);
  assert.match(prompt, /job_kill/);
  assert.match(prompt, /subagent_list/);
  assert.match(prompt, /subagent_wait/);
  assert.match(prompt, /不要写“全部完成 \/ 最终验收 \/ 可以收工”/);
  assert.match(prompt, /只做增量/);
  assert.match(prompt, /不要重写整份报告/);
});
