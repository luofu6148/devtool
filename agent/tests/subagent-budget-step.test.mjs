import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const LOOP_FILES = [
  'util.js',
  'session-store.js',
  'providers/openai.js',
  'prompt.js',
  'context/token-meter.js',
  'tools/registry.js',
  'tools/catalog.js',
  'loop.js'
];

const SERVICE_FILES = [
  'util.js',
  'instructions.js',
  'session-store.js',
  'providers/openai.js',
  'prompt.js',
  'context/token-meter.js',
  'context/compactor.js',
  'tools/registry.js',
  'tools/catalog.js',
  'loop.js',
  'service.js',
  'subagents.js'
];

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitFor(fn, timeoutMs = 4000) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await sleep(5);
  }
}

/* raw prompt = uncached + cached；effective = uncached + output。 */
function usageOf(uncached, output, cached = 0) {
  const promptTokens = uncached + cached;
  return {
    promptTokens,
    completionTokens: output,
    totalTokens: promptTokens + output,
    cachedPromptTokens: cached,
    reasoningTokens: null
  };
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

function toolCallResponse(content, callId, path, usage) {
  return makeResponse(content, {
    finishReason: 'tool_calls',
    toolCalls: [{ id: callId, name: 'workspace_read', arguments: JSON.stringify({ path }) }],
    usage
  });
}

function setupLoop(script, extra = {}) {
  const { AG } = loadAgent(LOOP_FILES);
  const host = {
    activeWorkspaceId: () => 'default',
    callTool: async (id, args) => ({ ok: true, path: args.path || '/x', version: 1, content: 'file-content', encoding: 'utf8', mime: 'text/plain', size: 12 }),
    log: () => {}
  };
  const requests = [];
  const calls = [];
  const provider = {
    kind: 'fake',
    async streamChat(request) {
      requests.push(request);
      const item = script.shift();
      if (!item) throw new Error('fake provider script exhausted');
      return typeof item === 'function' ? item(request) : item;
    }
  };
  const wrappedHost = {
    ...host,
    callTool: async (id, args) => {
      calls.push({ id, args });
      return host.callTool(id, args);
    }
  };
  const toolsWrapped = AG.createToolRegistry({ host: wrappedHost, defs: AG.AGENT_TOOL_DEFS, resolveWorkspaceId: () => 'default' });
  return { AG, provider, requests, calls, tools: toolsWrapped, ...extra };
}

async function runLoop(env, extra = {}) {
  const store = env.AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const session = await store.createSession({ title: '新会话' });
  const result = await env.AG.runAgentTurn({
    store,
    provider: env.provider,
    tools: env.tools,
    sessionId: session.id,
    runId: 'run_budget_1',
    agentId: 'agent_test',
    userContent: '你好',
    systemPrompt: 'SYS_PROMPT',
    model: 'test-model',
    maxTokens: 100,
    signal: new AbortController().signal,
    emit: () => {},
    ...extra,
    options: {
      maxEmptyRetries: 0,
      maxResourceRetries: 0,
      maxContinuations: 0,
      emptyRetryDelayMs: 0,
      resourceRetryBaseMs: 0,
      maxRetryDelayMs: 1
    }
  });
  const projection = await store.getProjection(session.id);
  const events = await store.listEvents(session.id);
  return { result, projection, events, session, store };
}

test('loop: 子代理单 run step 达到预算后不执行工具、不再请求，保留已生成内容', async () => {
  const env = setupLoop([
    toolCallResponse('先读取文件', 'call_budget', '/a.txt', usageOf(50, 50, 950))
  ]);
  const out = await runLoop(env, { subagent: true, subagentTokenBudget: 100 });
  assert.equal(env.requests.length, 1);
  assert.equal(env.calls.length, 0);
  assert.equal(out.result.status, 'error');
  assert.equal(out.result.ok, false);
  assert.equal(out.result.error.code, 'ELIMIT');
  assert.equal(out.result.error.reason, 'token_budget');
  assert.equal(out.result.error.budgetBasis, 'effective');
  assert.equal(out.result.error.spentTokens, 100);
  assert.equal(out.result.error.budgetTokens, 100);
  assert.equal(out.result.error.tokensRemaining, 0);
  assert.equal(out.result.finalText, '先读取文件');
  const assistant = out.projection.messages.find((m) => m.role === 'assistant');
  assert.equal(assistant.content, '先读取文件');
  assert.equal(assistant.toolCalls.length, 1);
  const toolMsg = out.projection.messages.find((m) => m.role === 'tool');
  assert.equal(toolMsg.toolCallId, 'call_budget');
  assert.equal(toolMsg.ok, false);
  assert.equal(toolMsg.error.code, 'ELIMIT');
  assert.equal(out.events.some((e) => e.type === 'run.tool-start' || e.type === 'run.tool-end'), false);
  const finished = out.events.find((e) => e.type === 'run.finished');
  assert.equal(finished.status, 'error');
  assert.equal(finished.error.reason, 'token_budget');
});

test('loop: 子代理未达到预算继续工具与下一次请求；threshold 正好等于按 >= 停止', async () => {
  const env = setupLoop([
    toolCallResponse('', 'call_under', '/a.txt', usageOf(100, 100, 800)),
    makeResponse('完成', { usage: usageOf(100, 100, 800) })
  ]);
  const under = await runLoop(env, { subagent: true, subagentTokenBudget: 1000 });
  assert.equal(under.result.status, 'done');
  assert.equal(under.result.finalText, '完成');
  assert.equal(env.requests.length, 2);
  assert.equal(env.calls.length, 1);

  const exactEnv = setupLoop([
    makeResponse('刚好用完', { usage: usageOf(50, 50, 950) })
  ]);
  const exact = await runLoop(exactEnv, { subagent: true, subagentTokenBudget: 100 });
  assert.equal(exactEnv.requests.length, 1);
  assert.equal(exact.result.status, 'error');
  assert.equal(exact.result.error.reason, 'token_budget');
  assert.equal(exact.result.error.spentTokens, 100);
  assert.equal(exact.result.finalText, '刚好用完');
  assert.equal(exact.projection.messages.filter((m) => m.role === 'assistant').length, 1);
});

test('loop: subagentTokenBudget=0 不限；根会话即使传入预算也不受影响', async () => {
  const unlimitedEnv = setupLoop([
    toolCallResponse('', 'call_unlimited', '/a.txt', usageOf(100000, 50000, 0)),
    makeResponse('完成', { usage: usageOf(100000, 50000, 0) })
  ]);
  const unlimited = await runLoop(unlimitedEnv, { subagent: true, subagentTokenBudget: 0 });
  assert.equal(unlimited.result.status, 'done');
  assert.equal(unlimited.result.finalText, '完成');
  assert.equal(unlimitedEnv.requests.length, 2);
  assert.equal(unlimitedEnv.calls.length, 1);
  assert.equal(unlimited.result.error, null);

  const rootEnv = setupLoop([
    makeResponse('根完成', { usage: usageOf(100000, 50000, 0) })
  ]);
  const root = await runLoop(rootEnv, { subagent: false, subagentTokenBudget: 100 });
  assert.equal(root.result.status, 'done');
  assert.equal(root.result.finalText, '根完成');
  assert.equal(root.result.error, null);
  assert.equal(rootEnv.requests.length, 1);
});

function isSummaryRequest(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
    return text.includes('CONTEXT CHECKPOINT COMPACTION');
  }
  return false;
}

async function setupService(handler, extra = {}) {
  const { AG } = loadAgent(SERVICE_FILES);
  const store = AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const requests = [];
  const toolCalls = [];
  const provider = {
    kind: 'fake',
    async streamChat(request) {
      requests.push(request);
      return handler(request, requests.length);
    }
  };
  const host = {
    activeWorkspaceId: () => 'default',
    callTool: async (id, args) => {
      toolCalls.push({ id, args });
      return { ok: true, path: args.path || '/x', version: 1, content: 'file-content', encoding: 'utf8', mime: 'text/plain', size: 12 };
    }
  };
  const tools = AG.createToolRegistry({ host, defs: AG.AGENT_TOOL_DEFS, resolveWorkspaceId: () => 'default' });
  const service = AG.createAgentService({
    store,
    tools,
    host,
    provider,
    model: 'test-model',
    maxOutputTokens: 100,
    contextWindow: extra.contextWindow,
    compactionOptions: extra.compactionOptions,
    subagentDigestDelayMs: extra.subagentDigestDelayMs === undefined ? 100000 : extra.subagentDigestDelayMs,
    loopOptions: {
      maxEmptyRetries: 0,
      maxResourceRetries: 0,
      maxContinuations: 0,
      emptyRetryDelayMs: 0,
      resourceRetryBaseMs: 0,
      maxRetryDelayMs: 1
    }
  });
  const manager = AG.createSubagentManager({
    store,
    service,
    tokenBudget: extra.tokenBudget === undefined ? 120000 : extra.tokenBudget,
    timeBudgetMs: 60000,
    maxTurnsPerChild: 4,
    maxChildrenPerParent: 4,
    cancelTimeoutMs: 100
  });
  return { AG, store, service, manager, provider, requests, toolCalls };
}

async function initRoot(env) {
  return env.store.createSession({ title: '根会话' });
}

async function waitTaskTerminal(env, jobId, timeoutMs = 4000) {
  await waitFor(async () => {
    const task = env.manager.getTask(jobId);
    return !!task && task.state !== 'running' && task.state !== 'queued';
  }, timeoutMs);
  return env.manager.getTask(jobId);
}

test('manager→service→loop: step 超预算任务 error/token_budget，保留结果；队长唤醒可继续并豁免预算', async (t) => {
  const env = await setupService((req, n) => (
    n === 1
      ? toolCallResponse('先读取文件', 'call_svc', '/a.txt', usageOf(50, 50, 950))
      : makeResponse('队长唤醒后继续', { usage: usageOf(200, 50, 0) })
  ), {
    tokenBudget: 100,
    subagentDigestDelayMs: 5
  });
  t.after(() => { try { env.manager.dispose(); } catch (_e) {} try { env.service.dispose(); } catch (_e2) {} });
  assert.equal(env.service.getSubagentTokenBudget(), 100);
  const root = await initRoot(env);
  const spawned = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '预算测试' });
  const task = await waitTaskTerminal(env, spawned.jobId);
  assert.equal(env.requests.length, 1);
  assert.equal(env.toolCalls.length, 0);
  assert.equal(task.state, 'error');
  assert.equal(task.ok, false);
  assert.equal(task.error.reason, 'token_budget');
  assert.equal(task.error.budgetBasis, 'effective');
  assert.equal(task.error.spentTokens, 100);
  assert.equal(task.budgetExceeded, true);
  assert.equal(task.budgetBasis, 'effective');
  assert.equal(task.tokenBudget, 100);
  assert.equal(task.tokensUsed, 100);
  assert.equal(task.tokensRemaining, 0);
  assert.equal(task.hasResult, true);
  assert.equal(task.resultSummary, '先读取文件');
  const events = await env.store.listEvents(spawned.sessionId);
  const assistant = events.find((e) => e.type === 'assistant.message');
  assert.equal(assistant.data.content, '先读取文件');
  const finished = events.find((e) => e.type === 'run.finished');
  assert.equal(finished.status, 'error');
  assert.equal(finished.error.reason, 'token_budget');
  const turnsBefore = task.turns;
  // 非队长/根会话不能替用户唤醒已耗尽预算的子代理。
  const sibling = await env.store.createSession({
    title: '兄弟会话', depth: 1, parentSessionId: root.id, rootSessionId: root.id
  });
  await assert.rejects(
    env.manager.sendMessage({
      fromSessionId: sibling.id,
      fromAgentId: 'sub_sibling',
      to: spawned.agentId,
      content: '兄弟继续'
    }),
    (e) => e.code === 'ELIMIT' && e.reason === 'token_budget'
  );
  assert.equal(env.requests.length, 1);
  assert.equal(env.manager.getTask(spawned.jobId).turns, turnsBefore);

  // 队长 send_message 显式唤醒：允许继续，并对本任务豁免 token 硬预算。
  const woke = await env.manager.sendMessage({
    fromSessionId: root.id,
    fromAgentId: 'root',
    to: spawned.agentId,
    content: '继续'
  });
  assert.equal(woke.ok, true);
  await waitFor(() => env.manager.getTask(spawned.jobId).state === 'done');
  const after = env.manager.getTask(spawned.jobId);
  assert.equal(after.state, 'done');
  assert.equal(after.error, null);
  assert.equal(after.budgetExempt, true);
  assert.equal(after.tokenBudget, 0);
  assert.equal(after.budgetExceeded, false);
  assert.ok(env.requests.length >= 2);
});

test('manager→service→loop: token 预算耗尽后用户直接发消息可唤醒并豁免预算', async (t) => {
  const env = await setupService((req, n) => (
    n === 1
      ? toolCallResponse('先读取文件', 'call_user_wake', '/a.txt', usageOf(50, 50, 950))
      : makeResponse('用户唤醒后继续', { usage: usageOf(200, 50, 0) })
  ), { tokenBudget: 100, subagentDigestDelayMs: 5 });
  t.after(() => { try { env.manager.dispose(); } catch (_e) {} try { env.service.dispose(); } catch (_e2) {} });
  const root = await initRoot(env);
  const spawned = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '用户唤醒预算测试' });
  const task = await waitTaskTerminal(env, spawned.jobId);
  assert.equal(task.state, 'error');
  assert.equal(task.error.reason, 'token_budget');
  // 等 manager 把 token_budget 错误写入子会话 meta；用户消息走 service.beginRun 识别并豁免。
  await waitFor(async () => {
    const sess = await env.store.getSession(spawned.sessionId);
    return !!(sess && sess.meta && sess.meta.subagent && sess.meta.subagent.error &&
      sess.meta.subagent.error.reason === 'token_budget');
  });
  const r = await env.service.sendMessage(spawned.sessionId, '用户继续');
  if (r && r.promise) await r.promise;
  await waitFor(() => env.manager.getTask(spawned.jobId).state === 'done');
  const after = env.manager.getTask(spawned.jobId);
  assert.equal(after.state, 'done');
  assert.equal(after.error, null);
  assert.equal(after.budgetExempt, true);
  assert.equal(after.tokenBudget, 0);
  assert.equal(after.budgetExceeded, false);
});

test('manager→service→loop: 单 run 未达到预算正常完成；0=不限；根会话不受预算影响', async (t) => {
  const under = await setupService((req, n) => (
    n === 1
      ? toolCallResponse('', 'call_under_svc', '/a.txt', usageOf(100, 100, 800))
      : makeResponse('完成', { usage: usageOf(100, 100, 800) })
  ), { tokenBudget: 1000 });
  t.after(() => { try { under.manager.dispose(); } catch (_e) {} try { under.service.dispose(); } catch (_e2) {} });
  const underRoot = await initRoot(under);
  const underSpawn = await under.manager.spawn({ parentSessionId: underRoot.id, parentAgentId: 'root', brief: '未超预算' });
  const underTask = await waitTaskTerminal(under, underSpawn.jobId);
  assert.equal(underTask.state, 'done');
  assert.equal(underTask.error, null);
  assert.equal(underTask.hasResult, true);
  assert.equal(underTask.resultSummary, '完成');
  assert.equal(underTask.budgetExceeded, false);
  assert.equal(underTask.tokensUsed, 400);
  assert.equal(under.requests.length, 2);
  assert.equal(under.toolCalls.length, 1);

  const unlimited = await setupService((req, n) => (
    n === 1
      ? toolCallResponse('', 'call_unlimited_svc', '/a.txt', usageOf(100000, 50000, 0))
      : makeResponse('完成', { usage: usageOf(100000, 50000, 0) })
  ), { tokenBudget: 0 });
  t.after(() => { try { unlimited.manager.dispose(); } catch (_e) {} try { unlimited.service.dispose(); } catch (_e2) {} });
  const unlimitedRoot = await initRoot(unlimited);
  assert.equal(unlimited.service.getSubagentTokenBudget(), 0);
  const unlimitedSpawn = await unlimited.manager.spawn({ parentSessionId: unlimitedRoot.id, parentAgentId: 'root', brief: '不限预算' });
  const unlimitedTask = await waitTaskTerminal(unlimited, unlimitedSpawn.jobId);
  assert.equal(unlimitedTask.state, 'done');
  assert.equal(unlimitedTask.budgetExceeded, false);
  assert.equal(unlimitedTask.tokenBudget, 0);
  assert.equal(unlimitedTask.tokensRemaining, null);
  assert.equal(unlimited.requests.length, 2);

  // 根会话：manager 已把子代理预算设为 1000，但根 run 不传预算。
  const rootEnv = await setupService(() => makeResponse('根完成', { usage: usageOf(500000, 50000, 0) }), {
    tokenBudget: 1000
  });
  t.after(() => { try { rootEnv.manager.dispose(); } catch (_e) {} try { rootEnv.service.dispose(); } catch (_e2) {} });
  const root = await initRoot(rootEnv);
  const sent = await rootEnv.service.sendMessage(root.id, '你好');
  const rootResult = await sent.promise;
  assert.equal(rootResult.status, 'done');
  assert.equal(rootResult.finalText, '根完成');
  assert.equal(rootResult.error, null);
  assert.equal(rootEnv.requests.length, 1);
});

test('压缩摘要请求 usage 计入 step 级预算：摘要撑满后不发主请求，保留已有结果', async (t) => {
  const longBrief = '预算压缩测试'.repeat(350);
  const longAnswer = '长助手回答'.repeat(700);
  const env = await setupService((request, n) => {
    if (isSummaryRequest(request)) {
      return makeResponse('AUTO CHECKPOINT', { usage: usageOf(900, 100, 0) });
    }
    if (n === 1) {
      return makeResponse(longAnswer, { usage: usageOf(4000, 500, 0) });
    }
    return makeResponse('不应到达的主请求', { usage: usageOf(10, 10, 0) });
  }, {
    tokenBudget: 5000,
    contextWindow: 5000,
    compactionOptions: {
      headroomTokens: 200,
      maxSummaryTokens: 500,
      retainRatio: 0.16,
      compactionRetries: 0
    }
  });
  t.after(() => { try { env.manager.dispose(); } catch (_e) {} try { env.service.dispose(); } catch (_e2) {} });
  const root = await initRoot(env);
  const spawned = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: longBrief });
  const firstTask = await waitTaskTerminal(env, spawned.jobId);
  assert.equal(firstTask.state, 'done');
  assert.equal(firstTask.tokensUsed, 4500);
  assert.equal(env.requests.length, 1);

  // 第二次 run 开头自动压缩旧历史；摘要请求 usage 使累计 4500 + 1000 达到预算 5000。
  const sent = await env.service.sendMessage(spawned.sessionId, '继续', {
    agentId: spawned.agentId,
    depth: 1,
    subagent: true
  });
  const result = await sent.promise;
  assert.equal(result.status, 'error');
  assert.equal(result.error.reason, 'token_budget');
  const events = await env.store.listEvents(spawned.sessionId);
  const summaries = events.filter((e) => e.type === 'compaction.summary');
  assert.equal(summaries.length, 1);
  assert.ok(summaries[0].data.usage && summaries[0].data.usage.promptTokens === 900);
  const nonSummaryRequests = env.requests.filter((r) => !isSummaryRequest(r));
  assert.equal(nonSummaryRequests.length, 1);
  assert.equal(env.requests.length, 2);
  await waitFor(async () => {
    const task = env.manager.getTask(spawned.jobId);
    return task && task.state === 'error';
  });
  const task = env.manager.getTask(spawned.jobId);
  assert.equal(task.error.reason, 'token_budget');
  assert.equal(task.error.budgetBasis, 'effective');
  assert.equal(task.tokensUsed, 5500);
  assert.equal(task.tokensRemaining, 0);
  assert.equal(task.budgetExceeded, true);
  assert.equal(task.hasResult, true);
  assert.ok(task.resultSummary.includes('长助手回答'));
});

test('hydrate 不重置累计预算；刷新后直接续跑仍按事件累计在 step 级停止', async (t) => {
  const env = await setupService((request, n) => (
    n === 1
      ? makeResponse('首轮结果', { usage: usageOf(50, 30, 100) })
      : makeResponse('续跑结果', { usage: usageOf(20, 10, 0) })
  ), { tokenBudget: 100 });
  t.after(() => { try { env.manager.dispose(); } catch (_e) {} try { env.service.dispose(); } catch (_e2) {} });
  const root = await initRoot(env);
  const spawned = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'hydrate 测试' });
  await waitTaskTerminal(env, spawned.jobId);
  await waitFor(async () => {
    const s = await env.store.getSession(spawned.sessionId);
    return !!(s && s.meta && s.meta.subagent && s.meta.subagent.usage);
  });
  assert.equal(env.manager.getTask(spawned.jobId).tokensUsed, 80);
  env.manager.dispose();

  const manager2 = env.AG.createSubagentManager({
    store: env.store,
    service: env.service,
    tokenBudget: 100,
    timeBudgetMs: 60000,
    maxTurnsPerChild: 4,
    maxChildrenPerParent: 4,
    cancelTimeoutMs: 100
  });
  t.after(() => { try { manager2.dispose(); } catch (_e) {} });
  await manager2.hydrate();
  const hydrated = manager2.getTask(spawned.jobId);
  assert.equal(hydrated.state, 'done');
  assert.equal(hydrated.tokenBudget, 100);
  assert.equal(hydrated.tokensUsed, 80);
  assert.equal(hydrated.tokensRemaining, 20);
  assert.equal(hydrated.budgetBasis, 'effective');
  assert.equal(hydrated.hasResult, true);
  assert.equal(hydrated.resultSummary, '首轮结果');

  // 直接（绕过 manager 续跑拒绝）发起下一 run：事件里累计 80 仍在，
  // 新 step 后累计 80 + 20 + 10 = 110 >= 100，step 级预算停止且保留结果。
  const sent = await env.service.sendMessage(spawned.sessionId, '继续', {
    agentId: spawned.agentId,
    depth: 1,
    subagent: true
  });
  const result = await sent.promise;
  assert.equal(result.status, 'error');
  assert.equal(result.error.reason, 'token_budget');
  assert.equal(result.finalText, '续跑结果');
  await waitFor(async () => {
    const task = manager2.getTask(spawned.jobId);
    return task && task.state === 'error';
  });
  const after = manager2.getTask(spawned.jobId);
  assert.equal(after.error.reason, 'token_budget');
  assert.equal(after.error.budgetBasis, 'effective');
  assert.equal(after.tokensUsed, 110);
  assert.equal(after.tokensRemaining, 0);
  assert.equal(after.budgetExceeded, true);
  assert.equal(after.hasResult, true);
  assert.equal(after.resultSummary, '续跑结果');
});
