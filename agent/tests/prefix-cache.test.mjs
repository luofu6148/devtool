import test from 'node:test';
// 模块在 vm realm 中运行，跨 realm 数组/对象用非 strict deepEqual。
import assert from 'node:assert';
import { loadAgent } from './_load-agent.mjs';

const FILES = [
  'util.js',
  'session-store.js',
  'providers/openai.js',
  'prompt.js',
  'context/token-meter.js',
  'context/compactor.js',
  'tools/registry.js',
  'tools/catalog.js',
  'loop.js',
  'service.js'
];

function makeResponse(content) {
  return {
    ok: true,
    id: 'resp',
    model: 'test-model',
    content,
    reasoning: '',
    toolCalls: [],
    finishReason: 'stop',
    usage: {
      promptTokens: 100,
      completionTokens: 10,
      totalTokens: 110,
      cachedPromptTokens: 60,
      reasoningTokens: null
    },
    rawUsage: null,
    responseHeaders: {}
  };
}

async function setup() {
  const { AG } = loadAgent(FILES);
  const host = { activeWorkspaceId: () => 'default', callTool: async () => ({ ok: true }) };
  const tools = AG.createToolRegistry({ host, defs: AG.AGENT_TOOL_DEFS, resolveWorkspaceId: () => 'default' });
  const store = AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const session = await store.createSession({ title: 'cache-prefix' });
  const requests = [];
  const provider = {
    kind: 'fake',
    async streamChat(request) {
      requests.push(request);
      return makeResponse('回复 ' + requests.length);
    }
  };
  const service = AG.createAgentService({
    store,
    tools,
    provider,
    model: 'test-model',
    maxOutputTokens: 1000,
    contextWindow: 1000000,
    loopOptions: {
      maxEmptyRetries: 0,
      maxResourceRetries: 0,
      maxContinuations: 0,
      emptyRetryDelayMs: 0,
      resourceRetryBaseMs: 0,
      maxRetryDelayMs: 1
    }
  });
  return { AG, host, tools, store, session, requests, provider, service };
}

async function send(env, content) {
  const res = await env.service.sendMessage(env.session.id, content);
  assert.equal(res.queued, false);
  return res.promise;
}

test('前缀稳定：连续请求 system/tools 不变、历史只追加、动态信息不进入系统头', async () => {
  const env = await setup();
  for (const text of ['第一条', '第二条', '第三条']) {
    assert.equal((await send(env, text)).status, 'done');
  }
  assert.equal(env.requests.length, 3);
  const system0 = env.requests[0].messages[0];
  const toolsJson = JSON.stringify(env.requests[0].tools);
  assert.equal(system0.role, 'system');
  assert.equal(env.requests[1].messages[0].role, 'system');
  assert.equal(env.requests[1].messages[0].content, system0.content);
  assert.equal(env.requests[2].messages[0].content, system0.content);
  assert.equal(JSON.stringify(env.requests[1].tools), toolsJson);
  assert.equal(JSON.stringify(env.requests[2].tools), toolsJson);
  assert.equal(env.requests[0].tools.length, env.AG.AGENT_TOOL_DEFS.length);
  assert.deepEqual(env.requests[0].tools.map((t) => t.function.name),
    env.requests[2].tools.map((t) => t.function.name));

  // 第二次请求以第一次的完整消息数组为前缀，第三次以第二次为前缀。
  for (let i = 1; i < env.requests.length; i++) {
    const prev = env.requests[i - 1].messages;
    const cur = env.requests[i].messages;
    assert.ok(cur.length > prev.length);
    assert.equal(JSON.stringify(cur.slice(0, prev.length)), JSON.stringify(prev));
  }

  const events = await env.store.listEvents(env.session.id);
  assert.equal(events.filter((e) => e.type === 'cache.reset').length, 0,
    '正常追加不应逐轮制造 cache.reset');
  const reqs = events.filter((e) => e.type === 'context.request');
  assert.equal(reqs.length, 3);
  const h0 = reqs[0].data.header;
  assert.equal(h0.systemHash, reqs[2].data.header.systemHash);
  assert.equal(h0.toolsHash, reqs[2].data.header.toolsHash);
  assert.equal(h0.toolsCount, env.AG.AGENT_TOOL_DEFS.length);
  assert.ok(reqs[0].data.estimatedPromptTokens > 0);
});

test('开发者模式式 schema 变更：新增/撤回工具记录 tool-schema 缓存失效，系统提示仍稳定', async () => {
  const env = await setup();
  // 会话级开发者模式开启后，系统提示固定为“当前会话已开启”；随后只模拟工具增删。
  await env.service.setDeveloperMode(env.session.id, true);
  assert.equal((await send(env, '默认路径')).status, 'done');
  const defaultTools = JSON.stringify(env.requests[0].tools);
  const systemBefore = env.requests[0].messages[0].content;

  env.tools.add({
    id: 'runtime.topEval',
    name: 'runtime_topEval',
    title: '宿主顶层执行',
    description: '模拟开发者模式新增工具',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    risk: 'advanced'
  });
  assert.equal((await send(env, '开启开发者模式后')).status, 'done');
  assert.notEqual(JSON.stringify(env.requests[1].tools), defaultTools);
  assert.equal(env.requests[1].tools.length, env.AG.AGENT_TOOL_DEFS.length + 1);
  assert.equal(env.requests[1].messages[0].content, systemBefore);

  let events = await env.store.listEvents(env.session.id);
  let resets = events.filter((e) => e.type === 'cache.reset');
  assert.equal(resets.length, 1);
  assert.equal(resets[0].data.reason, 'tool-schema');
  assert.equal(resets[0].data.trigger, 'request');
  const reqsAfterAdd = events.filter((e) => e.type === 'context.request');
  assert.notEqual(reqsAfterAdd[1].data.header.toolsHash, reqsAfterAdd[0].data.header.toolsHash);

  env.tools.remove('runtime.topEval');
  assert.equal((await send(env, '关闭开发者模式后')).status, 'done');
  assert.equal(JSON.stringify(env.requests[2].tools), defaultTools);
  events = await env.store.listEvents(env.session.id);
  resets = events.filter((e) => e.type === 'cache.reset');
  assert.equal(resets.length, 2);
  assert.equal(resets[1].data.reason, 'tool-schema');
  assert.equal(resets[1].data.trigger, 'request');
  assert.equal(env.requests[2].messages[0].content, systemBefore);
});
