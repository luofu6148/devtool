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

const CONTEXT_FILES = [
  'util.js',
  'instructions.js',
  'session-store.js',
  'providers/openai.js',
  'tools/registry.js',
  'tools/catalog.js',
  'prompt.js',
  'context/token-meter.js',
  'context/compactor.js',
  'loop.js',
  'service.js',
  'subagents.js',
  'tools/native/subagents.js'
];

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitFor(fn, timeoutMs = 2500) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await sleep(5);
  }
}

async function waitForAsync(fn, timeoutMs = 2500) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - started > timeoutMs) throw new Error('waitForAsync timeout');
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
  for (const name of [
    'run:start', 'run:finish', 'session:event', 'session:deleted', 'queue:add',
    'subagent:finished', 'subagent:digest-queued', 'subagent:digest-error',
    'subagent:digest-dropped', 'job:finished', 'inbox:queued', 'inbox:delivered',
    'inbox:wake-capped', 'inbox:wake-reset', 'inbox:dropped', 'inbox:error'
  ]) {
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

async function initRoot(env, input = {}) {
  return env.store.createSession(Object.assign({ title: '根会话' }, input));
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

function makeJobNoticeLike(sessionId, jobId, overrides = {}) {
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

test('digest: 多队友快速完成合并成一条父 digest，只启动一次父 run', async (t) => {
  const gateA = deferred();
  const gateB = deferred();
  const started = [];
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u === '子任务A') { started.push('A'); await gateA.promise; return makeResponse('结果A'); }
    if (u === '子任务B') { started.push('B'); await gateB.promise; return makeResponse('结果B'); }
    if (u.indexOf('[队友完成摘要]') === 0) return makeResponse('父代理已处理摘要');
    return makeResponse('其他');
  }, { serviceOptions: { subagentDigestDelayMs: 60 } });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);

  const a = await env.manager.spawn({
    parentSessionId: root.id, parentAgentId: 'root', brief: '子任务A', title: '任务甲'
  });
  const b = await env.manager.spawn({
    parentSessionId: root.id, parentAgentId: 'root', brief: '子任务B', title: '任务乙'
  });
  await waitFor(() => started.length === 2);
  gateA.resolve();
  gateB.resolve();
  await waitForAsync(async () => {
    const ta = env.manager.getTask(a.jobId);
    const tb = env.manager.getTask(b.jobId);
    return ta && tb && ta.state === 'done' && tb.state === 'done';
  });
  await waitFor(() => env.events.filter((e) =>
    e.name === 'run:finish' && e.payload.sessionId === root.id).length >= 1);

  const digestRequests = env.requests.filter((r) => lastUserContent(r).startsWith('[队友完成摘要]'));
  assert.equal(digestRequests.length, 1);
  const digest = lastUserContent(digestRequests[0]);
  assert.match(digest, /共 2 个队友任务结束/);
  assert.match(digest, /成功 2/);
  assert.ok(digest.includes(a.jobId));
  assert.ok(digest.includes(b.jobId));
  assert.ok(digest.includes(a.agentId));
  assert.ok(digest.includes(b.agentId));
  assert.ok(digest.includes('任务甲'));
  assert.ok(digest.includes('任务乙'));
  assert.ok(digest.includes('结果A'));
  assert.ok(digest.includes('结果B'));

  // 父只被拉起一次
  assert.equal(env.events.filter((e) =>
    e.name === 'run:start' && e.payload.sessionId === root.id).length, 1);

  // 每个子代理仍各自保留 subagent.finished 事件与完整结果
  const finished = (await env.store.listEvents(root.id)).filter((e) => e.type === 'subagent.finished');
  assert.equal(finished.length, 2);
  const evA = finished.find((e) => e.data.jobId === a.jobId);
  assert.equal(evA.data.state, 'done');
  assert.equal(evA.data.resultSummary, '结果A');
  assert.equal(evA.data.turns, 1);
  assert.equal(evA.data.hasResult, true);

  // 投影包含单个任务与新的耗时/预算字段；digest 本身是 hidden synthetic user 消息
  const proj = await env.service.getProjection(root.id);
  assert.equal(proj.subagents.length, 2);
  const pA = proj.subagents.find((x) => x.jobId === a.jobId);
  assert.equal(pA.state, 'done');
  assert.equal(pA.resultSummary, '结果A');
  assert.equal(pA.turns, 1);
  assert.equal(typeof pA.lastRunDurationMs, 'number');
  assert.equal(typeof pA.totalDurationMs, 'number');
  assert.equal(typeof pA.tokenBudget, 'number');
  assert.equal(typeof pA.tokensUsed, 'number');
  assert.equal(pA.budgetExceeded, false);
  assert.equal(pA.hasResult, true);
  assert.ok(proj.messages.some((m) => m.role === 'user' && m.synthetic === true &&
    m.hidden === true && String(m.content).includes('共 2 个队友任务结束')));

  // subagent_wait 仍按单个 task 及时返回，不受 digest 影响
  const defs = env.AG.createSubagentTools({ subagentRef: { manager: env.manager } });
  const waitDef = defs.find((d) => d.id === 'subagent.wait');
  const waited = await waitDef.run(
    { jobIds: [a.jobId, b.jobId], timeoutMs: 500 },
    { sessionId: root.id, agentId: 'root' }
  );
  assert.equal(waited.timedOut, false);
  assert.equal(waited.tasks.length, 2);
  assert.ok(waited.tasks.every((x) => x.state === 'done'));
});

test('digest: 父忙时队友完成累积，下一 step 注入当前父 run；普通排队消息随后运行', async (t) => {
  const gateParent = deferred();
  const rootCalls = [];
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u === '子任务A') return makeResponse('结果A');
    if (u === '子任务B') return makeResponse('结果B');
    if (u === '父消息') {
      rootCalls.push(u);
      await gateParent.promise;
      return makeResponse('父答复');
    }
    if (u === '排队消息') { rootCalls.push(u); return makeResponse('排队答复'); }
    if (u.startsWith('[队友完成摘要]')) { rootCalls.push(u); return makeResponse('摘要答复'); }
    return makeResponse('其他');
  }, { serviceOptions: { subagentDigestDelayMs: 60 } });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);

  const p1 = await env.service.sendMessage(root.id, '父消息');
  assert.equal(p1.queued, false);
  await waitFor(() => rootCalls.includes('父消息'));

  const a = await env.manager.spawn({
    parentSessionId: root.id, parentAgentId: 'root', brief: '子任务A', title: '任务甲'
  });
  const b = await env.manager.spawn({
    parentSessionId: root.id, parentAgentId: 'root', brief: '子任务B', title: '任务乙'
  });
  await waitForAsync(async () => {
    const ta = env.manager.getTask(a.jobId);
    const tb = env.manager.getTask(b.jobId);
    return ta && tb && ta.state === 'done' && tb.state === 'done';
  });
  // 父运行中收到普通用户消息：进入普通队列
  const queued = await env.service.sendMessage(root.id, '排队消息');
  assert.equal(queued.queued, true);

  // 等 digest 去抖计时器在父忙时触发：不得额外启动 run
  await waitFor(() => env.events.filter((e) => e.name === 'subagent:digest-queued').length >= 2);
  await sleep(150);
  assert.deepEqual(rootCalls, ['父消息']);
  assert.equal(env.events.filter((e) =>
    e.name === 'run:start' && e.payload.sessionId === root.id).length, 1);

  gateParent.resolve();
  const r1 = await p1.promise;
  assert.equal(r1.status, 'done');
  await waitFor(() => rootCalls.some((u) => u.startsWith('[队友完成摘要]')));
  await waitFor(() => rootCalls.includes('排队消息'));
  await waitFor(() => env.events.filter((e) =>
    e.name === 'run:finish' && e.payload.sessionId === root.id).length >= 2);

  // 顺序：父消息 -> 注入当前父 run 的 digest -> 排队消息；digest 不单独唤醒父会话
  assert.equal(rootCalls.length, 3);
  assert.equal(rootCalls[0], '父消息');
  assert.ok(rootCalls[1].startsWith('[队友完成摘要]'));
  assert.match(rootCalls[1], /共 2 个队友任务结束/);
  assert.match(rootCalls[1], /成功 2/);
  assert.ok(rootCalls[1].includes(a.jobId));
  assert.ok(rootCalls[1].includes(b.jobId));
  assert.equal(rootCalls[2], '排队消息');
  assert.equal(env.events.filter((e) =>
    e.name === 'run:start' && e.payload.sessionId === root.id).length, 2);
  const injected = env.events.filter((e) =>
    e.name === 'inbox:delivered' && e.payload.sessionId === root.id && e.payload.mode === 'inject');
  assert.equal(injected.length, 1);
  assert.equal(injected[0].payload.subagentCount, 2);
  assert.equal(injected[0].payload.wakeCount, 0);
});

test('digest: 成功/失败/预算超限/中断/取消/超时混合，一行摘要且完整结果留在事件', async (t) => {
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u.startsWith('[队友完成摘要]')) return makeResponse('父代理已处理混合摘要');
    return makeResponse('其他');
  }, { serviceOptions: { subagentDigestDelayMs: 80 } });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const longResult = '第一段结果\n' + '细节'.repeat(100);

  const notices = [
    makeSubNotice({
      jobId: 'subjob_ok', agentId: 'sub_ok', title: '成功任务', state: 'done', ok: true,
      resultSummary: longResult, turns: 2, lastRunDurationMs: 12, totalDurationMs: 34,
      tokenBudget: 100, tokensUsed: 20, tokensRemaining: 80, budgetExceeded: false,
      hasResult: true, usage: { promptTokens: 10, outputTokens: 10, totalTokens: 20 }
    }),
    makeSubNotice({
      jobId: 'subjob_err', agentId: 'sub_err', title: '失败任务', state: 'error', ok: false,
      error: { code: 'EIO', message: 'boom' }, resultSummary: '', turns: 1,
      lastRunDurationMs: 5, totalDurationMs: 8, tokenBudget: 100, tokensUsed: 30,
      tokensRemaining: 70, budgetExceeded: false, hasResult: false
    }),
    makeSubNotice({
      jobId: 'subjob_budget', agentId: 'sub_budget', title: '预算任务', state: 'error', ok: false,
      error: { code: 'ELIMIT', message: '超预算', reason: 'token_budget', spentTokens: 120, budgetTokens: 100 },
      resultSummary: '有效产出', turns: 1, lastRunDurationMs: 6, totalDurationMs: 9,
      tokenBudget: 100, tokensUsed: 120, tokensRemaining: 0, budgetExceeded: true,
      hasResult: true, usage: { promptTokens: 60, outputTokens: 60, totalTokens: 120 }
    }),
    makeSubNotice({
      jobId: 'subjob_int', agentId: 'sub_int', title: '中断任务', state: 'error', ok: false,
      error: { code: 'EABORT', message: '页面刷新或关闭，队友运行已中断', aborted: true, reason: 'interrupted' },
      resultSummary: '', turns: 1, tokenBudget: 100, tokensUsed: 30, tokensRemaining: 70,
      budgetExceeded: false, hasResult: false
    }),
    makeSubNotice({
      jobId: 'subjob_cancel', agentId: 'sub_cancel', title: '取消任务', state: 'cancelled', ok: false,
      error: { code: 'EABORT', message: '子代理运行已取消', aborted: true, reason: 'user_cancel' },
      resultSummary: '', turns: 1, tokenBudget: 100, tokensUsed: 10, tokensRemaining: 90,
      budgetExceeded: false, hasResult: false
    }),
    makeSubNotice({
      jobId: 'subjob_timeout', agentId: 'sub_timeout', title: '超时任务', state: 'error', ok: false,
      error: { code: 'ETIMEOUT', message: '子代理超过用户设置的时间上限（30ms）', reason: 'timeout', timedOut: true },
      resultSummary: '', turns: 1, tokenBudget: 100, tokensUsed: 5, tokensRemaining: 95,
      budgetExceeded: false, hasResult: false
    })
  ];
  const results = await Promise.all(notices.map((n) =>
    env.service.notifySubagentFinished(Object.assign({ parentSessionId: root.id }, n))));
  assert.ok(results.every((r) => r.ok === true));

  await waitFor(() => env.events.filter((e) =>
    e.name === 'run:finish' && e.payload.sessionId === root.id).length >= 1);
  const digestRequests = env.requests.filter((r) => lastUserContent(r).startsWith('[队友完成摘要]'));
  assert.equal(digestRequests.length, 1);
  const digest = lastUserContent(digestRequests[0]);
  assert.match(digest, /共 6 个队友任务结束/);
  for (const label of ['成功 1', '失败 1', '已停止（可唤醒） 1', '已中断 1', '已取消 1', '超时 1']) {
    assert.ok(digest.includes(label), 'digest 缺少分类计数: ' + label);
  }
  // 父会话 digest 不暴露 token 用量/预算数字或旧标签。
  assert.ok(!digest.includes('预算超限'));
  assert.ok(!digest.includes('已用（有效口径）'));
  assert.ok(!digest.includes('120/100'));
  for (const n of notices) {
    assert.ok(digest.includes(n.jobId));
    assert.ok(digest.includes(n.agentId));
    assert.ok(digest.includes(n.title));
  }
  // 完整长结果不进入 digest；只保留一行摘要
  assert.ok(!digest.includes(longResult));
  assert.ok(digest.includes('第一段结果'));
  const okLine = digest.split('\n').find((line) => line.includes('subjob_ok')) || '';
  assert.ok(okLine.includes('[成功]'));
  assert.ok(okLine.includes('第一段结果 细节'));
  assert.ok(okLine.includes('…'));
  const errLine = digest.split('\n').find((line) => line.includes('subjob_err')) || '';
  assert.ok(errLine.includes('[失败]'));
  assert.ok(errLine.includes('boom'));
  const budgetLine = digest.split('\n').find((line) => line.includes('subjob_budget')) || '';
  assert.ok(budgetLine.includes('[已停止（可唤醒）]'));
  assert.ok(budgetLine.includes('可用 send_message 显式唤醒继续'));
  assert.ok(budgetLine.includes('结果: 有效产出'));
  assert.ok(!budgetLine.includes('预算超限'));
  assert.ok(!budgetLine.includes('120/100'));
  const intLine = digest.split('\n').find((line) => line.includes('subjob_int')) || '';
  assert.ok(intLine.includes('[已中断]'));
  assert.ok(intLine.includes('页面刷新或关闭'));
  const cancelLine = digest.split('\n').find((line) => line.includes('subjob_cancel')) || '';
  assert.ok(cancelLine.includes('[已取消]'));
  assert.ok(cancelLine.includes('用户取消'));
  const timeoutLine = digest.split('\n').find((line) => line.includes('subjob_timeout')) || '';
  assert.ok(timeoutLine.includes('[超时]'));
  assert.ok(timeoutLine.includes('超过用户设置的时间上限'));

  // 每个子代理各自的完整结果仍在 subagent.finished 与投影里
  const finished = (await env.store.listEvents(root.id)).filter((e) => e.type === 'subagent.finished');
  assert.equal(finished.length, 6);
  const okEvent = finished.find((e) => e.data.jobId === 'subjob_ok');
  assert.equal(okEvent.data.resultSummary, longResult);
  assert.equal(okEvent.data.turns, 2);
  assert.equal(okEvent.data.lastRunDurationMs, 12);
  assert.equal(okEvent.data.totalDurationMs, 34);
  assert.equal(okEvent.data.tokenBudget, 100);
  assert.equal(okEvent.data.tokensUsed, 20);
  assert.equal(okEvent.data.tokensRemaining, 80);
  assert.equal(okEvent.data.budgetExceeded, false);
  assert.equal(okEvent.data.budgetBasis, 'effective');
  assert.equal(okEvent.data.hasResult, true);

  const proj = await env.service.getProjection(root.id);
  const pOk = proj.subagents.find((s) => s.jobId === 'subjob_ok');
  assert.equal(pOk.resultSummary, longResult);
  assert.equal(pOk.turns, 2);
  assert.equal(pOk.lastRunDurationMs, 12);
  assert.equal(pOk.totalDurationMs, 34);
  assert.equal(pOk.tokenBudget, 100);
  assert.equal(pOk.tokensUsed, 20);
  assert.equal(pOk.tokensRemaining, 80);
  assert.equal(pOk.budgetBasis, 'effective');
  assert.equal(pOk.hasResult, true);
  const pBudget = proj.subagents.find((s) => s.jobId === 'subjob_budget');
  assert.equal(pBudget.state, 'error');
  assert.equal(pBudget.error.reason, 'token_budget');
  assert.equal(pBudget.resultSummary, '有效产出');
  assert.equal(pBudget.budgetExceeded, true);
  assert.equal(pBudget.budgetBasis, 'effective');
  assert.equal(pBudget.hasResult, true);
  assert.equal(pBudget.tokensRemaining, 0);

  assert.equal(env.events.filter((e) =>
    e.name === 'run:start' && e.payload.sessionId === root.id).length, 1);
});

test('digest: 父会话缺失/删除不建幽灵；归档父会话丢弃 digest 不发 run', async (t) => {
  const env = await setup(async () => makeResponse('ok'), {
    serviceOptions: { subagentDigestDelayMs: 40 }
  });
  t.after(() => env.manager.dispose());

  // 父会话不存在：返回 session_missing，不创建幽灵会话、不启动 run
  const missing = await env.service.notifySubagentFinished(makeSubNotice({
    parentSessionId: 'ghost_parent', jobId: 'subjob_ghost', agentId: 'sub_ghost'
  }));
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'session_missing');
  assert.equal(await env.store.getSession('ghost_parent'), null);

  // 父会话在 digest 投递前被删除：清除待投递队列，不崩溃也不启动 run
  const deletedRoot = await initRoot(env, { title: '将被删除' });
  const queued = await env.service.notifySubagentFinished(makeSubNotice({
    parentSessionId: deletedRoot.id, jobId: 'subjob_del', agentId: 'sub_del', title: '删除前完成'
  }));
  assert.equal(queued.ok, true);
  assert.equal(await env.service.deleteSession(deletedRoot.id), true);
  await sleep(120);
  assert.equal(await env.store.getSession(deletedRoot.id), null);
  assert.equal(env.events.filter((e) =>
    e.name === 'run:start' && e.payload.sessionId === deletedRoot.id).length, 0);

  // 归档父会话：事件仍写入，但 digest 丢弃，不唤醒归档会话
  const archivedRoot = await initRoot(env, { title: '已归档' });
  await env.service.updateSession(archivedRoot.id, { archived: true });
  const archived = await env.service.notifySubagentFinished(makeSubNotice({
    parentSessionId: archivedRoot.id, jobId: 'subjob_arch', agentId: 'sub_arch', title: '归档完成'
  }));
  assert.equal(archived.ok, true);
  await waitFor(() => env.events.some((e) =>
    e.name === 'subagent:digest-dropped' && e.payload.sessionId === archivedRoot.id));
  const dropped = env.events.find((e) =>
    e.name === 'subagent:digest-dropped' && e.payload.sessionId === archivedRoot.id);
  assert.equal(dropped.payload.reason, 'session_archived');
  assert.equal(env.events.filter((e) =>
    e.name === 'run:start' && e.payload.sessionId === archivedRoot.id).length, 0);
  const archivedEvents = await env.store.listEvents(archivedRoot.id);
  assert.ok(archivedEvents.some((e) => e.type === 'subagent.finished' && e.data.jobId === 'subjob_arch'));
});

test('digest: 父 run 启动失败保留摘要重试，恢复后只投递一次', async (t) => {
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u.startsWith('[队友完成摘要]')) return makeResponse('恢复后已处理摘要');
    return makeResponse('其他');
  }, { serviceOptions: { subagentDigestDelayMs: 20, subagentDigestRetryMs: 25 } });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);

  // 模拟 Provider 暂时不可用：beginRun 同步抛错，digest 应保留并重试
  env.service.configure({ provider: null });
  const res = await env.service.notifySubagentFinished(makeSubNotice({
    parentSessionId: root.id, jobId: 'subjob_retry', agentId: 'sub_retry', title: '重试任务',
    resultSummary: '重试结果'
  }));
  assert.equal(res.ok, true);
  await waitFor(() => env.events.some((e) =>
    e.name === 'subagent:digest-error' && e.payload.sessionId === root.id));
  assert.equal(env.events.filter((e) =>
    e.name === 'run:start' && e.payload.sessionId === root.id).length, 0);
  const eventsBefore = await env.store.listEvents(root.id);
  assert.ok(eventsBefore.some((e) => e.type === 'subagent.finished' && e.data.jobId === 'subjob_retry'));

  env.service.configure({ provider: env.provider });
  await waitFor(() => env.requests.some((r) => lastUserContent(r).startsWith('[队友完成摘要]')));
  await waitFor(() => env.events.filter((e) =>
    e.name === 'run:finish' && e.payload.sessionId === root.id).length >= 1);
  const digestRequests = env.requests.filter((r) => lastUserContent(r).startsWith('[队友完成摘要]'));
  assert.equal(digestRequests.length, 1);
  assert.ok(lastUserContent(digestRequests[0]).includes('subjob_retry'));
  assert.equal(env.events.filter((e) =>
    e.name === 'run:start' && e.payload.sessionId === root.id).length, 1);

  // 投递成功后再等待一个重试周期，确认不会重复投递
  await sleep(80);
  assert.equal(env.requests.filter((r) => lastUserContent(r).startsWith('[队友完成摘要]')).length, 1);
});

test('digest: 父 run 在写入 digest 后失败，摘要留在历史里，后续 run 可见且不重复', async (t) => {
  let digestShouldFail = true;
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u.startsWith('[队友完成摘要]')) {
      if (digestShouldFail) throw new Error('provider down');
      return makeResponse('摘要成功');
    }
    if (u === '后续用户消息') return makeResponse('后续答复');
    return makeResponse('其他');
  }, { serviceOptions: { subagentDigestDelayMs: 20, subagentDigestRetryMs: 25 } });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);

  const res = await env.service.notifySubagentFinished(makeSubNotice({
    parentSessionId: root.id, jobId: 'subjob_persist', agentId: 'sub_persist', title: '持久化任务',
    resultSummary: '要保留的结果'
  }));
  assert.equal(res.ok, true);
  await waitFor(() => env.events.some((e) =>
    e.name === 'run:finish' && e.payload.sessionId === root.id && e.payload.status === 'error'));
  await sleep(80);
  digestShouldFail = false;

  const events = await env.store.listEvents(root.id);
  const digestMessages = events.filter((e) =>
    e.type === 'user.message' && String(e.data && e.data.content).startsWith('[队友完成摘要]'));
  assert.equal(digestMessages.length, 1);

  const follow = await env.service.sendMessage(root.id, '后续用户消息');
  assert.equal(follow.queued, false);
  await follow.promise;
  const followReq = env.requests.find((r) => lastUserContent(r) === '后续用户消息');
  assert.ok(followReq);
  const allText = (followReq.messages || []).map((m) =>
    (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
  assert.ok(allText.includes('[队友完成摘要]'));
  assert.ok(allText.includes('subjob_persist'));
  await sleep(80);
  const eventsAfter = await env.store.listEvents(root.id);
  const digestMessagesAfter = eventsAfter.filter((e) =>
    e.type === 'user.message' && String(e.data && e.data.content).startsWith('[队友完成摘要]'));
  assert.equal(digestMessagesAfter.length, 1);
});

test('digest: idle 时后台 job 通知与队友完成在同一批收件箱合并为一次 wake、一次 run', async (t) => {
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u.includes('job_notice_sep') || u.includes('subjob_sep')) return makeResponse('合并通知答复');
    return makeResponse('其他');
  }, { serviceOptions: { subagentDigestDelayMs: 40 } });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);

  const jobRes = await env.service.notifyJobFinished(makeJobNoticeLike(root.id, 'job_notice_sep'));
  assert.equal(jobRes.ok, true);
  const subRes = await env.service.notifySubagentFinished(makeSubNotice({
    parentSessionId: root.id, jobId: 'subjob_sep', agentId: 'sub_sep', title: '分离任务',
    resultSummary: '分离结果'
  }));
  assert.equal(subRes.ok, true);
  await waitFor(() => env.events.filter((e) =>
    e.name === 'run:finish' && e.payload.sessionId === root.id).length >= 1);
  // 等待超过去抖/重试窗口，确认不会为 job 与 digest 分两次 run
  await sleep(150);
  assert.equal(env.events.filter((e) =>
    e.name === 'run:start' && e.payload.sessionId === root.id).length, 1);
  assert.equal(env.events.filter((e) =>
    e.name === 'run:finish' && e.payload.sessionId === root.id).length, 1);
  assert.equal(env.requests.length, 1);
  const text = lastUserContent(env.requests[0]);
  assert.ok(text.includes('job_notice_sep'));
  assert.ok(text.includes('background job job_notice_sep'));
  assert.ok(text.includes('subjob_sep'));
  assert.ok(text.includes('共 1 个队友任务结束'));
  assert.ok(text.includes('分离结果'));

  const delivered = env.events.filter((e) => e.name === 'inbox:delivered');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].payload.mode, 'wake');
  assert.equal(delivered[0].payload.count, 2);
  assert.equal(delivered[0].payload.jobCount, 1);
  assert.equal(delivered[0].payload.subagentCount, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(delivered[0].payload.jobIds)), ['job_notice_sep']);
  assert.deepEqual(JSON.parse(JSON.stringify(delivered[0].payload.subagentJobIds)), ['subjob_sep']);
  assert.equal(delivered[0].payload.wakeCount, 1);

  const events = await env.store.listEvents(root.id);
  assert.ok(events.some((e) => e.type === 'job.finished' && e.data.jobId === 'job_notice_sep'));
  assert.ok(events.some((e) => e.type === 'subagent.finished' && e.data.jobId === 'subjob_sep'));
});

test('digest: 父会话压缩中先累积，压缩结束后一次投递', async (t) => {
  const gateCompact = deferred();
  let summaryStarted = false;
  const longUser1 = '用户长内容'.repeat(200);
  const longAnswer1 = '模型长回答'.repeat(200);
  const longUser2 = '第二轮用户内容'.repeat(150);
  const longAnswer2 = '第二轮模型回答'.repeat(150);
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u.includes('CONTEXT CHECKPOINT COMPACTION')) {
      summaryStarted = true;
      await gateCompact.promise;
      return makeResponse('CHECKPOINT SUMMARY', {
        usage: { promptTokens: 100, completionTokens: 5, totalTokens: 105, cachedPromptTokens: 40 }
      });
    }
    if (u === longUser1) return makeResponse(longAnswer1);
    if (u === longUser2) return makeResponse(longAnswer2);
    if (u.startsWith('[队友完成摘要]')) return makeResponse('压缩后处理摘要');
    return makeResponse('其他');
  }, {
    files: CONTEXT_FILES,
    serviceOptions: {
      subagentDigestDelayMs: 30,
      contextWindow: 200000,
      maxOutputTokens: 1000,
      compactionOptions: { headroomTokens: 65536, maxSummaryTokens: 1000, compactionRetries: 0 }
    }
  });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);

  const first = await env.service.sendMessage(root.id, longUser1);
  assert.equal((await first.promise).status, 'done');
  const second = await env.service.sendMessage(root.id, longUser2);
  assert.equal((await second.promise).status, 'done');

  const compactPromise = env.service.compact(root.id);
  await waitFor(() => summaryStarted);
  const queued = await env.service.notifySubagentFinished(makeSubNotice({
    parentSessionId: root.id, jobId: 'subjob_compact', agentId: 'sub_compact', title: '压缩任务',
    resultSummary: '压缩期间完成的结果'
  }));
  assert.equal(queued.ok, true);
  // 压缩中：digest 计时器触发也只累积，不启动父 run
  await sleep(120);
  assert.equal(env.events.filter((e) =>
    e.name === 'run:start' && e.payload.sessionId === root.id).length, 2);
  assert.equal(env.requests.filter((r) => lastUserContent(r).startsWith('[队友完成摘要]')).length, 0);

  gateCompact.resolve();
  const compacted = await compactPromise;
  assert.equal(compacted.compacted, true);
  await waitFor(() => env.requests.some((r) => lastUserContent(r).startsWith('[队友完成摘要]')));
  await waitFor(() => env.events.filter((e) =>
    e.name === 'run:finish' && e.payload.sessionId === root.id).length >= 3);
  const digestRequests = env.requests.filter((r) => lastUserContent(r).startsWith('[队友完成摘要]'));
  assert.equal(digestRequests.length, 1);
  assert.ok(lastUserContent(digestRequests[0]).includes('subjob_compact'));
  assert.equal(env.events.filter((e) =>
    e.name === 'run:start' && e.payload.sessionId === root.id).length, 3);
});

test('digest: 旧式仅有 error.spentTokens/budgetTokens 的通知在父摘要里也只显示可唤醒停止', async (t) => {
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u.startsWith('[队友完成摘要]')) return makeResponse('已处理旧式预算通知');
    return makeResponse('其他');
  }, { serviceOptions: { subagentDigestDelayMs: 30 } });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  // 不传 tokenBudget/tokensUsed/tokensRemaining/budgetExceeded/hasResult，只走旧 error 字段
  const res = await env.service.notifySubagentFinished(makeSubNotice({
    parentSessionId: root.id,
    jobId: 'subjob_legacy_budget',
    agentId: 'sub_legacy_budget',
    title: '旧式预算任务',
    state: 'error',
    ok: false,
    error: {
      code: 'ELIMIT', message: '子代理 token 预算超限: 12 > 10',
      reason: 'token_budget', spentTokens: 12, budgetTokens: 10
    },
    resultSummary: '仍然保留的结果'
  }));
  assert.equal(res.ok, true);
  await waitFor(() => env.requests.some((r) => lastUserContent(r).startsWith('[队友完成摘要]')));
  const digest = lastUserContent(env.requests.find((r) => lastUserContent(r).startsWith('[队友完成摘要]')));
  const line = digest.split('\n').find((x) => x.includes('subjob_legacy_budget')) || '';
  assert.ok(line.includes('[已停止（可唤醒）]'));
  assert.ok(line.includes('可用 send_message 显式唤醒继续'));
  assert.ok(line.includes('结果: 仍然保留的结果'));
  assert.ok(!line.includes('预算超限'));
  assert.ok(!line.includes('12/10'));
  const proj = await env.service.getProjection(root.id);
  const item = proj.subagents.find((s) => s.jobId === 'subjob_legacy_budget');
  assert.equal(item.tokenBudget, 10);
  assert.equal(item.tokensUsed, 12);
  assert.equal(item.tokensRemaining, 0);
  assert.equal(item.budgetExceeded, true);
  assert.equal(item.budgetBasis, 'effective');
  assert.equal(item.hasResult, true);
  assert.equal(item.resultSummary, '仍然保留的结果');
});

test('digest: 缓存命中的有效预算场景端到端（raw 超 120k 但 effective 不超 → 成功 digest）', async (t) => {
  const usage = {
    promptTokens: 383454,
    completionTokens: 29169,
    totalTokens: 412623,
    cachedPromptTokens: 368256,
    reasoningTokens: 19131
  };
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u === '写两份很小的测试文件') return makeResponse('两份文件已写好', { usage });
    if (u.startsWith('[队友完成摘要]')) return makeResponse('父代理已确认');
    return makeResponse('其他');
  }, {
    files: CONTEXT_FILES,
    managerOptions: { tokenBudget: 120000, maxTurnsPerChild: 4, maxChildrenPerParent: 2 },
    serviceOptions: { subagentDigestDelayMs: 40 }
  });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const res = await env.manager.spawn({
    parentSessionId: root.id,
    parentAgentId: 'root',
    brief: '写两份很小的测试文件',
    title: 'env-probe 任务'
  });
  await waitForAsync(async () => {
    const task = env.manager.getTask(res.jobId);
    return task && task.state === 'done';
  });
  await waitFor(() => env.requests.some((r) => lastUserContent(r).startsWith('[队友完成摘要]')));
  await waitFor(() => env.events.some((e) =>
    e.name === 'run:finish' && e.payload.sessionId === root.id &&
    e.payload.status === 'done'));

  const task = env.manager.getTask(res.jobId);
  assert.equal(task.state, 'done');
  assert.equal(task.ok, true);
  assert.equal(task.error, null);
  assert.equal(task.tokenBudget, 120000);
  assert.equal(task.tokensUsed, 44367);
  assert.equal(task.tokensRemaining, 75633);
  assert.equal(task.budgetExceeded, false);
  assert.equal(task.budgetBasis, 'effective');
  assert.equal(task.hasResult, true);
  assert.equal(task.resultSummary, '两份文件已写好');
  assert.equal(task.usage.promptTokens, 383454);
  assert.equal(task.usage.outputTokens, 29169);
  assert.equal(task.usage.cacheReadTokens, 368256);
  assert.equal(task.usage.uncachedInputTokens, 15198);
  assert.equal(task.usage.totalTokens, 412623);
  assert.equal(task.usage.requestCount, 1);

  const finished = (await env.store.listEvents(root.id)).filter((e) => e.type === 'subagent.finished');
  assert.equal(finished.length, 1);
  assert.equal(finished[0].data.tokensUsed, 44367);
  assert.equal(finished[0].data.tokensRemaining, 75633);
  assert.equal(finished[0].data.budgetExceeded, false);
  assert.equal(finished[0].data.budgetBasis, 'effective');
  assert.equal(finished[0].data.usage.cacheReadTokens, 368256);
  assert.equal(finished[0].data.usage.uncachedInputTokens, 15198);

  const proj = await env.service.getProjection(root.id);
  const p = proj.subagents.find((s) => s.jobId === res.jobId);
  assert.equal(p.tokensUsed, 44367);
  assert.equal(p.tokensRemaining, 75633);
  assert.equal(p.budgetExceeded, false);
  assert.equal(p.budgetBasis, 'effective');
  assert.equal(p.hasResult, true);

  const digestRequests = env.requests.filter((r) => lastUserContent(r).startsWith('[队友完成摘要]'));
  assert.equal(digestRequests.length, 1);
  const digest = lastUserContent(digestRequests[0]);
  assert.match(digest, /成功 1/);
  assert.ok(!digest.includes('预算超限'));
  assert.ok(digest.includes(res.jobId));
});

test('digest: 父 run 在写入摘要前失败，保留摘要并在下次重试投递', async (t) => {
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u.startsWith('[队友完成摘要]')) return makeResponse('重试后处理摘要');
    return makeResponse('其他');
  }, { serviceOptions: { subagentDigestDelayMs: 20, subagentDigestRetryMs: 25 } });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);

  const originalRepair = env.store.repair.bind(env.store);
  let repairFailures = 1;
  env.store.repair = async function (sessionId) {
    if (sessionId === root.id && repairFailures > 0) {
      repairFailures -= 1;
      throw new Error('repair failed');
    }
    return originalRepair(sessionId);
  };

  const res = await env.service.notifySubagentFinished(makeSubNotice({
    parentSessionId: root.id, jobId: 'subjob_prefail', agentId: 'sub_prefail', title: '写前失败任务',
    resultSummary: '写前失败结果'
  }));
  assert.equal(res.ok, true);
  await waitFor(() => env.events.some((e) =>
    e.name === 'run:finish' && e.payload.sessionId === root.id && e.payload.status === 'error'));
  let events = await env.store.listEvents(root.id);
  assert.equal(events.filter((e) =>
    e.type === 'user.message' && String(e.data && e.data.content).startsWith('[队友完成摘要]')).length, 0);

  // 重试成功后只写入一次 digest 并只启动一次父 run
  await waitFor(() => env.requests.some((r) => lastUserContent(r).startsWith('[队友完成摘要]')));
  await waitFor(() => env.events.filter((e) =>
    e.name === 'run:finish' && e.payload.sessionId === root.id).length >= 2);
  events = await env.store.listEvents(root.id);
  const digestMessages = events.filter((e) =>
    e.type === 'user.message' && String(e.data && e.data.content).startsWith('[队友完成摘要]'));
  assert.equal(digestMessages.length, 1);
  assert.ok(String(digestMessages[0].data.content).includes('subjob_prefail'));
  assert.equal(env.events.filter((e) =>
    e.name === 'run:start' && e.payload.sessionId === root.id).length, 1);
  assert.equal(env.requests.filter((r) => lastUserContent(r).startsWith('[队友完成摘要]')).length, 1);
});

test('预算: 刷新后已完成任务保留累计；meta 缺 usage 时 hydrate 回退子会话 assistant usage', async (t) => {
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u === '刷新保留任务') {
      return makeResponse('刷新前结果', {
        usage: { promptTokens: 1000, completionTokens: 100, totalTokens: 1100, cachedPromptTokens: 700 }
      });
    }
    if (u.startsWith('[队友完成摘要]')) return makeResponse('父代理已确认');
    return makeResponse('其他');
  }, {
    files: CONTEXT_FILES,
    managerOptions: { tokenBudget: 5000, maxChildrenPerParent: 2, maxTurnsPerChild: 4 },
    serviceOptions: { subagentDigestDelayMs: 20 }
  });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const child1 = await env.manager.spawn({
    parentSessionId: root.id, parentAgentId: 'root', brief: '刷新保留任务', title: '刷新保留任务'
  });
  await waitForAsync(async () => {
    const task = env.manager.getTask(child1.jobId);
    return task && task.state === 'done';
  });
  await waitForAsync(async () => {
    const s = await env.store.getSession(child1.sessionId);
    return !!(s && s.meta && s.meta.subagent && s.meta.subagent.usage);
  });
  const doneBefore = env.manager.getTask(child1.jobId);
  assert.equal(doneBefore.tokensUsed, 400);
  assert.equal(doneBefore.budgetBasis, 'effective');
  assert.equal(doneBefore.resultSummary, '刷新前结果');

  // 模拟页面刷新：旧 manager 释放，新建 manager 从持久化会话 hydrate。
  env.manager.dispose();
  const manager2 = env.AG.createSubagentManager({
    store: env.store,
    service: env.service,
    timeBudgetMs: 60000,
    tokenBudget: 5000,
    cancelTimeoutMs: 100,
    maxChildrenPerParent: 2,
    maxTurnsPerChild: 4
  });
  t.after(() => manager2.dispose());

  // 子会话 2：meta 没有 usage（模拟首次 run 中途刷新），但有实际 assistant usage 事件。
  const child2 = await env.store.createSession({
    parentSessionId: root.id,
    title: '刷新中断任务',
    meta: { subagent: {
      mode: 'spawn', parentSessionId: root.id, parentAgentId: 'root',
      brief: '中途刷新', title: '刷新中断任务', jobId: 'job_hy_fallback', agentId: 'sub_hy_fallback',
      createdAt: new Date().toISOString(), state: 'running', runId: 'run_hy_fallback',
      startedAt: new Date().toISOString(), finishedAt: null, durationMs: 0,
      resultSummary: '', turns: 1, ok: false
    } }
  });
  await env.store.appendEvent(child2.id, {
    type: 'run.started', runId: 'run_hy_fallback',
    data: { agentId: 'sub_hy_fallback', depth: 1, startedAt: new Date().toISOString() }
  });
  await env.store.appendEvent(child2.id, {
    type: 'assistant.message', runId: 'run_hy_fallback',
    data: {
      content: '刷新前的部分回答', reasoning: '', toolCalls: [], finishReason: 'stop',
      usage: { promptTokens: 1000, completionTokens: 100, totalTokens: 1100, cachedPromptTokens: 700 }
    }
  });

  const origGetContext = env.service.getContext.bind(env.service);
  const ctxCalls = [];
  env.service.getContext = async function (sessionId, overrides) {
    ctxCalls.push(sessionId);
    return origGetContext(sessionId, overrides);
  };
  const hydrated = await manager2.hydrate();
  env.service.getContext = origGetContext;
  assert.equal(hydrated.hydrated, 2);

  // 已完成任务：meta.usage 被保留（不再依赖 getContext）。
  const doneAfter = manager2.getTask(child1.jobId);
  assert.equal(doneAfter.state, 'done');
  assert.equal(doneAfter.resultSummary, '刷新前结果');
  assert.equal(doneAfter.usage.promptTokens, 1000);
  assert.equal(doneAfter.usage.cacheReadTokens, 700);
  assert.equal(doneAfter.usage.uncachedInputTokens, 300);
  assert.equal(doneAfter.tokensUsed, 400);
  assert.equal(doneAfter.tokenBudget, 5000);
  assert.equal(doneAfter.tokensRemaining, 4600);
  assert.equal(doneAfter.budgetBasis, 'effective');
  assert.equal(doneAfter.budgetExceeded, false);

  // 中断任务：meta 无 usage，回退 getContext(childSessionId) 的会话累计 usage。
  const interrupted = manager2.getTask('job_hy_fallback');
  assert.equal(interrupted.state, 'error');
  assert.equal(interrupted.error.reason, 'interrupted');
  assert.equal(interrupted.usage.promptTokens, 1000);
  assert.equal(interrupted.usage.cacheReadTokens, 700);
  assert.equal(interrupted.usage.uncachedInputTokens, 300);
  assert.equal(interrupted.tokensUsed, 400);
  assert.equal(interrupted.tokenBudget, 5000);
  assert.equal(interrupted.tokensRemaining, 4600);
  assert.equal(interrupted.budgetBasis, 'effective');
  assert.equal(interrupted.budgetExceeded, false);
  assert.deepEqual(ctxCalls, [child2.id]);
  assert.ok(!ctxCalls.includes(child1.sessionId));
  assert.ok(!ctxCalls.includes(root.id));

  // 父会话 subagent.finished 事件也带同一 usage/budget 口径。
  const rootEvents = await env.store.listEvents(root.id);
  const hyEvent = rootEvents.find((e) => e.type === 'subagent.finished' && e.data.jobId === 'job_hy_fallback');
  assert.ok(hyEvent);
  assert.equal(hyEvent.data.state, 'error');
  assert.equal(hyEvent.data.usage.promptTokens, 1000);
  assert.equal(hyEvent.data.usage.cacheReadTokens, 700);
  assert.equal(hyEvent.data.usage.uncachedInputTokens, 300);
  assert.equal(hyEvent.data.tokensUsed, 400);
  assert.equal(hyEvent.data.tokenBudget, 5000);
  assert.equal(hyEvent.data.tokensRemaining, 4600);
  assert.equal(hyEvent.data.budgetBasis, 'effective');
  assert.equal(hyEvent.data.budgetExceeded, false);

  // 回退 usage 也会写回子会话 meta（下次刷新仍可保留）。
  const child2After = await env.store.getSession(child2.id);
  assert.equal(child2After.meta.subagent.usage.promptTokens, 1000);
  assert.equal(child2After.meta.subagent.usage.cacheReadTokens, 700);
  assert.equal(child2After.meta.subagent.budgetBasis, 'effective');
});

test('预算: 多轮 + 自动压缩后累计不重置（summary usage 计入，预算不按压缩重置）', async (t) => {
  const longAnswer = '长助手回答'.repeat(3500);
  const normalUsage = { promptTokens: 4500, completionTokens: 100, totalTokens: 4600, cachedPromptTokens: 100 };
  const summaryUsage = { promptTokens: 1500, completionTokens: 50, totalTokens: 1550, cachedPromptTokens: 500 };
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u.includes('CONTEXT CHECKPOINT COMPACTION')) {
      return makeResponse('AUTO CHECKPOINT', { usage: summaryUsage });
    }
    if (u === '第一轮任务') return makeResponse(longAnswer, { usage: normalUsage });
    if (u.includes('第二轮任务')) return makeResponse(longAnswer, { usage: normalUsage });
    if (u.startsWith('[队友完成摘要]')) return makeResponse('父代理已确认');
    return makeResponse('其他');
  }, {
    files: CONTEXT_FILES,
    managerOptions: { tokenBudget: 120000, maxChildrenPerParent: 2, maxTurnsPerChild: 4 },
    serviceOptions: {
      subagentDigestDelayMs: 20,
      contextWindow: 8000,
      maxOutputTokens: 100,
      // retainTokens=0：压力压缩至少保留最后一条消息（第二条用户消息），
      // 把第一轮 user+assistant 一起摘要，确保 summary 相对被替换历史有收益。
      compactionOptions: { headroomTokens: 500, maxSummaryTokens: 1000, compactionRetries: 0, retainTokens: 0 }
    }
  });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const child = await env.manager.spawn({
    parentSessionId: root.id, parentAgentId: 'root', brief: '第一轮任务', title: '多轮压缩任务'
  });
  await waitForAsync(async () => {
    const task = env.manager.getTask(child.jobId);
    return task && task.state === 'done';
  });
  const afterFirst = env.manager.getTask(child.jobId);
  // 第一轮 effective = (4500 - 100) + 100 = 4500。
  assert.equal(afterFirst.tokensUsed, 4500);
  assert.equal(afterFirst.budgetBasis, 'effective');
  assert.equal(afterFirst.state, 'done');

  const second = await env.manager.sendMessage({
    fromSessionId: root.id, fromAgentId: 'root', to: child.agentId, content: '第二轮任务'
  });
  assert.equal(second.ok, true);
  await waitForAsync(async () => {
    const task = env.manager.getTask(child.jobId);
    return task && task.turns === 2 && task.state === 'done';
  });
  const afterSecond = env.manager.getTask(child.jobId);
  const ctx = await env.service.getContext(child.sessionId);
  const childEvents = await env.store.listEvents(child.sessionId);
  const summaries = childEvents.filter((e) => e.type === 'compaction.summary');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].data.trigger, 'pressure');
  assert.ok(childEvents.some((e) => e.type === 'compaction.end' && e.data.ok === true && e.data.compacted === true));
  // 累计 = 第一轮 4500 + 自动压缩摘要 1050 + 第二轮 4500 = 10050；不是只算第二轮。
  const expectedEffective = env.AG.usageEffectiveTokens(ctx.usage.session);
  assert.equal(expectedEffective, 10050);
  assert.equal(afterSecond.tokensUsed, 10050);
  assert.equal(afterSecond.tokensUsed, expectedEffective);
  assert.equal(afterSecond.tokensRemaining, 120000 - 10050);
  assert.equal(afterSecond.budgetExceeded, false);
  assert.equal(afterSecond.budgetBasis, 'effective');
  assert.equal(afterSecond.usage.cacheReadTokens, 700);
  assert.equal(afterSecond.usage.uncachedInputTokens, 9800);
  assert.equal(afterSecond.usage.outputTokens, 250);
  assert.equal(afterSecond.usage.requestCount, 3);
  assert.ok(afterSecond.tokensUsed > afterFirst.tokensUsed);
});

test('预算: 多轮 + 手动压缩后累计不重置（压缩摘要计入，续跑仍按累计预算）', async (t) => {
  const longAnswer = '长助手回答'.repeat(3500);
  const longUser2 = '第二轮用户消息'.repeat(400);
  const normalUsage = { promptTokens: 4500, completionTokens: 100, totalTokens: 4600, cachedPromptTokens: 100 };
  const manualSummaryUsage = { promptTokens: 1500, completionTokens: 50, totalTokens: 1550, cachedPromptTokens: 500 };
  const thirdUsage = { promptTokens: 500, completionTokens: 100, totalTokens: 600, cachedPromptTokens: 0 };
  const env = await setup(async (request) => {
    const u = lastUserContent(request);
    if (u.includes('CONTEXT CHECKPOINT COMPACTION')) {
      return makeResponse('MANUAL CHECKPOINT', { usage: manualSummaryUsage });
    }
    if (u === '第一轮任务') return makeResponse(longAnswer, { usage: normalUsage });
    if (u === longUser2) return makeResponse(longAnswer, { usage: normalUsage });
    if (u === '第三轮任务') return makeResponse('第三轮完成', { usage: thirdUsage });
    if (u.startsWith('[队友完成摘要]')) return makeResponse('父代理已确认');
    return makeResponse('其他');
  }, {
    files: CONTEXT_FILES,
    managerOptions: { tokenBudget: 120000, maxChildrenPerParent: 2, maxTurnsPerChild: 4 },
    serviceOptions: {
      subagentDigestDelayMs: 20,
      contextWindow: 200000,
      maxOutputTokens: 1000,
      compactionOptions: { headroomTokens: 65536, maxSummaryTokens: 1000, compactionRetries: 0 }
    }
  });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const child = await env.manager.spawn({
    parentSessionId: root.id, parentAgentId: 'root', brief: '第一轮任务', title: '手动压缩任务'
  });
  await waitForAsync(async () => {
    const task = env.manager.getTask(child.jobId);
    return task && task.state === 'done';
  });
  assert.equal(env.manager.getTask(child.jobId).tokensUsed, 4500);

  // 第二轮直接向子会话发长消息（模拟 UI 续聊），累计到 9000。
  const second = await env.service.sendMessage(child.sessionId, longUser2);
  assert.equal(second.queued, false);
  assert.equal((await second.promise).status, 'done');
  await waitForAsync(async () => {
    const task = env.manager.getTask(child.jobId);
    return task && task.turns === 2 && task.state === 'done';
  });
  assert.equal(env.manager.getTask(child.jobId).tokensUsed, 9000);

  const beforeCompact = await env.service.getContext(child.sessionId);
  assert.equal(env.AG.usageEffectiveTokens(beforeCompact.usage.session), 9000);
  const compacted = await env.service.compact(child.sessionId);
  assert.equal(compacted.compacted, true);
  const afterCompactEvents = await env.store.listEvents(child.sessionId);
  assert.ok(afterCompactEvents.some((e) =>
    e.type === 'compaction.summary' && e.data.trigger === 'manual'));
  assert.ok(afterCompactEvents.some((e) =>
    e.type === 'compaction.end' && e.data.trigger === 'manual' && e.data.ok === true));
  const afterCompact = await env.service.getContext(child.sessionId);
  // 手动压缩新增摘要 effective 1050，但不会把之前 9000 清零。
  const effectiveAfterCompact = env.AG.usageEffectiveTokens(afterCompact.usage.session);
  assert.equal(effectiveAfterCompact, 10050);
  assert.ok(effectiveAfterCompact > 9000);

  // 第三轮续跑后任务累计 = 之前 9000 + 手动压缩摘要 1050 + 第三轮 600 = 10650。
  const third = await env.service.sendMessage(child.sessionId, '第三轮任务');
  assert.equal(third.queued, false);
  assert.equal((await third.promise).status, 'done');
  await waitForAsync(async () => {
    const task = env.manager.getTask(child.jobId);
    return task && task.turns === 3 && task.state === 'done';
  });
  const task = env.manager.getTask(child.jobId);
  const finalCtx = await env.service.getContext(child.sessionId);
  assert.equal(env.AG.usageEffectiveTokens(finalCtx.usage.session), 10650);
  assert.equal(task.tokensUsed, 10650);
  assert.equal(task.tokensRemaining, 120000 - 10650);
  assert.equal(task.budgetExceeded, false);
  assert.equal(task.budgetBasis, 'effective');
  assert.equal(task.turns, 3);
  assert.ok(task.tokensUsed > 9000);
});
