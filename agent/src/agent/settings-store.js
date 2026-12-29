(function (AG) {
  'use strict';

  /*
   * Agent 自己的设置/密钥存储（独立 IndexedDB 数据库，不写 devtool 工作区）。
   * - provider 配置（Base URL/模型/最大输出/上下文/图片能力等）存 kv；
   * - API Key 存 secrets；对 UI 只暴露“是否已配置”，不返回明文/掩码片段；
   * - Provider API Key 按规范化 Base URL 分 API 保存（一个 API 一把 key）；
   * - web（DeepSeek Search/Fetch）的 key 单独保存。
   * - IDB 明文不是强安全边界；口令加密后置。不写日志、不进工作区/导出。
   */

  var ERR = AG.ERR;
  var DB_NAME = 'devtool-agent-settings';
  var DB_VERSION = 1;
  var STORE_KV = 'kv';
  var STORE_SECRETS = 'secrets';
  var CONFIG_KEY = 'provider';
  var INSTRUCTIONS_KEY = 'globalInstructions';
  var MAX_INSTRUCTIONS_BYTES = 65536;
  var PROVIDER_KEYS_SECRET = 'providerKeys';
  var SCOPES = ['provider', 'web'];

  var DEFAULT_PROVIDER = Object.freeze({
    providerName: 'openai-compatible',
    baseUrl: '',
    model: '',
    maxOutputTokens: null,
    contextWindow: null,
    supportsImages: false,
    maxImagesPerRequest: null,
    temperature: null,
    reasoningMode: 'auto',
    pricing: null
  });

  function clone(v) { return v == null ? v : AG.cloneJson(v); }

  function normalizeScope(scope) {
    var s = scope === undefined || scope === null ? 'provider' : String(scope);
    if (SCOPES.indexOf(s) < 0) throw AG.makeError(ERR.EINVAL, '未知 secret scope: ' + s);
    return s;
  }

  function providerApiId(baseUrl) {
    var s = baseUrl === null || baseUrl === undefined ? '' : String(baseUrl).trim();
    s = s.replace(/\/+$/, '');
    s = s.replace(/\/chat\/completions$/i, '');
    return s;
  }

  function validateProviderPatch(patch, current) {
    if (!AG.isPlainObject(patch)) throw AG.makeError(ERR.EINVAL, 'Provider 配置必须是对象');
    var out = clone(current);
    var allowed = ['providerName', 'baseUrl', 'model', 'maxOutputTokens', 'contextWindow', 'supportsImages', 'maxImagesPerRequest', 'temperature', 'reasoningMode', 'pricing'];
    Object.keys(patch).forEach(function (k) {
      if (allowed.indexOf(k) < 0) throw AG.makeError(ERR.EINVAL, '不支持的 Provider 字段: ' + k, { field: k });
    });
    if (patch.providerName !== undefined) {
      if (typeof patch.providerName !== 'string') throw AG.makeError(ERR.EINVAL, 'providerName 必须是字符串');
      out.providerName = patch.providerName.trim() || 'openai-compatible';
    }
    if (patch.baseUrl !== undefined) {
      if (typeof patch.baseUrl !== 'string') throw AG.makeError(ERR.EINVAL, 'baseUrl 必须是字符串');
      var u = patch.baseUrl.trim();
      if (u && !/^https?:\/\//i.test(u)) throw AG.makeError(ERR.EINVAL, 'baseUrl 必须以 http:// 或 https:// 开头');
      out.baseUrl = u.replace(/\/+$/, '');
    }
    if (patch.model !== undefined) {
      if (typeof patch.model !== 'string') throw AG.makeError(ERR.EINVAL, 'model 必须是字符串');
      out.model = patch.model.trim();
    }
    if (patch.maxOutputTokens !== undefined) {
      if (patch.maxOutputTokens === null) out.maxOutputTokens = null;
      else {
        var m = Number(patch.maxOutputTokens);
        if (!isFinite(m) || m <= 0 || Math.floor(m) !== m || m > 1000000) throw AG.makeError(ERR.EINVAL, 'maxOutputTokens 必须是 1..1000000 的整数或 null');
        out.maxOutputTokens = m;
      }
    }
    if (patch.contextWindow !== undefined) {
      if (patch.contextWindow === null) out.contextWindow = null;
      else {
        var c = Number(patch.contextWindow);
        if (!isFinite(c) || c <= 0 || Math.floor(c) !== c || c > 100000000) throw AG.makeError(ERR.EINVAL, 'contextWindow 必须是正整数或 null');
        out.contextWindow = c;
      }
    }
    if (patch.supportsImages !== undefined) {
      if (typeof patch.supportsImages !== 'boolean') throw AG.makeError(ERR.EINVAL, 'supportsImages 必须是布尔值');
      out.supportsImages = patch.supportsImages;
    }
    if (patch.maxImagesPerRequest !== undefined) {
      if (patch.maxImagesPerRequest === null) out.maxImagesPerRequest = null;
      else {
        var mi = Number(patch.maxImagesPerRequest);
        if (!isFinite(mi) || Math.floor(mi) !== mi || mi < 1 || mi > 32) {
          throw AG.makeError(ERR.EINVAL, 'maxImagesPerRequest 必须是 1..32 的整数或 null');
        }
        out.maxImagesPerRequest = mi;
      }
    }
    if (patch.temperature !== undefined) {
      if (patch.temperature === null) out.temperature = null;
      else {
        var t = Number(patch.temperature);
        if (!isFinite(t) || t < 0 || t > 2) throw AG.makeError(ERR.EINVAL, 'temperature 必须在 0..2 之间或 null');
        out.temperature = t;
      }
    }
    if (patch.reasoningMode !== undefined) {
      if (typeof patch.reasoningMode !== 'string') throw AG.makeError(ERR.EINVAL, 'reasoningMode 必须是字符串');
      var mode = patch.reasoningMode.trim();
      if (['auto', 'off', 'low', 'high', 'max'].indexOf(mode) < 0) throw AG.makeError(ERR.EINVAL, 'reasoningMode 必须是 auto/off/low/high/max');
      out.reasoningMode = mode;
    }
    if (patch.pricing !== undefined) {
      if (patch.pricing === null) {
        out.pricing = null;
      } else {
        if (!AG.isPlainObject(patch.pricing)) throw AG.makeError(ERR.EINVAL, 'pricing 必须是对象或 null');
        var allowedPrice = ['currency', 'inputPerM', 'outputPerM', 'cacheReadPerM', 'cacheWritePerM'];
        Object.keys(patch.pricing).forEach(function (k) {
          if (allowedPrice.indexOf(k) < 0) throw AG.makeError(ERR.EINVAL, '不支持的计价字段: ' + k, { field: k });
        });
        var pricing = {};
        var currency = patch.pricing.currency;
        if (currency !== undefined && currency !== null) {
          if (typeof currency !== 'string') throw AG.makeError(ERR.EINVAL, 'pricing.currency 必须是字符串');
          pricing.currency = currency.trim().slice(0, 12);
        } else {
          pricing.currency = '';
        }
        ['inputPerM', 'outputPerM', 'cacheReadPerM', 'cacheWritePerM'].forEach(function (k) {
          var v = patch.pricing[k];
          if (v === undefined || v === null || v === '') {
            pricing[k] = null;
          } else {
            var n = Number(v);
            if (!isFinite(n) || n < 0 || n > 1000000) throw AG.makeError(ERR.EINVAL, 'pricing.' + k + ' 必须是 0..1000000 的数字或 null', { field: k });
            pricing[k] = n;
          }
        });
        out.pricing = pricing;
      }
    }
    return out;
  }

  function missingProviderFields(cfg) {
    var missing = [];
    if (!cfg.baseUrl) missing.push('baseUrl');
    if (!cfg.model) missing.push('model');
    return missing;
  }

  /* ------------------------------- Memory ------------------------------- */

  function createMemoryBackend() {
    var kv = new Map();
    var secrets = new Map();
    return {
      async getKv(key) { return kv.has(key) ? clone(kv.get(key)) : null; },
      async putKv(key, value) { kv.set(key, clone(value)); },
      async getSecret(key) { return secrets.has(key) ? secrets.get(key) : null; },
      async putSecret(key, value) { secrets.set(key, String(value)); },
      async deleteSecret(key) { secrets.delete(key); },
      async close() {}
    };
  }

  /* -------------------------------- IDB --------------------------------- */

  function requestP(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || AG.makeError(ERR.EIO, 'IndexedDB 请求失败')); };
    });
  }

  function createIdbBackend(indexedDBImpl, dbName) {
    var idb = indexedDBImpl || (typeof indexedDB !== 'undefined' ? indexedDB : null);
    if (!idb) throw AG.makeError(ERR.EIO, '当前环境没有 IndexedDB，无法持久化 agent 设置');
    var db = null;
    var opening = null;
    function open() {
      if (db) return Promise.resolve(db);
      if (opening) return opening;
      opening = new Promise(function (resolve, reject) {
        var req;
        try { req = idb.open(dbName || DB_NAME, DB_VERSION); } catch (e) { reject(AG.asError(e)); return; }
        req.onupgradeneeded = function () {
          var d = req.result;
          if (!d.objectStoreNames.contains(STORE_KV)) d.createObjectStore(STORE_KV);
          if (!d.objectStoreNames.contains(STORE_SECRETS)) d.createObjectStore(STORE_SECRETS);
        };
        req.onsuccess = function () { db = req.result; resolve(db); };
        req.onerror = function () { reject(req.error || AG.makeError(ERR.EIO, '无法打开设置数据库')); };
        req.onblocked = function () { reject(AG.makeError(ERR.EIO, '设置数据库被其他标签页占用')); };
      }).finally(function () { opening = null; });
      return opening;
    }
    async function withStore(name, mode, fn) {
      var d = await open();
      return new Promise(function (resolve, reject) {
        var tx;
        try { tx = d.transaction(name, mode); } catch (e) { reject(AG.asError(e)); return; }
        var store = tx.objectStore(name);
        var result;
        var failed = false;
        tx.oncomplete = function () { if (!failed) resolve(result); };
        tx.onerror = function () { failed = true; reject(tx.error || AG.makeError(ERR.EIO, '设置数据库事务失败')); };
        tx.onabort = function () { failed = true; reject(tx.error || AG.makeError(ERR.EIO, '设置数据库事务中止')); };
        Promise.resolve().then(function () { return fn(store); }).then(function (v) {
          result = v;
        }, function (e) {
          failed = true;
          try { tx.abort(); } catch (_e) {}
          reject(e);
        });
      });
    }
    return {
      open: open,
      async getKv(key) {
        var v = await withStore(STORE_KV, 'readonly', function (store) { return requestP(store.get(key)); });
        return v === undefined ? null : v;
      },
      async putKv(key, value) {
        await withStore(STORE_KV, 'readwrite', function (store) { return requestP(store.put(clone(value), key)); });
      },
      async getSecret(key) {
        var v = await withStore(STORE_SECRETS, 'readonly', function (store) { return requestP(store.get(key)); });
        return typeof v === 'string' ? v : null;
      },
      async putSecret(key, value) {
        await withStore(STORE_SECRETS, 'readwrite', function (store) { return requestP(store.put(String(value), key)); });
      },
      async deleteSecret(key) {
        await withStore(STORE_SECRETS, 'readwrite', function (store) { return requestP(store.delete(key)); });
      },
      async close() {
        if (db) { try { db.close(); } catch (_e) {} db = null; }
      }
    };
  }

  /* ------------------------------ Settings ------------------------------ */

  function createSettingsStore(options) {
    options = options || {};
    var backendName = options.backend || ((typeof indexedDB !== 'undefined' || options.indexedDB) ? 'idb' : null);
    if (!backendName) throw AG.makeError(ERR.EIO, '当前环境没有 IndexedDB，请显式使用 memory 后端做测试');
    if (backendName !== 'idb' && backendName !== 'memory') throw AG.makeError(ERR.EINVAL, "backend 必须是 'idb' 或 'memory'");
    var backend = backendName === 'memory'
      ? createMemoryBackend()
      : createIdbBackend(options.indexedDB, options.dbName || DB_NAME);
    var opened = false;

    async function open() {
      if (backend.open) await backend.open();
      opened = true;
      return store;
    }
    async function ensureOpen() {
      if (!opened) await open();
    }
    async function close() {
      opened = false;
      if (backend.close) await backend.close();
    }

    async function getProviderConfigRaw() {
      await ensureOpen();
      var saved = await backend.getKv(CONFIG_KEY);
      var merged = clone(DEFAULT_PROVIDER);
      if (AG.isPlainObject(saved)) {
        Object.keys(DEFAULT_PROVIDER).forEach(function (k) {
          if (saved[k] !== undefined) merged[k] = saved[k];
        });
      }
      return merged;
    }

    async function saveProviderConfig(patch) {
      await ensureOpen();
      var current = await getProviderConfigRaw();
      var next = validateProviderPatch(patch, current);
      await backend.putKv(CONFIG_KEY, next);
      return clone(next);
    }

    async function readProviderKeys() {
      await ensureOpen();
      var raw = await backend.getSecret(PROVIDER_KEYS_SECRET);
      if (typeof raw !== 'string' || !raw) return {};
      try {
        var parsed = JSON.parse(raw);
        if (!AG.isPlainObject(parsed)) return {};
        var out = {};
        Object.keys(parsed).forEach(function (id) {
          if (typeof parsed[id] === 'string' && parsed[id]) out[id] = parsed[id];
        });
        return out;
      } catch (_e) {
        return {};
      }
    }

    async function writeProviderKeys(map) {
      await ensureOpen();
      await backend.putSecret(PROVIDER_KEYS_SECRET, JSON.stringify(map || {}));
    }

    async function resolveProviderApiId(baseUrl) {
      var id = providerApiId(baseUrl);
      if (id) return id;
      var cfg = await getProviderConfigRaw();
      return providerApiId(cfg.baseUrl);
    }

    async function getProviderKey(baseUrl) {
      var id = await resolveProviderApiId(baseUrl);
      if (!id) return '';
      var map = await readProviderKeys();
      return typeof map[id] === 'string' ? map[id] : '';
    }

    async function setProviderKey(baseUrl, key) {
      var id = await resolveProviderApiId(baseUrl);
      if (!id) throw AG.makeError(ERR.EINVAL, '请先填写并保存 Base URL，再保存该 API 的 Key');
      if (typeof key !== 'string' || !key.trim()) throw AG.makeError(ERR.EINVAL, 'API Key 不能为空');
      var map = await readProviderKeys();
      map[id] = key.trim();
      await writeProviderKeys(map);
      return true;
    }

    async function clearProviderKey(baseUrl) {
      var id = await resolveProviderApiId(baseUrl);
      if (!id) return true;
      var map = await readProviderKeys();
      if (map[id]) {
        delete map[id];
        await writeProviderKeys(map);
      }
      return true;
    }

    async function removeProviderApi(baseUrl) {
      await ensureOpen();
      var cfg = await getProviderConfigRaw();
      var activeId = providerApiId(cfg.baseUrl);
      var target = providerApiId(baseUrl);
      if (!target) target = activeId;
      if (!target) return { apiId: '', removedKey: false, removedConfig: false };
      var map = await readProviderKeys();
      var removedKey = false;
      if (map[target]) {
        delete map[target];
        await writeProviderKeys(map);
        removedKey = true;
      }
      var removedConfig = false;
      if (activeId && activeId === target) {
        await backend.putKv(CONFIG_KEY, clone(DEFAULT_PROVIDER));
        removedConfig = true;
      }
      return { apiId: target, removedKey: removedKey, removedConfig: removedConfig };
    }

    async function getApiKey(scope, baseUrl) {
      await ensureOpen();
      var s = normalizeScope(scope);
      if (s === 'provider') return getProviderKey(baseUrl);
      var v = await backend.getSecret(s);
      return typeof v === 'string' ? v : '';
    }

    async function setApiKey(scope, key, baseUrl) {
      await ensureOpen();
      var s = normalizeScope(scope);
      if (s === 'provider') return setProviderKey(baseUrl, key);
      if (typeof key !== 'string' || !key.trim()) throw AG.makeError(ERR.EINVAL, 'API Key 不能为空');
      await backend.putSecret(s, key.trim());
      return true;
    }

    async function clearApiKey(scope, baseUrl) {
      await ensureOpen();
      var s = normalizeScope(scope);
      if (s === 'provider') return clearProviderKey(baseUrl);
      await backend.deleteSecret(s);
      return true;
    }

    async function getSecretInfo() {
      await ensureOpen();
      var cfg = await getProviderConfigRaw();
      var providerId = providerApiId(cfg.baseUrl);
      var providerKeys = await readProviderKeys();
      var providerApis = {};
      Object.keys(providerKeys).forEach(function (id) {
        providerApis[id] = { configured: true };
      });
      var web = await backend.getSecret('web');
      return {
        provider: { configured: !!(providerId && providerApis[providerId]) },
        providerApis: providerApis,
        web: { configured: typeof web === 'string' && web.length > 0 }
      };
    }

    async function getGlobalInstructions() {
      await ensureOpen();
      var v = await backend.getKv(INSTRUCTIONS_KEY);
      return typeof v === 'string' ? v : '';
    }

    async function saveGlobalInstructions(text) {
      if (typeof text !== 'string') {
        throw AG.makeError(ERR.EINVAL, '全局指令必须是字符串');
      }
      // 只去掉首尾空白，保留正文原样；预算按保存后的 UTF-8 字节数计算。
      var trimmed = text.trim();
      var bytes = AG.byteLength(trimmed);
      if (bytes > MAX_INSTRUCTIONS_BYTES) {
        throw AG.makeError(ERR.EINVAL,
          '全局指令过长：最多 ' + MAX_INSTRUCTIONS_BYTES + ' UTF-8 字节（当前 ' + bytes + '）',
          { maxBytes: MAX_INSTRUCTIONS_BYTES, bytes: bytes });
      }
      await ensureOpen();
      await backend.putKv(INSTRUCTIONS_KEY, trimmed);
      return trimmed;
    }

    async function getSnapshot() {
      var cfg = await getProviderConfigRaw();
      var info = await getSecretInfo();
      var instructions = await getGlobalInstructions();
      return {
        provider: cfg,
        secrets: info,
        instructions: instructions,
        ready: !!(cfg.baseUrl && cfg.model),
        missing: missingProviderFields(cfg)
      };
    }

    var store = {
      backend: backendName,
      open: open,
      close: close,
      getProviderConfig: async function () { await ensureOpen(); return getProviderConfigRaw(); },
      saveProviderConfig: saveProviderConfig,
      getApiKey: getApiKey,
      setApiKey: setApiKey,
      clearApiKey: clearApiKey,
      removeProviderApi: removeProviderApi,
      getSecretInfo: getSecretInfo,
      getGlobalInstructions: getGlobalInstructions,
      saveGlobalInstructions: saveGlobalInstructions,
      getSnapshot: getSnapshot
    };
    return store;
  }

  AG.createSettingsStore = createSettingsStore;
  AG.SETTINGS_DEFAULTS = DEFAULT_PROVIDER;
  AG.SETTINGS_SCOPES = SCOPES;
  AG.GLOBAL_INSTRUCTIONS_MAX_BYTES = MAX_INSTRUCTIONS_BYTES;
  AG.settingsDefaults = {
    provider: DEFAULT_PROVIDER,
    scopes: SCOPES,
    instructionsMaxBytes: MAX_INSTRUCTIONS_BYTES,
    providerApiId: providerApiId,
    validateProviderPatch: validateProviderPatch,
    missingProviderFields: missingProviderFields
  };
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
