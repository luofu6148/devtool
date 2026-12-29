/*
 * 本机能力探测（DT.Capabilities）Node 测试。
 * 只加载 app/ui/settings.js 的探测服务，用假环境覆盖可用/不支持/persisted/estimate/persist。
 * 运行：node --test tests/capabilities.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SETTINGS_CODE = fs.readFileSync(path.join(ROOT, 'src', 'app', 'ui', 'settings.js'), 'utf8');

function loadCapabilities(globals = {}) {
  const DT = {
    nowIso: () => new Date().toISOString(),
    makeError: (code, message) => {
      const e = new Error(message || code);
      e.code = code;
      return e;
    },
    formatBytes: (n) => String(n)
  };
  DT.uiShared = {
    h: () => ({}),
    toast: () => {},
    confirm: async () => true,
    errMsg: (e) => (e && e.message) || String(e),
    fmtSize: (n) => String(n),
    byteLen: () => 0,
    getSettings: async () => ({}),
    saveSettings: async () => ({})
  };
  DT.UI = { registerPanel: () => {} };
  const sandbox = {
    DT,
    console,
    setTimeout,
    clearTimeout,
    navigator: globals.navigator,
    indexedDB: globals.indexedDB,
    HTMLAnchorElement: globals.HTMLAnchorElement,
    HTMLCanvasElement: globals.HTMLCanvasElement,
    CanvasRenderingContext2D: globals.CanvasRenderingContext2D,
    showSaveFilePicker: globals.showSaveFilePicker,
    BroadcastChannel: globals.BroadcastChannel,
    isSecureContext: globals.isSecureContext
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SETTINGS_CODE, sandbox, { filename: 'settings.js' });
  return { DT, sandbox };
}

function browserEnv(opts = {}) {
  const calls = { persisted: 0, persist: 0, estimate: 0 };
  const storage = {
    persisted: async () => {
      calls.persisted++;
      if (opts.persistedThrows) throw new Error('persisted boom');
      return opts.persisted === undefined ? true : opts.persisted;
    },
    persist: async () => {
      calls.persist++;
      if (opts.persistThrows) throw new Error('persist boom');
      return opts.persistGranted === undefined ? true : opts.persistGranted;
    },
    estimate: async () => {
      calls.estimate++;
      if (opts.estimateThrows) throw new Error('estimate boom');
      if (opts.estimateMissing) return undefined;
      return opts.estimate === undefined ? { usage: 1048576, quota: 1048576 * 100 } : opts.estimate;
    }
  };
  if (opts.storageMissing) delete storage.persisted;
  if (opts.persistMissing) delete storage.persist;
  if (opts.estimateMissingFn) delete storage.estimate;
  const env = {
    isSecureContext: opts.secure === undefined ? true : opts.secure,
    navigator: opts.storageMissing ? {} : {
      storage,
      locks: { request: async () => {} }
    },
    indexedDB: opts.indexedDBMissing ? undefined : { open: () => ({}) },
    HTMLAnchorElement: { prototype: { download: '' } },
    CanvasRenderingContext2D: { prototype: { drawElementImage: () => {} } },
    HTMLCanvasElement: { prototype: { requestPaint: () => {} } },
    showSaveFilePicker: () => {},
    BroadcastChannel: function FakeBroadcastChannel() {}
  };
  return { env, calls, storage };
}

test('capabilities: full environment reports all fields without auto persist', async () => {
  const { env, calls } = browserEnv();
  const { DT } = loadCapabilities(env);
  const info = await DT.Capabilities.probe();
  assert.equal(info.secureContext, true);
  assert.equal(info.htmlScreenshot.supported, true);
  assert.equal(info.htmlScreenshot.reason, '');
  assert.equal(info.htmlScreenshot.required, 'Chrome 157+');
  assert.equal(info.indexedDB.supported, true);
  assert.equal(info.storage.supported, true);
  assert.equal(info.storage.persisted.supported, true);
  assert.equal(info.storage.persisted.granted, true);
  assert.equal(info.storage.persist.supported, true);
  assert.equal(info.storage.estimate.supported, true);
  assert.equal(info.storage.estimate.usage, 1048576);
  assert.equal(info.storage.estimate.quota, 1048576 * 100);
  assert.ok(Math.abs(info.storage.estimate.ratio - 0.01) < 1e-9);
  assert.equal(info.storage.estimate.approximate, true);
  assert.equal(info.downloads.anchorDownload, true);
  assert.equal(info.downloads.showSaveFilePicker, true);
  assert.equal(info.broadcastChannel, true);
  assert.equal(info.webLocks, true);
  assert.equal(calls.persist, 0, 'probe must not call navigator.storage.persist()');
  assert.equal(typeof info.at, 'string');
  assert.ok(!Number.isNaN(Date.parse(info.at)));
});

test('capabilities: caches one probe and force refreshes', async () => {
  const { env, calls } = browserEnv();
  const { DT } = loadCapabilities(env);
  const first = await DT.Capabilities.probe();
  assert.equal(calls.persisted, 1);
  assert.equal(calls.estimate, 1);
  assert.equal(DT.Capabilities.get(), first);
  const again = await DT.Capabilities.probe();
  assert.equal(calls.persisted, 1);
  assert.equal(calls.estimate, 1);
  assert.equal(again, first);
  await DT.Capabilities.probe({ force: true });
  assert.equal(calls.persisted, 2);
  assert.equal(calls.estimate, 2);
});

test('capabilities: unsupported environment degrades with reasons and no crash', async () => {
  const { DT } = loadCapabilities({
    navigator: {},
    isSecureContext: false
  });
  const info = await DT.Capabilities.probe();
  assert.equal(info.secureContext, false);
  assert.equal(info.htmlScreenshot.supported, false);
  assert.ok(String(info.htmlScreenshot.reason).indexOf('Chrome') >= 0, info.htmlScreenshot.reason);
  assert.equal(info.indexedDB.supported, false);
  assert.ok(info.indexedDB.reason.length > 0);
  assert.equal(info.storage.supported, false);
  assert.equal(info.storage.persisted.supported, false);
  assert.equal(info.storage.persisted.granted, null);
  assert.ok(info.storage.persisted.reason.indexOf('Storage API') >= 0, info.storage.persisted.reason);
  assert.equal(info.storage.persist.supported, false);
  assert.ok(info.storage.persist.reason.length > 0);
  assert.equal(info.storage.estimate.supported, false);
  assert.ok(info.storage.estimate.reason.length > 0);
  assert.equal(info.downloads.anchorDownload, false);
  assert.equal(info.downloads.showSaveFilePicker, false);
  assert.equal(info.broadcastChannel, false);
  assert.equal(info.webLocks, false);
});

test('capabilities: no window/navigator still resolves safely', async () => {
  const { DT } = loadCapabilities({});
  const info = await DT.Capabilities.probe();
  assert.equal(info.storage.supported, false);
  assert.equal(info.htmlScreenshot.supported, false);
  assert.equal(info.indexedDB.supported, false);
  const res = await DT.Capabilities.requestPersist();
  assert.equal(res.supported, false);
  assert.equal(res.granted, null);
  assert.ok(res.reason.length > 0);
});

test('capabilities: persisted true/false and read failure states', async () => {
  const t = loadCapabilities(browserEnv({ persisted: true }).env);
  let info = await t.DT.Capabilities.probe();
  assert.equal(info.storage.persisted.granted, true);
  const f = loadCapabilities(browserEnv({ persisted: false }).env);
  info = await f.DT.Capabilities.probe();
  assert.equal(info.storage.persisted.granted, false);
  const err = loadCapabilities(browserEnv({ persistedThrows: true }).env);
  info = await err.DT.Capabilities.probe();
  assert.equal(info.storage.persisted.supported, true);
  assert.equal(info.storage.persisted.granted, null);
  assert.ok(info.storage.persisted.reason.indexOf('读取失败') >= 0, info.storage.persisted.reason);
});

test('capabilities: estimate missing/partial/throwing degrades with reasons', async () => {
  const missing = loadCapabilities(browserEnv({ estimateMissingFn: true }).env);
  let info = await missing.DT.Capabilities.probe();
  assert.equal(info.storage.estimate.supported, false);
  assert.ok(info.storage.estimate.reason.length > 0);
  assert.equal(info.storage.estimate.usage, null);
  assert.equal(info.storage.estimate.quota, null);

  const partial = loadCapabilities(browserEnv({ estimate: { usage: 12345 } }).env);
  info = await partial.DT.Capabilities.probe();
  assert.equal(info.storage.estimate.supported, true);
  assert.equal(info.storage.estimate.usage, 12345);
  assert.equal(info.storage.estimate.quota, null);
  assert.ok(info.storage.estimate.reason.indexOf('quota') >= 0, info.storage.estimate.reason);
  assert.equal(info.storage.estimate.ratio, null);

  const undef = loadCapabilities(browserEnv({ estimateMissing: true }).env);
  info = await undef.DT.Capabilities.probe();
  assert.equal(info.storage.estimate.usage, null);
  assert.equal(info.storage.estimate.quota, null);
  assert.ok(info.storage.estimate.reason.indexOf('未返回数据') >= 0, info.storage.estimate.reason);

  const thrown = loadCapabilities(browserEnv({ estimateThrows: true }).env);
  info = await thrown.DT.Capabilities.probe();
  assert.equal(info.storage.estimate.supported, true);
  assert.equal(info.storage.estimate.usage, null);
  assert.ok(info.storage.estimate.reason.indexOf('读取失败') >= 0, info.storage.estimate.reason);
});

test('capabilities: requestPersist is explicit, handles grant/deny/failure/unsupported', async () => {
  const granted = loadCapabilities(browserEnv({ persisted: false, persistGranted: true }).env);
  let res = await granted.DT.Capabilities.requestPersist();
  assert.equal(res.ok, true);
  assert.equal(res.supported, true);
  assert.equal(res.granted, true);
  assert.equal(res.reason, '');

  const denied = loadCapabilities(browserEnv({ persisted: false, persistGranted: false }).env);
  res = await denied.DT.Capabilities.requestPersist();
  assert.equal(res.ok, true);
  assert.equal(res.supported, true);
  assert.equal(res.granted, false);
  assert.ok(res.reason.length > 0);

  const failed = loadCapabilities(browserEnv({ persistThrows: true }).env);
  res = await failed.DT.Capabilities.requestPersist();
  assert.equal(res.ok, false);
  assert.equal(res.supported, true);
  assert.equal(res.granted, null);
  assert.ok(res.reason.indexOf('申请失败') >= 0, res.reason);

  const unsupported = loadCapabilities({ navigator: {} });
  res = await unsupported.DT.Capabilities.requestPersist();
  assert.equal(res.ok, false);
  assert.equal(res.supported, false);
  assert.equal(res.granted, null);
  assert.ok(res.reason.length > 0);

  const unsupportedMethod = loadCapabilities(browserEnv({ persistMissing: true }).env);
  res = await unsupportedMethod.DT.Capabilities.requestPersist();
  assert.equal(res.supported, false);
  assert.ok(res.reason.indexOf('persist()') >= 0, res.reason);
});

test('capabilities: reuses DT.Screenshot.capabilities as screenshot source', async () => {
  const { DT } = loadCapabilities({ navigator: {} });
  DT.Screenshot = {
    capabilities: () => ({
      supported: true,
      reason: '',
      required: 'Chrome 157+',
      api: { drawElementImage: true, requestPaint: true }
    })
  };
  const info = await DT.Capabilities.probe();
  assert.equal(info.htmlScreenshot.supported, true);
  assert.equal(info.htmlScreenshot.reason, '');

  DT.Screenshot = {
    capabilities: () => ({
      supported: false,
      reason: '来自共享截图引擎的原因',
      required: 'Chrome 157+',
      api: { drawElementImage: false, requestPaint: false }
    })
  };
  const info2 = await DT.Capabilities.probe({ force: true });
  assert.equal(info2.htmlScreenshot.supported, false);
  assert.equal(info2.htmlScreenshot.reason, '来自共享截图引擎的原因');
});
