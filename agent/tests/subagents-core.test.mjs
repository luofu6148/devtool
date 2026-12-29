import test from 'node:test';
import assert from 'node:assert';
import { loadAgent } from './_load-agent.mjs';

const FILES = ['util.js', 'session-store.js', 'subagents.js', 'tools/native/subagents.js'];

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitFor(fn, timeoutMs = 1500) {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await sleep(5);
  }
}

async function waitForAsync(fn, timeoutMs = 1500) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - started > timeoutMs) throw new Error('waitForAsync timeout');
    await sleep(5);
  }
}

/*
 * 只实现 manager 用到的 AgentService 面：
 * on/off/emit/sendMessage/stop/getContext/notifySubagentFinished/notifyAgentMessage。
 * sendMessage 默认立即返回 running；forceQueue=true 时返回 queued，测试可手动 emit run 事件。
 */
function makeFakeService() {
  const listeners = Object.create(null);
  const calls = {
    sendMessage: [],
    stop: [],
    notifyFinished: [],
    notifyAgent: [],
    getContext: [],
    clearInbox: [],
    clearQueue: [],
    markStopped: [],
    emits: []
  };
  const stoppedSet = new Set();
  const behavior = {
    forceQueue: false,
    sendMessageError: null,
    getContext: null,
    onStop: null,
    notifyAgentResult: null,
    notifyFinishedResult: null
  };
  let runSeq = 0;

  const service = {
    calls,
    behavior,
    on(name, fn) {
      (listeners[name] = listeners[name] || []).push(fn);
      return function () { service.off(name, fn); };
    },
    off(name, fn) {
      const arr = listeners[name] || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    emit(name, payload) {
      calls.emits.push({ name, payload });
      const arr = (listeners[name] || []).slice();
      for (const fn of arr) {
        try { fn(payload); } catch (_e) {}
      }
    },
    listenerCount(name) {
      return (listeners[name] || []).length;
    },
    async sendMessage(sessionId, content, opts) {
      if (behavior.sendMessageError) throw behavior.sendMessageError;
      const call = { sessionId, content, opts };
      calls.sendMessage.push(call);
      if (behavior.forceQueue) {
        call.result = { queued: true, queueId: 'q_' + (++runSeq) };
        return call.result;
      }
      runSeq += 1;
      call.result = { queued: false, runId: 'run_' + runSeq, promise: Promise.resolve() };
      return call.result;
    },
    stop(sessionId) {
      calls.stop.push(sessionId);
      if (typeof behavior.onStop === 'function') behavior.onStop(sessionId);
      return true;
    },
    async getContext(sessionId) {
      calls.getContext.push(sessionId);
      if (typeof behavior.getContext === 'function') return behavior.getContext(sessionId);
      if (behavior.getContext && typeof behavior.getContext === 'object') return behavior.getContext;
      return {
        usage: {
          session: {
            promptTokens: 10,
            outputTokens: 5,
            totalTokens: 15,
            cacheReadTokens: 4,
            cacheHitRate: 0.4
          },
          agents: []
        },
        cache: { hitRate: 0.4, cacheReadTokens: 4, available: true }
      };
    },
    async notifySubagentFinished(notice) {
      calls.notifyFinished.push(notice);
      if (behavior.notifyFinishedResult && behavior.notifyFinishedResult.ok === false) {
        return behavior.notifyFinishedResult;
      }
      return { ok: true };
    },
    async notifyAgentMessage(notice) {
      calls.notifyAgent.push(notice);
      if (behavior.notifyAgentResult && behavior.notifyAgentResult.ok === false) {
        return behavior.notifyAgentResult;
      }
      return { ok: true };
    },
    clearInboxSession(sessionId, reason) {
      calls.clearInbox.push({ sessionId, reason });
      return 0;
    },
    clearSessionQueue(sessionId, reason) {
      calls.clearQueue.push({ sessionId, reason });
      return 0;
    },
    markSubagentStopped(sessionId, stopped) {
      calls.markStopped.push({ sessionId, stopped: stopped === true });
      if (stopped === true) stoppedSet.add(String(sessionId));
      else stoppedSet.delete(String(sessionId));
      return stoppedSet.has(String(sessionId));
    },
    isSubagentStopped(sessionId) {
      return stoppedSet.has(String(sessionId));
    }
  };
  return service;
}

async function setup(managerOptions = {}, fakeOptions = {}) {
  const { AG } = loadAgent(FILES);
  const store = AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const service = makeFakeService();
  Object.assign(service.behavior, fakeOptions);
  const manager = AG.createSubagentManager(Object.assign({
    store,
    service,
    timeBudgetMs: 60000,
    tokenBudget: 1000000,
    cancelTimeoutMs: 100,
    maxChildrenPerParent: 2
  }, managerOptions));
  return { AG, store, service, manager };
}

async function initRoot(env, input = {}) {
  return env.store.createSession(Object.assign({ title: '根会话' }, input));
}

async function eventsOf(env, sessionId, type) {
  const events = await env.store.listEvents(sessionId);
  return type ? events.filter((ev) => ev.type === type) : events;
}

test('spawn: 创建子会话、父 subagent.started、立即返回与 sendMessage opts', async (t) => {
  const env = await setup();
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const brief = '分析仓库并汇报';

  const result = await env.manager.spawn({
    parentSessionId: root.id,
    parentAgentId: 'root',
    brief,
    title: '仓库分析'
  });

  assert.equal(result.ok, true);
  assert.ok(result.jobId.startsWith('subjob_'));
  assert.ok(result.agentId.startsWith('sub_'));
  assert.equal(result.mode, 'spawn');
  assert.equal(result.title, '仓库分析');
  assert.equal(result.state, 'running');

  const child = await env.store.getSession(result.sessionId);
  assert.equal(child.parentSessionId, root.id);
  assert.equal(child.depth, 1);
  assert.equal(child.rootSessionId, root.id);
  assert.equal(child.title, '仓库分析');
  assert.equal(child.meta.subagent.mode, 'spawn');
  assert.equal(child.meta.subagent.parentSessionId, root.id);
  assert.equal(child.meta.subagent.parentAgentId, 'root');
  assert.equal(child.meta.subagent.brief, brief);
  assert.equal(child.meta.subagent.title, '仓库分析');
  assert.equal(child.meta.subagent.jobId, result.jobId);
  assert.equal(child.meta.subagent.agentId, result.agentId);
  assert.equal(child.meta.subagent.state, 'queued');
  assert.ok(child.meta.subagent.createdAt);

  const starts = await eventsOf(env, root.id, 'subagent.started');
  assert.equal(starts.length, 1);
  const data = starts[0].data;
  assert.equal(data.jobId, result.jobId);
  assert.equal(data.sessionId, result.sessionId);
  assert.equal(data.agentId, result.agentId);
  assert.equal(data.parentSessionId, root.id);
  assert.equal(data.parentAgentId, 'root');
  assert.equal(data.mode, 'spawn');
  assert.equal(data.title, '仓库分析');
  assert.equal(data.brief, brief);
  assert.equal(data.depth, 1);
  assert.ok(data.createdAt);
  assert.ok(env.service.calls.emits.some((e) =>
    e.name === 'session:event' &&
    e.payload.sessionId === root.id &&
    e.payload.event.type === 'subagent.started'));

  assert.equal(env.service.calls.sendMessage.length, 1);
  const sent = env.service.calls.sendMessage[0];
  assert.equal(sent.sessionId, result.sessionId);
  assert.equal(sent.content, brief);
  assert.equal(sent.opts.agentId, result.agentId);
  assert.equal(sent.opts.depth, 1);
  assert.equal(sent.opts.subagent, true);

  const task = env.manager.getTask(result.jobId);
  assert.equal(task.state, 'running');
  assert.equal(task.sessionId, result.sessionId);
  assert.equal(task.agentId, result.agentId);
  assert.equal(task.mode, 'spawn');
  assert.equal(task.brief, brief);
  assert.equal(env.manager.getChildSessionId(result.jobId), result.sessionId);
  assert.equal(env.manager.getTask('missing_job'), null);
  assert.equal(env.manager.getChildSessionId('missing_job'), null);

  const tasks = env.manager.listTasks(root.id);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].jobId, result.jobId);
  assert.equal(tasks[0].state, 'running');
  assert.ok(!('messages' in tasks[0]));
  assert.equal(tasks[0].turns, 0);

  // 标题默认由 brief 截断
  const longBrief = 'x'.repeat(100);
  const second = await env.manager.spawn({
    parentSessionId: root.id,
    parentAgentId: 'root',
    brief: longBrief
  });
  assert.ok(second.title.length <= 61);
  assert.ok(second.title.endsWith('…'));
});

test('spawn: 子会话继承父会话工作区绑定', async (t) => {
  const env = await setup();
  t.after(() => env.manager.dispose());
  env.service.getWorkspaceBinding = async function () {
    return { spaceId: 'default', rootPath: '/proj' };
  };
  env.service.getWorkspaceGrants = async function () {
    return [{ spaceId: 'logs', rootPath: '/', mode: 'rw' }];
  };
  const root = await initRoot(env, { meta: { agentWorkspace: { spaceId: 'default', rootPath: '/proj' } } });
  const result = await env.manager.spawn({
    parentSessionId: root.id,
    parentAgentId: 'root',
    brief: '继承工作区'
  });
  const child = await env.store.getSession(result.sessionId);
  assert.equal(child.meta.agentWorkspace.spaceId, 'default');
  assert.equal(child.meta.agentWorkspace.rootPath, '/proj');
  assert.equal(child.workspaceId, 'default');
  assert.equal(child.meta.agentWorkspaceGrants.length, 1);
  assert.equal(child.meta.agentWorkspaceGrants[0].spaceId, 'logs');
  assert.equal(child.meta.agentWorkspaceGrants[0].mode, 'read');
});

test('subagent_list / subagent_wait: 列摘要、超时不杀、终态返回', async (t) => {
  const env = await setup({}, { forceQueue: true });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const res = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '等待任务' });
  const defs = env.AG.createSubagentTools({ subagentRef: { manager: env.manager } });
  const listDef = defs.find((d) => d.id === 'subagent.list');
  const waitDef = defs.find((d) => d.id === 'subagent.wait');
  const ctx = { sessionId: root.id, agentId: 'root' };

  const listed = await listDef.run({}, ctx);
  assert.equal(listed.ok, true);
  assert.equal(listed.count, 1);
  assert.equal(listed.tasks[0].jobId, res.jobId);
  assert.equal(listed.tasks[0].state, 'queued');

  const timed = await waitDef.run({ jobId: res.jobId, timeoutMs: 20 }, ctx);
  assert.equal(timed.ok, true);
  assert.equal(timed.timedOut, true);
  assert.equal(timed.tasks[0].state, 'queued');

  env.service.emit('run:start', { sessionId: res.sessionId, runId: 'run_wait' });
  env.service.emit('run:finish', {
    sessionId: res.sessionId, runId: 'run_wait', status: 'done', finalText: '完成', error: null
  });
  await waitFor(() => {
    const task = env.manager.getTask(res.jobId);
    return task && task.state === 'done';
  });
  const waited = await waitDef.run({ jobId: res.jobId, timeoutMs: 1000 }, ctx);
  assert.equal(waited.ok, true);
  assert.equal(waited.timedOut, false);
  assert.equal(waited.tasks[0].state, 'done');
});

test('sendMessage: 已结束队友可在轮次预算内继续，并再次通知父代理', async (t) => {
  const env = await setup({ maxTurnsPerChild: 3, maxChildrenPerParent: 1 }, { forceQueue: true });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const res = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '继续任务' });
  env.service.emit('run:start', { sessionId: res.sessionId, runId: 'run_1' });
  env.service.emit('run:finish', {
    sessionId: res.sessionId, runId: 'run_1', status: 'done', finalText: '第一轮', error: null
  });
  await waitFor(() => env.manager.getTask(res.jobId).state === 'done');
  await waitFor(() => env.service.calls.notifyFinished.length === 1);

  const continued = await env.manager.sendMessage({
    fromSessionId: root.id, fromAgentId: 'root', to: res.agentId, content: '继续'
  });
  assert.equal(continued.ok, true);
  assert.equal(env.manager.getTask(res.jobId).state, 'queued');
  env.service.emit('run:start', { sessionId: res.sessionId, runId: 'run_2' });
  env.service.emit('run:finish', {
    sessionId: res.sessionId, runId: 'run_2', status: 'done', finalText: '第二轮', error: null
  });
  await waitFor(() => env.manager.getTask(res.jobId).state === 'done');
  await waitFor(() => env.service.calls.notifyFinished.length === 2);
  assert.equal(env.manager.getTask(res.jobId).turns, 2);
});

test('用户直接给已结束队友发消息：run:start 自动恢复任务并再次通知', async (t) => {
  const env = await setup({ maxTurnsPerChild: 4, maxChildrenPerParent: 1 }, { forceQueue: true });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const res = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '用户直聊' });
  env.service.emit('run:start', { sessionId: res.sessionId, runId: 'run_u1' });
  env.service.emit('run:finish', {
    sessionId: res.sessionId, runId: 'run_u1', status: 'done', finalText: '第一轮', error: null
  });
  await waitFor(() => env.manager.getTask(res.jobId).state === 'done');
  await waitFor(() => env.service.calls.notifyFinished.length === 1);

  // 用户从 UI 直接发消息：service 不经过 manager，run:start 时任务自动恢复
  env.service.emit('run:start', { sessionId: res.sessionId, runId: 'run_u2' });
  await waitFor(() => env.manager.getTask(res.jobId).state === 'running');
  env.service.emit('run:finish', {
    sessionId: res.sessionId, runId: 'run_u2', status: 'done', finalText: '第二轮', error: null
  });
  await waitFor(() => env.manager.getTask(res.jobId).state === 'done');
  await waitFor(() => env.service.calls.notifyFinished.length === 2);
  assert.equal(env.manager.getTask(res.jobId).turns, 2);
});

test('hydrate: 刷新后保留 meta usage；缺 usage 时回退子会话 context；运行中标记中断并补父事件', async (t) => {
  const env = await setup({ maxTurnsPerChild: 3, maxChildrenPerParent: 2, tokenBudget: 500 });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env, { title: 'done-root' });
  const activeRoot = await initRoot(env, { title: 'active-root' });
  const brokenRoot = await initRoot(env, { title: 'broken-root' });
  const now = new Date().toISOString();
  const doneUsage = {
    promptTokens: 1000, outputTokens: 100, totalTokens: 1100,
    cacheReadTokens: 700, uncachedInputTokens: 300, requestCount: 2
  };
  const doneChild = await env.store.createSession({
    parentSessionId: root.id, title: '已结束队友',
    meta: { subagent: {
      mode: 'spawn', parentSessionId: root.id, parentAgentId: 'root', brief: '旧任务', title: '已结束队友',
      jobId: 'job_hydrate_done', agentId: 'sub_done', createdAt: now, state: 'done', runId: 'run_hydrate_done',
      startedAt: now, finishedAt: now, durationMs: 5, resultSummary: '旧结果', turns: 1, ok: true,
      usage: doneUsage, cache: { hitRate: 0.7, cacheReadTokens: 700, available: true }
    } }
  });
  const activeChild = await env.store.createSession({
    parentSessionId: activeRoot.id, title: '运行中队友',
    meta: { subagent: {
      mode: 'spawn', parentSessionId: activeRoot.id, parentAgentId: 'root', brief: '中断任务', title: '运行中队友',
      jobId: 'job_hydrate_active', agentId: 'sub_active', createdAt: now, state: 'running',
      startedAt: now, finishedAt: null, durationMs: 0, resultSummary: '', turns: 1, ok: false
    } }
  });
  const brokenChild = await env.store.createSession({
    parentSessionId: brokenRoot.id, title: '无上下文队友',
    meta: { subagent: {
      mode: 'spawn', parentSessionId: brokenRoot.id, parentAgentId: 'root', brief: '断上下文任务', title: '无上下文队友',
      jobId: 'job_hydrate_broken', agentId: 'sub_broken', createdAt: now, state: 'running',
      startedAt: now, finishedAt: null, durationMs: 0, resultSummary: '', turns: 1, ok: false
    } }
  });
  const fallbackUsage = {
    promptTokens: 1000, outputTokens: 100, totalTokens: 1100,
    cacheReadTokens: 700, uncachedInputTokens: 300, requestCount: 2
  };
  const fallbackCache = { hitRate: 0.7, cacheReadTokens: 700, available: true };
  env.service.behavior.getContext = (sessionId) => {
    if (sessionId === brokenChild.id) throw new Error('context unavailable');
    if (sessionId === activeChild.id) {
      return { usage: { session: fallbackUsage, agents: [] }, cache: fallbackCache };
    }
    return { usage: { session: { promptTokens: 1, outputTokens: 1 } }, cache: null };
  };

  const first = await env.manager.hydrate();
  assert.equal(first.hydrated, 3);
  // 已完成任务：meta.usage 保留（含 cache/uncached），预算按有效口径计算。
  const doneTask = env.manager.getTask('job_hydrate_done');
  assert.equal(doneTask.state, 'done');
  assert.equal(doneTask.resultSummary, '旧结果');
  assert.equal(doneTask.runId, 'run_hydrate_done');
  assert.equal(doneTask.usage.promptTokens, 1000);
  assert.equal(doneTask.usage.cacheReadTokens, 700);
  assert.equal(doneTask.usage.uncachedInputTokens, 300);
  assert.equal(doneTask.tokensUsed, 400);
  assert.equal(doneTask.tokenBudget, 500);
  assert.equal(doneTask.tokensRemaining, 100);
  assert.equal(doneTask.budgetBasis, 'effective');
  assert.equal(doneTask.budgetExceeded, false);
  // 中断任务：meta 无 usage，回退 service.getContext(sessionId).usage。
  const interrupted = env.manager.getTask('job_hydrate_active');
  assert.equal(interrupted.state, 'error');
  assert.equal(interrupted.error.reason, 'interrupted');
  assert.equal(interrupted.usage.promptTokens, 1000);
  assert.equal(interrupted.usage.cacheReadTokens, 700);
  assert.equal(interrupted.usage.uncachedInputTokens, 300);
  assert.equal(interrupted.tokensUsed, 400);
  assert.equal(interrupted.tokenBudget, 500);
  assert.equal(interrupted.tokensRemaining, 100);
  assert.equal(interrupted.budgetBasis, 'effective');
  assert.equal(interrupted.budgetExceeded, false);
  assert.equal(interrupted.cache.hitRate, 0.7);
  const parentEvents = await eventsOf(env, activeRoot.id, 'subagent.finished');
  assert.equal(parentEvents.length, 1);
  assert.equal(parentEvents[0].data.jobId, 'job_hydrate_active');
  assert.equal(parentEvents[0].data.state, 'error');
  assert.equal(parentEvents[0].data.usage.promptTokens, 1000);
  assert.equal(parentEvents[0].data.usage.cacheReadTokens, 700);
  assert.equal(parentEvents[0].data.usage.uncachedInputTokens, 300);
  assert.equal(parentEvents[0].data.tokensUsed, 400);
  assert.equal(parentEvents[0].data.tokenBudget, 500);
  assert.equal(parentEvents[0].data.tokensRemaining, 100);
  assert.equal(parentEvents[0].data.budgetBasis, 'effective');
  assert.equal(parentEvents[0].data.budgetExceeded, false);
  assert.equal(parentEvents[0].data.cache.hitRate, 0.7);

  // 回退读取失败不阻断 hydrate：仍按中断收尾，预算字段按 0 已用展示。
  const brokenTask = env.manager.getTask('job_hydrate_broken');
  assert.equal(brokenTask.state, 'error');
  assert.equal(brokenTask.error.reason, 'interrupted');
  assert.equal(brokenTask.usage, null);
  assert.equal(brokenTask.tokensUsed, 0);
  assert.equal(brokenTask.tokensRemaining, 500);
  assert.equal(brokenTask.budgetBasis, 'effective');
  assert.equal(brokenTask.budgetExceeded, false);
  const brokenEvents = await eventsOf(env, brokenRoot.id, 'subagent.finished');
  assert.equal(brokenEvents.length, 1);
  assert.equal(brokenEvents[0].data.usage, null);
  assert.equal(brokenEvents[0].data.tokensUsed, 0);
  assert.equal(brokenEvents[0].data.tokensRemaining, 500);
  assert.equal(brokenEvents[0].data.budgetBasis, 'effective');

  // 仅缺 usage 的子代理会话调用 getContext；已有 meta.usage 与根会话不调用。
  assert.equal(env.service.calls.getContext.includes(doneChild.id), false);
  assert.equal(env.service.calls.getContext.includes(activeChild.id), true);
  assert.equal(env.service.calls.getContext.includes(brokenChild.id), true);
  assert.equal(env.service.calls.getContext.includes(root.id), false);
  assert.equal(env.service.calls.getContext.includes(activeRoot.id), false);

  const second = await env.manager.hydrate();
  assert.equal(second.hydrated, 0);

  const continued = await env.manager.sendMessage({
    fromSessionId: root.id, fromAgentId: 'root', to: 'sub_done', content: '刷新后继续'
  });
  assert.equal(continued.ok, true);
  assert.equal(continued.tokensUsed, 400);
  assert.equal(continued.tokensRemaining, 100);
  assert.equal(continued.budgetBasis, 'effective');
  assert.equal(env.manager.getTask('job_hydrate_done').state, 'queued');
  assert.equal(activeChild.parentSessionId, activeRoot.id);
  assert.equal(doneChild.parentSessionId, root.id);
  assert.equal(brokenChild.parentSessionId, brokenRoot.id);
});

test('run:start: queued → running、父 subagent.updated，turns 计数', async (t) => {
  const env = await setup({}, { forceQueue: true });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const res = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '排队任务' });
  assert.equal(res.state, 'queued');
  assert.equal(env.manager.getTask(res.jobId).state, 'queued');

  env.service.emit('run:start', { sessionId: res.sessionId, runId: 'run_q1', agentId: res.agentId, depth: 1 });
  await waitFor(() => env.manager.getTask(res.jobId).state === 'running');
  const task = env.manager.getTask(res.jobId);
  assert.equal(task.runId, 'run_q1');
  assert.ok(task.startedAt);
  assert.equal(task.turns, 1);

  await waitForAsync(async () => {
    const evs = await eventsOf(env, root.id, 'subagent.updated');
    return evs.length === 1;
  });
  const updates = await eventsOf(env, root.id, 'subagent.updated');
  assert.equal(updates[0].data.jobId, res.jobId);
  assert.equal(updates[0].data.state, 'running');
  assert.equal(updates[0].data.runId, 'run_q1');
  assert.ok(updates[0].data.startedAt);
  assert.ok(env.service.calls.emits.some((e) =>
    e.name === 'session:event' &&
    e.payload.sessionId === root.id &&
    e.payload.event.type === 'subagent.updated'));

  await waitForAsync(async () => {
    const child = await env.store.getSession(res.sessionId);
    return child && child.meta && child.meta.subagent && child.meta.subagent.state === 'running';
  });

  // 重复 run:start 不重复计 turn
  env.service.emit('run:start', { sessionId: res.sessionId, runId: 'run_q1', agentId: res.agentId, depth: 1 });
  await sleep(15);
  assert.equal(env.manager.getTask(res.jobId).turns, 1);
});

test('限制: maxDepth 按父会话 depth 计算，默认阻止子代理再派生', async (t) => {
  const env = await setup({ maxDepth: 1 });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const child = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '子任务' });
  await assert.rejects(
    env.manager.spawn({ parentSessionId: child.sessionId, parentAgentId: child.agentId, brief: '孙任务' }),
    (e) => e.code === 'EINVAL' && e.reason === 'max_depth'
  );

  const env2 = await setup({ maxDepth: 2 });
  t.after(() => env2.manager.dispose());
  const root2 = await initRoot(env2);
  const child2 = await env2.manager.spawn({ parentSessionId: root2.id, parentAgentId: 'root', brief: '子任务' });
  const grand = await env2.manager.spawn({
    parentSessionId: child2.sessionId,
    parentAgentId: child2.agentId,
    brief: '孙任务'
  });
  const grandSession = await env2.store.getSession(grand.sessionId);
  assert.equal(grandSession.depth, 2);
  assert.equal(grandSession.rootSessionId, root2.id);
  await assert.rejects(
    env2.manager.spawn({ parentSessionId: grand.sessionId, parentAgentId: grand.agentId, brief: '曾孙任务' }),
    (e) => e.code === 'EINVAL' && e.reason === 'max_depth'
  );

  const env3 = await setup({ maxDepth: 0 });
  t.after(() => env3.manager.dispose());
  const root3 = await initRoot(env3);
  await assert.rejects(
    env3.manager.spawn({ parentSessionId: root3.id, parentAgentId: 'root', brief: '任务' }),
    (e) => e.code === 'EINVAL' && e.reason === 'max_depth'
  );
});

test('限制: maxChildrenPerParent 统计 queued/running，终结后释放槽位', async (t) => {
  const env = await setup({ maxChildrenPerParent: 2 }, { forceQueue: true });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'A' });
  assert.equal(a.state, 'queued');

  env.service.behavior.forceQueue = false;
  const b = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'B' });
  assert.equal(b.state, 'running');

  await assert.rejects(
    env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'C' }),
    (e) => e.code === 'ELIMIT' && e.reason === 'subagent_limit'
  );

  env.service.emit('run:start', { sessionId: a.sessionId, runId: 'run_a' });
  await waitFor(() => env.manager.getTask(a.jobId).state === 'running');
  env.service.emit('run:finish', {
    sessionId: a.sessionId,
    runId: 'run_a',
    status: 'done',
    finalText: 'A完成',
    error: null
  });
  await waitFor(() => env.manager.getTask(a.jobId).state === 'done');

  const c = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'C' });
  assert.equal(c.ok, true);
});

test('限制: maxTurnsPerChild 按 run 次数拒绝 send_message（含已排队轮次）', async (t) => {
  const env = await setup({ maxTurnsPerChild: 1, maxChildrenPerParent: 1 }, { forceQueue: true });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'A' });

  await assert.rejects(
    env.manager.sendMessage({ fromSessionId: root.id, fromAgentId: 'root', to: a.agentId, content: 'hi' }),
    (e) => e.code === 'ELIMIT' && e.reason === 'child_turn_limit'
  );

  env.service.emit('run:start', { sessionId: a.sessionId, runId: 'run_a' });
  await waitFor(() => env.manager.getTask(a.jobId).turns === 1);
  await assert.rejects(
    env.manager.sendMessage({ fromSessionId: root.id, fromAgentId: 'root', to: a.agentId, content: 'again' }),
    (e) => e.code === 'ELIMIT' && e.reason === 'child_turn_limit'
  );

  const env2 = await setup({ maxTurnsPerChild: 2, maxChildrenPerParent: 1 }, { forceQueue: true });
  t.after(() => env2.manager.dispose());
  const root2 = await initRoot(env2);
  const b = await env2.manager.spawn({ parentSessionId: root2.id, parentAgentId: 'root', brief: 'B' });
  const ok = await env2.manager.sendMessage({
    fromSessionId: root2.id,
    fromAgentId: 'root',
    to: b.agentId,
    content: 'one'
  });
  assert.equal(ok.ok, true);
  await assert.rejects(
    env2.manager.sendMessage({ fromSessionId: root2.id, fromAgentId: 'root', to: b.agentId, content: 'two' }),
    (e) => e.code === 'ELIMIT' && e.reason === 'child_turn_limit'
  );
});

test('限制: maxTurnsPerChild 默认 0（不限），可继续超过旧默认 4 轮', async (t) => {
  const env = await setup({ maxTurnsPerChild: undefined, maxChildrenPerParent: 1, maxMessagesPerPair: 10 }, { forceQueue: true });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '默认轮次不限' });
  for (let i = 0; i < 5; i++) {
    const r = await env.manager.sendMessage({
      fromSessionId: root.id, fromAgentId: 'root', to: a.agentId, content: '继续 ' + i
    });
    assert.equal(r.ok, true, '第 ' + (i + 1) + ' 次继续应被允许');
  }
});

test('fork: 只复制父会话已完成边界历史，排除当前 open run，保留工具配对', async (t) => {
  const env = await setup();
  t.after(() => env.manager.dispose());
  const root = await initRoot(env, { title: 'fork根' });

  await env.store.appendEvent(root.id, { type: 'run.started', runId: 'pr1', data: { agentId: 'root', depth: 0 } });
  await env.store.appendEvent(root.id, {
    type: 'user.message',
    runId: 'pr1',
    data: { content: '旧问题' }
  });
  await env.store.appendEvent(root.id, {
    type: 'assistant.message',
    runId: 'pr1',
    data: {
      content: '查文件',
      reasoning: '想',
      toolCalls: [{ callId: 'call_1', name: 'read', arguments: { path: 'a.js' } }],
      finishReason: 'tool_calls',
      usage: { promptTokens: 100, outputTokens: 20, totalTokens: 120 }
    }
  });
  await env.store.appendEvent(root.id, {
    type: 'tool.result',
    runId: 'pr1',
    callId: 'call_1',
    name: 'read',
    content: '文件内容',
    ok: true,
    error: null,
    data: { result: { big: 'BIG' }, meta: { durationMs: 9 } }
  });
  await env.store.appendEvent(root.id, {
    type: 'assistant.message',
    runId: 'pr1',
    data: {
      content: '旧回答',
      reasoning: '',
      toolCalls: [],
      finishReason: 'stop',
      usage: { promptTokens: 130, outputTokens: 10, totalTokens: 140 }
    }
  });
  await env.store.appendEvent(root.id, {
    type: 'run.finished',
    runId: 'pr1',
    status: 'done',
    error: null,
    data: { status: 'done' }
  });

  // 当前进行中的 open run：不应被 fork 带入
  await env.store.appendEvent(root.id, { type: 'run.started', runId: 'open1', data: { agentId: 'root', depth: 0 } });
  await env.store.appendEvent(root.id, {
    type: 'user.message',
    runId: 'open1',
    data: { content: '进行中的问题' }
  });
  await env.store.appendEvent(root.id, {
    type: 'assistant.message',
    runId: 'open1',
    data: {
      content: '进行中的回复',
      reasoning: '',
      toolCalls: [],
      finishReason: 'stop',
      usage: { promptTokens: 1, outputTokens: 1, totalTokens: 2 }
    }
  });
  await env.store.appendEvent(root.id, {
    type: 'tool.result',
    runId: 'open1',
    callId: 'call_open',
    name: 'read',
    content: '进行中工具',
    ok: true
  });

  const res = await env.manager.fork({
    parentSessionId: root.id,
    parentAgentId: 'root',
    brief: '继续任务',
    title: 'Fork任务'
  });
  assert.equal(res.mode, 'fork');
  const child = await env.store.getSession(res.sessionId);
  assert.equal(child.parentSessionId, root.id);
  assert.equal(child.depth, 1);
  assert.equal(child.rootSessionId, root.id);
  assert.equal(child.meta.subagent.mode, 'fork');

  const seedEvents = await env.store.listEvents(res.sessionId);
  assert.equal(seedEvents.length, 4);
  assert.ok(seedEvents.every((ev) => ev.forked === true));
  assert.ok(seedEvents.every((ev) => ev.type !== 'run.started' && ev.type !== 'run.finished'));
  const toolSeed = seedEvents.find((ev) => ev.type === 'tool.result');
  assert.equal(toolSeed.data, null);

  const proj = env.AG.projectEvents(seedEvents);
  assert.deepEqual(proj.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.deepEqual(proj.messages.filter((m) => m.role === 'user').map((m) => m.content), ['旧问题']);
  assert.equal(proj.messages[1].toolCalls[0].callId, 'call_1');
  assert.equal(proj.messages[2].toolCallId, 'call_1');
  assert.equal(proj.messages[2].content, '文件内容');
  assert.equal(proj.messages[2].ok, true);
  assert.equal(proj.messages[1].usage, null);
  assert.equal(proj.messages[3].usage, null);
  assert.ok(JSON.stringify(proj.messages).indexOf('进行中') < 0);
  assert.ok(JSON.stringify(proj.messages).indexOf('BIG') < 0);
  assert.ok(proj.messages.every((m) => m.runId === undefined));

  const starts = await eventsOf(env, root.id, 'subagent.started');
  assert.equal(starts[starts.length - 1].data.mode, 'fork');
  assert.equal(starts[starts.length - 1].data.depth, 1);

  const sentCalls = env.service.calls.sendMessage;
  const sent = sentCalls[sentCalls.length - 1];
  assert.equal(sent.sessionId, res.sessionId);
  assert.equal(sent.content, '继续任务');
  assert.equal(sent.opts.subagent, true);
  assert.equal(sent.opts.depth, 1);

  // 后续 brief 正常进入子会话，排在 fork 种子之后
  await env.store.appendEvent(res.sessionId, {
    type: 'user.message',
    runId: 'child_run',
    data: { content: '继续任务' }
  });
  const afterProj = env.AG.projectEvents(await env.store.listEvents(res.sessionId));
  assert.equal(afterProj.messages.length, 5);
  assert.equal(afterProj.messages[4].role, 'user');
  assert.equal(afterProj.messages[4].content, '继续任务');
});

test('fork: 父历史为空时等同 spawn 历史但 mode=fork', async (t) => {
  const env = await setup();
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const res = await env.manager.fork({ parentSessionId: root.id, parentAgentId: 'root', brief: '空历史 fork' });
  assert.equal(res.mode, 'fork');
  assert.equal((await env.store.listEvents(res.sessionId)).length, 0);
  const starts = await eventsOf(env, root.id, 'subagent.started');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].data.mode, 'fork');
  assert.equal(starts[0].data.depth, 1);
});

test('run:finish: finalText 摘要、usage/cache、通知只一次；错误状态与截断', async (t) => {
  const env = await setup();
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);

  env.service.behavior.forceQueue = true;
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'A任务', title: '任务' });
  env.service.emit('run:start', { sessionId: a.sessionId, runId: 'run_1' });
  await waitFor(() => env.manager.getTask(a.jobId).state === 'running');
  env.service.emit('run:finish', {
    sessionId: a.sessionId,
    runId: 'run_1',
    status: 'done',
    finalText: '子代理结果',
    error: null
  });
  await waitFor(() => env.service.calls.notifyFinished.length === 1);

  const notice = env.service.calls.notifyFinished[0];
  assert.equal(notice.parentSessionId, root.id);
  assert.equal(notice.parentAgentId, 'root');
  assert.equal(notice.jobId, a.jobId);
  assert.equal(notice.childSessionId, a.sessionId);
  assert.equal(notice.agentId, a.agentId);
  assert.equal(notice.mode, 'spawn');
  assert.equal(notice.title, '任务');
  assert.equal(notice.state, 'done');
  assert.equal(notice.ok, true);
  assert.equal(notice.resultSummary, '子代理结果');
  assert.equal(notice.error, null);
  assert.equal(notice.usage.promptTokens, 10);
  assert.equal(notice.usage.totalTokens, 15);
  assert.equal(notice.cache.cacheReadTokens, 4);
  assert.ok(notice.startedAt);
  assert.ok(notice.finishedAt);
  assert.ok(notice.durationMs >= 0);
  assert.ok(notice.text.includes('子代理结果'));
  assert.ok(notice.text.includes(a.jobId));

  const task = env.manager.getTask(a.jobId);
  assert.equal(task.state, 'done');
  assert.equal(task.resultSummary, '子代理结果');
  assert.equal(task.turns, 1);
  assert.equal(task.usage.totalTokens, 15);
  assert.equal(task.cache.cacheReadTokens, 4);

  await waitForAsync(async () => {
    const child = await env.store.getSession(a.sessionId);
    return child && child.meta && child.meta.subagent && child.meta.subagent.state === 'done';
  });
  const child = await env.store.getSession(a.sessionId);
  assert.equal(child.meta.subagent.resultSummary, '子代理结果');
  assert.equal(child.meta.subagent.turns, 1);
  assert.equal(child.meta.subagent.usage.totalTokens, 15);
  assert.ok(child.meta.subagent.finishedAt);

  // 重复 run:finish 不再通知
  env.service.emit('run:finish', {
    sessionId: a.sessionId,
    runId: 'run_1',
    status: 'done',
    finalText: '又一次',
    error: null
  });
  await sleep(20);
  assert.equal(env.service.calls.notifyFinished.length, 1);

  // 错误状态
  env.service.behavior.forceQueue = false;
  const b = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'B任务' });
  env.service.emit('run:start', { sessionId: b.sessionId, runId: 'run_b' });
  await waitFor(() => env.manager.getTask(b.jobId).turns === 1);
  env.service.emit('run:finish', {
    sessionId: b.sessionId,
    runId: 'run_b',
    status: 'error',
    finalText: '',
    error: { code: 'EIO', message: 'boom' }
  });
  await waitFor(() => env.service.calls.notifyFinished.length === 2);
  const n2 = env.service.calls.notifyFinished[1];
  assert.equal(n2.state, 'error');
  assert.equal(n2.ok, false);
  assert.equal(n2.error.code, 'EIO');
  assert.equal(n2.resultSummary, '');
  assert.ok(n2.text.includes('boom'));
  assert.equal(env.manager.getTask(b.jobId).state, 'error');

  // resultSummary 截断到 4000 字符
  const c = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'C任务' });
  env.service.emit('run:start', { sessionId: c.sessionId, runId: 'run_c' });
  await waitFor(() => env.manager.getTask(c.jobId).turns === 1);
  env.service.emit('run:finish', {
    sessionId: c.sessionId,
    runId: 'run_c',
    status: 'done',
    finalText: 'y'.repeat(5000),
    error: null
  });
  await waitFor(() => env.service.calls.notifyFinished.length === 3);
  const n3 = env.service.calls.notifyFinished[2];
  assert.equal(n3.resultSummary.length, 4000);
  assert.equal(env.manager.getTask(c.jobId).resultSummary.length, 4000);
});

test('cancel: queued/running、幂等、用户取消只通知一次、超时兜底', async (t) => {
  const env = await setup({ maxChildrenPerParent: 3, cancelTimeoutMs: 40 }, { forceQueue: true });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);

  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'queued' });
  const resA = await env.manager.cancel(a.jobId);
  assert.equal(resA.ok, true);
  assert.equal(resA.alreadyFinished, false);
  assert.equal(resA.state, 'cancelled');
  assert.ok(env.service.calls.stop.includes(a.sessionId));
  assert.equal(env.service.calls.notifyFinished.length, 1);
  assert.equal(env.service.calls.notifyFinished[0].state, 'cancelled');
  assert.equal(env.manager.getTask(a.jobId).state, 'cancelled');

  const again = await env.manager.cancel(a.jobId);
  assert.equal(again.ok, true);
  assert.equal(again.alreadyFinished, true);
  assert.equal(again.state, 'cancelled');
  assert.equal(env.service.calls.notifyFinished.length, 1);

  // running：stop 触发 run:finish（cancelled）
  env.service.behavior.forceQueue = false;
  const b = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'running' });
  env.service.behavior.onStop = (sid) => {
    if (sid !== b.sessionId) return;
    env.service.emit('run:finish', {
      sessionId: sid,
      runId: 'run_b',
      status: 'cancelled',
      error: { code: 'EABORT', message: '运行已取消', aborted: true, reason: 'user' },
      finalText: ''
    });
  };
  const resB = await env.manager.cancel(b.jobId);
  assert.equal(resB.state, 'cancelled');
  assert.equal(env.service.calls.notifyFinished.length, 2);
  assert.equal(env.service.calls.notifyFinished[1].state, 'cancelled');
  assert.equal(env.manager.getTask(b.jobId).state, 'cancelled');

  // running：stop 没有 run:finish 时超时兜底 finalize并通知
  env.service.behavior.onStop = null;
  const c = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'fallback' });
  const resC = await env.manager.cancel(c.jobId, { byModel: true });
  assert.equal(resC.state, 'cancelled');
  assert.equal(env.service.calls.notifyFinished.length, 3);
  const n3 = env.service.calls.notifyFinished[2];
  assert.equal(n3.state, 'cancelled');
  assert.equal(n3.error.reason, 'model_cancel');
  assert.equal(env.manager.getTask(c.jobId).state, 'cancelled');
});

test('sendMessage: 父↔子、兄弟↔兄弟、同根树校验与来源身份文本', async (t) => {
  const env = await setup({ maxChildrenPerParent: 4 });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env, { title: '根1' });
  const otherRoot = await initRoot(env, { title: '根2' });
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'A' });
  const b = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'B' });
  const c = await env.manager.spawn({ parentSessionId: otherRoot.id, parentAgentId: 'root', brief: 'C' });

  const toChild = await env.manager.sendMessage({
    fromSessionId: root.id,
    fromAgentId: 'root',
    to: a.agentId,
    content: 'hello A'
  });
  assert.equal(toChild.ok, true);
  assert.equal(toChild.delivery, 'queued');
  assert.equal(toChild.toAgentId, a.agentId);
  assert.equal(toChild.toSessionId, a.sessionId);
  assert.ok(toChild.messageId);
  let n = env.service.calls.notifyAgent[env.service.calls.notifyAgent.length - 1];
  assert.equal(n.recipientSessionId, a.sessionId);
  assert.equal(n.fromAgentId, 'root');
  assert.equal(n.fromSessionId, root.id);
  assert.equal(n.content, 'hello A');
  assert.equal(n.messageId, toChild.messageId);
  assert.ok(n.text.includes('root'));
  assert.ok(n.text.includes('父代理'));
  assert.ok(n.text.includes('不是用户消息'));
  assert.ok(n.text.includes('hello A'));

  const toParent = await env.manager.sendMessage({
    fromSessionId: a.sessionId,
    fromAgentId: a.agentId,
    to: 'parent',
    content: 'A 完成'
  });
  assert.equal(toParent.toAgentId, 'root');
  assert.equal(toParent.toSessionId, root.id);
  n = env.service.calls.notifyAgent[env.service.calls.notifyAgent.length - 1];
  assert.equal(n.recipientSessionId, root.id);
  assert.equal(n.fromSessionId, a.sessionId);
  assert.ok(n.text.includes(a.agentId));
  assert.ok(n.text.includes('子代理'));
  assert.ok(n.text.includes('不是用户消息'));

  // 子代理用父 agentId 寻址
  const toParentById = await env.manager.sendMessage({
    fromSessionId: a.sessionId,
    fromAgentId: a.agentId,
    to: 'root',
    content: '再确认'
  });
  assert.equal(toParentById.toSessionId, root.id);
  assert.equal(toParentById.toAgentId, 'root');

  const toSibling = await env.manager.sendMessage({
    fromSessionId: a.sessionId,
    fromAgentId: a.agentId,
    to: b.agentId,
    content: 'hi B'
  });
  assert.equal(toSibling.toSessionId, b.sessionId);
  assert.equal(toSibling.toAgentId, b.agentId);
  n = env.service.calls.notifyAgent[env.service.calls.notifyAgent.length - 1];
  assert.equal(n.recipientSessionId, b.sessionId);
  assert.equal(n.fromAgentId, a.agentId);
  assert.ok(n.text.includes(a.agentId));
  assert.ok(n.text.includes('子代理'));

  const siblingBack = await env.manager.sendMessage({
    fromSessionId: b.sessionId,
    fromAgentId: b.agentId,
    to: a.agentId,
    content: 'hi A'
  });
  assert.equal(siblingBack.toSessionId, a.sessionId);
  assert.equal(siblingBack.toAgentId, a.agentId);

  await assert.rejects(
    env.manager.sendMessage({ fromSessionId: root.id, fromAgentId: 'root', to: 'ghost_agent', content: 'x' }),
    (e) => e.code === 'ENOENT'
  );
  await assert.rejects(
    env.manager.sendMessage({ fromSessionId: a.sessionId, fromAgentId: a.agentId, to: c.agentId, content: 'x' }),
    (e) => e.code === 'ENOENT'
  );
  await assert.rejects(
    env.manager.sendMessage({ fromSessionId: a.sessionId, fromAgentId: a.agentId, to: a.agentId, content: 'x' }),
    (e) => e.code === 'EINVAL' && e.reason === 'self_message'
  );
  await assert.rejects(
    env.manager.sendMessage({ fromSessionId: root.id, fromAgentId: 'root', to: a.agentId, content: '   ' }),
    (e) => e.code === 'EINVAL'
  );
  await assert.rejects(
    env.manager.sendMessage({
      fromSessionId: root.id,
      fromAgentId: 'root',
      to: a.agentId,
      content: 'z'.repeat(4001)
    }),
    (e) => e.code === 'ELIMIT' && e.reason === 'message_too_long'
  );

  // 已终结子代理可以继续（新一轮 run，受轮次/预算限制）
  env.service.emit('run:finish', {
    sessionId: b.sessionId,
    runId: 'run_b',
    status: 'done',
    finalText: 'B 完成',
    error: null
  });
  await waitFor(() => env.manager.getTask(b.jobId).state === 'done');
  const resumed = await env.manager.sendMessage({
    fromSessionId: root.id, fromAgentId: 'root', to: b.agentId, content: 'late'
  });
  assert.equal(resumed.ok, true);
  const resumedTask = env.manager.getTask(b.jobId);
  assert.equal(resumedTask.state, 'queued');
  assert.equal(resumedTask.turns, 0);
});

test('sendMessage: 每会话消息上限与同对代理连续消息上限', async (t) => {
  const env = await setup({
    maxChildrenPerParent: 1,
    maxTurnsPerChild: 10,
    maxMessagesPerSession: 2,
    maxMessagesPerPair: 10,
    maxMessageChars: 100
  });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'A' });
  const send = (content) => env.manager.sendMessage({
    fromSessionId: root.id,
    fromAgentId: 'root',
    to: a.agentId,
    content
  });
  assert.equal((await send('one')).ok, true);
  assert.equal((await send('two')).ok, true);
  await assert.rejects(send('three'), (e) => e.code === 'ELIMIT' && e.reason === 'message_limit');
  assert.equal(env.service.calls.notifyAgent.length, 2);

  const env2 = await setup({
    maxChildrenPerParent: 1,
    maxTurnsPerChild: 10,
    maxMessagesPerSession: 10,
    maxMessagesPerPair: 2,
    maxMessageChars: 100
  });
  t.after(() => env2.manager.dispose());
  const root2 = await initRoot(env2);
  const b = await env2.manager.spawn({ parentSessionId: root2.id, parentAgentId: 'root', brief: 'B' });
  const send2 = (content) => env2.manager.sendMessage({
    fromSessionId: root2.id,
    fromAgentId: 'root',
    to: b.agentId,
    content
  });
  assert.equal((await send2('one')).ok, true);
  assert.equal((await send2('two')).ok, true);
  await assert.rejects(send2('three'), (e) => e.code === 'ELIMIT' && e.reason === 'message_pair_limit');
});

test('预算: timeBudget 超时停止并通知一次；晚到的 run:finish 不覆盖', async (t) => {
  const env = await setup({ timeBudgetMs: 30, cancelTimeoutMs: 20 });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '慢任务' });
  await waitFor(() => env.service.calls.notifyFinished.length === 1, 1200);
  const notice = env.service.calls.notifyFinished[0];
  assert.equal(notice.state, 'error');
  assert.equal(notice.ok, false);
  assert.equal(notice.error.reason, 'timeout');
  assert.ok(env.service.calls.stop.includes(a.sessionId));
  const task = env.manager.getTask(a.jobId);
  assert.equal(task.state, 'error');
  assert.equal(task.error.reason, 'timeout');
  assert.ok(notice.text.includes('timeout'));
  assert.match(notice.error.message, /超过用户设置的时间上限/);
  assert.equal(task.timeBudgetMs, 30);
  assert.equal(task.timeoutTriggered, true);
  assert.equal(task.timedOut, true);
  // 非 done 收尾：清子会话收件箱/队列并标记 stopped。
  assert.ok(env.service.calls.clearInbox.some((c) => c.sessionId === a.sessionId));
  assert.ok(env.service.calls.clearQueue.some((c) => c.sessionId === a.sessionId));
  assert.ok(env.service.calls.markStopped.some((c) => c.sessionId === a.sessionId && c.stopped === true));

  env.service.emit('run:finish', {
    sessionId: a.sessionId,
    runId: env.manager.getTask(a.jobId).runId,
    status: 'done',
    finalText: 'late',
    error: null
  });
  await sleep(30);
  assert.equal(env.service.calls.notifyFinished.length, 1);
  assert.equal(env.manager.getTask(a.jobId).state, 'error');
});

test('预算: tokenBudget 超额按有效 usage 口径标记 token_budget', async (t) => {
  const env = await setup(
    { tokenBudget: 10, timeBudgetMs: 60000 },
    {
      getContext: {
        usage: { session: { promptTokens: 6, outputTokens: 6 }, agents: [] },
        cache: { hitRate: 0 }
      }
    }
  );
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '超预算任务' });
  env.service.emit('run:start', { sessionId: a.sessionId, runId: 'run_t' });
  await waitFor(() => env.manager.getTask(a.jobId).turns === 1);
  env.service.emit('run:finish', {
    sessionId: a.sessionId,
    runId: 'run_t',
    status: 'done',
    finalText: 'big',
    error: null
  });
  await waitFor(() => env.service.calls.notifyFinished.length === 1);
  const notice = env.service.calls.notifyFinished[0];
  assert.equal(notice.state, 'error');
  assert.equal(notice.ok, false);
  assert.equal(notice.error.reason, 'token_budget');
  assert.equal(notice.error.budgetBasis, 'effective');
  assert.equal(notice.error.spentTokens, 12);
  assert.equal(notice.resultSummary, 'big');
  assert.equal(notice.usage.promptTokens, 6);
  assert.equal(notice.tokenBudget, 10);
  assert.equal(notice.tokensUsed, 12);
  assert.equal(notice.tokensRemaining, 0);
  assert.equal(notice.budgetExceeded, true);
  assert.equal(notice.budgetBasis, 'effective');
  assert.equal(notice.hasResult, true);
  const task = env.manager.getTask(a.jobId);
  assert.equal(task.state, 'error');
  assert.equal(task.error.reason, 'token_budget');
  assert.equal(task.error.budgetBasis, 'effective');
  assert.equal(task.tokensUsed, 12);
  assert.equal(task.tokensRemaining, 0);
  assert.equal(task.budgetExceeded, true);
  assert.equal(task.budgetBasis, 'effective');
  assert.equal(task.hasResult, true);
  assert.equal(task.resultSummary, 'big');
  assert.ok(notice.text.includes('token_budget'));
});

test('leader 视图: token 预算耗尽后列表脱敏且可唤醒；native 工具不暴露预算字段', async (t) => {
  const env = await setup(
    { tokenBudget: 10, timeBudgetMs: 60000 },
    {
      getContext: {
        usage: { session: { promptTokens: 6, outputTokens: 6 }, agents: [] },
        cache: { hitRate: 0 }
      }
    }
  );
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '队长视图预算任务' });
  const activeLeader = env.manager.leaderGetTask(a.jobId);
  assert.equal(activeLeader.canResume, true, '运行/排队中的子代理也应可由 send_message 继续');
  assert.match(activeLeader.resumeHint, /send_message/);
  env.service.emit('run:start', { sessionId: a.sessionId, runId: 'run_leader' });
  await waitFor(() => env.manager.getTask(a.jobId).turns === 1);
  env.service.emit('run:finish', {
    sessionId: a.sessionId,
    runId: 'run_leader',
    status: 'done',
    finalText: '部分结果',
    error: null
  });
  await waitFor(() => env.service.calls.notifyFinished.length === 1);

  // 内部摘要仍保留预算字段（UI/内部测试可见）。
  const internal = env.manager.getTask(a.jobId);
  assert.equal(internal.error.reason, 'token_budget');
  assert.equal(internal.tokenBudget, 10);
  assert.equal(internal.budgetExceeded, true);

  const HIDDEN = ['usage', 'cache', 'tokenBudget', 'tokensUsed', 'tokensRemaining',
    'budgetExceeded', 'budgetBasis', 'budgetExempt'];
  const HIDDEN_ERROR = ['spentTokens', 'budgetTokens', 'budgetBasis', 'uncachedInputTokens',
    'outputTokens', 'rawTokens', 'cacheReadTokens', 'tokensUsed', 'tokensRemaining'];
  function assertSanitizedTask(task) {
    assert.equal(task.canResume, true);
    assert.match(task.resumeHint, /send_message/);
    assert.ok(!/预算|token|budget/i.test(task.resumeHint));
    if (task.error) {
      assert.equal(task.error.reason, 'stopped');
      assert.ok(!/预算|token|budget/i.test(task.error.message), '队长错误文本不应提到预算/token');
    }
    for (const key of HIDDEN) {
      assert.equal(Object.prototype.hasOwnProperty.call(task, key), false, '不应暴露字段: ' + key);
    }
    if (task.error) {
      for (const key of HIDDEN_ERROR) {
        assert.equal(Object.prototype.hasOwnProperty.call(task.error, key), false, '错误不应暴露字段: ' + key);
      }
    }
  }

  const leaderList = env.manager.leaderListTasks(root.id);
  const leaderTask = leaderList.find((it) => it.jobId === a.jobId);
  assert.ok(leaderTask);
  assert.ok(leaderTask.error);
  assertSanitizedTask(leaderTask);
  assertSanitizedTask(env.manager.leaderGetTask(a.jobId));
  assertSanitizedTask(env.manager.toLeaderSummary(internal));

  const defs = env.AG.createSubagentTools({ subagentRef: { manager: env.manager } });
  const ctx = { sessionId: root.id, agentId: 'root' };
  const listDef = defs.find((d) => d.id === 'subagent.list');
  const waitDef = defs.find((d) => d.id === 'subagent.wait');
  const sendDef = defs.find((d) => d.id === 'send_message');

  const listed = await listDef.run({}, ctx);
  assert.equal(listed.ok, true);
  assertSanitizedTask(listed.tasks.find((it) => it.jobId === a.jobId));
  const waited = await waitDef.run({ jobId: a.jobId, timeoutMs: 50 }, ctx);
  assertSanitizedTask(waited.tasks[0]);

  // 队长通过 native send_message 显式唤醒：成功继续，返回结果也不含预算字段。
  const sent = await sendDef.run({ to: a.agentId, content: '继续' }, ctx);
  assert.equal(sent.ok, true);
  for (const key of HIDDEN) {
    assert.equal(Object.prototype.hasOwnProperty.call(sent, key), false, 'send_message 不应暴露字段: ' + key);
  }
  assert.equal(env.manager.getTask(a.jobId).budgetExempt, true);
  env.service.emit('run:start', { sessionId: a.sessionId, runId: 'run_leader_wake' });
  await waitFor(() => env.manager.getTask(a.jobId).state === 'running');
  env.service.emit('run:finish', {
    sessionId: a.sessionId,
    runId: 'run_leader_wake',
    status: 'done',
    finalText: '唤醒后完成',
    error: null
  });
  await waitFor(() => env.manager.getTask(a.jobId).state === 'done');
  const resumed = await listDef.run({}, ctx);
  const resumedTask = resumed.tasks.find((it) => it.jobId === a.jobId);
  assertSanitizedTask(resumedTask);
  assert.equal(resumedTask.state, 'done');
  assert.equal(resumedTask.error, null);
});

test('leader 视图: 默认 tokenBudget=0 的任务也不向队长暴露预算字段', async (t) => {
  const env = await setup(
    { tokenBudget: undefined, timeBudgetMs: 60000 },
    {
      getContext: {
        usage: { session: { promptTokens: 180000, outputTokens: 20000 }, agents: [] },
        cache: { hitRate: 0 }
      }
    }
  );
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '默认不限预算' });
  env.service.emit('run:start', { sessionId: a.sessionId, runId: 'run_unlimited_leader' });
  await waitFor(() => env.manager.getTask(a.jobId).turns === 1);
  env.service.emit('run:finish', {
    sessionId: a.sessionId,
    runId: 'run_unlimited_leader',
    status: 'done',
    finalText: '完成',
    error: null
  });
  await waitFor(() => env.manager.getTask(a.jobId).state === 'done');
  const internal = env.manager.getTask(a.jobId);
  assert.equal(internal.tokenBudget, 0);
  const leaderTask = env.manager.leaderGetTask(a.jobId);
  assert.equal(leaderTask.state, 'done');
  assert.equal(leaderTask.canResume, true);
  assert.match(leaderTask.resumeHint, /send_message/);
  for (const key of ['usage', 'cache', 'tokenBudget', 'tokensUsed', 'tokensRemaining',
    'budgetExceeded', 'budgetBasis', 'budgetExempt']) {
    assert.equal(Object.prototype.hasOwnProperty.call(leaderTask, key), false, '不应暴露字段: ' + key);
  }
  const defs = env.AG.createSubagentTools({ subagentRef: { manager: env.manager } });
  const listed = await defs.find((d) => d.id === 'subagent.list').run({}, { sessionId: root.id, agentId: 'root' });
  for (const key of ['usage', 'cache', 'tokenBudget', 'tokensUsed', 'tokensRemaining',
    'budgetExceeded', 'budgetBasis', 'budgetExempt']) {
    assert.equal(Object.prototype.hasOwnProperty.call(listed.tasks[0], key), false, '不应暴露字段: ' + key);
  }
});

test('预算: 未配置 tokenBudget 时默认 0（不限），大 usage 不触发 token_budget', async (t) => {
  const env = await setup(
    { tokenBudget: undefined, timeBudgetMs: 60000 },
    {
      getContext: {
        // 远超旧默认 120000 的有效 token
        usage: { session: { promptTokens: 180000, outputTokens: 20000 }, agents: [] },
        cache: { hitRate: 0 }
      }
    }
  );
  t.after(() => env.manager.dispose());
  assert.equal(env.manager.tokenBudget, 0, '默认应不限 token 预算');
  const root = await initRoot(env);
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '大 usage 任务' });
  env.service.emit('run:start', { sessionId: a.sessionId, runId: 'run_unlimited' });
  await waitFor(() => env.manager.getTask(a.jobId).turns === 1);
  env.service.emit('run:finish', {
    sessionId: a.sessionId,
    runId: 'run_unlimited',
    status: 'done',
    finalText: '结果保留',
    error: null
  });
  await waitFor(() => env.service.calls.notifyFinished.length === 1);
  const notice = env.service.calls.notifyFinished[0];
  assert.equal(notice.state, 'done');
  assert.equal(notice.ok, true);
  assert.equal(notice.error, null);
  assert.equal(notice.tokenBudget, 0);
  assert.equal(notice.budgetExceeded, false);
  const task = env.manager.getTask(a.jobId);
  assert.equal(task.state, 'done');
  assert.equal(task.tokenBudget, 0);
  assert.equal(task.budgetExceeded, false);
  assert.equal(task.tokensUsed, 200000);
});

test('摘要字段: turns、最后一轮/总耗时、token 预算累计与已用/剩余', async (t) => {
  const env = await setup(
    { tokenBudget: 100, maxTurnsPerChild: 4, maxChildrenPerParent: 1 },
    { forceQueue: true }
  );
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const a = await env.manager.spawn({
    parentSessionId: root.id, parentAgentId: 'root', brief: '预算任务', title: '预算任务'
  });

  env.service.behavior.getContext = () => ({
    usage: { session: { promptTokens: 40, outputTokens: 40, totalTokens: 80 } },
    cache: null
  });
  env.service.emit('run:start', { sessionId: a.sessionId, runId: 'run_1' });
  await sleep(15);
  env.service.emit('run:finish', {
    sessionId: a.sessionId, runId: 'run_1', status: 'done', finalText: '第一轮结果', error: null
  });
  await waitFor(() => env.service.calls.notifyFinished.length === 1);

  let item = env.manager.getTask(a.jobId);
  assert.equal(item.turns, 1);
  assert.equal(item.tokenBudget, 100);
  assert.equal(item.tokensUsed, 80);
  assert.equal(item.tokensRemaining, 20);
  assert.equal(item.budgetExceeded, false);
  assert.equal(item.budgetBasis, 'effective');
  assert.equal(item.hasResult, true);
  assert.ok(item.lastRunDurationMs > 0);
  assert.ok(item.totalDurationMs >= item.lastRunDurationMs);
  let notice = env.service.calls.notifyFinished[0];
  assert.equal(notice.turns, 1);
  assert.equal(notice.tokenBudget, 100);
  assert.equal(notice.tokensUsed, 80);
  assert.equal(notice.tokensRemaining, 20);
  assert.equal(notice.budgetExceeded, false);
  assert.equal(notice.budgetBasis, 'effective');
  assert.equal(notice.hasResult, true);
  assert.ok(notice.lastRunDurationMs > 0);
  assert.ok(notice.totalDurationMs >= notice.lastRunDurationMs);

  // 接近预算：继续消息被允许，并在返回里报告剩余；续聊排队期间保留累计已用。
  const continued = await env.manager.sendMessage({
    fromSessionId: root.id, fromAgentId: 'root', to: a.agentId, content: '继续'
  });
  assert.equal(continued.ok, true);
  assert.equal(continued.tokenBudget, 100);
  assert.equal(continued.tokensUsed, 80);
  assert.equal(continued.tokensRemaining, 20);
  assert.equal(continued.budgetBasis, 'effective');
  assert.equal(env.manager.getTask(a.jobId).state, 'queued');
  assert.equal(env.manager.getTask(a.jobId).tokensUsed, 80);

  // 第二轮 usage 是会话累计值（105），不是单轮 25；超预算但保留结果。
  env.service.behavior.getContext = () => ({
    usage: { session: { promptTokens: 50, outputTokens: 55, totalTokens: 105 } },
    cache: null
  });
  env.service.emit('run:start', { sessionId: a.sessionId, runId: 'run_2' });
  await sleep(15);
  env.service.emit('run:finish', {
    sessionId: a.sessionId, runId: 'run_2', status: 'done', finalText: '第二轮结果', error: null
  });
  await waitFor(() => env.service.calls.notifyFinished.length === 2);

  item = env.manager.getTask(a.jobId);
  assert.equal(item.turns, 2);
  assert.equal(item.state, 'error');
  assert.equal(item.error.reason, 'token_budget');
  assert.equal(item.error.budgetBasis, 'effective');
  assert.equal(item.error.spentTokens, 105);
  assert.equal(item.error.budgetTokens, 100);
  assert.equal(item.resultSummary, '第二轮结果');
  assert.equal(item.hasResult, true);
  assert.equal(item.budgetExceeded, true);
  assert.equal(item.tokensUsed, 105);
  assert.equal(item.tokensRemaining, 0);
  assert.ok(item.lastRunDurationMs > 0);
  assert.ok(item.totalDurationMs > item.lastRunDurationMs);
  notice = env.service.calls.notifyFinished[1];
  assert.equal(notice.turns, 2);
  assert.equal(notice.tokenBudget, 100);
  assert.equal(notice.tokensUsed, 105);
  assert.equal(notice.tokensRemaining, 0);
  assert.equal(notice.budgetExceeded, true);
  assert.equal(notice.budgetBasis, 'effective');
  assert.equal(notice.hasResult, true);
  assert.equal(notice.resultSummary, '第二轮结果');

  const listed = env.manager.listTasks(root.id)[0];
  assert.equal(listed.turns, 2);
  assert.equal(listed.lastRunDurationMs, item.lastRunDurationMs);
  assert.equal(listed.totalDurationMs, item.totalDurationMs);
  assert.equal(listed.tokenBudget, 100);
  assert.equal(listed.tokensUsed, 105);
  assert.equal(listed.tokensRemaining, 0);
  assert.equal(listed.budgetExceeded, true);
  assert.equal(listed.budgetBasis, 'effective');
  assert.equal(listed.hasResult, true);

  // 队长显式唤醒：允许继续并豁免该任务 token 硬预算。
  const before = env.service.calls.notifyAgent.length;
  const woke = await env.manager.sendMessage({
    fromSessionId: root.id, fromAgentId: 'root', to: a.agentId, content: '再来'
  });
  assert.equal(woke.ok, true);
  assert.equal(env.service.calls.notifyAgent.length, before + 1);
  const after = env.manager.getTask(a.jobId);
  assert.equal(after.budgetExempt, true);
  assert.equal(after.tokenBudget, 0);
  assert.equal(after.budgetExceeded, false);
});

test('预算: 达到预算即视为超限（run 末与续跑前统一 >=），保留结果；队长唤醒可豁免继续', async (t) => {
  const env = await setup(
    { tokenBudget: 100, maxTurnsPerChild: 4, maxChildrenPerParent: 1 },
    { forceQueue: true }
  );
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '刚好用完' });
  env.service.behavior.getContext = () => ({
    usage: { session: { promptTokens: 50, outputTokens: 50, totalTokens: 100 } },
    cache: null
  });
  env.service.emit('run:start', { sessionId: a.sessionId, runId: 'run_exact' });
  env.service.emit('run:finish', {
    sessionId: a.sessionId, runId: 'run_exact', status: 'done', finalText: '有效结果', error: null
  });
  await waitFor(() => env.service.calls.notifyFinished.length === 1);

  const item = env.manager.getTask(a.jobId);
  assert.equal(item.state, 'error');
  assert.equal(item.ok, false);
  assert.equal(item.error.reason, 'token_budget');
  assert.equal(item.error.budgetBasis, 'effective');
  assert.equal(item.error.spentTokens, 100);
  assert.equal(item.error.budgetTokens, 100);
  assert.equal(item.resultSummary, '有效结果');
  assert.equal(item.tokensUsed, 100);
  assert.equal(item.tokensRemaining, 0);
  assert.equal(item.budgetExceeded, true);
  assert.equal(item.budgetBasis, 'effective');
  assert.equal(item.hasResult, true);
  const notice = env.service.calls.notifyFinished[0];
  assert.equal(notice.state, 'error');
  assert.equal(notice.ok, false);
  assert.equal(notice.error.reason, 'token_budget');
  assert.equal(notice.error.budgetBasis, 'effective');
  assert.equal(notice.tokenBudget, 100);
  assert.equal(notice.tokensUsed, 100);
  assert.equal(notice.tokensRemaining, 0);
  assert.equal(notice.budgetExceeded, true);
  assert.equal(notice.budgetBasis, 'effective');
  assert.equal(notice.hasResult, true);
  assert.equal(notice.resultSummary, '有效结果');

  // 剩余为 0：队长显式唤醒仍允许继续，并豁免本任务 token 硬预算。
  const woke = await env.manager.sendMessage({
    fromSessionId: root.id, fromAgentId: 'root', to: a.agentId, content: '继续'
  });
  assert.equal(woke.ok, true);
  assert.equal(env.service.calls.notifyAgent.length, 1);
  const afterWake = env.manager.getTask(a.jobId);
  assert.equal(afterWake.budgetExempt, true);
  assert.equal(afterWake.tokenBudget, 0);
  assert.equal(afterWake.budgetExceeded, false);
});

test('预算: 缓存命中不占预算（raw 超 120k 但 effective 不超仍 done，可继续）', async (t) => {
  const env = await setup(
    { tokenBudget: 120000, maxTurnsPerChild: 4, maxChildrenPerParent: 1 },
    { forceQueue: true }
  );
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '缓存任务' });
  // 与 env-probe 事故同量级：prompt 383,454（cacheRead 368,256 + uncached 15,198）+ output 29,169。
  env.service.behavior.getContext = () => ({
    usage: {
      session: {
        promptTokens: 383454,
        outputTokens: 29169,
        totalTokens: 412623,
        cacheReadTokens: 368256,
        uncachedInputTokens: 15198,
        requestCount: 11,
        usageCount: 11,
        complete: true
      },
      agents: []
    },
    cache: { hitRate: 0.9604, cacheReadTokens: 368256, available: true }
  });
  env.service.emit('run:start', { sessionId: a.sessionId, runId: 'run_cache' });
  env.service.emit('run:finish', {
    sessionId: a.sessionId,
    runId: 'run_cache',
    status: 'done',
    finalText: '两份文件已写好',
    error: null
  });
  await waitFor(() => env.service.calls.notifyFinished.length === 1);

  const item = env.manager.getTask(a.jobId);
  assert.equal(item.state, 'done');
  assert.equal(item.ok, true);
  assert.equal(item.error, null);
  assert.equal(item.tokenBudget, 120000);
  assert.equal(item.tokensUsed, 44367);
  assert.equal(item.tokensRemaining, 75633);
  assert.equal(item.budgetExceeded, false);
  assert.equal(item.budgetBasis, 'effective');
  assert.equal(item.hasResult, true);
  assert.equal(item.resultSummary, '两份文件已写好');
  assert.equal(item.usage.promptTokens, 383454);
  assert.equal(item.usage.outputTokens, 29169);
  assert.equal(item.usage.cacheReadTokens, 368256);
  assert.equal(item.usage.uncachedInputTokens, 15198);
  assert.equal(item.usage.requestCount, 11);
  assert.equal(item.usage.totalTokens, 412623);

  const notice = env.service.calls.notifyFinished[0];
  assert.equal(notice.state, 'done');
  assert.equal(notice.tokenBudget, 120000);
  assert.equal(notice.tokensUsed, 44367);
  assert.equal(notice.tokensRemaining, 75633);
  assert.equal(notice.budgetExceeded, false);
  assert.equal(notice.budgetBasis, 'effective');
  assert.equal(notice.usage.promptTokens, 383454);

  // 还有有效预算：允许续跑并返回有效口径剩余。
  const continued = await env.manager.sendMessage({
    fromSessionId: root.id, fromAgentId: 'root', to: a.agentId, content: '再检查一下'
  });
  assert.equal(continued.ok, true);
  assert.equal(continued.tokenBudget, 120000);
  assert.equal(continued.tokensUsed, 44367);
  assert.equal(continued.tokensRemaining, 75633);
  assert.equal(continued.budgetBasis, 'effective');
});

test('预算: 缺 uncachedInputTokens 时回退 prompt-cacheRead + output', async (t) => {
  const env = await setup(
    { tokenBudget: 500, maxTurnsPerChild: 4, maxChildrenPerParent: 1 },
    { forceQueue: true }
  );
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '回退任务' });
  env.service.behavior.getContext = () => ({
    usage: {
      session: { promptTokens: 1000, outputTokens: 100, cacheReadTokens: 700, totalTokens: 1100 },
      agents: []
    },
    cache: null
  });
  env.service.emit('run:start', { sessionId: a.sessionId, runId: 'run_fallback' });
  env.service.emit('run:finish', {
    sessionId: a.sessionId,
    runId: 'run_fallback',
    status: 'done',
    finalText: '回退结果',
    error: null
  });
  await waitFor(() => env.service.calls.notifyFinished.length === 1);
  // effective = (1000 - 700) + 100 = 400 <= 500。
  const item = env.manager.getTask(a.jobId);
  assert.equal(item.state, 'done');
  assert.equal(item.error, null);
  assert.equal(item.tokensUsed, 400);
  assert.equal(item.tokensRemaining, 100);
  assert.equal(item.budgetExceeded, false);
  assert.equal(item.budgetBasis, 'effective');
  assert.equal(item.hasResult, true);
  assert.equal(item.resultSummary, '回退结果');
});

test('预算: effective 超预算保留结果、错误字段注明有效口径；队长唤醒可豁免继续', async (t) => {
  const env = await setup(
    { tokenBudget: 40000, maxTurnsPerChild: 4, maxChildrenPerParent: 1 },
    { forceQueue: true }
  );
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '有效超预算' });
  env.service.behavior.getContext = () => ({
    usage: {
      session: {
        promptTokens: 383454,
        outputTokens: 29169,
        totalTokens: 412623,
        cacheReadTokens: 368256,
        uncachedInputTokens: 15198,
        requestCount: 11
      },
      agents: []
    },
    cache: null
  });
  env.service.emit('run:start', { sessionId: a.sessionId, runId: 'run_eff_over' });
  env.service.emit('run:finish', {
    sessionId: a.sessionId,
    runId: 'run_eff_over',
    status: 'done',
    finalText: '有效口径超预算前的结果',
    error: null
  });
  await waitFor(() => env.service.calls.notifyFinished.length === 1);

  const item = env.manager.getTask(a.jobId);
  assert.equal(item.state, 'error');
  assert.equal(item.ok, false);
  assert.equal(item.error.reason, 'token_budget');
  assert.equal(item.error.budgetBasis, 'effective');
  assert.equal(item.error.spentTokens, 44367);
  assert.equal(item.error.budgetTokens, 40000);
  assert.equal(item.error.uncachedInputTokens, 15198);
  assert.equal(item.error.outputTokens, 29169);
  assert.equal(item.error.rawTokens, 412623);
  assert.equal(item.error.cacheReadTokens, 368256);
  assert.ok(item.error.message.includes('有效 token 预算超限'));
  assert.ok(item.error.message.includes('未命中缓存输入+输出'));
  assert.equal(item.resultSummary, '有效口径超预算前的结果');
  assert.equal(item.hasResult, true);
  assert.equal(item.budgetExceeded, true);
  assert.equal(item.tokensUsed, 44367);
  assert.equal(item.tokensRemaining, 0);
  assert.equal(item.budgetBasis, 'effective');

  const notice = env.service.calls.notifyFinished[0];
  assert.equal(notice.state, 'error');
  assert.equal(notice.ok, false);
  assert.equal(notice.error.reason, 'token_budget');
  assert.equal(notice.error.budgetBasis, 'effective');
  assert.equal(notice.tokenBudget, 40000);
  assert.equal(notice.tokensUsed, 44367);
  assert.equal(notice.tokensRemaining, 0);
  assert.equal(notice.budgetExceeded, true);
  assert.equal(notice.budgetBasis, 'effective');
  assert.equal(notice.hasResult, true);
  assert.equal(notice.resultSummary, '有效口径超预算前的结果');

  const woke = await env.manager.sendMessage({
    fromSessionId: root.id, fromAgentId: 'root', to: a.agentId, content: '继续'
  });
  assert.equal(woke.ok, true);
  assert.equal(env.service.calls.notifyAgent.length, 1);
  const afterWake = env.manager.getTask(a.jobId);
  assert.equal(afterWake.budgetExempt, true);
  assert.equal(afterWake.tokenBudget, 0);
  assert.equal(afterWake.budgetExceeded, false);
});

test('listTasks/getTask: queued/running/done/error/cancelled 摘要与父会话过滤', async (t) => {
  const env = await setup({ maxChildrenPerParent: 2, cancelTimeoutMs: 20 });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);

  env.service.behavior.forceQueue = true;
  const q = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'queued', title: 'queued任务' });
  let item = env.manager.listTasks(root.id).find((x) => x.jobId === q.jobId);
  assert.equal(item.state, 'queued');
  assert.equal(item.startedAt, null);
  assert.equal(item.resultSummary, '');
  assert.equal(item.error, null);
  assert.equal(item.turns, 0);
  assert.ok(item.createdAt);

  env.service.behavior.forceQueue = false;
  const r = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'running', title: 'running任务' });
  item = env.manager.listTasks(root.id).find((x) => x.jobId === r.jobId);
  assert.equal(item.state, 'running');
  assert.ok(item.startedAt);
  assert.ok(!('messages' in item));
  assert.ok(!('toolCalls' in item));

  await env.manager.cancel(q.jobId);
  item = env.manager.listTasks(root.id).find((x) => x.jobId === q.jobId);
  assert.equal(item.state, 'cancelled');
  assert.ok(item.finishedAt);
  assert.ok(item.durationMs >= 0);

  env.service.emit('run:start', { sessionId: r.sessionId, runId: 'run_r' });
  await waitFor(() => env.manager.getTask(r.jobId).turns === 1);
  env.service.emit('run:finish', {
    sessionId: r.sessionId,
    runId: 'run_r',
    status: 'done',
    finalText: '结果',
    error: null
  });
  await waitFor(() => env.manager.getTask(r.jobId).state === 'done');
  item = env.manager.listTasks(root.id).find((x) => x.jobId === r.jobId);
  assert.equal(item.state, 'done');
  assert.equal(item.resultSummary, '结果');
  assert.equal(item.usage.totalTokens, 15);
  assert.equal(item.turns, 1);
  assert.ok(item.finishedAt);

  const e = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'error', title: 'error任务' });
  env.service.emit('run:start', { sessionId: e.sessionId, runId: 'run_e' });
  await waitFor(() => env.manager.getTask(e.jobId).turns === 1);
  env.service.emit('run:finish', {
    sessionId: e.sessionId,
    runId: 'run_e',
    status: 'error',
    finalText: '',
    error: { code: 'EIO', message: 'bad' }
  });
  await waitFor(() => env.manager.getTask(e.jobId).state === 'error');
  item = env.manager.listTasks(root.id).find((x) => x.jobId === e.jobId);
  assert.equal(item.state, 'error');
  assert.equal(item.error.code, 'EIO');
  assert.equal(item.ok, false);

  assert.equal(env.manager.listTasks(root.id).length, 3);
  assert.equal(env.manager.listTasks('other_parent').length, 0);
  assert.equal(env.manager.listTasks().length, 3);
});

test('spawn: service.sendMessage 抛错时标记 error 并通知一次', async (t) => {
  const err = new Error('provider down');
  err.code = 'EPROVIDER';
  const env = await setup({}, { sendMessageError: err });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  await assert.rejects(
    env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '失败任务' }),
    (e) => e.code === 'EPROVIDER'
  );
  const list = env.manager.listTasks(root.id);
  assert.equal(list.length, 1);
  assert.equal(list[0].state, 'error');
  assert.equal(list[0].error.code, 'EPROVIDER');
  assert.equal(env.service.calls.notifyFinished.length, 1);
  assert.equal(env.service.calls.notifyFinished[0].state, 'error');
  assert.equal(env.service.calls.notifyFinished[0].ok, false);

  await waitForAsync(async () => {
    const child = await env.store.getSession(list[0].sessionId);
    return child && child.meta && child.meta.subagent && child.meta.subagent.state === 'error';
  });
});

test('dispose: 解绑 service 监听、清定时器、不再通知', async (t) => {
  const env = await setup({ timeBudgetMs: 30 }, { forceQueue: true });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env);
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'A' });
  assert.equal(env.service.listenerCount('run:start'), 1);
  assert.equal(env.service.listenerCount('run:finish'), 1);

  env.manager.dispose();
  assert.equal(env.service.listenerCount('run:start'), 0);
  assert.equal(env.service.listenerCount('run:finish'), 0);

  env.service.emit('run:finish', {
    sessionId: a.sessionId,
    runId: 'run_x',
    status: 'done',
    finalText: 'x',
    error: null
  });
  await env.manager.handleRunFinish({
    sessionId: a.sessionId,
    runId: 'run_x',
    status: 'done',
    finalText: 'x',
    error: null
  });
  await sleep(70);
  assert.equal(env.service.calls.notifyFinished.length, 0);
  assert.equal(env.service.calls.stop.length, 0);
  assert.equal(env.manager.getTask(a.jobId).state, 'queued');

  // dispose 幂等
  env.manager.dispose();
});

test('discardSessions: 删除会话树时移除内存任务/owner 并抑制后续通知，不误删其他树', async (t) => {
  const env = await setup({ maxChildrenPerParent: 3 }, { forceQueue: true });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env, { title: '待删根' });
  const other = await initRoot(env, { title: '保留根' });
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'A' });
  const b = await env.manager.spawn({ parentSessionId: other.id, parentAgentId: 'root', brief: 'B' });
  assert.ok(env.manager.getTask(a.jobId));
  assert.equal(env.service.calls.notifyFinished.length, 0);

  const res = env.manager.discardSessions([root.id, a.sessionId]);
  assert.deepEqual(res.removed, [a.jobId]);
  assert.equal(env.manager.getTask(a.jobId), null);
  assert.equal(env.manager.getChildSessionId(a.jobId), null);
  assert.equal(env.manager.listTasks(root.id).length, 0);

  // 迟到的 run:finish 找不到任务，不会补发完成通知。
  env.service.emit('run:finish', {
    sessionId: a.sessionId,
    runId: 'run_late',
    status: 'done',
    finalText: 'late',
    error: null
  });
  await sleep(30);
  assert.equal(env.service.calls.notifyFinished.length, 0);

  // 其他会话树的子任务保持不动。
  assert.ok(env.manager.getTask(b.jobId));
  assert.equal(env.manager.listTasks(other.id).length, 1);
  assert.equal(env.service.calls.stop.includes(b.sessionId), false);
});


test('时间上限: 默认不设超时；会话设置优先；子代理 meta 按 inheritTimeLimit 复制供嵌套', async (t) => {
  const { AG } = loadAgent(FILES);
  const store = AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const service = makeFakeService();
  // 不传 options.timeBudgetMs：默认 0（不限）。
  const manager = AG.createSubagentManager({
    store,
    service,
    tokenBudget: 1000000,
    cancelTimeoutMs: 50,
    maxChildrenPerParent: 3
  });
  t.after(() => manager.dispose());
  const root = await store.createSession({ title: '默认不超时根' });
  const a = await manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: '慢任务' });
  assert.equal(manager.getTask(a.jobId).timeBudgetMs, 0);
  assert.equal(manager.getTask(a.jobId).timeoutTriggered, false);
  assert.equal(manager.getTask(a.jobId).timedOut, false);
  assert.equal((await store.getSession(a.sessionId)).meta.subagentTimeLimitMs, 0);
  await sleep(60);
  assert.equal(manager.getTask(a.jobId).state, 'running', '默认不设超时，不应到点自动失败');

  // 显式 options.timeBudgetMs 0=不限；>0 才 arm（沿用显式测试值）。
  const env = await setup({ timeBudgetMs: 25 }, { forceQueue: true });
  t.after(() => env.manager.dispose());
  // 会话设置优先于 options 兜底；inheritTimeLimit=true 时子会话复制上限和继承标记。
  const limitedRoot = await initRoot(env, {
    meta: { subagentTimeLimitMs: 5000, subagentInheritTimeLimit: true }
  });
  const b = await env.manager.spawn({ parentSessionId: limitedRoot.id, parentAgentId: 'root', brief: '继承上限' });
  assert.equal(env.manager.getTask(b.jobId).timeBudgetMs, 5000);
  const bChild = await env.store.getSession(b.sessionId);
  assert.equal(bChild.meta.subagentTimeLimitMs, 5000);
  assert.equal(bChild.meta.subagentInheritTimeLimit, true);

  // 不继承：本子任务仍受父会话上限约束，但子会话不再把上限/继承标记传给下一代。
  const noInheritRoot = await initRoot(env, {
    title: '不继承根',
    meta: { subagentTimeLimitMs: 5000, subagentInheritTimeLimit: false }
  });
  const c = await env.manager.spawn({ parentSessionId: noInheritRoot.id, parentAgentId: 'root', brief: '不继承' });
  assert.equal(env.manager.getTask(c.jobId).timeBudgetMs, 5000);
  const cChild = await env.store.getSession(c.sessionId);
  assert.equal(cChild.meta.subagentTimeLimitMs, 0);
  assert.equal(cChild.meta.subagentInheritTimeLimit, false);

  // 无会话设置时退回显式 options.timeBudgetMs。
  const plainRoot = await initRoot(env, { title: '兜底根' });
  const d = await env.manager.spawn({ parentSessionId: plainRoot.id, parentAgentId: 'root', brief: '兜底' });
  assert.equal(env.manager.getTask(d.jobId).timeBudgetMs, 25);
});

test('subagent.stop 工具：只允许父会话停止直接子代理，手动取消带 byModel 来源', async (t) => {
  const env = await setup({ maxChildrenPerParent: 4 }, { forceQueue: true });
  t.after(() => env.manager.dispose());
  const root = await initRoot(env, { title: '父 A' });
  const other = await initRoot(env, { title: '父 B' });
  const a = await env.manager.spawn({ parentSessionId: root.id, parentAgentId: 'root', brief: 'A' });
  const b = await env.manager.spawn({ parentSessionId: other.id, parentAgentId: 'root', brief: 'B' });
  const defs = env.AG.createSubagentTools({ subagentRef: { manager: env.manager } });
  const stopDef = defs.find((d) => d.id === 'subagent.stop');
  assert.ok(stopDef);
  assert.equal(stopDef.risk, 'write');

  // 其他父会话不能停 root 的子代理。
  await assert.rejects(
    stopDef.run({ jobId: a.jobId }, { sessionId: other.id, agentId: 'root' }),
    (e) => e.code === 'EINVAL' && e.reason === 'not_parent'
  );
  // 未知 job / 缺少 jobId。
  await assert.rejects(
    stopDef.run({ jobId: 'missing' }, { sessionId: root.id, agentId: 'root' }),
    (e) => e.code === 'ENOENT' && e.reason === 'job_not_found'
  );
  await assert.rejects(
    stopDef.run({}, { sessionId: root.id, agentId: 'root' }),
    (e) => e.code === 'EINVAL' && e.reason === 'job_missing'
  );
  assert.equal(env.manager.getTask(b.jobId).state, 'queued');

  // 父会话停止自己的直接子代理：byModel 来源写入取消原因；幂等再次调用 alreadyFinished。
  const stopped = await stopDef.run({ jobId: b.jobId }, { sessionId: other.id, agentId: 'root' });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.jobId, b.jobId);
  assert.equal(stopped.byModel, true);
  assert.equal(env.manager.getTask(b.jobId).state, 'cancelled');
  const notice = env.service.calls.notifyFinished[env.service.calls.notifyFinished.length - 1];
  assert.equal(notice.error.reason, 'model_cancel');
  const again = await stopDef.run({ jobId: b.jobId }, { sessionId: other.id, agentId: 'root' });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyFinished, true);
  assert.ok(env.service.calls.stop.includes(b.sessionId));
  // A 保持不动。
  assert.equal(env.manager.getTask(a.jobId).state, 'queued');
});
