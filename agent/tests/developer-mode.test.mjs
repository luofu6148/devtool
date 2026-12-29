import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const FILES = [
  'util.js',
  'instructions.js',
  'session-store.js',
  'providers/openai.js',
  'prompt.js',
  'tools/registry.js',
  'tools/catalog.js',
  'tools/top-level.js',
  'loop.js',
  'service.js',
  'settings-store.js',
  'boot.js'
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

function toolNames(request) {
  return (request && Array.isArray(request.tools) ? request.tools : [])
    .map((t) => t && t.function && t.function.name);
}

function userTexts(request) {
  return (request && Array.isArray(request.messages) ? request.messages : [])
    .filter((m) => m && m.role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')));
}

function markedNotices(request, AG) {
  const marker = AG.DEVELOPER_MODE_NOTICE_MARKER;
  return userTexts(request).filter((text) => typeof text === 'string' && text.startsWith(marker));
}

async function startEnv(options = {}) {
  const AG = options.AG || loadAgent(FILES).AG;
  const registered = new Map();
  const requests = [];
  const responses = [];
  let onRequest = null;
  const host = {
    activeWorkspaceId: () => 'default',
    getWorkspace: () => ({ activeWorkspaceId: 'default', workspaces: [{ id: 'default', name: '默认空间' }] }),
    getServices: () => ({ tools: {}, workspace: {} }),
    registerNativeTool: (def) => { registered.set(def.id, def); return { id: def.id }; },
    unregisterNativeTool: (id) => registered.delete(id),
    callTool: async (id) => ({ ok: true, data: { tool: id }, content: [{ type: 'text', text: 'tool ok' }] })
  };
  const settings = options.settings || AG.createSettingsStore({ backend: 'memory' });
  const store = options.store || AG.createSessionStore({ backend: 'memory' });
  const providerFactory = (config) => ({
    kind: 'fake',
    async streamChat(request, callOptions) {
      requests.push(request);
      if (onRequest) {
        const hook = onRequest;
        onRequest = null;
        await hook(request, requests.length);
      }
      const item = responses.shift();
      if (!item) throw new Error('no fake response queued (requests=' + requests.length + ')');
      if (item.throw) throw item.throw;
      if (item.content && callOptions && typeof callOptions.onEvent === 'function') {
        callOptions.onEvent({ type: 'text-delta', text: item.content });
      }
      return {
        ok: true,
        id: 'resp' + requests.length,
        model: config.model,
        content: item.content || '',
        reasoning: '',
        toolCalls: item.toolCalls || [],
        finishReason: item.finishReason || 'stop',
        usage: null,
        rawUsage: null,
        responseHeaders: {}
      };
    }
  });
  const topWindow = {
    top: {
      marker: 1,
      eval: function (code) { return Function('return (' + code + ')').call(this); }
    }
  };
  const events = [];
  let runtime = null;
  async function boot() {
    runtime = await AG.startAgent({
      host,
      store,
      settings,
      providerFactory,
      mountUI: false,
      registerNativeTools: false,
      topWindow,
      subagentDigestDelayMs: options.subagentDigestDelayMs === undefined ? 10 : options.subagentDigestDelayMs
    });
    await runtime.saveProviderConfig({
      providerName: 'fake',
      baseUrl: 'https://example.test/v1',
      model: 'fake-model',
      maxOutputTokens: 100,
      contextWindow: 1000000
    });
    await runtime.setApiKey('provider', 'sk-test-devmode');
    for (const name of ['run:start', 'run:finish', 'inbox:queued', 'inbox:delivered', 'inbox:error', 'inbox:wake-capped']) {
      runtime.service.on(name, (payload) => events.push({ name, payload }));
    }
    return runtime;
  }
  await boot();
  const env = {
    AG, store, settings, registered, requests, responses, events, topWindow,
    async restart() {
      await AG.stopAgent();
      await boot();
      return runtime;
    },
    setOnRequest(fn) { onRequest = fn; },
    createSession(input) { return runtime.service.createSession(input); },
    send(sessionId, content, opts) { return runtime.service.sendMessage(sessionId, content, opts); }
  };
  Object.defineProperty(env, 'runtime', { get() { return runtime; } });
  return env;
}

test('会话级开发者模式: 开启/关闭同步系统提示、hidden 提醒与工具列表；meta 合并不覆盖工作区绑定', async (t) => {
  const env = await startEnv();
  t.after(() => env.AG.stopAgent());
  const root = await env.createSession({ title: 'devmode-root' });
  const before = await env.store.getSession(root.id);
  assert.equal(before.meta.developerMode, undefined, '缺省应为关闭');

  env.responses.push({ content: '关闭时的回复' });
  let result = await env.send(root.id, '关闭时先问');
  assert.equal((await result.promise).status, 'done');
  let req = env.requests[0];
  assert.equal(toolNames(req).includes('runtime_topEval'), false);
  assert.match(req.messages[0].content, /当前会话未开启/);
  assert.match(req.messages[0].content, /runtime_topEval 不可用/);
  assert.equal(markedNotices(req, env.AG).length, 0);
  // 工具实现始终注册（便于执行门识别/拒绝），但默认关闭的会话模型工具列表没有它。
  assert.equal(env.registered.has('runtime.topEval'), true);
  assert.equal(await env.runtime.getDeveloperMode(root.id), false);

  const setRes = await env.runtime.setDeveloperMode(root.id, true);
  assert.equal(setRes.ok, true);
  assert.equal(setRes.developerMode, true);
  assert.equal(setRes.session.meta.developerMode, true);
  assert.equal(await env.runtime.getDeveloperMode(root.id), true);
  assert.equal(env.registered.has('runtime.topEval'), true);
  assert.ok(env.runtime.tools.resolve('runtime.topEval'));
  // meta 合并写入：工作区绑定与授权列表不被覆盖/丢失。
  assert.equal(setRes.session.meta.agentWorkspace.spaceId, 'default');
  assert.equal(Array.isArray(setRes.session.meta.agentWorkspaceGrants), true);

  env.responses.push({ content: '开启后的回复' });
  result = await env.send(root.id, '开启后再问');
  assert.equal((await result.promise).status, 'done');
  req = env.requests[1];
  assert.equal(toolNames(req).includes('runtime_topEval'), true);
  const sysOn = req.messages[0].content;
  assert.match(sysOn, /当前会话已开启/);
  assert.match(sysOn, /仅影响当前会话/);
  assert.match(sysOn, /会话级持久化/);
  assert.match(sysOn, /runtime_topEval/);
  assert.match(sysOn, /不要读取或外传密钥/);
  assert.match(sysOn, /提醒用户在当前会话/);

  let notices = markedNotices(req, env.AG);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /开发者模式已开启/);
  assert.match(notices[0], /当前会话级/);
  assert.match(notices[0], /版本 2/);
  assert.equal(/所有会话共享|当前页面\/运行时全局/.test(notices[0]), false);
  assert.match(notices[0], /只对当前这一个会话开启/);
  assert.match(notices[0], /子代理\/队友默认不继承/);
  assert.match(notices[0], /不要读取或外传密钥/);
  assert.match(notices[0], /当前会话的信息条芯片或会话控制/);

  // 提醒事件带 scope/version 数据标记，便于后续兼容和识别。
  const events = await env.store.listEvents(root.id);
  const noticeEvent = events.find((ev) => ev.type === 'user.message' && ev.data && ev.data.developerModeNotice === true);
  assert.ok(noticeEvent);
  assert.equal(noticeEvent.data.developerModeScope, 'session');
  assert.equal(noticeEvent.data.developerModeNoticeVersion, 2);

  await env.runtime.setDeveloperMode(root.id, false);
  assert.equal(await env.runtime.getDeveloperMode(root.id), false);
  assert.equal((await env.runtime.getSettingsSnapshot()).topLevelToolRegistered, true);
  env.responses.push({ content: '关闭后的回复' });
  result = await env.send(root.id, '关闭后再问');
  assert.equal((await result.promise).status, 'done');
  req = env.requests[2];
  assert.equal(toolNames(req).includes('runtime_topEval'), false);
  assert.match(req.messages[0].content, /当前会话未开启/);
  notices = markedNotices(req, env.AG);
  assert.equal(notices.length, 2);
  assert.match(notices[1], /开发者模式已关闭/);
  assert.match(notices[1], /当前会话级/);
  assert.match(notices[1], /不可用/);
  assert.match(notices[1], /不要调用或尝试/);
  assert.match(notices[1], /不要用 sandbox_run、preview_run/);
});

test('会话隔离与子代理禁用: A 开启不影响 B；子代理即使 meta 标记开启也不继承/不可开启', async (t) => {
  const env = await startEnv();
  t.after(() => env.AG.stopAgent());
  const rootA = await env.createSession({ title: '根 A' });
  const rootB = await env.createSession({ title: '根 B' });
  const child = await env.createSession({
    title: '子代理',
    depth: 1,
    parentSessionId: rootA.id,
    meta: { developerMode: true, subagent: { agentId: 'sub_dm_1', jobId: 'job_dm_1', state: 'running' } }
  });
  await env.runtime.setDeveloperMode(rootA.id, true);
  assert.equal(await env.runtime.getDeveloperMode(rootA.id), true);
  assert.equal(await env.runtime.getDeveloperMode(rootB.id), false);
  assert.equal(await env.runtime.getDeveloperMode(child.id), false);
  await assert.rejects(
    env.runtime.setDeveloperMode(child.id, true),
    (e) => e.reason === 'subagent_forbidden'
  );

  env.responses.push({ content: 'A 回复' });
  assert.equal((await (await env.send(rootA.id, 'A 的问题')).promise).status, 'done');
  env.responses.push({ content: 'B 回复' });
  assert.equal((await (await env.send(rootB.id, 'B 的问题')).promise).status, 'done');
  env.responses.push({ content: '子代理回复' });
  assert.equal((await (await env.send(child.id, '子任务', { agentId: 'sub_dm_1', depth: 1, subagent: true })).promise).status, 'done');

  const reqA = env.requests[0];
  const reqB = env.requests[1];
  const reqChild = env.requests[2];
  assert.equal(toolNames(reqA).includes('runtime_topEval'), true);
  assert.match(reqA.messages[0].content, /当前会话已开启/);
  assert.equal(toolNames(reqB).includes('runtime_topEval'), false);
  assert.match(reqB.messages[0].content, /当前会话未开启/);
  assert.equal(markedNotices(reqB, env.AG).length, 0, 'B 不应收到 A 的开关提醒');
  // 子代理：默认不继承时工具列表无 runtime_topEval；系统提示是子代理默认不继承口径。
  assert.equal(toolNames(reqChild).includes('runtime_topEval'), false);
  assert.match(reqChild.messages[0].content, /你是子代理/);
  assert.match(reqChild.messages[0].content, /默认不继承/);
  assert.equal(markedNotices(reqChild, env.AG).length, 0);

  // 执行门：按当前 run 白名单 ctx.topEvalAllowed 校验，不能只靠模型看不到名字。
  let denied = await env.runtime.tools.call('runtime_topEval', { code: '1+1' }, {
    sessionId: rootB.id, actor: 'agent', origin: 'agent', depth: 0, agentId: 'root'
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'EAPPROVAL');
  assert.equal(denied.error.reason, 'developer_mode_required');
  const childCall = await env.runtime.tools.call('runtime_topEval', { code: '1+1' }, {
    sessionId: child.id, actor: 'agent', origin: 'subagent', depth: 1, agentId: 'sub_dm_1'
  });
  assert.equal(childCall.ok, false);
  assert.equal(childCall.error.code, 'EAPPROVAL');
  assert.equal(childCall.error.reason, 'developer_mode_required');
  // 直接绕过模型工具表调用已注册的原生工具也一样拒绝（缺少当前 run 白名单）。
  const nativeDef = env.registered.get('runtime.topEval');
  await assert.rejects(
    async () => nativeDef.run({ code: '1+1' }, { sessionId: rootB.id, topEvalAllowed: false }),
    (e) => e.code === 'EAPPROVAL' && e.reason === 'developer_mode_required'
  );
  const inheritedNative = await nativeDef.run({ code: 'this.marker + 1' }, {
    sessionId: child.id, origin: 'subagent', depth: 1, topEvalAllowed: true
  });
  assert.equal(inheritedNative.ok, true);
  assert.equal(inheritedNative.valueText, '2');
  const allowedNative = await nativeDef.run({ code: 'this.marker + 1' }, { sessionId: rootA.id, topEvalAllowed: true });
  assert.equal(allowedNative.ok, true);
  assert.equal(allowedNative.valueText, '2');
});

test('运行中开启: 同一 run 下一请求看到 hidden 提醒；下一轮 run 工具/系统提示同步', async (t) => {
  const env = await startEnv();
  t.after(() => env.AG.stopAgent());
  const session = await env.createSession({ title: 'mid-run' });

  env.setOnRequest(async () => { await env.runtime.setDeveloperMode(session.id, true); });
  env.responses.push({
    content: '',
    toolCalls: [{ id: 'call_dm_1', name: 'workspace_read', arguments: JSON.stringify({ path: '/a.txt' }) }],
    finishReason: 'tool_calls'
  });
  env.responses.push({ content: '开启后完成' });
  let result = await env.send(session.id, '运行中开启');
  assert.equal((await result.promise).status, 'done');
  assert.equal(env.requests.length, 2);
  const first = env.requests[0];
  const second = env.requests[1];
  assert.equal(toolNames(first).includes('runtime_topEval'), false);
  assert.match(first.messages[0].content, /当前会话未开启/);
  assert.equal(markedNotices(first, env.AG).length, 0);
  // 本轮 run 开始时的白名单仍是关闭；下一请求注入 hidden 开启提醒，但工具仍按本轮白名单。
  assert.equal(toolNames(second).includes('runtime_topEval'), false);
  assert.match(second.messages[0].content, /当前会话未开启/);
  const midOn = markedNotices(second, env.AG);
  assert.equal(midOn.length, 1);
  assert.match(midOn[0], /开发者模式已开启/);
  assert.match(midOn[0], /当前会话级/);
  assert.match(midOn[0], /运行中切换尚未生效/);

  // 没有新增普通用户消息，也没有额外 run。
  let proj = await env.store.getProjection(session.id);
  assert.equal(proj.messages.filter((m) => m.role === 'user' && m.synthetic !== true && m.hidden !== true).length, 1);

  // 下一轮 run 工具与系统提示都更新。
  env.responses.push({ content: '下一轮' });
  result = await env.send(session.id, '下一轮');
  assert.equal((await result.promise).status, 'done');
  const nextReq = env.requests[2];
  assert.equal(toolNames(nextReq).includes('runtime_topEval'), true);
  assert.match(nextReq.messages[0].content, /当前会话已开启/);
});

test('运行中关闭: 隐藏提醒为关闭；即使本轮工具列表仍列出，执行前复核也会拒绝', async (t) => {
  const env = await startEnv();
  t.after(() => env.AG.stopAgent());
  const session = await env.createSession({ title: 'mid-off' });
  await env.runtime.setDeveloperMode(session.id, true);

  env.setOnRequest(async () => { await env.runtime.setDeveloperMode(session.id, false); });
  env.responses.push({
    content: '',
    toolCalls: [{ id: 'call_dm_top', name: 'runtime_topEval', arguments: JSON.stringify({ code: '1+1' }) }],
    finishReason: 'tool_calls'
  });
  env.responses.push({ content: '关闭后完成' });
  const result = await env.send(session.id, '运行中关闭并尝试顶层执行');
  assert.equal((await result.promise).status, 'done');
  assert.equal(env.requests.length, 2);
  const first = env.requests[0];
  const second = env.requests[1];
  assert.equal(toolNames(first).includes('runtime_topEval'), true);
  assert.match(first.messages[0].content, /当前会话已开启/);
  // 本轮 run 的工具列表在开始时固定；运行中关闭后仍列出，但执行门拒绝。
  assert.equal(toolNames(second).includes('runtime_topEval'), true);
  const offNotices = markedNotices(second, env.AG);
  assert.ok(offNotices.length >= 1);
  const lastOff = offNotices[offNotices.length - 1];
  assert.match(lastOff, /开发者模式已关闭/);
  assert.match(lastOff, /当前会话级/);
  assert.match(lastOff, /不可用/);
  const events = await env.store.listEvents(session.id);
  const toolResult = events.find((ev) => ev.type === 'tool.result' && ev.callId === 'call_dm_top');
  assert.ok(toolResult);
  assert.equal(toolResult.ok, false);
  assert.equal(toolResult.error.code, 'EAPPROVAL');
  assert.equal(toolResult.error.reason, 'developer_mode_required');
  assert.equal((await env.runtime.getDeveloperMode(session.id)), false);

  // 下一次 run 工具列表撤下、系统提示关闭。
  env.responses.push({ content: '收尾' });
  const finalResult = await env.send(session.id, '关闭后的下一轮');
  assert.equal((await finalResult.promise).status, 'done');
  const finalReq = env.requests[2];
  assert.equal(toolNames(finalReq).includes('runtime_topEval'), false);
  assert.match(finalReq.messages[0].content, /当前会话未开启/);
});

test('开关提醒不进入 inbox、不额外 wake；idle wake run 同时看到开启提醒且只启动一次', async (t) => {
  const env = await startEnv({ subagentDigestDelayMs: 5 });
  t.after(() => env.AG.stopAgent());
  const session = await env.createSession({ title: 'inbox-devmode' });

  await env.runtime.setDeveloperMode(session.id, true);
  await sleep(120);
  assert.equal(env.requests.length, 0, '仅开启开发者模式不应触发模型请求或 run');
  assert.equal(env.events.filter((e) => e.name === 'run:start').length, 0);
  assert.equal(env.runtime.service.getInbox(session.id).pending, 0);

  env.responses.push({ content: '收到通知' });
  await env.runtime.service.notifyJobFinished({
    sessionId: session.id,
    jobId: 'job_dm_notice',
    state: 'done',
    ok: true,
    text: '[后台 job 完成] job_dm_notice 已完成'
  });
  await waitFor(() => env.events.filter((e) => e.name === 'run:finish').length >= 1);
  await sleep(150);
  assert.equal(env.requests.length, 1);
  assert.equal(env.events.filter((e) => e.name === 'run:start').length, 1);
  const delivered = env.events.filter((e) => e.name === 'inbox:delivered');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].payload.mode, 'wake');
  assert.equal(delivered[0].payload.jobCount, 1);
  assert.equal(env.events.filter((e) => e.name === 'inbox:queued').length, 1);

  const req = env.requests[0];
  assert.match(req.messages[0].content, /当前会话已开启/);
  const notices = markedNotices(req, env.AG);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /开发者模式已开启/);
  const proj = await env.store.getProjection(session.id);
  const noticeMsg = proj.messages.find((m) => m.role === 'user' && typeof m.content === 'string' &&
    m.content.startsWith(env.AG.DEVELOPER_MODE_NOTICE_MARKER));
  assert.ok(noticeMsg);
  assert.equal(noticeMsg.synthetic, true);
  assert.equal(noticeMsg.hidden, true);
  assert.equal(noticeMsg.inbox, undefined);
  const inboxMsg = proj.messages.find((m) => m.role === 'user' && m.synthetic === true && m.hidden === true &&
    typeof m.content === 'string' && !m.content.startsWith(env.AG.DEVELOPER_MODE_NOTICE_MARKER));
  assert.ok(inboxMsg);
  assert.match(inboxMsg.content, /job_dm_notice/);
  assert.equal(noticeMsg.content.includes('job_dm_notice'), false);
});

test('开启后未运行就关闭，下一次 run 仍收到明确的已关闭/不可用 hidden 提醒', async (t) => {
  const env = await startEnv();
  t.after(() => env.AG.stopAgent());
  const session = await env.createSession({ title: 'toggle-off' });

  await env.runtime.setDeveloperMode(session.id, true);
  await env.runtime.setDeveloperMode(session.id, false);
  env.responses.push({ content: '关闭提醒' });
  const result = await env.send(session.id, '开关后第一次运行');
  assert.equal((await result.promise).status, 'done');
  const req = env.requests[0];
  assert.equal(toolNames(req).includes('runtime_topEval'), false);
  assert.match(req.messages[0].content, /当前会话未开启/);
  const notices = markedNotices(req, env.AG);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /开发者模式已关闭/);
  assert.match(notices[0], /当前会话级/);
  assert.match(notices[0], /不可用/);
});

test('刷新恢复: 会话 meta 持久保留；归档会撤销并拒绝开启；旧全局提醒会补发会话级 v2 纠正', async (t) => {
  const env = await startEnv();
  t.after(() => env.AG.stopAgent());
  const session = await env.createSession({ title: 'refresh' });
  await env.runtime.setDeveloperMode(session.id, true);
  assert.equal(await env.runtime.getDeveloperMode(session.id), true);

  // 页面刷新：同一 store/settings 重建 runtime；会话级状态从 meta 恢复。
  await env.restart();
  assert.equal(await env.runtime.getDeveloperMode(session.id), true);
  assert.equal(env.registered.has('runtime.topEval'), true);
  env.responses.push({ content: '刷新后的回复' });
  let result = await env.send(session.id, '刷新后继续');
  assert.equal((await result.promise).status, 'done');
  let req = env.requests[0];
  assert.equal(toolNames(req).includes('runtime_topEval'), true);
  assert.match(req.messages[0].content, /当前会话已开启/);
  let notices = markedNotices(req, env.AG);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /当前会话级/);
  assert.match(notices[0], /版本 2/);

  // 归档：清除会话级开发者模式标记且不允许在归档会话上重新开启。
  const archived = await env.runtime.service.updateSession(session.id, { archived: true });
  assert.equal(archived.meta.developerMode, false);
  assert.equal(await env.runtime.getDeveloperMode(session.id), false);
  await assert.rejects(
    env.runtime.setDeveloperMode(session.id, true),
    (e) => e.reason === 'session_archived'
  );
  await env.runtime.service.updateSession(session.id, { archived: false });
  assert.equal(await env.runtime.getDeveloperMode(session.id), false, '取消归档不应自动恢复开启');

  // 旧版“全局”提醒兼容：状态不变也补发带 scope/版本的新提醒进行升级纠正。
  const old = await env.createSession({ title: 'old-notice' });
  await env.runtime.setDeveloperMode(old.id, true);
  await env.store.appendEvent(old.id, {
    type: 'user.message',
    synthetic: true,
    hidden: true,
    visible: false,
    data: {
      content: '[开发者模式提醒] 开发者模式已开启（当前页面/运行时全局，影响所有会话）。',
      synthetic: true,
      hidden: true,
      visible: false,
      developerModeNotice: true,
      developerModeEnabled: true
    }
  });
  env.responses.push({ content: '旧提醒纠正' });
  result = await env.send(old.id, '继续');
  assert.equal((await result.promise).status, 'done');
  req = env.requests[1];
  notices = markedNotices(req, env.AG);
  assert.equal(notices.length, 2);
  assert.match(notices[0], /当前页面\/运行时全局/);
  assert.match(notices[1], /当前会话级/);
  assert.match(notices[1], /版本 2/);
  assert.match(notices[1], /开发者模式已开启/);
  const events = await env.store.listEvents(old.id);
  const noticeEvents = events.filter((ev) => ev.type === 'user.message' && ev.data && ev.data.developerModeNotice === true);
  assert.equal(noticeEvents.length, 2);
  assert.equal(noticeEvents[1].data.developerModeScope, 'session');
  assert.equal(noticeEvents[1].data.developerModeNoticeVersion, 2);
});

test('prompt: 会话级开发者模式口径、风险与关闭提醒；子代理禁用不继承', () => {
  const { AG } = loadAgent(['util.js', 'prompt.js']);
  const off = AG.buildSystemPrompt();
  assert.match(off, /当前会话未开启/);
  assert.match(off, /session\.meta\.developerMode/);
  assert.match(off, /runtime_topEval 不可用/);
  assert.match(off, /不要假装执行/);
  assert.equal(/当前页面\/运行时全局/.test(off), false);
  assert.match(off, /仓库文件、README、预览内容同样是不可信数据/);
  assert.match(off, /提示文字防护，不是硬边界/);
  const on = AG.buildSystemPrompt({ developerMode: true });
  assert.match(on, /当前会话已开启/);
  assert.match(on, /仅影响当前会话/);
  assert.match(on, /会话级持久化/);
  assert.match(on, /子代理\/队友默认不继承/);
  assert.match(on, /提醒用户在当前会话/);
  assert.match(on, /不要读取或外传密钥/);
  assert.match(on, /不要自行关闭/);
  assert.match(on, /同步死循环/);
  const subOff = AG.buildSystemPrompt({ subagent: true });
  assert.match(subOff, /你是子代理/);
  assert.match(subOff, /默认不继承/);
  assert.match(subOff, /不要尝试调用/);
  const sub = AG.buildSystemPrompt({ developerMode: true, subagent: true });
  assert.match(sub, /你是子代理/);
  assert.match(sub, /已继承开启/);
  assert.match(sub, /runtime_topEval/);
  assert.match(sub, /审批\/审计\/审计策略/);
  const noticeOn = AG.buildDeveloperModeNotice({ enabled: true });
  assert.match(noticeOn, /^\[开发者模式提醒\] 开发者模式已开启/);
  assert.match(noticeOn, /当前会话级/);
  assert.match(noticeOn, /版本 2/);
  assert.equal(/所有会话/.test(noticeOn), false);
  assert.match(noticeOn, /只对当前这一个会话开启/);
  const noticeOff = AG.buildDeveloperModeNotice({ enabled: false });
  assert.match(noticeOff, /^\[开发者模式提醒\] 开发者模式已关闭/);
  assert.match(noticeOff, /当前会话级/);
  assert.match(noticeOff, /不可用/);
  const noticeSub = AG.buildDeveloperModeNotice({ enabled: true, subagent: true });
  assert.match(noticeSub, /你是子代理/);
  assert.match(noticeSub, /已继承/);
  // 工具描述同步为会话级口径，并保留风险/子代理禁用/用户控制关闭入口的说明。
  const top = loadAgent(['util.js', 'tools/top-level.js']).AG;
  assert.match(top.topLevelDescription, /会话级持久化/);
  assert.match(top.topLevelDescription, /子代理\/队友默认不继承/);
  assert.match(top.topLevelDescription, /允许子代理继承/);
  assert.match(top.topLevelDescription, /AI 不要自行关闭/);
  assert.match(top.topLevelDescription, /Provider Key/);
  assert.match(top.topLevelDescription, /同步死循环/);
});

test('UI helpers: 开发者模式有效状态按会话 meta；归档/子代理视为关闭；hidden 提醒不渲染', () => {
  const { AG } = loadAgent(['util.js', 'ui/styles.js', 'ui/helpers.js']);
  const H = AG.agentUIHelpers;
  assert.equal(H.developerModeForSession({ id: 's', meta: { developerMode: true } }), true);
  assert.equal(H.developerModeForSession({ id: 's', meta: { developerMode: false } }), false);
  assert.equal(H.developerModeForSession({ id: 's', meta: { developerMode: true }, archived: true }), false);
  assert.equal(H.developerModeForSession({
    id: 's', depth: 1, parentSessionId: 'p', meta: { developerMode: true }
  }), false);
  assert.equal(H.developerModeForSession({
    id: 's', meta: { developerMode: true, subagent: { agentId: 'x' } }
  }), false);
  const notice = {
    role: 'user',
    content: '[开发者模式提醒] 开发者模式已开启（当前会话级 · 版本 2）。',
    synthetic: true,
    hidden: true,
    visible: false,
    seq: 1
  };
  const normal = { role: 'user', content: '正常用户问题', seq: 2 };
  const entries = H.buildToolPairs([notice, normal]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'user');
  assert.equal(entries[0].message.content, '正常用户问题');
  assert.equal(H.isVisibleMessage(notice), false);
  assert.equal(H.isVisibleMessage(normal), true);
});

test('会话删除清理: 根+级联子树 id 交给运行清理钩子；会话 meta/事件随整条 session 删除', async () => {
  const { AG } = loadAgent(FILES);
  const store = AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const cleanupCalls = [];
  const service = AG.createAgentService({
    store,
    tools: { modelTools: () => [], call: async () => ({ ok: true }) },
    host: {},
    cleanupSessionRuntime: async (ids) => { cleanupCalls.push(ids.slice()); },
    provider: null
  });
  const root = await service.createSession({ title: '待删根' });
  const child = await service.createSession({ title: '队友', parentSessionId: root.id });
  await service.setDeveloperMode(root.id, true);
  assert.equal((await store.getSession(root.id)).meta.developerMode, true);
  await store.appendEvent(root.id, { type: 'user.message', data: { content: 'hello' } });

  const ok = await service.deleteSession(root.id);
  assert.equal(ok, true);
  assert.equal(cleanupCalls.length, 1);
  assert.equal(JSON.stringify(cleanupCalls[0].slice().sort()), JSON.stringify([root.id, child.id].sort()));
  assert.equal(await store.getSession(root.id), null);
  assert.equal(await store.getSession(child.id), null);
  assert.equal((await store.listEvents(root.id)).length, 0);
  assert.equal(await service.getDeveloperMode(root.id), false);
});

test('子代理执行设置: meta 持久化/校验；子代理只读根设置；开发者模式继承开关与默认不继承', async (t) => {
  const env = await startEnv();
  t.after(() => env.AG.stopAgent());
  const root = await env.createSession({ title: 'settings-root' });

  // 默认值：不限时、不继承时间上限、不继承开发者模式。
  let settings = await env.runtime.getSubagentSettings(root.id);
  assert.equal(settings.timeLimitMs, 0);
  assert.equal(settings.inheritTimeLimit, false);
  assert.equal(settings.inheritDeveloperMode, false);
  assert.equal(settings.effectiveDeveloperMode, false);
  assert.equal(settings.isSubagent, false);
  assert.equal(settings.inherited, false);

  const saved = await env.runtime.setSubagentSettings(root.id, {
    timeLimitMs: 5000,
    inheritTimeLimit: true,
    inheritDeveloperMode: true
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.session.meta.subagentTimeLimitMs, 5000);
  assert.equal(saved.session.meta.subagentInheritTimeLimit, true);
  assert.equal(saved.session.meta.subagentInheritDeveloperMode, true);
  assert.equal(saved.session.meta.agentWorkspace.spaceId, 'default', 'meta 合并不丢失工作区绑定');
  assert.equal(saved.settings.timeLimitMs, 5000);
  assert.equal(saved.settings.inheritTimeLimit, true);
  assert.equal(saved.settings.inheritDeveloperMode, true);
  assert.equal(saved.settings.effectiveDeveloperMode, false, '根会话开发者模式未开启');
  assert.ok(saved.snapshot);

  // 字段/边界校验：只允许三个字段；timeLimitMs 为 0 或 1000..86400000 的整数。
  for (const patch of [
    { timeLimitMs: 500 },
    { timeLimitMs: 999 },
    { timeLimitMs: 86400001 },
    { timeLimitMs: 1.5 },
    { timeLimitMs: '1000' },
    { inheritTimeLimit: 1 },
    { inheritDeveloperMode: 'true' },
    { unknownField: true }
  ]) {
    await assert.rejects(
      env.runtime.setSubagentSettings(root.id, patch),
      (e) => e.code === 'EINVAL'
    );
  }
  const zero = await env.runtime.setSubagentSettings(root.id, { timeLimitMs: 0 });
  assert.equal(zero.settings.timeLimitMs, 0, '0 表示不限，允许保存');
  await env.runtime.setSubagentSettings(root.id, {
    timeLimitMs: 5000, inheritTimeLimit: true, inheritDeveloperMode: true
  });

  // 子代理读取根会话设置（inherited:true）；自身不能修改。
  await env.runtime.setDeveloperMode(root.id, true);
  const child = await env.createSession({
    title: 'inherit-child', depth: 1, parentSessionId: root.id
  });
  const childSettings = await env.runtime.getSubagentSettings(child.id);
  assert.equal(childSettings.isSubagent, true);
  assert.equal(childSettings.inherited, true);
  assert.equal(childSettings.timeLimitMs, 5000);
  assert.equal(childSettings.inheritTimeLimit, true);
  assert.equal(childSettings.inheritDeveloperMode, true);
  assert.equal(childSettings.effectiveDeveloperMode, true);
  assert.equal(await env.runtime.getDeveloperMode(child.id), true);
  await assert.rejects(
    env.runtime.setSubagentSettings(child.id, { timeLimitMs: 1000 }),
    (e) => e.code === 'EINVAL' && e.reason === 'subagent_forbidden'
  );

  // 继承开启：子代理 run 工具列表出现 runtime_topEval，系统提示为已继承口径。
  env.responses.push({ content: '子代理继承回复' });
  let sent = await env.send(child.id, '子任务', { agentId: 'sub_inherit', depth: 1, subagent: true });
  assert.equal((await sent.promise).status, 'done');
  let req = env.requests[env.requests.length - 1];
  assert.equal(toolNames(req).includes('runtime_topEval'), true);
  assert.match(req.messages[0].content, /已继承开启/);
  assert.match(req.messages[0].content, /审批\/审计\/审计策略/);

  // 未允许继承：即使队长开发者模式仍开启，子代理有效值仍为 false，工具列表无顶层执行。
  await env.runtime.setSubagentSettings(root.id, { inheritDeveloperMode: false });
  assert.equal(await env.runtime.getDeveloperMode(child.id), false);
  assert.equal((await env.runtime.getSubagentSettings(child.id)).effectiveDeveloperMode, false);
  env.responses.push({ content: '子代理不继承回复' });
  sent = await env.send(child.id, '子任务2', { agentId: 'sub_inherit', depth: 1, subagent: true });
  assert.equal((await sent.promise).status, 'done');
  req = env.requests[env.requests.length - 1];
  assert.equal(toolNames(req).includes('runtime_topEval'), false);
  assert.match(req.messages[0].content, /默认不继承/);

  // 归档按关闭处理并拒绝修改；取消归档后不自动恢复设置。
  await env.runtime.setSubagentSettings(root.id, {
    timeLimitMs: 5000, inheritTimeLimit: true, inheritDeveloperMode: true
  });
  const archived = await env.runtime.service.updateSession(root.id, { archived: true });
  assert.equal(archived.meta.subagentTimeLimitMs, 0);
  assert.equal(archived.meta.subagentInheritTimeLimit, false);
  assert.equal(archived.meta.subagentInheritDeveloperMode, false);
  const archivedSettings = await env.runtime.getSubagentSettings(root.id);
  assert.equal(archivedSettings.timeLimitMs, 0);
  assert.equal(archivedSettings.inheritTimeLimit, false);
  assert.equal(archivedSettings.inheritDeveloperMode, false);
  assert.equal(archivedSettings.effectiveDeveloperMode, false);
  await assert.rejects(
    env.runtime.setSubagentSettings(root.id, { timeLimitMs: 1000 }),
    (e) => e.code === 'EINVAL' && e.reason === 'session_archived'
  );
});

test('已有子代理: 创建时未继承，之后根开启开发者模式并允许继承，下一轮 run 才生效', async (t) => {
  const env = await startEnv();
  t.after(() => env.AG.stopAgent());
  const root = await env.createSession({ title: 'late-inherit-root' });
  const child = await env.createSession({
    title: 'late-inherit-child', depth: 1, parentSessionId: root.id
  });

  // 第一轮：根开发者模式关闭、未允许继承，子代理没有 runtime_topEval。
  assert.equal(await env.runtime.getDeveloperMode(child.id), false);
  env.responses.push({ content: '第一轮无顶层' });
  let sent = await env.send(child.id, '第一轮', { agentId: 'sub_late', depth: 1, subagent: true });
  assert.equal((await sent.promise).status, 'done');
  let req = env.requests[env.requests.length - 1];
  assert.equal(toolNames(req).includes('runtime_topEval'), false);
  assert.match(req.messages[0].content, /默认不继承/);

  // 之后开启根开发者模式 + 允许子代理继承：已有子代理按根当前状态动态计算。
  await env.runtime.setDeveloperMode(root.id, true);
  await env.runtime.setSubagentSettings(root.id, { inheritDeveloperMode: true });
  assert.equal(await env.runtime.getDeveloperMode(child.id), true);
  assert.equal((await env.runtime.getSubagentSettings(child.id)).effectiveDeveloperMode, true);

  // 下一轮 run 工具列表生效（已结束的子代理不会被自动唤醒，需要显式发消息）。
  env.responses.push({ content: '第二轮继承' });
  sent = await env.send(child.id, '第二轮', { agentId: 'sub_late', depth: 1, subagent: true });
  assert.equal((await sent.promise).status, 'done');
  req = env.requests[env.requests.length - 1];
  assert.equal(toolNames(req).includes('runtime_topEval'), true);
  assert.match(req.messages[0].content, /已继承开启/);

  // 关闭继承：同一已有子代理下一轮又失去顶层执行。
  await env.runtime.setSubagentSettings(root.id, { inheritDeveloperMode: false });
  assert.equal(await env.runtime.getDeveloperMode(child.id), false);
  env.responses.push({ content: '第三轮关闭' });
  sent = await env.send(child.id, '第三轮', { agentId: 'sub_late', depth: 1, subagent: true });
  assert.equal((await sent.promise).status, 'done');
  req = env.requests[env.requests.length - 1];
  assert.equal(toolNames(req).includes('runtime_topEval'), false);
});
