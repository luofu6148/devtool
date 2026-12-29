(function (DT) {
  'use strict';

  if (!DT || typeof DT !== 'object') throw new Error('devtool db.js requires DT');

  var ERR = DT.ERR || {
    ENOENT: 'ENOENT', EEXIST: 'EEXIST', ENOTDIR: 'ENOTDIR', EISDIR: 'EISDIR',
    ENOTEMPTY: 'ENOTEMPTY', EINVAL: 'EINVAL', EROOT: 'EROOT',
    STALE_VERSION: 'STALE_VERSION', EAPPROVAL: 'EAPPROVAL', EIO: 'EIO', ELIMIT: 'ELIMIT'
  };
  var makeError = DT.makeError || function (code, message) {
    var e = new Error(message || code); e.code = code; e.name = 'DevError'; return e;
  };

  var DB_NAME = 'devtool-v2';
  var DB_VERSION = 1;
  var DB_STORES = Object.freeze(['meta', 'workspaces', 'entries', 'snapshots', 'audit', 'modules']);

  function validateStore(store) {
    if (typeof store !== 'string' || DB_STORES.indexOf(store) === -1) {
      throw makeError(ERR.EINVAL, '未知的数据库 store: ' + String(store), { store: store, allowed: DB_STORES.slice() });
    }
  }

  function keyValid(key) {
    return typeof key === 'string' || typeof key === 'number';
  }

  /* ================================================================== *
   * MemoryDB：与 IDB 同接口，供 Node 测试与浏览器降级/内存模式使用。
   * 值写入/读出时做结构化克隆，避免调用方改到内部对象。
   * getAll 按 key 的字符串序返回（模拟 IDB 字符串 key 排序）。
   * ================================================================== */

  function memClone(value) {
    if (value === undefined) return undefined;
    try {
      if (typeof structuredClone === 'function') return structuredClone(value);
    } catch (_e) { /* fall through */ }
    try {
      if (typeof DT.cloneJson === 'function') return DT.cloneJson(value);
      return JSON.parse(JSON.stringify(value));
    } catch (_e2) {
      return value;
    }
  }

  function MemoryDB(opts) {
    if (!(this instanceof MemoryDB)) return new MemoryDB(opts);
    opts = opts || {};
    this.name = typeof opts.name === 'string' && opts.name ? opts.name : DB_NAME;
    this.version = DB_VERSION;
    this._stores = Object.create(null);
    DB_STORES.forEach(function (s) { this._stores[s] = new Map(); }, this);
    this._closed = false;
    this._opened = true;
  }

  MemoryDB.prototype.open = function open() {
    this._closed = false;
    return Promise.resolve(this);
  };

  MemoryDB.prototype._store = function _store(store) {
    validateStore(store);
    if (this._closed) throw makeError(ERR.EIO, '数据库已关闭');
    return this._stores[store];
  };

  MemoryDB.prototype.get = function get(store, key) {
    try {
      if (!keyValid(key)) throw makeError(ERR.EINVAL, '非法 key');
      var s = this._store(store);
      var k = String(key);
      if (!s.has(k)) return Promise.resolve(undefined);
      return Promise.resolve(memClone(s.get(k)));
    } catch (e) {
      return Promise.reject(e);
    }
  };

  MemoryDB.prototype.put = function put(store, key, value) {
    try {
      if (!keyValid(key)) throw makeError(ERR.EINVAL, '非法 key');
      if (value === undefined) throw makeError(ERR.EINVAL, '不能写入 undefined');
      var s = this._store(store);
      s.set(String(key), memClone(value));
      return Promise.resolve();
    } catch (e) {
      return Promise.reject(e);
    }
  };

  MemoryDB.prototype.del = function del(store, key) {
    try {
      if (!keyValid(key)) throw makeError(ERR.EINVAL, '非法 key');
      var s = this._store(store);
      s.delete(String(key));
      return Promise.resolve();
    } catch (e) {
      return Promise.reject(e);
    }
  };

  MemoryDB.prototype.getAll = function getAll(store) {
    try {
      var s = this._store(store);
      var keys = Array.from(s.keys()).sort();
      var out = [];
      for (var i = 0; i < keys.length; i++) out.push(memClone(s.get(keys[i])));
      return Promise.resolve(out);
    } catch (e) {
      return Promise.reject(e);
    }
  };

  MemoryDB.prototype.clear = function clear(store) {
    try {
      this._store(store).clear();
      return Promise.resolve();
    } catch (e) {
      return Promise.reject(e);
    }
  };

  MemoryDB.prototype.close = function close() {
    this._closed = true;
    return Promise.resolve();
  };

  /* 测试/诊断用辅助：不改变 DB 接口 */
  MemoryDB.prototype.has = function has(store, key) {
    try {
      return Promise.resolve(this._store(store).has(String(key)));
    } catch (e) {
      return Promise.reject(e);
    }
  };

  MemoryDB.prototype.keys = function keys(store) {
    try {
      return Promise.resolve(Array.from(this._store(store).keys()).sort());
    } catch (e) {
      return Promise.reject(e);
    }
  };

  MemoryDB.prototype.count = function count(store) {
    try {
      return Promise.resolve(this._store(store).size);
    } catch (e) {
      return Promise.reject(e);
    }
  };

  /* ================================================================== *
   * IDB：浏览器 IndexedDB 封装（DB 名 devtool-v2，version 1，6 个 store，
   * out-of-line keys）。所有方法 Promise；懒打开。
   * 用法：const db = new DT.IDB(); await db.get(...)（自动 open）
   *      或 await DT.IDB.open(); 或 const db = await DT.openIDB();
   * ================================================================== */

  function idbWrapError(err, msg) {
    if (DT.isDevError && DT.isDevError(err)) return err;
    var code = ERR.EIO;
    var message = msg || 'IndexedDB 操作失败';
    var name = err && err.name ? err.name : '';
    if (name === 'QuotaExceededError') { code = ERR.ELIMIT; message = '存储空间不足（QuotaExceeded）'; }
    else if (err && err.message) message += ': ' + err.message;
    var extra = { cause: err };
    if (err && err.name) extra.causeName = err.name;
    return makeError(code, message, extra);
  }

  function IDB(opts) {
    if (!(this instanceof IDB)) return new IDB(opts);
    opts = opts || {};
    this.name = typeof opts.name === 'string' && opts.name ? opts.name : DB_NAME;
    this.version = typeof opts.version === 'number' && opts.version > 0 ? opts.version : DB_VERSION;
    this._db = null;
    this._opening = null;
    this._closed = false;
    this._onVersionChange = typeof opts.onVersionChange === 'function' ? opts.onVersionChange : null;
  }

  IDB.prototype._openRaw = function _openRaw() {
    var self = this;
    return new Promise(function (resolve, reject) {
      if (typeof indexedDB === 'undefined' || !indexedDB) {
        reject(makeError(ERR.EIO, '当前环境没有 IndexedDB'));
        return;
      }
      var req;
      try {
        req = indexedDB.open(self.name, self.version);
      } catch (e) {
        reject(idbWrapError(e, '打开 IndexedDB 失败'));
        return;
      }
      req.onupgradeneeded = function (ev) {
        try {
          var db = req.result;
          var existing = db.objectStoreNames;
          DB_STORES.forEach(function (store) {
            if (!existing.contains(store)) db.createObjectStore(store, { keyPath: null });
            // 注：IDBObjectStore 没有 keyPath 属性；out-of-line keys 即不传 keyPath。
          });
        } catch (e) {
          // upgrade 事务失败会触发 req.onerror，这里保留错误
          try { if (ev && ev.target && ev.target.transaction) ev.target.transaction.abort(); } catch (_e2) { /* ignore */ }
        }
      };
      req.onsuccess = function () {
        var db = req.result;
        db.onversionchange = function () {
          try { db.close(); } catch (_e) { /* ignore */ }
          self._db = null;
          self._opening = null;
          if (self._onVersionChange) {
            try { self._onVersionChange(); } catch (_e2) { /* ignore */ }
          }
        };
        db.onclose = function () {
          self._db = null;
          self._opening = null;
        };
        resolve(db);
      };
      req.onerror = function () {
        reject(idbWrapError(req.error, '打开 IndexedDB 失败'));
      };
      req.onblocked = function () {
        // 其他标签页阻塞升级；不立即失败，继续等（onsuccess/onerror 会到达）。
        try { if (typeof console !== 'undefined' && console.warn) console.warn('[devtool] IndexedDB open blocked:', self.name); } catch (_e) { /* ignore */ }
      };
    });
  };

  IDB.prototype.open = function open() {
    var self = this;
    if (this._closed) {
      this._closed = false;
      this._db = null;
      this._opening = null;
    }
    if (this._db) return Promise.resolve(this);
    if (this._opening) return this._opening;
    this._opening = this._openRaw().then(function (db) {
      self._db = db;
      self._opening = null;
      return self;
    }, function (err) {
      self._opening = null;
      throw err;
    });
    return this._opening;
  };

  IDB.prototype._ready = function _ready() {
    var self = this;
    if (this._db) return Promise.resolve(this._db);
    return this.open().then(function () { return self._db; });
  };

  IDB.prototype._run = function _run(store, mode, fn, msg) {
    var self = this;
    validateStore(store);
    if (this._closed) return Promise.reject(makeError(ERR.EIO, '数据库已关闭'));
    return this._ready().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx;
        try {
          tx = db.transaction(store, mode);
        } catch (e) {
          reject(idbWrapError(e, msg || 'IndexedDB 事务失败'));
          return;
        }
        var result;
        var req;
        try {
          req = fn(tx.objectStore(store));
        } catch (e) {
          try { tx.abort(); } catch (_e) { /* ignore */ }
          reject(idbWrapError(e, msg));
          return;
        }
        if (req && !req.onsuccess) {
          req.onsuccess = function () { result = req.result; };
        }
        req.onerror = function () { /* tx.onerror/onabort 会兜底 */ };
        tx.oncomplete = function () {
          resolve((req && req._collect) ? req._collect : result);
        };
        tx.onabort = function () {
          reject(idbWrapError(tx.error || req.error, msg || 'IndexedDB 事务中止'));
        };
        tx.onerror = function () {
          reject(idbWrapError(tx.error || req.error, msg || 'IndexedDB 事务失败'));
        };
      });
    }, function (err) {
      throw idbWrapError(err, '打开 IndexedDB 失败');
    });
  };

  IDB.prototype.get = function get(store, key) {
    if (!keyValid(key)) return Promise.reject(makeError(ERR.EINVAL, '非法 key'));
    return this._run(store, 'readonly', function (os) { return os.get(key); }, '读取失败');
  };

  IDB.prototype.put = function put(store, key, value) {
    if (!keyValid(key)) return Promise.reject(makeError(ERR.EINVAL, '非法 key'));
    if (value === undefined) return Promise.reject(makeError(ERR.EINVAL, '不能写入 undefined'));
    return this._run(store, 'readwrite', function (os) { return os.put(value, key); }, '写入失败').then(function () { return undefined; });
  };

  IDB.prototype.del = function del(store, key) {
    if (!keyValid(key)) return Promise.reject(makeError(ERR.EINVAL, '非法 key'));
    return this._run(store, 'readwrite', function (os) { return os.delete(key); }, '删除失败').then(function () { return undefined; });
  };

  IDB.prototype.getAll = function getAll(store) {
    return this._run(store, 'readonly', function (os) {
      if (typeof os.getAll === 'function') return os.getAll();
      // 旧浏览器回退：游标
      var out = [];
      var req = os.openCursor();
      req._collect = out;
      req.onsuccess = function () {
        var cur = req.result;
        if (cur) { out.push(cur.value); cur.continue(); }
      };
      return req;
    }, '读取全部失败').then(function (res) {
      return Array.isArray(res) ? res : [];
    });
  };

  IDB.prototype.clear = function clear(store) {
    return this._run(store, 'readwrite', function (os) { return os.clear(); }, '清空失败').then(function () { return undefined; });
  };

  IDB.prototype.close = function close() {
    this._closed = true;
    this._opening = null;
    if (this._db) {
      try { this._db.close(); } catch (_e) { /* ignore */ }
      this._db = null;
    }
    return Promise.resolve();
  };

  IDB.prototype._readyForTest = function _readyForTest() { return this._ready(); };

  /* ================================================================== *
   * 工厂
   * ================================================================== */

  function createMemoryDB(opts) { return new MemoryDB(opts); }

  function openIDB(opts) {
    var db = new IDB(opts);
    return db.open().then(function () { return db; });
  }

  DT.MemoryDB = MemoryDB;
  DT.IDB = IDB;
  DT.createMemoryDB = createMemoryDB;
  DT.openIDB = openIDB;
  DT.DB_NAME = DB_NAME;
  DT.DB_VERSION = DB_VERSION;
  DT.DB_STORES = DB_STORES;
  DT.db = { MemoryDB: MemoryDB, IDB: IDB, createMemoryDB: createMemoryDB, openIDB: openIDB, DB_NAME: DB_NAME, DB_VERSION: DB_VERSION, DB_STORES: DB_STORES };
})(DT);
