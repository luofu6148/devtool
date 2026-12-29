import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

function setup() {
  const { AG } = loadAgent(['util.js', 'settings-store.js']);
  const store = AG.createSettingsStore({ backend: 'memory' });
  return { AG, store };
}

test('settings: 默认值、缺失字段与快照不含密钥', async () => {
  const { store } = setup();
  await store.open();
  const cfg = await store.getProviderConfig();
  assert.equal(cfg.maxOutputTokens, null);
  assert.equal(cfg.contextWindow, null);
  assert.equal(cfg.supportsImages, false);
  assert.equal(cfg.maxImagesPerRequest, null);
  assert.equal(cfg.reasoningMode, 'auto');
  assert.equal(cfg.apiKey, undefined);
  const snap = await store.getSnapshot();
  assert.equal(snap.ready, false);
  assert.deepEqual(JSON.parse(JSON.stringify(snap.missing)), ['baseUrl', 'model']);
  assert.equal(snap.secrets.provider.configured, false);
  assert.equal(snap.secrets.web.configured, false);

  await store.saveProviderConfig({ baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' });
  await store.setApiKey('provider', 'sk-test-secret');
  const snap2 = await store.getSnapshot();
  assert.equal(snap2.ready, true);
  assert.equal(snap2.provider.apiKey, undefined);
  assert.equal(snap2.provider.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(JSON.stringify(snap2).includes('sk-test-secret'), false);
  assert.equal((await store.getSecretInfo()).provider.configured, true);
  assert.equal(snap2.secrets.providerApis['https://api.deepseek.com/v1'].configured, true);
  assert.equal((await store.getApiKey('provider')), 'sk-test-secret');
});

test('settings: 部分更新、校验、provider/web key 隔离与清除', async () => {
  const { store } = setup();
  await store.open();
  await store.saveProviderConfig({ providerName: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1/', model: 'deepseek-chat' });
  let cfg = await store.getProviderConfig();
  assert.equal(cfg.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(cfg.model, 'deepseek-chat');
  cfg = await store.saveProviderConfig({ maxOutputTokens: 1000, supportsImages: true, maxImagesPerRequest: 12, temperature: 0.2 });
  assert.equal(cfg.maxOutputTokens, 1000);
  assert.equal(cfg.supportsImages, true);
  assert.equal(cfg.maxImagesPerRequest, 12);
  assert.equal(cfg.temperature, 0.2);
  cfg = await store.saveProviderConfig({ maxOutputTokens: null, contextWindow: null, maxImagesPerRequest: null });
  assert.equal(cfg.maxOutputTokens, null);
  assert.equal(cfg.contextWindow, null);
  assert.equal(cfg.maxImagesPerRequest, null);
  await assert.rejects(store.saveProviderConfig({ baseUrl: 'ftp://x' }), (e) => e.code === 'EINVAL');
  await assert.rejects(store.saveProviderConfig({ maxOutputTokens: 1.5 }), (e) => e.code === 'EINVAL');
  await assert.rejects(store.saveProviderConfig({ supportsImages: 'yes' }), (e) => e.code === 'EINVAL');
  await assert.rejects(store.saveProviderConfig({ maxImagesPerRequest: 0 }), (e) => e.code === 'EINVAL');
  await assert.rejects(store.saveProviderConfig({ maxImagesPerRequest: 33 }), (e) => e.code === 'EINVAL');
  await assert.rejects(store.saveProviderConfig({ maxImagesPerRequest: 1.5 }), (e) => e.code === 'EINVAL');
  await assert.rejects(store.saveProviderConfig({ apiKey: 'leak' }), (e) => e.code === 'EINVAL');
  await assert.rejects(store.saveProviderConfig({ reasoningMode: 'high-ish' }), (e) => e.code === 'EINVAL');
  cfg = await store.saveProviderConfig({ reasoningMode: 'high' });
  assert.equal(cfg.reasoningMode, 'high');
  cfg = await store.saveProviderConfig({ reasoningMode: 'off' });
  assert.equal(cfg.reasoningMode, 'off');
  await assert.rejects(store.setApiKey('webx', 'x'), (e) => e.code === 'EINVAL');

  await store.setApiKey('web', 'web-key');
  assert.equal(await store.getApiKey('provider'), '');
  assert.equal(await store.getApiKey('web'), 'web-key');
  assert.equal((await store.getSecretInfo()).web.configured, true);
  await store.clearApiKey('web');
  assert.equal((await store.getSecretInfo()).web.configured, false);
  await assert.rejects(store.setApiKey('web', '  '), (e) => e.code === 'EINVAL');
});

test('settings: close/open 后内存数据保留；显式非法 backend 拒绝', async () => {
  const { store } = setup();
  await store.open();
  await store.saveProviderConfig({ baseUrl: 'https://api.deepseek.com', model: 'm' });
  await store.setApiKey('provider', 'k');
  await store.close();
  await store.open();
  assert.equal((await store.getProviderConfig()).model, 'm');
  assert.equal(await store.getApiKey('provider'), 'k');
  const { AG } = setup();
  assert.throws(() => AG.createSettingsStore({ backend: 'idb' }), (e) => e.code === 'EIO');
});

test('settings: Provider API Key 按 Base URL 分 API 保存，不串到别的 API', async () => {
  const { store } = setup();
  await store.open();
  await assert.rejects(store.setApiKey('provider', 'sk-no-base'), (e) => e.code === 'EINVAL');
  await store.saveProviderConfig({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' });
  await store.setApiKey('provider', 'sk-deepseek');
  let snap = await store.getSnapshot();
  assert.equal(snap.secrets.providerApis['https://api.deepseek.com'].configured, true);
  assert.equal(JSON.stringify(snap).includes('sk-deepseek'), false);

  await store.saveProviderConfig({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' });
  assert.equal(await store.getApiKey('provider'), '');
  let info = await store.getSecretInfo();
  assert.equal(info.provider.configured, false);
  assert.equal(info.providerApis['https://api.deepseek.com'].configured, true);
  await store.setApiKey('provider', 'sk-openai');
  info = await store.getSecretInfo();
  assert.equal(info.provider.configured, true);
  assert.equal(info.providerApis['https://api.openai.com/v1'].configured, true);

  await store.saveProviderConfig({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' });
  assert.equal(await store.getApiKey('provider'), 'sk-deepseek');
  await store.clearApiKey('provider');
  snap = await store.getSnapshot();
  assert.equal(snap.secrets.provider.configured, false);
  assert.equal(snap.secrets.providerApis['https://api.openai.com/v1'].configured, true);
  await store.saveProviderConfig({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' });
  assert.equal(await store.getApiKey('provider'), 'sk-openai');
});

test('settings: Base URL 末尾斜杠/chat completions 视为同一 API', async () => {
  const { store } = setup();
  await store.open();
  await store.saveProviderConfig({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' });
  await store.setApiKey('provider', 'sk-deepseek');
  await store.saveProviderConfig({ baseUrl: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat' });
  assert.equal(await store.getApiKey('provider'), 'sk-deepseek');
});

test('settings: 覆盖更新 Key；删除当前 API 清空配置与 Key，删除非当前 API 只删 Key', async () => {
  const { store } = setup();
  await store.open();
  await store.saveProviderConfig({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' });
  await store.setApiKey('provider', 'sk-old');
  await store.setApiKey('provider', 'sk-new');
  assert.equal(await store.getApiKey('provider'), 'sk-new');
  await store.saveProviderConfig({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' });
  await store.setApiKey('provider', 'sk-openai');
  await store.saveProviderConfig({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' });

  let res = await store.removeProviderApi('https://api.openai.com/v1');
  assert.equal(res.removedKey, true);
  assert.equal(res.removedConfig, false);
  assert.equal((await store.getProviderConfig()).baseUrl, 'https://api.deepseek.com');
  assert.equal(await store.getApiKey('provider'), 'sk-new');
  let info = await store.getSecretInfo();
  assert.equal(info.providerApis['https://api.openai.com/v1'], undefined);

  res = await store.removeProviderApi();
  assert.equal(res.removedKey, true);
  assert.equal(res.removedConfig, true);
  const cfg = await store.getProviderConfig();
  assert.equal(cfg.baseUrl, '');
  assert.equal(cfg.model, '');
  assert.equal(cfg.providerName, 'openai-compatible');
  assert.equal(await store.getApiKey('provider'), '');
  info = await store.getSecretInfo();
  assert.equal(info.provider.configured, false);
  assert.equal(Object.keys(info.providerApis).length, 0);
});

test('settings: 全局指令默认空、保存/trim/读取、快照包含与 UTF-8 上限校验', async () => {
  const { AG, store } = setup();
  await store.open();
  assert.equal(await store.getGlobalInstructions(), '');
  let snap = await store.getSnapshot();
  assert.equal(snap.instructions, '');

  const saved = await store.saveGlobalInstructions('  # 全局指令\n正文  ');
  assert.equal(saved, '# 全局指令\n正文');
  assert.equal(await store.getGlobalInstructions(), '# 全局指令\n正文');
  snap = await store.getSnapshot();
  assert.equal(snap.instructions, '# 全局指令\n正文');

  await assert.rejects(store.saveGlobalInstructions(123), (e) => e.code === 'EINVAL');
  await assert.rejects(store.saveGlobalInstructions('x'.repeat(65537)), (e) => e.code === 'EINVAL');
  const max = await store.saveGlobalInstructions('y'.repeat(65536));
  assert.equal(max.length, 65536);
  assert.equal(AG.GLOBAL_INSTRUCTIONS_MAX_BYTES, 65536);
  await assert.rejects(store.saveGlobalInstructions('中'.repeat(21846)), (e) => e.code === 'EINVAL');

  await store.saveGlobalInstructions('');
  assert.equal(await store.getGlobalInstructions(), '');
  snap = await store.getSnapshot();
  assert.equal(snap.instructions, '');
});

test('settings: 用量计价字段可保存/读取/清空并校验', async () => {
  const { store } = setup();
  await store.open();
  assert.equal((await store.getProviderConfig()).pricing, null);
  const saved = await store.saveProviderConfig({ pricing: {
    currency: ' CNY ',
    inputPerM: 2,
    outputPerM: 8,
    cacheReadPerM: 0.5,
    cacheWritePerM: 0
  } });
  assert.equal(saved.pricing.currency, 'CNY');
  assert.equal(saved.pricing.inputPerM, 2);
  assert.equal(saved.pricing.outputPerM, 8);
  assert.equal(saved.pricing.cacheReadPerM, 0.5);
  assert.equal(saved.pricing.cacheWritePerM, 0);
  assert.equal((await store.getProviderConfig()).pricing.inputPerM, 2);
  await assert.rejects(store.saveProviderConfig({ pricing: { inputPerM: -1 } }), (e) => e.code === 'EINVAL');
  await assert.rejects(store.saveProviderConfig({ pricing: { nope: 1 } }), (e) => e.code === 'EINVAL');
  const cleared = await store.saveProviderConfig({ pricing: null });
  assert.equal(cleared.pricing, null);
});
