import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const FILES = [
  'util.js',
  'instructions.js',
  'session-store.js',
  'providers/openai.js',
  'prompt.js',
  'jobs.js',
  'subagents.js',
  'tools/registry.js',
  'tools/catalog.js',
  'tools/top-level.js',
  'tools/native/web.js',
  'tools/native/sandbox.js',
  'tools/native/tasks.js',
  'tools/native/workspace-image.js',
  'tools/native/screenshot.js',
  'tools/native/jobs.js',
  'tools/native/subagents.js',
  'tools/native/team.js',
  'tools/native/index.js',
  'loop.js',
  'service.js',
  'settings-store.js',
  'boot.js'
];

const BOOT_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

function setup() {
  const { AG } = loadAgent(FILES);
  const registered = new Map();
  const host = {
    activeWorkspaceId: () => 'default',
    getWorkspace: () => ({ activeWorkspaceId: 'default', workspaces: [{ id: 'default', name: '默认空间' }] }),
    getServices: () => ({ tools: {}, workspace: {} }),
    registerNativeTool: (def) => { registered.set(def.id, def); return { id: def.id }; },
    unregisterNativeTool: (id) => registered.delete(id),
    callTool: async () => ({ ok: true })
  };
  const settings = AG.createSettingsStore({ backend: 'memory' });
  const store = AG.createSessionStore({ backend: 'memory' });
  const factoryCalls = [];
  const responses = [];
  const providerFactory = (config) => {
    factoryCalls.push(config);
    return {
      kind: 'fake',
      async streamChat(request, options) {
        const item = responses.shift();
        if (!item) throw new Error('no fake response');
        if (item.throw) throw item.throw;
        if (item.content && options && options.onEvent) options.onEvent({ type: 'text-delta', text: item.content });
        return {
          ok: true, id: 'resp', model: config.model, content: item.content || '', reasoning: '',
          toolCalls: item.toolCalls || [], finishReason: item.finishReason || 'stop', usage: null, rawUsage: null, responseHeaders: {}
        };
      },
      async listModels() { return { ok: true, models: [{ id: 'm1' }, { id: 'm2' }] }; }
    };
  };
  return { AG, host, settings, store, providerFactory, factoryCalls, responses, registered };
}

test('boot: startAgent 组装 store/service/provider/native 工具；显式启动不自动请求模型', async () => {
  const env = setup();
  const runtime = await env.AG.startAgent({
    host: env.host,
    store: env.store,
    settings: env.settings,
    providerFactory: env.providerFactory,
    mountUI: false,
    registerNativeTools: true
  });
  assert.equal(runtime.providerManager.ready(), false);
  assert.equal(env.factoryCalls.length, 0);
  assert.equal(runtime.nativeTools.complete, true);
  assert.equal(runtime.nativeTools.registered.length, 23);
  // 23 个自有原生工具 + 始终注册但受会话白名单门控的 runtime.topEval。
  assert.equal(env.registered.size, 24);
  assert.ok(env.registered.has('web_search'));
  assert.ok(env.registered.has('read_image'));
  assert.ok(env.registered.has('todo_write'));
  assert.equal(env.registered.has('ask_user'), false);
  assert.equal(env.AG._runtime, runtime);
  assert.equal(env.AG.getRuntime(), runtime);
  assert.equal(env.responses.length, 0);

  // 保存配置后 provider 管理器重建，服务可以使用
  const snap = await runtime.saveProviderConfig({ providerName: 'fake', baseUrl: 'http://127.0.0.1:9/v1', model: 'fake-model', maxOutputTokens: 100 });
  assert.equal(snap.providerReady, true);
  assert.equal(env.factoryCalls.length, 1);
  assert.equal(env.factoryCalls[0].model, 'fake-model');
  await runtime.setApiKey('provider', 'sk-x');
  assert.equal(env.factoryCalls.length, 2);
  const settingsSnap = await runtime.getSettingsSnapshot();
  assert.equal(JSON.stringify(settingsSnap).includes('sk-x'), false);
  const test = await runtime.testProvider();
  assert.equal(test.ok, true);
  assert.equal(test.models.length, 2);

  // 一轮真实（假 provider）对话
  env.responses.push({ content: 'boot 测试回复' });
  const session = await runtime.service.createSession({ title: '新会话' });
  const sent = await runtime.service.sendMessage(session.id, '你好');
  const r = await sent.promise;
  assert.equal(r.status, 'done');
  const proj = await runtime.store.getProjection(session.id);
  assert.equal(proj.messages[1].content, 'boot 测试回复');

  // 停止卸载：注销原生工具、关闭 store（数据仍可由新 store 打开）
  const stopped = await env.AG.stopAgent();
  assert.equal(stopped, true);
  assert.equal(env.AG.getRuntime(), null);
  assert.equal(env.registered.size, 0);
});

test('boot: startAgent 幂等；缺 UI 时给出明确错误并可清理', async () => {
  const env = setup();
  const runtime = await env.AG.startAgent({ host: env.host, store: env.store, settings: env.settings, providerFactory: env.providerFactory, mountUI: false, registerNativeTools: false });
  const again = await env.AG.startAgent({ host: env.host, store: env.store, settings: env.settings, providerFactory: env.providerFactory, mountUI: false, registerNativeTools: false });
  assert.equal(again, runtime);
  await env.AG.stopAgent();
  env.AG._runtime = null;
  // mountUI 默认 true，但本测试没有 UI 模块；应报明确错误，而不是假装启动成功。
  await assert.rejects(env.AG.startAgent({ host: env.host, store: env.store, settings: env.settings, providerFactory: env.providerFactory, registerNativeTools: true }), (e) => e.code === 'EIO');
  assert.equal(env.registered.size, 0, '启动失败后 native 工具必须被注销');
  await env.AG.stopAgent();
});

test('boot: provider supportsImages 同步到 service 与 read_image 工具能力', async () => {
  const env = setup();
  env.host.getServices = () => ({
    tools: {},
    workspace: {
      read: async (ws, p) => ({
        ws,
        path: p,
        version: 1,
        encoding: 'dataurl',
        mime: 'image/png',
        content: BOOT_PNG_DATA_URL,
        size: BOOT_PNG_DATA_URL.length
      })
    }
  });
  const runtime = await env.AG.startAgent({
    host: env.host,
    store: env.store,
    settings: env.settings,
    providerFactory: env.providerFactory,
    mountUI: false,
    registerNativeTools: true
  });
  assert.equal(runtime.service.getRuntime().supportsImages, false);
  const readImage = env.registered.get('read_image');
  await assert.rejects(readImage.run({ path: '/img/a.png' }, {}), (e) =>
    e.code === 'EUNSUPPORTED' && e.reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES');

  const snap = await runtime.saveProviderConfig({
    providerName: 'fake',
    baseUrl: 'http://127.0.0.1:9/v1',
    model: 'fake-model',
    supportsImages: true,
    maxImagesPerRequest: 20,
    maxOutputTokens: 100
  });
  assert.equal(snap.providerReady, true);
  assert.equal(runtime.service.getRuntime().supportsImages, true);
  assert.equal(runtime.service.getRuntime().maxImagesPerRequest, 20);
  const result = await readImage.run({ path: '/img/a.png' }, {});
  assert.equal(result.ok, true);
  assert.equal(result.data.imageContentInjected, true);
  assert.equal(result.content.length, 2);
  assert.equal(result.content[1].type, 'image');
  assert.equal(JSON.stringify(result.content).includes('base64'), false);

  await runtime.saveProviderConfig({ supportsImages: false });
  assert.equal(runtime.service.getRuntime().supportsImages, false);
  await assert.rejects(readImage.run({ path: '/img/a.png' }, {}), (e) =>
    e.code === 'EUNSUPPORTED' && e.reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES');
  await env.AG.stopAgent();
});

test('providerManager: DeepSeek 自动 256000/1048576；其他 Provider 不强发 max_tokens', async () => {
  const env = setup();
  await env.settings.open();
  const pm = env.AG.createProviderManager({ settings: env.settings, providerFactory: env.providerFactory });
  await env.settings.saveProviderConfig({ baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' });
  await pm.reload();
  assert.equal(pm.maxOutputTokens(), 256000);
  assert.equal(pm.contextWindow(), 1048576);
  await env.settings.saveProviderConfig({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' });
  await pm.reload();
  assert.equal(pm.maxOutputTokens(), null);
  assert.equal(pm.contextWindow(), null);
  assert.equal(pm.maxImagesPerRequest(), null);
  await env.settings.saveProviderConfig({ maxOutputTokens: 8192, contextWindow: 128000, maxImagesPerRequest: 16 });
  await pm.reload();
  assert.equal(pm.maxOutputTokens(), 8192);
  assert.equal(pm.contextWindow(), 128000);
  assert.equal(pm.maxImagesPerRequest(), 16);
});

test('providerManager: DeepSeek 思考模式映射 thinking/reasoning_effort；非 DeepSeek 不发送', async () => {
  const env = setup();
  await env.settings.open();
  const pm = env.AG.createProviderManager({ settings: env.settings, providerFactory: env.providerFactory });
  await env.settings.saveProviderConfig({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', reasoningMode: 'off' });
  await pm.reload();
  let cfg = env.factoryCalls[env.factoryCalls.length - 1];
  assert.equal(cfg.extraBody.thinking.type, 'disabled');
  assert.equal(cfg.extraBody.reasoning_effort, undefined);
  assert.equal(JSON.stringify(pm.extraBody()), JSON.stringify({ thinking: { type: 'disabled' } }));

  await env.settings.saveProviderConfig({ reasoningMode: 'high' });
  await pm.reload();
  cfg = env.factoryCalls[env.factoryCalls.length - 1];
  assert.equal(cfg.extraBody.thinking.type, 'enabled');
  assert.equal(cfg.extraBody.reasoning_effort, 'high');
  assert.equal(JSON.stringify(pm.extraBody()), JSON.stringify({
    thinking: { type: 'enabled' },
    reasoning_effort: 'high'
  }));

  await env.settings.saveProviderConfig({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', reasoningMode: 'high' });
  await pm.reload();
  cfg = env.factoryCalls[env.factoryCalls.length - 1];
  assert.equal(cfg.extraBody, undefined);
  assert.equal(pm.extraBody(), null);
});

test('boot: Provider 思考 extraBody 同步到 service runtime，cache header 元数据不再恒为 null', async () => {
  const env = setup();
  const runtime = await env.AG.startAgent({
    host: env.host,
    store: env.store,
    settings: env.settings,
    providerFactory: env.providerFactory,
    mountUI: false,
    registerNativeTools: true
  });
  try {
    await runtime.saveProviderConfig({
      providerName: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningMode: 'high'
    });
    assert.equal(JSON.stringify(runtime.service.getRuntime().extraBody), JSON.stringify({
      thinking: { type: 'enabled' },
      reasoning_effort: 'high'
    }));
  } finally {
    await env.AG.stopAgent();
  }
});

test('boot: /models 自动探测不要求先选模型；Provider Key 按 API(Base URL) 隔离', async () => {
  const env = setup();
  const runtime = await env.AG.startAgent({
    host: env.host,
    store: env.store,
    settings: env.settings,
    providerFactory: env.providerFactory,
    mountUI: false,
    registerNativeTools: false
  });
  await runtime.saveProviderConfig({ baseUrl: 'https://api.deepseek.com' });
  assert.equal(runtime.providerManager.ready(), false);
  const disc = await runtime.discoverModels();
  assert.equal(disc.ok, true);
  assert.ok(disc.models.length >= 1);
  assert.equal(runtime.providerManager.ready(), false);

  await runtime.setApiKey('provider', 'sk-ds');
  await runtime.saveProviderConfig({ model: 'deepseek-chat' });
  assert.equal(runtime.providerManager.ready(), true);
  assert.equal(env.factoryCalls[env.factoryCalls.length - 1].apiKey, 'sk-ds');

  await runtime.saveProviderConfig({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' });
  assert.equal(env.factoryCalls[env.factoryCalls.length - 1].apiKey, '');
  await runtime.setApiKey('provider', 'sk-oa');
  assert.equal(env.factoryCalls[env.factoryCalls.length - 1].apiKey, 'sk-oa');

  await runtime.saveProviderConfig({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' });
  assert.equal(env.factoryCalls[env.factoryCalls.length - 1].apiKey, 'sk-ds');
  const snap = await runtime.getSettingsSnapshot();
  assert.equal(JSON.stringify(snap).includes('sk-ds'), false);
  assert.equal(JSON.stringify(snap).includes('sk-oa'), false);

  await runtime.removeProviderApi('https://api.openai.com/v1');
  assert.equal((await runtime.getSettingsSnapshot()).provider.baseUrl, 'https://api.deepseek.com');
  await runtime.removeProviderApi();
  const removed = await runtime.getSettingsSnapshot();
  assert.equal(removed.provider.baseUrl, '');
  assert.equal(removed.provider.model, '');
  assert.equal(removed.secrets.provider.configured, false);
  assert.equal(Object.keys(removed.secrets.providerApis).length, 0);
  await env.AG.stopAgent();
});

test('会话级开发模式: 顶层执行实现始终注册但受白名单门控；开启写会话 meta，停止时撤回', async () => {
  const env = setup();
  const top = {
    marker: 41,
    eval: function (code) { return Function('return (' + code + ')').call(this); }
  };
  const runtime = await env.AG.startAgent({
    host: env.host,
    store: env.store,
    settings: env.settings,
    providerFactory: env.providerFactory,
    mountUI: false,
    registerNativeTools: true,
    topWindow: { top }
  });
  // 顶层执行实现始终注册，便于执行门识别直接调用；但默认没有任何会话开启。
  assert.equal(env.registered.has('runtime.topEval'), true);
  assert.ok(runtime.tools.resolve('runtime.topEval'));
  assert.equal(runtime.tools.listModelTools().length, 45);
  const initialSnap = await runtime.getSettingsSnapshot();
  assert.equal('developerMode' in initialSnap, false);
  assert.equal(initialSnap.topLevelToolRegistered, true);
  const session = await runtime.service.createSession({ title: 'dev-session' });
  assert.equal(await runtime.getDeveloperMode(session.id), false);

  const result = await runtime.setDeveloperMode(session.id, true);
  assert.equal(result.developerMode, true);
  assert.equal(result.topLevelToolRegistered, true);
  assert.equal(result.session.meta.developerMode, true);
  assert.equal(await runtime.getDeveloperMode(session.id), true);
  assert.equal(env.registered.has('runtime.topEval'), true);
  const nativeDef = env.registered.get('runtime.topEval');
  // 缺少当前 run 白名单直接调用原生工具也必须拒绝（不能只靠隐藏工具名）。
  await assert.rejects(
    async () => nativeDef.run({ code: '1+1' }, { sessionId: session.id }),
    (e) => e.code === 'EAPPROVAL' && e.reason === 'developer_mode_required'
  );
  const out = await nativeDef.run({ code: 'this.marker + 1' }, { sessionId: session.id, topEvalAllowed: true });
  assert.equal(out.ok, true);
  assert.equal(out.valueText, '42');
  assert.equal(out.target, 'window.top');

  const off = await runtime.setDeveloperMode(session.id, false);
  assert.equal(off.developerMode, false);
  assert.equal(off.session.meta.developerMode, false);
  assert.equal(await runtime.getDeveloperMode(session.id), false);
  assert.equal(env.registered.has('runtime.topEval'), true, '工具实现始终保留以执行白名单拒绝');

  await env.AG.stopAgent();
  assert.equal(env.registered.has('runtime.topEval'), false);
  assert.equal(env.registered.size, 0);
});

test('boot: 设置里的全局指令经 getGlobalInstructions 进入首 run，runtime 可保存并查询状态', async () => {
  const env = setup();
  await env.settings.saveGlobalInstructions('GLOBAL FROM SETTINGS');
  const runtime = await env.AG.startAgent({
    host: env.host,
    store: env.store,
    settings: env.settings,
    providerFactory: env.providerFactory,
    mountUI: false,
    registerNativeTools: false
  });
  const providerSnap = await runtime.saveProviderConfig({
    providerName: 'fake',
    baseUrl: 'http://127.0.0.1:9/v1',
    model: 'fake-model',
    maxOutputTokens: 100
  });
  assert.equal(providerSnap.providerReady, true);
  assert.equal(providerSnap.instructions, 'GLOBAL FROM SETTINGS');

  env.responses.push({ content: 'boot 指令回复' });
  const session = await runtime.service.createSession({ title: '新会话' });
  const sent = await runtime.service.sendMessage(session.id, '你好');
  const r = await sent.promise;
  assert.equal(r.status, 'done');
  let proj = await runtime.store.getProjection(session.id);
  assert.equal(proj.messages[0].role, 'user');
  assert.equal(proj.messages[0].instructions, true);
  assert.equal(proj.messages[0].instructionsMeta.mode, 'baseline');
  assert.ok(proj.messages[0].content.includes('GLOBAL FROM SETTINGS'));
  assert.equal(proj.messages[1].content, '你好');
  const status = runtime.getInstructions(session.id);
  assert.equal(status.injected, true);
  assert.equal(status.mode, 'baseline');
  assert.equal((await runtime.getSettingsSnapshot()).instructions, 'GLOBAL FROM SETTINGS');

  const saved = await runtime.saveGlobalInstructions('  GLOBAL V2  ');
  assert.equal(saved.instructions, 'GLOBAL V2');
  env.responses.push({ content: '第二轮' });
  const sent2 = await runtime.service.sendMessage(session.id, '再来');
  await sent2.promise;
  proj = await runtime.store.getProjection(session.id);
  const instrs = proj.messages.filter((m) => m.instructions === true);
  assert.equal(instrs.length, 2);
  assert.equal(instrs[1].instructionsMeta.mode, 'update');
  assert.ok(instrs[1].content.includes('Updated instructions from: 全局 AGENTS.md（Agent 设置）'));
  assert.ok(instrs[1].content.includes('GLOBAL V2'));
  await env.AG.stopAgent();
});
