import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const FILES = [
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
  'tools/native/team.js',
  'service.js'
];

const TEAM_TOOL_NAMES = ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'];

function normalUsage() {
  return { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedPromptTokens: null, reasoningTokens: null };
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
    usage: normalUsage(),
    rawUsage: null,
    responseHeaders: {},
    ...extra
  };
}

function toolCallResponse(name, args) {
  return makeResponse('', {
    toolCalls: [{ id: 'call_' + name, name, arguments: JSON.stringify(args) }],
    finishReason: 'tool_calls'
  });
}

function systemText(request) {
  const m = (request.messages || []).find((x) => x && x.role === 'system');
  return m ? String(m.content) : '';
}

function toolNames(request) {
  return (request.tools || []).map((t) => t && t.function && t.function.name).filter(Boolean);
}

async function setup(providerHandler, opts = {}) {
  const { AG } = loadAgent(FILES);
  const store = AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const serviceRef = { service: null };
  const teamDefs = AG.createTeamTools({ store, serviceRef });
  const teamMap = {};
  for (const d of teamDefs) teamMap[d.id] = d;
  const host = {
    activeWorkspaceId: () => 'default',
    callTool: async (id, args, ctx) => {
      if (teamMap[id]) return teamMap[id].run(args, ctx);
      return { ok: true, data: { mocked: true, tool: id } };
    }
  };
  const tools = AG.createToolRegistry({
    host,
    defs: AG.AGENT_TOOL_DEFS.concat(AG.AGENT_EXTRA_TOOL_DEFS),
    resolveWorkspaceId: () => 'default'
  });
  const requests = [];
  const script = Array.isArray(providerHandler) ? providerHandler.slice() : null;
  const provider = {
    kind: 'fake',
    async streamChat(request) {
      requests.push(request);
      if (script) {
        const item = script.shift();
        if (!item) throw new Error('fake provider script exhausted');
        return typeof item === 'function' ? item(request) : item;
      }
      return providerHandler(request, requests.length);
    }
  };
  const service = AG.createAgentService({
    store,
    tools,
    provider,
    model: 'test-model',
    maxOutputTokens: 100,
    loopOptions: { emptyRetryDelayMs: 0, resourceRetryBaseMs: 0, maxRetryDelayMs: 1 }
  });
  serviceRef.service = service;
  const events = [];
  service.on('session:event', (p) => events.push(p));
  const root = await store.createSession({ title: 'root' });
  const child = await store.createSession({
    title: 'child',
    parentSessionId: root.id,
    meta: { subagent: { agentId: 'sub1', jobId: 'job_1', state: 'running' } }
  });
  return { AG, store, service, tools, requests, events, root, child };
}

async function send(env, sessionId, content) {
  const res = await env.service.sendMessage(sessionId, content);
  assert.equal(res.queued, false);
  return res.promise;
}

test('Team mode: 默认关、根/队友继承、仅根可改、归档/缺失 fail closed', async () => {
  const env = await setup([makeResponse('ok')]);
  const { service, root, child, store, events } = env;

  let rootInfo = await service.getTeamMode(root.id);
  assert.equal(rootInfo.enabled, false);
  assert.equal(rootInfo.rootSessionId, root.id);
  assert.equal(rootInfo.isRoot, true);
  assert.equal(rootInfo.editable, true);
  assert.equal(await service.resolveTeamMode(root.id), false);

  let childInfo = await service.getTeamMode(child.id);
  assert.equal(childInfo.enabled, false);
  assert.equal(childInfo.isRoot, false);
  assert.equal(childInfo.editable, false);
  assert.equal(childInfo.rootSessionId, root.id);
  assert.equal(await service.resolveTeamMode(child.id), false);

  await assert.rejects(
    () => service.setTeamMode(child.id, true),
    (e) => e.code === 'EINVAL' && e.reason === 'team_mode_root_only'
  );
  await assert.rejects(() => service.setTeamMode(root.id, 'on'), (e) => e.code === 'EINVAL');

  const on = await service.setTeamMode(root.id, true);
  assert.equal(on.enabled, true);
  assert.equal(on.changed, true);
  assert.equal((await store.getProjection(root.id)).teamMode, true);
  assert.ok(events.some((p) => p.sessionId === root.id && p.event && p.event.type === 'team.mode' && p.event.data.enabled === true));
  childInfo = await service.getTeamMode(child.id);
  assert.equal(childInfo.enabled, true);
  assert.equal(await service.resolveTeamMode(child.id), true);

  const again = await service.setTeamMode(root.id, true);
  assert.equal(again.enabled, true);
  assert.equal(again.changed, false);
  assert.equal(events.filter((p) => p.event && p.event.type === 'team.mode').length, 1);

  const off = await service.setTeamMode(root.id, false);
  assert.equal(off.enabled, false);
  assert.equal(off.changed, true);
  assert.equal((await store.getProjection(root.id)).teamMode, false);
  assert.equal(await service.resolveTeamMode(child.id), false);

  // 归档根：即使日志里曾开启也 fail closed；不可再改。
  const archivedRoot = await store.createSession({ title: 'archived-root', archived: true });
  await store.appendEvent(archivedRoot.id, { type: 'team.mode', data: { enabled: true } });
  const archivedInfo = await service.getTeamMode(archivedRoot.id);
  assert.equal(archivedInfo.enabled, false);
  assert.equal(archivedInfo.rootArchived, true);
  assert.equal(archivedInfo.editable, false);
  assert.equal(await service.resolveTeamMode(archivedRoot.id), false);
  await assert.rejects(
    () => service.setTeamMode(archivedRoot.id, true),
    (e) => e.code === 'EINVAL' && e.reason === 'session_archived'
  );

  // 不存在/读不到会话按关闭处理。
  const missingInfo = await service.getTeamMode('sess_missing');
  assert.equal(missingInfo.enabled, false);
  assert.equal(missingInfo.editable, false);
});

test('Team mode: loop 过滤 4 个工具、prompt 条件追加、getContext 同步', async () => {
  const env = await setup([makeResponse('off reply'), makeResponse('on reply'), makeResponse('child reply'), makeResponse('off again')]);
  const { service, root, child, requests, events, AG } = env;

  // prompt 单元检查：仓库工具名，无 DSH 专属工具名。
  assert.equal(AG.buildSystemPrompt({ teamMode: false }).includes('共享任务板（Team）'), false);
  const teamPrompt = AG.buildSystemPrompt({ teamMode: true });
  assert.ok(teamPrompt.includes('共享任务板（Team）'));
  assert.ok(teamPrompt.includes('subagent_spawn'));
  assert.ok(teamPrompt.includes('subagent_wait'));
  assert.ok(teamPrompt.includes('send_message'));
  assert.equal(teamPrompt.includes('list_agents'), false);
  assert.equal(teamPrompt.includes('wait_agent'), false);

  let result = await send(env, root.id, '关模式');
  assert.equal(result.status, 'done');
  let req = requests[requests.length - 1];
  let names = toolNames(req);
  for (const n of TEAM_TOOL_NAMES) assert.equal(names.includes(n), false, n + ' should be hidden when off');
  assert.equal(systemText(req).includes('共享任务板（Team）'), false);
  const started = events.filter((p) => p.event && p.event.type === 'run.started').map((p) => p.event.data);
  assert.equal(started.length, 1);
  assert.equal(started[0].toolsHash !== '', true);
  const hashOff = started[0].toolsHash;
  const ctxOff = await service.getContext(root.id);

  await service.setTeamMode(root.id, true);
  result = await send(env, root.id, '开模式');
  assert.equal(result.status, 'done');
  req = requests[requests.length - 1];
  names = toolNames(req);
  for (const n of TEAM_TOOL_NAMES) assert.equal(names.includes(n), true, n + ' should be visible when on');
  assert.ok(systemText(req).includes('共享任务板（Team）'));
  assert.ok(systemText(req).includes('subagent_wait'));
  const started2 = events.filter((p) => p.event && p.event.type === 'run.started').map((p) => p.event.data);
  assert.equal(started2.length, 2);
  assert.notEqual(started2[1].toolsHash, hashOff);
  const ctxOn = await service.getContext(root.id);
  assert.ok(ctxOn.context.breakdown.systemTokens > ctxOff.context.breakdown.systemTokens);
  assert.ok(ctxOn.context.breakdown.toolsTokens > ctxOff.context.breakdown.toolsTokens);

  // 根开启时，队友继承：有 Team 工具与说明，但保留子代理禁用工具。
  result = await send(env, child.id, '队友');
  assert.equal(result.status, 'done');
  req = requests[requests.length - 1];
  names = toolNames(req);
  for (const n of TEAM_TOOL_NAMES) assert.equal(names.includes(n), true, n + ' should be visible for child when on');
  assert.equal(names.includes('ask_user'), false);
  assert.equal(names.includes('subagent_spawn'), false);
  assert.ok(systemText(req).includes('共享任务板（Team）'));

  await service.setTeamMode(root.id, false);
  result = await send(env, child.id, '关模式后队友');
  assert.equal(result.status, 'done');
  req = requests[requests.length - 1];
  names = toolNames(req);
  for (const n of TEAM_TOOL_NAMES) assert.equal(names.includes(n), false, n + ' should be hidden for child when off');
  assert.equal(systemText(req).includes('共享任务板（Team）'), false);
  const ctxOff2 = await service.getContext(child.id);
  assert.ok(ctxOff2.context.breakdown.systemTokens < ctxOn.context.breakdown.systemTokens);
});

test('Team mode: 关闭后模型拿着旧工具列表调用 team_task_create 被运行期拒绝', async () => {
  const env = await setup([
    toolCallResponse('team_task_create', { subject: '越权', description: '模式关闭时调用' }),
    makeResponse('收到工具错误')
  ]);
  const { service, root, store } = env;

  const result = await send(env, root.id, '试图用旧工具');
  assert.equal(result.status, 'done');
  const events = await store.listEvents(root.id);
  const toolResults = events.filter((e) => e.type === 'tool.result');
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0].ok, false);
  assert.match(toolResults[0].error.message, /团队模式未开启/);
  assert.equal(toolResults[0].error.reason, 'team_mode_disabled');
  const proj = await store.getProjection(root.id);
  assert.equal(proj.teamTasks.length, 0);
  assert.equal(proj.teamMode, false);

  // 开启后同一调用可成功创建，并写入 owner/createdBy 身份。
  const env2 = await setup([
    toolCallResponse('team_task_create', { subject: '正常', description: '模式开启时调用' }),
    makeResponse('创建完成')
  ]);
  await env2.service.setTeamMode(env2.root.id, true);
  const r2 = await send(env2, env2.root.id, '正常创建');
  assert.equal(r2.status, 'done');
  const proj2 = await env2.store.getProjection(env2.root.id);
  assert.equal(proj2.teamTasks.length, 1);
  assert.equal(proj2.teamTasks[0].createdByAgentId, 'root');
  assert.equal(proj2.teamTasks[0].status, 'pending');
  const tr2 = (await env2.store.listEvents(env2.root.id)).filter((e) => e.type === 'tool.result');
  assert.equal(tr2.length, 1);
  assert.equal(tr2[0].ok, true);
});

test('Team mode: UI 续聊队友（opts 无 agentId/depth）按会话身份运行且保留子代理限制', async () => {
  const env = await setup([
    toolCallResponse('team_task_create', { subject: '队友任务', description: '由续聊队友创建' }),
    makeResponse('队友完成')
  ]);
  const { service, store, root, child, requests, events } = env;
  await service.setTeamMode(root.id, true);
  // 模拟已结束队友被用户从 UI 直接续聊：sendMessage 不带 opts。
  await store.updateSession(child.id, {
    meta: { subagent: { agentId: 'sub1', jobId: 'job_1', state: 'done' } }
  });
  const result = await send(env, child.id, '继续');
  assert.equal(result.status, 'done');

  const req = requests[requests.length - 1];
  const names = toolNames(req);
  for (const n of TEAM_TOOL_NAMES) assert.equal(names.includes(n), true, n);
  assert.equal(names.includes('ask_user'), false);
  assert.equal(names.includes('subagent_spawn'), false);
  assert.equal(names.includes('runtime_topEval'), false);
  assert.ok(systemText(req).includes('共享任务板（Team）'));

  const started = events.filter((p) => p.event && p.event.type === 'run.started').map((p) => p.event.data);
  assert.equal(started.length, 1);
  assert.equal(started[0].agentId, 'sub1');
  assert.equal(started[0].depth, 1);

  const proj = await store.getProjection(root.id);
  assert.equal(proj.teamTasks.length, 1);
  assert.equal(proj.teamTasks[0].createdByAgentId, 'sub1');
  assert.equal(proj.teamTasks[0].createdBySessionId, child.id);
});
