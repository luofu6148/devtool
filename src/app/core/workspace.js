(function (DT) {
  'use strict';

  if (!DT || typeof DT !== 'object') throw new Error('devtool workspace.js requires DT');

  var E = DT.ERR || {
    ENOENT: 'ENOENT', EEXIST: 'EEXIST', ENOTDIR: 'ENOTDIR', EISDIR: 'EISDIR',
    ENOTEMPTY: 'ENOTEMPTY', EINVAL: 'EINVAL', EROOT: 'EROOT',
    STALE_VERSION: 'STALE_VERSION', EAPPROVAL: 'EAPPROVAL', EIO: 'EIO', ELIMIT: 'ELIMIT'
  };
  var makeError = DT.makeError || function (code, msg, extra) {
    var e = new Error(msg || code); e.name = 'DevError'; e.code = code; e.isDevError = true;
    if (extra) Object.keys(extra).forEach(function (k) { e[k] = extra[k]; });
    return e;
  };
  var byteLength = DT.byteLength || function (s) {
    s = s == null ? '' : String(s);
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s).length;
    if (typeof Buffer !== 'undefined' && Buffer.byteLength) return Buffer.byteLength(s, 'utf8');
    return s.length;
  };
  var nowIso = DT.nowIso || function () { return new Date().toISOString(); };
  var toIso = DT.toIso || function (v, fb) {
    if (typeof v === 'number' && isFinite(v)) { try { return new Date(v).toISOString(); } catch (_e) { /* ignore */ } }
    if (typeof v === 'string' && v) { var t = Date.parse(v); if (!isNaN(t)) return new Date(t).toISOString(); }
    return fb || nowIso();
  };
  var uid = DT.uid || function (p) { return (p || 'id') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); };

  var MAX_FILE_BYTES = 4 * 1024 * 1024;
  var WS_DEFAULT = 'default';
  var WS_SELF = '_self';
  var WS_AGENT_FILES = 'agent-files';
  var ROOT = '/';
  // 单条 entries 记录的防御性上限：畸形/超长记录在树视图中隔离，避免一条坏数据拖垮整棵树。
  var MAX_ENTRY_PATH_CHARS = 4096;
  var MAX_ENTRY_NAME_CHARS = 512;
  var MAX_DIAG_ISSUES = 200;
  // 全局快照备份区硬配额（不是每会话/每工作区配额）。手动/AI/导入及历史 auto 快照全部计入。
  var MAX_SNAPSHOTS = 50;
  var MAX_SNAPSHOT_TOTAL_BYTES = 32 * 1024 * 1024;
  var MAX_SNAPSHOT_DELETE_BATCH = 100;
  var WS_LOGS = 'logs';

  function positiveIntOr(v, fallback) {
    return (typeof v === 'number' && isFinite(v) && v >= 1) ? Math.floor(v) : fallback;
  }

  /* ================================================================== *
   * 路径工具（POSIX 风格，工作区根为 /；不得越根）
   * ================================================================== */

  function normalizePath(input, base) {
    if (typeof input !== 'string') throw makeError(E.EINVAL, '路径必须是字符串', { path: input });
    if (input.length === 0) throw makeError(E.EINVAL, '路径不能为空');
    if (input.indexOf('\u0000') !== -1) throw makeError(E.EINVAL, '路径不能包含 NUL 字符');
    var raw = input;
    if (raw.charAt(0) !== '/') {
      var b = ROOT;
      if (base != null && base !== '') {
        if (typeof base !== 'string') throw makeError(E.EINVAL, 'base 必须是字符串');
        if (base.indexOf('\u0000') !== -1) throw makeError(E.EINVAL, 'base 不能包含 NUL 字符');
        b = normalizePath(base);
      }
      raw = (b === ROOT ? '' : b) + '/' + raw;
    }
    var parts = raw.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!p || p === '.') continue;
      if (p === '..') {
        if (out.length === 0) {
          throw makeError(E.EROOT, '路径越出工作区根: ' + input, { path: input, base: base == null ? ROOT : base });
        }
        out.pop();
      } else {
        out.push(p);
      }
    }
    return out.length ? '/' + out.join('/') : ROOT;
  }

  function parentPath(p) {
    var n = normalizePath(p);
    if (n === ROOT) return null;
    var i = n.lastIndexOf('/');
    return i <= 0 ? ROOT : n.slice(0, i);
  }

  function baseName(p) {
    var n = normalizePath(p);
    if (n === ROOT) return ROOT;
    return n.slice(n.lastIndexOf('/') + 1);
  }

  function joinPath(base, rel) {
    return normalizePath(rel, base);
  }

  /* ================================================================== *
   * MIME 与二进制/图片辅助
   * ================================================================== */

  var MIME_BY_EXT = {
    html: 'text/html', htm: 'text/html',
    css: 'text/css',
    js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript',
    jsx: 'text/javascript', ts: 'text/typescript', tsx: 'text/typescript',
    json: 'application/json', jsonc: 'application/json', map: 'application/json',
    md: 'text/markdown', markdown: 'text/markdown',
    txt: 'text/plain', text: 'text/plain', log: 'text/plain', csv: 'text/csv',
    xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml', toml: 'text/plain',
    svg: 'image/svg+xml',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
    woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
    wasm: 'application/wasm', pdf: 'application/pdf', zip: 'application/zip'
  };

  var IMAGE_EXT = { png: 1, jpg: 1, jpeg: 1, gif: 1, webp: 1, bmp: 1, ico: 1, avif: 1, svg: 1 };

  function extOf(path) {
    var name = baseName(path);
    var i = name.lastIndexOf('.');
    if (i <= 0) return '';
    return name.slice(i + 1).toLowerCase();
  }

  function mimeFromDataUrl(content) {
    if (typeof content !== 'string') return '';
    var m = /^data:([a-z0-9.+\-]+\/[a-z0-9.+\-]+)/i.exec(content);
    return m ? m[1].toLowerCase() : '';
  }

  function isDataUrl(content) {
    return !!parseDataUrlStrict(content);
  }

  // data URL 严格校验：data:[<media-type>][;param=value|;base64],<payload>。
  // 只接受语法合法的头部与（base64 时）合法的 base64 正文，防止畸形 dataurl 写坏文件树。
  function parseDataUrlStrict(content) {
    if (typeof content !== 'string') return null;
    if (content.slice(0, 5).toLowerCase() !== 'data:') return null;
    var comma = content.indexOf(',');
    if (comma <= 5) return null;
    var head = content.slice(5, comma);
    if (/[\u0000-\u001f\u007f]/.test(head)) return null;
    var parts = head.split(';');
    var media = parts[0].trim();
    if (media && !/^[a-z0-9!#$&^_.+\-]+\/[a-z0-9!#$&^_.+\-]+$/i.test(media)) return null;
    var base64 = false;
    for (var i = 1; i < parts.length; i++) {
      var part = parts[i].trim();
      if (!part) continue;
      if (part.toLowerCase() === 'base64') { base64 = true; continue; }
      // 头部参数：token=value，也容忍常见的裸 token（如 ;utf8）
      if (!/^[a-z0-9!#$&^_.+\-]+(?:\s*=\s*[^;\s]+)?$/i.test(part)) return null;
    }
    var payload = content.slice(comma + 1);
    if (base64) {
      var compact = payload.replace(/\s+/g, '');
      if (compact.length % 4 === 1) return null;
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) return null;
    }
    return { mime: media ? media.toLowerCase() : '', base64: base64 };
  }

  function validMimeType(mime) {
    if (typeof mime !== 'string') return false;
    var s = mime.trim();
    if (!s || s.length > 200) return false;
    if (/[\u0000-\u001f\u007f]/.test(s)) return false;
    var semi = s.indexOf(';');
    var main = (semi === -1 ? s : s.slice(0, semi)).trim();
    if (!/^[a-z0-9!#$&^_.+\-]+\/[a-z0-9!#$&^_.+\-]+$/i.test(main)) return false;
    if (semi !== -1) {
      var params = s.slice(semi + 1).split(';');
      for (var i = 0; i < params.length; i++) {
        var part = params[i].trim();
        if (!part) continue;
        if (!/^[a-z0-9!#$&^_.+\-]+\s*=\s*[^;\s]+$/i.test(part)) return false;
      }
    }
    return true;
  }

  function safeNodeName(p) {
    var n = p === ROOT ? ROOT : p.slice(p.lastIndexOf('/') + 1);
    n = n.replace(/[\u0000-\u001f\u007f]/g, '');
    if (n.length > MAX_ENTRY_NAME_CHARS) n = n.slice(0, MAX_ENTRY_NAME_CHARS) + '\u2026';
    return n || ROOT;
  }

  function safeTime(v) {
    if (typeof v === 'string' && v) return v;
    if (typeof v === 'number' && isFinite(v)) {
      try { return new Date(v).toISOString(); } catch (_e) { /* ignore */ }
    }
    return undefined;
  }

  function shortIssuePath(v) {
    if (typeof v === 'string') return v.length > 256 ? v.slice(0, 256) + '\u2026' : v;
    if (v == null) return '';
    try { return String(v).slice(0, 256); } catch (_e) { return '[unprintable]'; }
  }

  function hasUnsafeContentIssue(issues) {
    if (!issues || !issues.length) return false;
    var bad = ['non_string_content', 'invalid_dataurl', 'content_oversize', 'invalid_encoding', 'sanitize_error'];
    for (var i = 0; i < issues.length; i++) {
      if (bad.indexOf(issues[i]) !== -1) return true;
    }
    return false;
  }

  /*
   * 把一条原始 entries 记录归一化为可安全展示/使用的形状。
   * - 结构性不可用（缺/坏路径、超长路径/文件名、非对象）返回 entry:null，由调用方隔离计数；
   * - 字段级损坏（缺 mime/encoding、content 非字符串、非法 dataurl、异常 size/version 等）
   *   降级为安全默认值并记录 issues，条目本身仍可显示、可删除；
   * - 内容过大/非字符串时会丢弃正文（content:''），避免坏记录经 copy/move/snapshot/export 扩散。
   * 原始记录不被修改。
   */
  function sanitizeEntryRecord(ws, raw, maxBytes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { entry: null, issues: ['invalid_record'], dropped: true };
    }
    if (typeof raw.path !== 'string' || raw.path.length === 0) {
      return { entry: null, issues: ['missing_path'], dropped: true };
    }
    if (raw.path.length > MAX_ENTRY_PATH_CHARS) {
      return { entry: null, issues: ['path_too_long'], dropped: true };
    }
    if (raw.path.indexOf('\u0000') !== -1) {
      return { entry: null, issues: ['path_has_nul'], dropped: true };
    }
    var p;
    try { p = normalizePath(raw.path); } catch (_e) {
      return { entry: null, issues: ['invalid_path'], dropped: true };
    }
    if (p.length > MAX_ENTRY_PATH_CHARS) {
      return { entry: null, issues: ['path_too_long'], dropped: true };
    }
    var segs = p.split('/');
    for (var si = 0; si < segs.length; si++) {
      if (segs[si].length > MAX_ENTRY_NAME_CHARS) {
        return { entry: null, issues: ['name_too_long'], dropped: true };
      }
    }
    var issues = [];
    var type = raw.type;
    if (type !== 'dir' && type !== 'file') {
      type = 'file';
      issues.push('invalid_type');
    }
    if (p === ROOT && type !== 'dir') {
      type = 'dir';
      issues.push('invalid_root_type');
    }
    var content = '';
    if (type === 'file') {
      if (raw.content == null) content = '';
      else if (typeof raw.content === 'string') content = raw.content;
      else { content = ''; issues.push('non_string_content'); }
      var limit = typeof maxBytes === 'number' && maxBytes > 0 ? maxBytes : MAX_FILE_BYTES;
      if (content.length > limit) {
        content = '';
        issues.push('content_oversize');
      } else if (content.length > Math.floor(limit / 2) && byteLength(content) > limit) {
        content = '';
        issues.push('content_oversize');
      }
    }
    var encoding = raw.encoding;
    if (encoding !== 'utf8' && encoding !== 'dataurl') {
      if (encoding == null || encoding === '') issues.push('missing_encoding');
      else issues.push('invalid_encoding');
      encoding = 'utf8';
    }
    if (type === 'file' && encoding === 'dataurl' && !isDataUrl(content)) {
      if (issues.indexOf('content_oversize') === -1) issues.push('invalid_dataurl');
    }
    var mime = raw.mime;
    if (!validMimeType(mime)) {
      if (mime == null || mime === '') issues.push('missing_mime');
      else issues.push('invalid_mime');
      mime = inferMime(p, encoding, content);
    } else {
      mime = mime.trim();
    }
    if (type === 'dir') mime = 'inode/directory';
    // 缺/坏 mime 且正文呈二进制特征时降级为通用二进制（BIN），不猜测成文本/图片。
    if (type === 'file' && encoding === 'utf8' && content &&
        (issues.indexOf('missing_mime') !== -1 || issues.indexOf('invalid_mime') !== -1) &&
        looksBinary(content)) {
      mime = 'application/octet-stream';
      issues.push('binary_degraded');
    }
    if (raw.name == null) issues.push('missing_name');
    else if (typeof raw.name !== 'string' || raw.name !== baseName(p)) issues.push('name_mismatch');
    var expectedParent = p === ROOT ? null : parentPath(p);
    if (expectedParent === null) {
      if (raw.parent != null) issues.push('parent_mismatch');
    } else if (raw.parent == null) {
      issues.push('missing_parent');
    } else if (raw.parent !== expectedParent) {
      issues.push('parent_mismatch');
    }

    var size = raw.size;
    if (type === 'dir') {
      size = 0;
    } else if (typeof size !== 'number' || !isFinite(size) || size < 0) {
      issues.push('invalid_size');
      size = content ? byteLength(content) : 0;
    } else {
      size = Math.floor(size);
      if (size > Number.MAX_SAFE_INTEGER) size = Number.MAX_SAFE_INTEGER;
      if (size > (typeof maxBytes === 'number' && maxBytes > 0 ? maxBytes : MAX_FILE_BYTES)) issues.push('size_oversize');
    }
    var version = raw.version;
    if (typeof version !== 'number' || !isFinite(version) || Math.floor(version) !== version || version < 1) {
      issues.push('invalid_version');
      version = 1;
    }
    var entry = {
      ws: ws,
      path: p,
      name: safeNodeName(p),
      parent: parentPath(p),
      type: type,
      size: size,
      mime: mime,
      encoding: encoding,
      version: version,
      createdAt: safeTime(raw.createdAt),
      updatedAt: safeTime(raw.updatedAt)
    };
    if (type === 'file') entry.content = content;
    return { entry: entry, issues: issues, dropped: false };
  }

  function inferMime(path, encoding, content) {
    if (encoding === 'dataurl') {
      var dm = mimeFromDataUrl(content);
      if (dm) return dm;
    }
    var ext = extOf(path);
    if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
    if (encoding === 'dataurl') return 'application/octet-stream';
    return 'text/plain';
  }

  function looksBinary(text) {
    if (typeof text !== 'string') return true;
    if (text.indexOf('\u0000') !== -1) return true;
    var n = text.length;
    if (n === 0) return false;
    var sample = n > 4096 ? text.slice(0, 4096) : text;
    var ctrl = 0;
    for (var i = 0; i < sample.length; i++) {
      var c = sample.charCodeAt(i);
      if (c === 9 || c === 10 || c === 13) continue;
      if (c < 32 || c === 0x7f) ctrl++;
    }
    return ctrl / sample.length > 0.15;
  }

  /* ================================================================== *
   * 排序
   * ================================================================== */

  function compareName(a, b) {
    var an = a && a.name != null ? String(a.name) : '';
    var bn = b && b.name != null ? String(b.name) : '';
    try {
      return an.localeCompare(bn, 'zh-CN', { numeric: true });
    } catch (_e) {
      return an < bn ? -1 : (an > bn ? 1 : 0);
    }
  }

  function compareNodes(a, b) {
    var ad = a && a.type === 'dir' ? 0 : 1;
    var bd = b && b.type === 'dir' ? 0 : 1;
    if (ad !== bd) return ad - bd;
    var c = compareName(a, b);
    if (c !== 0) return c;
    var ap = a && a.path ? a.path : '';
    var bp = b && b.path ? b.path : '';
    return ap < bp ? -1 : (ap > bp ? 1 : 0);
  }

  function comparePaths(a, b) {
    var ap = typeof a === 'string' ? a : (a && a.path) || '';
    var bp = typeof b === 'string' ? b : (b && b.path) || '';
    return ap < bp ? -1 : (ap > bp ? 1 : 0);
  }

  function entryKey(ws, path) {
    return String(ws) + '\u0000' + String(path);
  }

  /* ================================================================== *
   * Workspace
   * ================================================================== */

  function Workspace(opts) {
    if (!(this instanceof Workspace)) return new Workspace(opts);
    opts = opts || {};
    var db = opts.db;
    if (!db && typeof opts.get === 'function' && typeof opts.put === 'function') db = opts; // 容错：直接传 db
    if (!db) throw makeError(E.EINVAL, 'Workspace 构造需要 {db}');
    this.db = db;
    this._db = db;
    this.maxFileBytes = (typeof opts.maxFileBytes === 'number' && opts.maxFileBytes > 0) ? opts.maxFileBytes : MAX_FILE_BYTES;
    this.maxSnapshots = positiveIntOr(opts.maxSnapshots, MAX_SNAPSHOTS);
    this.maxSnapshotTotalBytes = positiveIntOr(opts.maxSnapshotTotalBytes, MAX_SNAPSHOT_TOTAL_BYTES);
    this._chains = Object.create(null);
    this._listeners = new Set();
    this._opened = false;
    this._openPromise = null;
    this._initialized = false;
  }

  Workspace.prototype.normalizePath = function (input, base) { return normalizePath(input, base); };
  Workspace.prototype.parentPath = parentPath;
  Workspace.prototype.baseName = baseName;
  Workspace.prototype.joinPath = joinPath;

  /* ---------------------------- 基础设施 ---------------------------- */

  Workspace.prototype._ready = function _ready() {
    var self = this;
    if (!this.db) return Promise.reject(makeError(E.EIO, '未提供数据库'));
    if (this._opened || typeof this.db.open !== 'function') return Promise.resolve();
    if (this._openPromise) return this._openPromise;
    this._openPromise = Promise.resolve().then(function () {
      return self.db.open();
    }).then(function () {
      self._opened = true;
      self._openPromise = null;
    }, function (err) {
      self._openPromise = null;
      throw err;
    });
    return this._openPromise;
  };

  Workspace.prototype._withLock = async function _withLock(ws, task) {
    var ran = false;
    var run = function () { ran = true; return task(); };
    try {
      if (typeof navigator !== 'undefined' && navigator && navigator.locks && typeof navigator.locks.request === 'function') {
        return await navigator.locks.request('devtool-write:' + ws, run);
      }
    } catch (err) {
      if (ran) throw err;
      // 跨标签锁基础设施不可用/被拒绝：退化为标签内串行
    }
    return run();
  };

  Workspace.prototype._enqueue = function _enqueue(ws, task) {
    var self = this;
    var key = String(ws);
    var prev = this._chains[key] || Promise.resolve();
    var result = prev.then(function () {
      return self._withLock(key, task);
    });
    var guard = result.then(function () { }, function () { });
    this._chains[key] = guard;
    guard.then(function () {
      if (self._chains[key] === guard) delete self._chains[key];
    });
    return result;
  };

  Workspace.prototype._waitWrites = async function _waitWrites(ws) {
    var key = String(ws);
    for (var i = 0; i < 32; i++) {
      var tail = this._chains[key];
      if (!tail) return;
      await tail;
      if (!this._chains[key]) return;
    }
  };

  Workspace.prototype._waitAllWrites = async function _waitAllWrites() {
    for (var i = 0; i < 32; i++) {
      var keys = Object.keys(this._chains);
      if (!keys.length) return;
      await Promise.all(keys.map(function (k) { return this._chains[k]; }, this));
      if (!Object.keys(this._chains).length) return;
    }
  };

  Workspace.prototype._emit = function _emit(evt) {
    if (!this._listeners.size) return;
    var list = Array.from(this._listeners);
    for (var i = 0; i < list.length; i++) {
      try {
        var r = list[i](evt);
        if (r && typeof r.then === 'function') r.then(function () { }, function () { });
      } catch (err) {
        try { if (typeof console !== 'undefined' && console.warn) console.warn('[devtool] workspace listener error:', err); } catch (_e) { /* ignore */ }
      }
    }
  };

  Workspace.prototype.onChange = function onChange(cb) {
    if (typeof cb !== 'function') throw makeError(E.EINVAL, 'onChange 需要回调函数');
    var set = this._listeners;
    set.add(cb);
    return function unsubscribe() { set.delete(cb); };
  };

  /* ---------------------------- 记录辅助 ---------------------------- */

  Workspace.prototype._validateWsId = function _validateWsId(ws) {
    if (typeof ws !== 'string' || ws.length === 0 || ws.indexOf('\u0000') !== -1) {
      throw makeError(E.EINVAL, '工作区 id 非法: ' + String(ws), { ws: ws });
    }
    return ws;
  };

  Workspace.prototype._cleanName = function _cleanName(name, fallback) {
    var fb = fallback == null ? '未命名空间' : String(fallback);
    if (name == null) return fb.slice(0, 80);
    var s = String(name).trim();
    if (!s) return fb.slice(0, 80);
    return s.slice(0, 80);
  };

  Workspace.prototype._requireWs = async function _requireWs(ws) {
    this._validateWsId(ws);
    var rec = await this.db.get('workspaces', ws);
    if (!rec) throw makeError(E.ENOENT, '工作区不存在: ' + ws, { ws: ws });
    return rec;
  };

  Workspace.prototype.getWorkspace = async function getWorkspace(ws) {
    await this._ready();
    try { this._validateWsId(ws); } catch (_e) { return null; }
    var rec = await this.db.get('workspaces', ws);
    return rec || null;
  };

  Workspace.prototype._getEntry = function _getEntry(ws, path) {
    return this.db.get('entries', entryKey(ws, path));
  };

  Workspace.prototype._putEntry = function _putEntry(ws, entry) {
    return this.db.put('entries', entryKey(ws, entry.path), entry);
  };

  Workspace.prototype._delEntry = function _delEntry(ws, path) {
    return this.db.del('entries', entryKey(ws, path));
  };

  /*
   * 扫描并归一化一个工作区的全部 entries。
   * 返回 { entries, issues, issuesByPath, skipped, corrupt, truncated }：
   * - entries 只含结构可用的记录，字段已降级为安全值；
   * - 结构不可用/重复/字段损坏的记录进入 issues（路径截断、不含正文），供只读诊断与列表警告使用；
   * - 重复 path 优先保留损坏更少、原始 path 即规范 path 的那条；
   * - 不写任何数据，不修改原始记录。
   */
  Workspace.prototype._scanEntries = async function _scanEntries(ws) {
    var all = await this.db.getAll('entries');
    var picked = Object.create(null);
    var order = [];
    var issues = [];
    var issuesByPath = Object.create(null);
    var skipped = 0;
    var truncated = false;
    var maxIssues = MAX_DIAG_ISSUES;
    function note(path, reasons) {
      if (issues.length >= maxIssues) { truncated = true; return; }
      issues.push({ path: path, issues: reasons.slice() });
    }
    function notePath(path, reasons) {
      var arr = issuesByPath[path];
      if (!arr) arr = issuesByPath[path] = [];
      for (var n = 0; n < reasons.length; n++) {
        if (arr.indexOf(reasons[n]) === -1) arr.push(reasons[n]);
      }
    }
    for (var i = 0; i < all.length; i++) {
      var e = all[i];
      if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
      if (e.ws !== ws) continue;
      var res;
      try { res = sanitizeEntryRecord(ws, e, this.maxFileBytes); } catch (_err) {
        res = { entry: null, issues: ['sanitize_error'], dropped: true };
      }
      if (!res || !res.entry) {
        skipped++;
        note('(record#' + i + ')' + (typeof e.path === 'string' ? ' ' + shortIssuePath(e.path) : ''),
          (res && res.issues) || ['invalid_record']);
        continue;
      }
      var entry = res.entry;
      var path = entry.path;
      var candidate = { entry: entry, issues: res.issues || [], rawPath: e.path };
      if (picked[path]) {
        var prior = picked[path];
        note(path, ['duplicate_path']);
        notePath(path, ['duplicate_path']);
        var priorScore = prior.issues.length + (prior.rawPath === path ? 0 : 1);
        var candScore = candidate.issues.length + (candidate.rawPath === path ? 0 : 1);
        if (candScore < priorScore) picked[path] = candidate;
        continue;
      }
      picked[path] = candidate;
      order.push(path);
    }
    var entries = [];
    var corrupt = 0;
    for (var oi = 0; oi < order.length; oi++) {
      var op = order[oi];
      var item = picked[op];
      entries.push(item.entry);
      if (item.issues.length) {
        note(op, item.issues);
        notePath(op, item.issues);
      }
      if (issuesByPath[op] && issuesByPath[op].length) corrupt++;
    }
    if (issues.length >= maxIssues) truncated = true;
    return {
      entries: entries,
      issues: issues,
      issuesByPath: issuesByPath,
      skipped: skipped,
      corrupt: corrupt,
      truncated: truncated
    };
  };

  Workspace.prototype._collectEntries = async function _collectEntries(ws) {
    var scan = await this._scanEntries(ws);
    return scan.entries;
  };

  Workspace.prototype._dirEntry = function _dirEntry(ws, path, ts) {
    return {
      ws: ws,
      path: path,
      name: baseName(path),
      parent: parentPath(path),
      type: 'dir',
      size: 0,
      mime: 'inode/directory',
      encoding: 'utf8',
      version: 1,
      createdAt: ts,
      updatedAt: ts
    };
  };

  Workspace.prototype._node = function _node(entry) {
    entry = entry && typeof entry === 'object' ? entry : {};
    var p = typeof entry.path === 'string' && entry.path ? entry.path : ROOT;
    var type = entry.type === 'dir' ? 'dir' : 'file';
    var encoding = entry.encoding === 'dataurl' ? 'dataurl' : 'utf8';
    var content = typeof entry.content === 'string' ? entry.content : '';
    var mime = validMimeType(entry.mime) ? entry.mime.trim()
      : (type === 'dir' ? 'inode/directory' : inferMime(p, encoding, content));
    var size = (typeof entry.size === 'number' && isFinite(entry.size) && entry.size >= 0)
      ? Math.floor(entry.size) : 0;
    var version = (typeof entry.version === 'number' && isFinite(entry.version) &&
      Math.floor(entry.version) === entry.version && entry.version >= 1) ? entry.version : 1;
    var n = {
      ws: entry.ws,
      path: p,
      name: safeNodeName(p),
      parent: parentPath(p),
      type: type,
      size: size,
      mime: mime,
      encoding: encoding,
      version: version,
      createdAt: safeTime(entry.createdAt),
      updatedAt: safeTime(entry.updatedAt)
    };
    return n;
  };

  Workspace.prototype._childrenFrom = function _childrenFrom(entries, dirPath) {
    var out = [];
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (!e || typeof e.path !== 'string' || e.path === dirPath) continue;
      // 用规范 path 推导父子关系，不信任可能损坏/缺失的 parent 字段。
      var par = parentPath(e.path);
      if (par === dirPath) out.push(e);
    }
    out.sort(compareNodes);
    return out;
  };

  Workspace.prototype._decorateNode = function _decorateNode(node, issuesByPath) {
    if (!node || !issuesByPath) return node;
    var reasons = issuesByPath[node.path];
    if (reasons && reasons.length) {
      node.corrupt = true;
      node.corruptReasons = reasons.slice();
    }
    return node;
  };

  /*
   * 在返回值上挂只读警告元数据（不可枚举，避免破坏数组/节点的既有形状与 JSON）。
   * list 返回数组、tree 返回根节点时，调用方可读 result.warnings。
   */
  function attachScanWarnings(target, scan) {
    if (!target || !scan) return target;
    try {
      Object.defineProperty(target, 'warnings', {
        value: {
          corrupt: scan.corrupt,
          skipped: scan.skipped,
          truncated: scan.truncated,
          issues: scan.issues.slice(0, 20)
        },
        enumerable: false,
        configurable: true,
        writable: false
      });
    } catch (_e) { /* ignore */ }
    return target;
  }

  /*
   * 按路径读取单条记录并归一化。
   * 正常路径走一次 db.get；仅当记录缺失/结构损坏/键值与 path 不符时才回退扫描，
   * 以兼容被 raw IDB 写到非规范键或字段缺失的记录，同时不拖慢正常读取。
   * 返回 { entry, issues } 或 null；根目录缺失时返回合成的根目录节点。
   */
  Workspace.prototype._safeEntry = async function _safeEntry(ws, path) {
    var raw = await this._getEntry(ws, path);
    if (raw != null) {
      var res;
      try { res = sanitizeEntryRecord(ws, raw, this.maxFileBytes); } catch (_e) {
        res = { entry: null, issues: ['sanitize_error'], dropped: true };
      }
      if (res && res.entry && res.entry.path === path) {
        return { entry: res.entry, issues: res.issues || [] };
      }
    }
    var scan = await this._scanEntries(ws);
    for (var i = 0; i < scan.entries.length; i++) {
      if (scan.entries[i].path === path) {
        return { entry: scan.entries[i], issues: scan.issuesByPath[path] || [] };
      }
    }
    if (path === ROOT) {
      return { entry: this._dirEntry(ws, ROOT, nowIso()), issues: ['missing_root'] };
    }
    return null;
  };

  Workspace.prototype._ensureRootIn = async function _ensureRootIn(ws, ts) {
    var root = await this._getEntry(ws, ROOT);
    if (!root || root.type !== 'dir') {
      root = this._dirEntry(ws, ROOT, ts || nowIso());
      await this._putEntry(ws, root);
    }
    return root;
  };

  /* ---------------------------- 工作区管理 ---------------------------- */

  Workspace.prototype.init = async function init() {
    await this._ready();
    await this.ensureWorkspace(WS_DEFAULT, '默认空间');
    await this.ensureWorkspace(WS_SELF, '内核源码');
    this._initialized = true;
    return this;
  };

  Workspace.prototype.listWorkspaces = async function listWorkspaces(opts) {
    await this._ready();
    opts = opts || {};
    var includeSelf = opts.includeSelf === true || opts.all === true;
    var all = await this.db.getAll('workspaces');
    var list = [];
    for (var i = 0; i < all.length; i++) {
      var w = all[i];
      if (!w || typeof w.id !== 'string') continue;
      if (w.id === WS_SELF && !includeSelf) continue;
      list.push(w);
    }
    function rank(w) {
      if (w.id === WS_DEFAULT) return 0;
      if (w.id === WS_SELF) return 2;
      return 1;
    }
    list.sort(function (a, b) {
      var r = rank(a) - rank(b);
      if (r !== 0) return r;
      var ac = a.createdAt || '';
      var bc = b.createdAt || '';
      if (ac !== bc) return ac < bc ? -1 : 1;
      var an = a.name || a.id;
      var bn = b.name || b.id;
      return an < bn ? -1 : (an > bn ? 1 : 0);
    });
    return list;
  };

  Workspace.prototype.listAllWorkspaces = function listAllWorkspaces() {
    return this.listWorkspaces({ includeSelf: true });
  };

  Workspace.prototype.createWorkspace = async function createWorkspace(opts) {
    await this._ready();
    opts = opts || {};
    var wsId = opts.id != null ? String(opts.id) : uid('ws');
    this._validateWsId(wsId);
    var name = this._cleanName(opts.name, opts.name == null ? '未命名空间' : '未命名空间');
    var self = this;
    return this._enqueue(wsId, async function () {
      var existing = await self.db.get('workspaces', wsId);
      if (existing) throw makeError(E.EEXIST, '工作区已存在: ' + wsId, { ws: wsId });
      var ts = nowIso();
      var rec = { id: wsId, name: name, createdAt: ts, updatedAt: ts };
      await self.db.put('workspaces', wsId, rec);
      try {
        await self.db.put('entries', entryKey(wsId, ROOT), self._dirEntry(wsId, ROOT, ts));
      } catch (err) {
        try { await self.db.del('workspaces', wsId); } catch (_e) { /* ignore */ }
        throw err;
      }
      self._emit({ type: 'changed', ws: wsId, path: ROOT, op: 'workspace.create' });
      return rec;
    });
  };

  Workspace.prototype.ensureWorkspace = async function ensureWorkspace(id, name) {
    await this._ready();
    var wsId = id == null ? WS_DEFAULT : String(id);
    this._validateWsId(wsId);
    var fallbackName = wsId === WS_DEFAULT ? '默认空间' : (wsId === WS_SELF ? '内核源码' : '未命名空间');
    var nm = this._cleanName(name, fallbackName);
    var self = this;
    return this._enqueue(wsId, async function () {
      var rec = await self.db.get('workspaces', wsId);
      var created = false;
      var ts = nowIso();
      if (!rec) {
        rec = { id: wsId, name: nm, createdAt: ts, updatedAt: ts };
        await self.db.put('workspaces', wsId, rec);
        created = true;
      }
      var root = await self.db.get('entries', entryKey(wsId, ROOT));
      if (!root || root.type !== 'dir') {
        await self.db.put('entries', entryKey(wsId, ROOT), self._dirEntry(wsId, ROOT, ts));
      }
      if (created) self._emit({ type: 'changed', ws: wsId, path: ROOT, op: 'workspace.create' });
      return rec;
    });
  };

  Workspace.prototype.renameWorkspace = async function renameWorkspace(id, name) {
    await this._ready();
    this._validateWsId(String(id));
    var wsId = String(id);
    if (wsId === WS_SELF) throw makeError(E.EINVAL, '不能重命名 _self 工作区（内核源码保护）', { ws: wsId });
    var nm = this._cleanName(name, '');
    if (!nm) throw makeError(E.EINVAL, '工作区名称不能为空');
    var self = this;
    return this._enqueue(wsId, async function () {
      var rec = await self.db.get('workspaces', wsId);
      if (!rec) throw makeError(E.ENOENT, '工作区不存在: ' + wsId, { ws: wsId });
      var next = Object.assign({}, rec, { name: nm, updatedAt: nowIso() });
      await self.db.put('workspaces', wsId, next);
      self._emit({ type: 'changed', ws: wsId, path: ROOT, op: 'workspace.rename' });
      return next;
    });
  };

  Workspace.prototype.deleteWorkspace = async function deleteWorkspace(id) {
    await this._ready();
    this._validateWsId(String(id));
    var wsId = String(id);
    if (wsId === WS_SELF || wsId === WS_DEFAULT || wsId === WS_AGENT_FILES) {
      throw makeError(E.EINVAL, '受保护的工作区不可删除: ' + wsId, { ws: wsId, protected: true });
    }
    var self = this;
    return this._enqueue(wsId, async function () {
      var rec = await self.db.get('workspaces', wsId);
      if (!rec) throw makeError(E.ENOENT, '工作区不存在: ' + wsId, { ws: wsId });
      var entries = await self._collectEntries(wsId);
      var snaps = await self.db.getAll('snapshots');
      var keptSnaps = [];
      for (var i = 0; i < snaps.length; i++) {
        if (snaps[i] && snaps[i].ws === wsId) keptSnaps.push(snaps[i]);
      }
      for (var j = 0; j < entries.length; j++) {
        await self.db.del('entries', entryKey(wsId, entries[j].path));
      }
      await self.db.del('workspaces', wsId);
      self._emit({ type: 'changed', ws: wsId, path: ROOT, op: 'workspace.delete' });
      // 快照是全局文件备份区：删除工作区只删工作区文件/记录，保留该 ws 的快照（ws 只作来源元数据）。
      return { id: wsId, entries: entries.length, snapshots: 0, snapshotsKept: keptSnaps.length };
    });
  };

  /* ---------------------------- 读取 ---------------------------- */

  Workspace.prototype.tree = async function tree(ws, path) {
    await this._ready();
    await this._waitWrites(ws);
    var p = path === undefined || path === null ? ROOT : normalizePath(path);
    await this._requireWs(ws);
    var scan = await this._scanEntries(ws);
    var entries = scan.entries;
    var target = null;
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].path === p) { target = entries[i]; break; }
    }
    if (!target && p === ROOT) target = this._dirEntry(ws, ROOT, nowIso());
    if (!target) throw makeError(E.ENOENT, '路径不存在: ' + p, { ws: ws, path: p });
    if (target.type !== 'dir') throw makeError(E.ENOTDIR, '不是目录: ' + p, { ws: ws, path: p });
    var self = this;
    var node = this._decorateNode(this._node(target), scan.issuesByPath);
    node.children = this._childrenFrom(entries, p).map(function (e) {
      return self._decorateNode(self._node(e), scan.issuesByPath);
    });
    attachScanWarnings(node, scan);
    return node;
  };

  Workspace.prototype.list = async function list(ws, path) {
    await this._ready();
    await this._waitWrites(ws);
    var p = path === undefined || path === null ? ROOT : normalizePath(path);
    await this._requireWs(ws);
    var scan = await this._scanEntries(ws);
    var entries = scan.entries;
    var target = null;
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].path === p) { target = entries[i]; break; }
    }
    if (!target && p === ROOT) target = this._dirEntry(ws, ROOT, nowIso());
    if (!target) throw makeError(E.ENOENT, '路径不存在: ' + p, { ws: ws, path: p });
    if (target.type !== 'dir') throw makeError(E.ENOTDIR, '不是目录: ' + p, { ws: ws, path: p });
    var self = this;
    var nodes = this._childrenFrom(entries, p).map(function (e) {
      return self._decorateNode(self._node(e), scan.issuesByPath);
    });
    return attachScanWarnings(nodes, scan);
  };

  Workspace.prototype.stat = async function stat(ws, path) {
    await this._ready();
    await this._waitWrites(ws);
    var p = normalizePath(path);
    await this._requireWs(ws);
    var safe = await this._safeEntry(ws, p);
    if (!safe) throw makeError(E.ENOENT, '路径不存在: ' + p, { ws: ws, path: p });
    var node = this._node(safe.entry);
    if (safe.issues && safe.issues.length) {
      node.corrupt = true;
      node.corruptReasons = safe.issues.slice();
    }
    return node;
  };

  Workspace.prototype.read = async function read(ws, path) {
    await this._ready();
    await this._waitWrites(ws);
    var p = normalizePath(path);
    await this._requireWs(ws);
    var safe = await this._safeEntry(ws, p);
    if (!safe) throw makeError(E.ENOENT, '文件不存在: ' + p, { ws: ws, path: p });
    var e = safe.entry;
    if (e.type === 'dir') throw makeError(E.EISDIR, '是目录，不能读取内容: ' + p, { ws: ws, path: p });
    var content = typeof e.content === 'string' ? e.content : '';
    var out = {
      ws: ws,
      path: p,
      content: content,
      encoding: e.encoding || 'utf8',
      mime: validMimeType(e.mime) ? e.mime : inferMime(p, e.encoding || 'utf8', content),
      version: e.version != null ? e.version : 1,
      size: e.size != null ? e.size : byteLength(content),
      createdAt: e.createdAt,
      updatedAt: e.updatedAt
    };
    if (safe.issues && safe.issues.length) {
      out.corrupt = true;
      out.corruptReasons = safe.issues.slice();
    }
    return out;
  };

  /* ---------------------------- 写入 ---------------------------- */

  function checkExpectedVersion(ev) {
    if (ev == null) return null;
    if (typeof ev !== 'number' || !isFinite(ev) || Math.floor(ev) !== ev || ev < 0) {
      throw makeError(E.EINVAL, 'expectedVersion 必须是非负整数', { expectedVersion: ev });
    }
    return ev;
  }

  /*
   * 唯一受支持的写入入口（顶层执行/下载、命令台、agent 工具都必须经此或其它 Workspace API）。
   * 直接向 IDB entries store 写 raw 记录不属于协议，可能产生缺字段/畸形 dataurl；此类记录由
   * list/tree/read 降级隔离，并由 diagnose() 只读识别，不会被自动扩散到 copy/move/snapshot/export。
   */
  Workspace.prototype.write = async function write(ws, path, content, opts) {
    await this._ready();
    opts = opts || {};
    var p = normalizePath(path);
    if (typeof content !== 'string') throw makeError(E.EINVAL, '文件内容必须是字符串', { path: p });
    var encoding = opts.encoding == null ? 'utf8' : String(opts.encoding);
    if (encoding !== 'utf8' && encoding !== 'dataurl') {
      throw makeError(E.EINVAL, '不支持的编码: ' + encoding + '（仅 utf8/dataurl）', { encoding: encoding });
    }
    if (encoding === 'dataurl' && !isDataUrl(content)) {
      throw makeError(E.EINVAL, 'encoding=dataurl 时内容必须是 data:... 数据 URL', { path: p });
    }
    var expected = checkExpectedVersion(opts.expectedVersion);
    // 内部专用：仅供快照恢复把文件版本精确恢复为快照内记录；不暴露为工具参数。
    // 仍完整走 write 的路径/编码/dataurl/大小/父目录/目录冲突校验与 changed 事件。
    var restoreVersion = null;
    if (opts.restoreVersion != null) {
      if (typeof opts.restoreVersion !== 'number' || !isFinite(opts.restoreVersion) ||
        Math.floor(opts.restoreVersion) !== opts.restoreVersion || opts.restoreVersion < 1) {
        throw makeError(E.EINVAL, 'restoreVersion 必须是正整数', { path: p, restoreVersion: opts.restoreVersion });
      }
      restoreVersion = opts.restoreVersion;
    }
    var maxBytes = this.maxFileBytes;
    var size = byteLength(content);
    if (size > maxBytes) {
      throw makeError(E.ELIMIT, '文件超过大小上限（' + size + ' > ' + maxBytes + ' 字节）', { path: p, size: size, limit: maxBytes });
    }
    if (opts.mime != null && opts.mime !== '') {
      if (typeof opts.mime !== 'string' || !validMimeType(opts.mime)) {
        throw makeError(E.EINVAL, 'mime 非法（应为 type/subtype）: ' + String(opts.mime), { path: p, mime: opts.mime });
      }
    }
    var mime = typeof opts.mime === 'string' && opts.mime.trim() ? opts.mime.trim() : inferMime(p, encoding, content);
    var self = this;
    return this._enqueue(ws, async function () {
      await self._requireWs(ws);
      if (p === ROOT) throw makeError(E.EISDIR, '不能把工作区根写为文件', { ws: ws, path: p });
      var existingRaw = await self._getEntry(ws, p);
      var existing = null;
      if (existingRaw != null) {
        var exRes;
        try { exRes = sanitizeEntryRecord(ws, existingRaw, maxBytes); } catch (_e) { exRes = null; }
        if (exRes && exRes.entry && exRes.entry.path === p) existing = exRes.entry;
      }
      if (existing && existing.type === 'dir') {
        throw makeError(E.EISDIR, '目标是目录，不能写入文件: ' + p, { ws: ws, path: p });
      }
      var actual = existing ? (existing.version || 1) : 0;
      if (expected != null && expected !== actual) {
        throw makeError(E.STALE_VERSION, '版本已变化，请刷新后重试: ' + p + '（期望 v' + expected + '，实际 ' + (existing ? 'v' + actual : '不存在') + '）',
          { ws: ws, path: p, expected: expected, actual: existing ? actual : null });
      }
      // 自动 mkdir -p 父目录：先整体校验，避免留下半截目录
      var ancestors = [];
      var par = parentPath(p);
      while (par && par !== ROOT) { ancestors.unshift(par); par = parentPath(par); }
      var toCreate = [];
      for (var i = 0; i < ancestors.length; i++) {
        var aeRaw = await self._getEntry(ws, ancestors[i]);
        var ae = null;
        if (aeRaw != null) {
          var aeRes;
          try { aeRes = sanitizeEntryRecord(ws, aeRaw, maxBytes); } catch (_e2) { aeRes = null; }
          if (aeRes && aeRes.entry && aeRes.entry.path === ancestors[i]) ae = aeRes.entry;
        }
        if (ae) {
          if (ae.type !== 'dir') throw makeError(E.ENOTDIR, '父路径不是目录: ' + ancestors[i], { ws: ws, path: p, ancestor: ancestors[i] });
        } else {
          toCreate.push(ancestors[i]);
        }
      }
      var ts = nowIso();
      for (var j = 0; j < toCreate.length; j++) {
        var d = self._dirEntry(ws, toCreate[j], ts);
        await self._putEntry(ws, d);
      }
      var entry;
      if (existing) {
        entry = Object.assign({}, existing, {
          content: content,
          size: size,
          encoding: encoding,
          mime: mime,
          version: restoreVersion != null ? restoreVersion : (existing.version || 1) + 1,
          updatedAt: ts
        });
      } else {
        entry = {
          ws: ws,
          path: p,
          name: baseName(p),
          parent: parentPath(p),
          type: 'file',
          size: size,
          mime: mime,
          encoding: encoding,
          version: restoreVersion != null ? restoreVersion : 1,
          content: content,
          createdAt: ts,
          updatedAt: ts
        };
      }
      await self._putEntry(ws, entry);
      for (var k = 0; k < toCreate.length; k++) {
        self._emit({ type: 'changed', ws: ws, path: toCreate[k], op: 'mkdir' });
      }
      self._emit({ type: 'changed', ws: ws, path: p, op: restoreVersion != null ? 'restore' : 'write' });
      return self._node(entry);
    });
  };

  Workspace.prototype.mkdir = async function mkdir(ws, path) {
    await this._ready();
    var p = normalizePath(path);
    var self = this;
    return this._enqueue(ws, async function () {
      await self._requireWs(ws);
      if (p === ROOT) throw makeError(E.EEXIST, '根目录已存在: /', { ws: ws, path: p });
      var existingRaw = await self._getEntry(ws, p);
      var existing = null;
      if (existingRaw != null) {
        var exRes;
        try { exRes = sanitizeEntryRecord(ws, existingRaw, self.maxFileBytes); } catch (_e) { exRes = null; }
        if (exRes && exRes.entry && exRes.entry.path === p) existing = exRes.entry;
      }
      if (existing) throw makeError(E.EEXIST, '路径已存在: ' + p, { ws: ws, path: p });
      // 自动 mkdir -p 父目录（与 write 一致）；任一已有父路径是文件则 ENOTDIR
      var ancestors = [];
      var par = parentPath(p);
      while (par && par !== ROOT) { ancestors.unshift(par); par = parentPath(par); }
      var toCreate = [];
      for (var i = 0; i < ancestors.length; i++) {
        var aeRaw = await self._getEntry(ws, ancestors[i]);
        var ae = null;
        if (aeRaw != null) {
          var aeRes;
          try { aeRes = sanitizeEntryRecord(ws, aeRaw, self.maxFileBytes); } catch (_e2) { aeRes = null; }
          if (aeRes && aeRes.entry && aeRes.entry.path === ancestors[i]) ae = aeRes.entry;
        }
        if (ae) {
          if (ae.type !== 'dir') throw makeError(E.ENOTDIR, '父路径不是目录: ' + ancestors[i], { ws: ws, path: p, ancestor: ancestors[i] });
        } else {
          toCreate.push(ancestors[i]);
        }
      }
      var ts = nowIso();
      for (var j = 0; j < toCreate.length; j++) {
        var pd = self._dirEntry(ws, toCreate[j], ts);
        await self._putEntry(ws, pd);
        self._emit({ type: 'changed', ws: ws, path: toCreate[j], op: 'mkdir' });
      }
      var d = self._dirEntry(ws, p, ts);
      await self._putEntry(ws, d);
      self._emit({ type: 'changed', ws: ws, path: p, op: 'mkdir' });
      return self._node(d);
    });
  };

  Workspace.prototype.move = async function move(ws, from, to, opts) {
    await this._ready();
    opts = opts || {};
    var overwrite = opts.overwrite === true;
    var srcPath = normalizePath(from);
    var destPath = normalizePath(to);
    if (srcPath === ROOT) throw makeError(E.EROOT, '不能移动工作区根目录', { ws: ws, path: srcPath });
    if (destPath === ROOT) throw makeError(E.EROOT, '不能把文件/目录移动到根路径', { ws: ws, path: destPath });
    if (srcPath === destPath) return this.stat(ws, srcPath);
    if (destPath.indexOf(srcPath + '/') === 0) {
      throw makeError(E.EINVAL, '不能移动到自身子树: ' + srcPath + ' -> ' + destPath, { ws: ws, from: srcPath, to: destPath });
    }
    var self = this;
    return this._enqueue(ws, async function () {
      await self._requireWs(ws);
      var srcSafe = await self._safeEntry(ws, srcPath);
      var src = srcSafe && srcSafe.entry;
      if (!src) throw makeError(E.ENOENT, '源路径不存在: ' + srcPath, { ws: ws, path: srcPath });
      var destParentPath = parentPath(destPath);
      var destParentSafe = await self._safeEntry(ws, destParentPath);
      var destParent = destParentSafe && destParentSafe.entry;
      if (!destParent) throw makeError(E.ENOENT, '目标父目录不存在: ' + destParentPath, { ws: ws, to: destPath, parent: destParentPath });
      if (destParent.type !== 'dir') throw makeError(E.ENOTDIR, '目标父路径不是目录: ' + destParentPath, { ws: ws, to: destPath, parent: destParentPath });
      var destSafe = await self._safeEntry(ws, destPath);
      var dest = destSafe && destSafe.entry;
      if (dest) {
        if (src.type === 'dir') throw makeError(E.EEXIST, '目标已存在（目录冲突）: ' + destPath, { ws: ws, to: destPath });
        if (dest.type === 'dir') throw makeError(E.EEXIST, '不能用文件覆盖目录: ' + destPath, { ws: ws, to: destPath });
        if (!overwrite) throw makeError(E.EEXIST, '目标文件已存在: ' + destPath, { ws: ws, to: destPath });
      }
      var ts = nowIso();
      var movedList = [];
      if (src.type === 'dir') {
        var entries = await self._collectEntries(ws);
        var prefix = srcPath + '/';
        var affected = [];
        for (var i = 0; i < entries.length; i++) {
          var e = entries[i];
          if (e.path === srcPath || e.path.indexOf(prefix) === 0) affected.push(e);
        }
        if (dest) await self._delEntry(ws, destPath);
        for (var j = 0; j < affected.length; j++) {
          var oldE = affected[j];
          var newPath = destPath + oldE.path.slice(srcPath.length);
          var ne = Object.assign({}, oldE, {
            path: newPath,
            name: baseName(newPath),
            parent: parentPath(newPath),
            updatedAt: ts
          });
          await self._putEntry(ws, ne);
          movedList.push({ oldPath: oldE.path, entry: ne });
        }
        for (var k = 0; k < affected.length; k++) {
          if (affected[k].path !== destPath) await self._delEntry(ws, affected[k].path);
        }
      } else {
        if (dest) await self._delEntry(ws, destPath);
        var moved = Object.assign({}, src, {
          path: destPath,
          name: baseName(destPath),
          parent: destParentPath,
          updatedAt: ts
        });
        await self._putEntry(ws, moved);
        await self._delEntry(ws, srcPath);
        movedList.push({ oldPath: srcPath, entry: moved });
      }
      var target = null;
      for (var m = 0; m < movedList.length; m++) {
        if (movedList[m].entry.path === destPath) target = movedList[m].entry;
        self._emit({ type: 'changed', ws: ws, path: movedList[m].entry.path, from: movedList[m].oldPath, op: 'move' });
      }
      if (!target) throw makeError(E.EIO, '移动后未找到目标节点: ' + destPath, { ws: ws, to: destPath });
      return self._node(target);
    });
  };

  /* ---------------------------- 复制 ---------------------------- */

  /*
   * copy(ws, from, to, {overwrite=false}) -> 新目标 node
   * - 文件→文件；目录→整棵子树（递归）
   * - 原节点保留；新节点 version=1、新 createdAt/updatedAt
   * - 目标父目录必须已存在（与 move 一致，缺父目录 ENOENT；父路径是文件 ENOTDIR）
   * - 目标已存在：!overwrite -> EEXIST；overwrite=true 仅允许文件覆盖文件；
   *   目录冲突 / 文件覆盖目录 / 目录覆盖文件 -> EEXIST
   * - from===to 或复制进自身子树 -> EINVAL；根 from / 根 to -> EROOT
   * - 先整体预检再写入，避免半截；事件 op='copy'，带 from（源路径）
   */
  Workspace.prototype.copy = async function copy(ws, from, to, opts) {
    await this._ready();
    opts = opts || {};
    var overwrite = opts.overwrite === true;
    var srcPath = normalizePath(from);
    var destPath = normalizePath(to);
    if (srcPath === ROOT) throw makeError(E.EROOT, '不能复制工作区根目录', { ws: ws, from: srcPath });
    if (destPath === ROOT) throw makeError(E.EROOT, '不能把文件/目录复制到根路径', { ws: ws, to: destPath });
    if (srcPath === destPath) throw makeError(E.EINVAL, '不能复制到自身: ' + srcPath, { ws: ws, from: srcPath, to: destPath });
    if (destPath.indexOf(srcPath + '/') === 0) {
      throw makeError(E.EINVAL, '不能复制到自身子树: ' + srcPath + ' -> ' + destPath, { ws: ws, from: srcPath, to: destPath });
    }
    var self = this;
    return this._enqueue(ws, async function () {
      await self._requireWs(ws);
      var srcSafe = await self._safeEntry(ws, srcPath);
      var src = srcSafe && srcSafe.entry;
      if (!src) throw makeError(E.ENOENT, '源路径不存在: ' + srcPath, { ws: ws, from: srcPath });
      var destParentPath = parentPath(destPath);
      var destParentSafe = await self._safeEntry(ws, destParentPath);
      var destParent = destParentSafe && destParentSafe.entry;
      if (!destParent) throw makeError(E.ENOENT, '目标父目录不存在: ' + destParentPath, { ws: ws, to: destPath, parent: destParentPath });
      if (destParent.type !== 'dir') throw makeError(E.ENOTDIR, '目标父路径不是目录: ' + destParentPath, { ws: ws, to: destPath, parent: destParentPath });
      var destSafe = await self._safeEntry(ws, destPath);
      var dest = destSafe && destSafe.entry;
      if (dest) {
        if (src.type === 'dir') throw makeError(E.EEXIST, '目标已存在（目录冲突）: ' + destPath, { ws: ws, to: destPath });
        if (dest.type === 'dir') throw makeError(E.EEXIST, '不能用文件覆盖目录: ' + destPath, { ws: ws, to: destPath });
        if (!overwrite) throw makeError(E.EEXIST, '目标文件已存在: ' + destPath, { ws: ws, to: destPath });
      }
      var ts = nowIso();
      var target = null;
      if (src.type === 'dir') {
        var entries = await self._collectEntries(ws);
        var prefix = srcPath + '/';
        var affected = [];
        for (var i = 0; i < entries.length; i++) {
          var e = entries[i];
          if (e.path === srcPath || e.path.indexOf(prefix) === 0) affected.push(e);
        }
        affected.sort(comparePaths);
        // 整体预检：所有新路径都不能与现有条目冲突（目标不存在时理论上不会；保守防坏数据，保证原子）
        for (var c = 0; c < affected.length; c++) {
          var checkPath = destPath + affected[c].path.slice(srcPath.length);
          if (await self._getEntry(ws, checkPath)) {
            throw makeError(E.EEXIST, '目标路径已存在: ' + checkPath, { ws: ws, to: destPath, conflict: checkPath });
          }
        }
        for (var j = 0; j < affected.length; j++) {
          var oldE = affected[j];
          var np = destPath + oldE.path.slice(srcPath.length);
          var ne = {
            ws: ws,
            path: np,
            name: baseName(np),
            parent: parentPath(np),
            type: oldE.type,
            size: oldE.type === 'file' ? (oldE.size != null ? oldE.size : 0) : 0,
            mime: oldE.mime || (oldE.type === 'dir' ? 'inode/directory' : 'text/plain'),
            encoding: oldE.encoding || 'utf8',
            version: 1,
            createdAt: ts,
            updatedAt: ts
          };
          if (oldE.type === 'file') ne.content = oldE.content == null ? '' : oldE.content;
          await self._putEntry(ws, ne);
          if (np === destPath) target = ne;
          self._emit({ type: 'changed', ws: ws, path: np, from: oldE.path, op: 'copy' });
        }
      } else {
        var srcContent = src.content == null ? '' : src.content;
        var nfile = {
          ws: ws,
          path: destPath,
          name: baseName(destPath),
          parent: destParentPath,
          type: 'file',
          size: src.size != null ? src.size : byteLength(srcContent),
          mime: src.mime || inferMime(destPath, src.encoding || 'utf8', srcContent),
          encoding: src.encoding || 'utf8',
          version: 1,
          content: srcContent,
          createdAt: ts,
          updatedAt: ts
        };
        await self._putEntry(ws, nfile);
        target = nfile;
        self._emit({ type: 'changed', ws: ws, path: destPath, from: srcPath, op: 'copy' });
      }
      if (!target) throw makeError(E.EIO, '复制后未找到目标节点: ' + destPath, { ws: ws, to: destPath });
      return self._node(target);
    });
  };

  Workspace.prototype.delete = async function del(ws, path, opts) {
    await this._ready();
    opts = opts || {};
    var recursive = opts.recursive === true;
    var p = normalizePath(path);
    if (p === ROOT) throw makeError(E.EROOT, '不能删除工作区根目录', { ws: ws, path: p });
    var self = this;
    return this._enqueue(ws, async function () {
      await self._requireWs(ws);
      var rawEntry = await self._getEntry(ws, p);
      if (!rawEntry) throw makeError(E.ENOENT, '路径不存在: ' + p, { ws: ws, path: p });
      var safe = await self._safeEntry(ws, p);
      var entry = (safe && safe.entry && safe.entry.path === p) ? safe.entry : rawEntry;
      // 坏记录即使 type 缺失/非法也应能被删除：按“dir 才递归”判断，其它一律按文件删规范键。
      var isDir = entry.type === 'dir' || rawEntry.type === 'dir';
      var removed = [];
      if (!isDir) {
        removed.push({ path: p, type: 'file' });
      } else {
        var entries = await self._collectEntries(ws);
        var prefix = p + '/';
        var kids = [];
        for (var i = 0; i < entries.length; i++) {
          if (entries[i].path.indexOf(prefix) === 0) kids.push(entries[i]);
        }
        if (kids.length && !recursive) {
          throw makeError(E.ENOTEMPTY, '目录非空，未指定 recursive: ' + p, { ws: ws, path: p, count: kids.length });
        }
        removed.push({ path: p, type: 'dir' });
        for (var j = 0; j < kids.length; j++) removed.push(kids[j]);
      }
      removed.sort(function (a, b) { return comparePaths(b.path, a.path); });
      var removedFiles = 0;
      var removedDirs = 0;
      for (var q = 0; q < removed.length; q++) {
        if (removed[q].type === 'dir') removedDirs++;
        else removedFiles++;
      }
      for (var k = 0; k < removed.length; k++) {
        await self.db.del('entries', entryKey(ws, removed[k].path));
      }
      for (var m = 0; m < removed.length; m++) {
        self._emit({ type: 'changed', ws: ws, path: removed[m].path, op: 'delete' });
      }
      // deleted/deletedEntries 是删除条目总数（含目录节点本身）；deletedFiles/deletedDirs 拆分明细。
      return {
        deleted: removed.length,
        deletedEntries: removed.length,
        deletedFiles: removedFiles,
        deletedDirs: removedDirs
      };
    });
  };

  Workspace.prototype.patch = async function patch(ws, path, opts) {
    await this._ready();
    opts = opts || {};
    var p = normalizePath(path);
    var oldText = opts.oldText;
    var newText = opts.newText;
    if (typeof oldText !== 'string' || oldText.length === 0) throw makeError(E.EINVAL, 'oldText 必须是非空字符串', { path: p });
    if (typeof newText !== 'string') throw makeError(E.EINVAL, 'newText 必须是字符串', { path: p });
    var expected = checkExpectedVersion(opts.expectedVersion);
    var all = opts.all === true;
    var maxBytes = this.maxFileBytes;
    var self = this;
    return this._enqueue(ws, async function () {
      await self._requireWs(ws);
      if (p === ROOT) throw makeError(E.EISDIR, '不能对根目录执行 patch');
      var safe = await self._safeEntry(ws, p);
      var entry = safe && safe.entry;
      if (!entry) throw makeError(E.ENOENT, '文件不存在: ' + p, { ws: ws, path: p });
      if (entry.type === 'dir') throw makeError(E.EISDIR, '目标是目录，不能 patch: ' + p, { ws: ws, path: p });
      if (safe.issues && hasUnsafeContentIssue(safe.issues)) {
        throw makeError(E.EINVAL, '文件记录已损坏，拒绝文本 patch（请先修复或删除）: ' + p, { ws: ws, path: p, corrupt: true, reasons: safe.issues.slice() });
      }
      if (entry.encoding === 'dataurl') throw makeError(E.EINVAL, '二进制/图片文件不支持文本 patch: ' + p, { ws: ws, path: p });
      if (expected != null && expected !== (entry.version || 1)) {
        throw makeError(E.STALE_VERSION, '版本已变化，请刷新后重试: ' + p + '（期望 v' + expected + '，实际 v' + (entry.version || 1) + '）',
          { ws: ws, path: p, expected: expected, actual: entry.version || 1 });
      }
      var content = entry.content == null ? '' : entry.content;
      var idx = content.indexOf(oldText);
      if (idx === -1) throw makeError(E.EINVAL, '未找到要替换的文本: ' + oldText.slice(0, 80), { ws: ws, path: p, oldText: oldText.slice(0, 200) });
      var next;
      if (all) next = content.split(oldText).join(newText);
      else next = content.slice(0, idx) + newText + content.slice(idx + oldText.length);
      var size = byteLength(next);
      if (size > maxBytes) {
        throw makeError(E.ELIMIT, '替换后文件超过大小上限（' + size + ' > ' + maxBytes + ' 字节）', { ws: ws, path: p, size: size, limit: maxBytes });
      }
      var ts = nowIso();
      var ne = Object.assign({}, entry, {
        content: next,
        size: size,
        version: (entry.version || 1) + 1,
        updatedAt: ts
      });
      await self._putEntry(ws, ne);
      self._emit({ type: 'changed', ws: ws, path: p, op: 'patch' });
      return self._node(ne);
    });
  };

  /* ---------------------------- 原子批量文本编辑 ---------------------------- */

  function normalizeEditList(edits) {
    if (!Array.isArray(edits) || edits.length === 0) {
      throw makeError(E.EINVAL, 'edits 必须是非空数组', { field: 'edits' });
    }
    var out = [];
    for (var i = 0; i < edits.length; i++) {
      var ed = edits[i];
      if (!ed || typeof ed !== 'object' || Array.isArray(ed)) {
        throw makeError(E.EINVAL, 'edits[' + i + '] 必须是对象', { field: 'edits', editIndex: i });
      }
      if (typeof ed.oldText !== 'string' || ed.oldText.length === 0) {
        throw makeError(E.EINVAL, 'edits[' + i + '].oldText 必须是非空字符串', { field: 'oldText', editIndex: i });
      }
      if (typeof ed.newText !== 'string') {
        throw makeError(E.EINVAL, 'edits[' + i + '].newText 必须是字符串', { field: 'newText', editIndex: i });
      }
      if (ed.replaceAll != null && typeof ed.replaceAll !== 'boolean') {
        throw makeError(E.EINVAL, 'edits[' + i + '].replaceAll 必须是布尔值', { field: 'replaceAll', editIndex: i });
      }
      out.push({ oldText: ed.oldText, newText: ed.newText, replaceAll: ed.replaceAll === true });
    }
    return out;
  }

  /*
   * applyEdits(ws, path, edits, {expectedVersion?}) -> node
   * - edits 非空数组；每项 {oldText, newText, replaceAll?}
   * - 按数组顺序对“演化中的文本”逐个应用
   * - replaceAll=true：替换所有并至少 1 处；否则必须恰好 1 处（0 处 / 多处 -> EINVAL + editIndex）
   * - 任一 edit 失败或超限 -> 不写文件（原子）；最终只写一次：version+1、updatedAt、size，事件 op='patch'
   * - 目标必须是已存在的文本文件（缺 ENOENT / 目录 EISDIR / 图片 dataurl EINVAL）；不支持乐观创建
   * - expectedVersion 与 patch/write 同语义：不传不校验，不匹配 STALE_VERSION
   */
  Workspace.prototype.applyEdits = async function applyEdits(ws, path, edits, opts) {
    await this._ready();
    opts = opts || {};
    var p = normalizePath(path);
    var list = normalizeEditList(edits);
    var expected = checkExpectedVersion(opts.expectedVersion);
    var maxBytes = this.maxFileBytes;
    var self = this;
    return this._enqueue(ws, async function () {
      await self._requireWs(ws);
      if (p === ROOT) throw makeError(E.EISDIR, '不能对根目录执行 applyEdits', { ws: ws, path: p });
      var safe = await self._safeEntry(ws, p);
      var entry = safe && safe.entry;
      if (!entry) throw makeError(E.ENOENT, '文件不存在: ' + p, { ws: ws, path: p });
      if (entry.type === 'dir') throw makeError(E.EISDIR, '目标是目录，不能 applyEdits: ' + p, { ws: ws, path: p });
      if (safe.issues && hasUnsafeContentIssue(safe.issues)) {
        throw makeError(E.EINVAL, '文件记录已损坏，拒绝文本编辑（请先修复或删除）: ' + p, { ws: ws, path: p, corrupt: true, reasons: safe.issues.slice() });
      }
      if (entry.encoding === 'dataurl') throw makeError(E.EINVAL, '二进制/图片文件不支持文本编辑: ' + p, { ws: ws, path: p });
      if (expected != null && expected !== (entry.version || 1)) {
        throw makeError(E.STALE_VERSION, '版本已变化，请刷新后重试: ' + p + '（期望 v' + expected + '，实际 v' + (entry.version || 1) + '）',
          { ws: ws, path: p, expected: expected, actual: entry.version || 1 });
      }
      var text = entry.content == null ? '' : entry.content;
      for (var i = 0; i < list.length; i++) {
        var ed = list[i];
        var count = 0;
        var from = 0;
        var idx = text.indexOf(ed.oldText, from);
        while (idx !== -1) {
          count++;
          from = idx + ed.oldText.length;
          idx = text.indexOf(ed.oldText, from);
        }
        if (count === 0) {
          throw makeError(E.EINVAL, 'edits[' + i + '] 未找到 oldText', { ws: ws, path: p, editIndex: i, occurrences: 0 });
        }
        if (!ed.replaceAll && count > 1) {
          throw makeError(E.EINVAL, 'edits[' + i + '] 的 oldText 出现 ' + count + ' 处，请使用 replaceAll:true 或提供更精确的上下文', { ws: ws, path: p, editIndex: i, occurrences: count });
        }
        if (ed.replaceAll) {
          text = text.split(ed.oldText).join(ed.newText);
        } else {
          var pos = text.indexOf(ed.oldText);
          text = text.slice(0, pos) + ed.newText + text.slice(pos + ed.oldText.length);
        }
      }
      var size = byteLength(text);
      if (size > maxBytes) {
        throw makeError(E.ELIMIT, '编辑后文件超过大小上限（' + size + ' > ' + maxBytes + ' 字节）', { ws: ws, path: p, size: size, limit: maxBytes });
      }
      var ts = nowIso();
      var ne = Object.assign({}, entry, {
        content: text,
        size: size,
        version: (entry.version || 1) + 1,
        updatedAt: ts
      });
      await self._putEntry(ws, ne);
      self._emit({ type: 'changed', ws: ws, path: p, op: 'patch' });
      return self._node(ne);
    });
  };

  /* ---------------------------- 搜索 ---------------------------- */

  function clipLine(line, index) {
    if (line.length <= 600) return line;
    var start = Math.max(0, index - 100);
    var end = Math.min(line.length, start + 500);
    return (start > 0 ? '\u2026' : '') + line.slice(start, end) + (end < line.length ? '\u2026' : '');
  }

  Workspace.prototype.search = async function search(ws, query, opts) {
    await this._ready();
    opts = opts || {};
    if (typeof query !== 'string') throw makeError(E.EINVAL, 'query 必须是字符串');
    var p = opts.path === undefined || opts.path === null ? ROOT : normalizePath(opts.path);
    var useRegex = opts.regex === true;
    var caseSensitive = opts.caseSensitive === true;
    var max = opts.max == null ? 200 : opts.max;
    if (typeof max !== 'number' || !isFinite(max) || Math.floor(max) !== max || max < 1) {
      throw makeError(E.EINVAL, 'max 必须是正整数', { max: opts.max });
    }
    await this._waitWrites(ws);
    await this._requireWs(ws);
    if (query.length === 0) return { matches: [], truncated: false };
    var source = useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    var re;
    try {
      re = new RegExp(source, caseSensitive ? 'g' : 'gi');
    } catch (err) {
      throw makeError(E.EINVAL, '无效的搜索正则: ' + (err && err.message ? err.message : String(err)), { query: query, regex: useRegex });
    }
    var entries = await this._collectEntries(ws);
    var target = null;
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].path === p) { target = entries[i]; break; }
    }
    if (!target) throw makeError(E.ENOENT, '搜索路径不存在: ' + p, { ws: ws, path: p });
    var files = [];
    if (target.type === 'file') {
      files.push(target);
    } else {
      var prefix = p === ROOT ? ROOT : p + '/';
      for (var j = 0; j < entries.length; j++) {
        var e = entries[j];
        if (e.type !== 'file') continue;
        if (e.path.indexOf(prefix) !== 0) continue;
        files.push(e);
      }
    }
    files.sort(comparePaths);
    var matches = [];
    var truncated = false;
    var self = this;
    outer:
    for (var f = 0; f < files.length; f++) {
      var file = files[f];
      if (file.encoding === 'dataurl') continue;
      var content = file.content;
      if (typeof content !== 'string') continue;
      if (looksBinary(content)) continue;
      var lines = content.split(/\r\n|\n|\r/);
      for (var ln = 0; ln < lines.length; ln++) {
        var line = lines[ln];
        if (line.indexOf('\u0000') !== -1) continue;
        re.lastIndex = 0;
        var m;
        while ((m = re.exec(line)) !== null) {
          if (m[0].length === 0) {
            if (m.index >= line.length - 1) break;
            re.lastIndex = m.index + 1;
            continue;
          }
          if (matches.length >= max) { truncated = true; break outer; }
          matches.push({
            path: file.path,
            line: ln + 1,
            column: m.index + 1,
            text: clipLine(line, m.index)
          });
          if (m.index + m[0].length >= line.length) break;
        }
      }
    }
    return { matches: matches, truncated: truncated };
  };

  /* ---------------------------- glob ---------------------------- */

  var GLOB_RE_SPECIAL = '\\^$+.[\\]{}()|';

  function globSegmentRegExp(seg) {
    var out = '^';
    for (var i = 0; i < seg.length; i++) {
      var c = seg.charAt(i);
      if (c === '*') out += '.*';
      else if (c === '?') out += '.';
      else if (c === '\\' || GLOB_RE_SPECIAL.indexOf(c) !== -1) out += '\\' + c;
      else out += c;
    }
    return new RegExp(out + '$');
  }

  function matchGlobSegments(patSegs, segs, reCache) {
    var memo = Object.create(null);
    function rec(pi, si) {
      var key = pi + ':' + si;
      if (key in memo) return memo[key];
      var res;
      if (pi === patSegs.length) {
        res = si === segs.length;
      } else if (patSegs[pi] === '**') {
        // ** 匹配 0 段或多段
        res = rec(pi + 1, si) || (si < segs.length && rec(pi, si + 1));
      } else if (si >= segs.length) {
        res = false;
      } else {
        var seg = patSegs[pi];
        var re = reCache[seg];
        if (!re) { re = globSegmentRegExp(seg); reCache[seg] = re; }
        res = re.test(segs[si]) && rec(pi + 1, si + 1);
      }
      memo[key] = res;
      return res;
    }
    return rec(0, 0);
  }

  /*
   * glob(ws, pattern, {dir='/', includeDirs=false}) -> string[]（绝对路径，字符串排序）
   * - pattern 相对 opts.dir（默认 /）或以 / 开头按工作区根解析（忽略 dir）
   * - * 单段任意字符（含空、含点，隐藏文件正常参与）；? 单段单字符；** 跨多段（含 0 段）
   * - 默认仅文件；includeDirs=true 同时返回目录（根 '/' 永不返回）
   * - 不读内容、不审批；ws 缺失 ENOENT；dir 缺失 ENOENT / 是文件 ENOTDIR；.. 越根 EROOT
   * - 无效 pattern：非字符串/空/NUL/解析后无段/通配符后出现 .. -> EINVAL
   * - `_self` 内文件与普通 ws 一样按 ws 处理；不特殊排除隐藏文件
   */
  Workspace.prototype.glob = async function glob(ws, pattern, opts) {
    await this._ready();
    await this._waitWrites(ws);
    await this._requireWs(ws);
    opts = opts || {};
    if (typeof opts !== 'object' || Array.isArray(opts)) throw makeError(E.EINVAL, 'glob opts 必须是对象');
    if (typeof pattern !== 'string' || pattern.length === 0) throw makeError(E.EINVAL, 'glob pattern 必须是非空字符串', { pattern: pattern });
    if (pattern.indexOf('\u0000') !== -1) throw makeError(E.EINVAL, 'glob pattern 不能包含 NUL 字符', { pattern: pattern });
    var includeDirs = opts.includeDirs === true;
    var absolute = pattern.charAt(0) === '/';
    var baseDir = ROOT;
    var dirRaw = opts.dir == null ? ROOT : opts.dir;
    if (!absolute) {
      if (typeof dirRaw !== 'string') throw makeError(E.EINVAL, 'glob dir 必须是字符串', { dir: dirRaw });
      baseDir = normalizePath(dirRaw === '' ? ROOT : dirRaw);
    }
    // 解析 pattern：相对时以 dir 的段为起点；.. 允许在通配符之前回退（不得越根），通配符之后出现 .. 视为非法
    var segs = [];
    if (!absolute && baseDir !== ROOT) {
      var bsegs = baseDir.slice(1).split('/');
      for (var b = 0; b < bsegs.length; b++) segs.push(bsegs[b]);
    }
    var parts = pattern.split('/');
    var sawWild = false;
    for (var pi = 0; pi < parts.length; pi++) {
      var part = parts[pi];
      if (!part || part === '.') continue;
      if (part === '..') {
        if (sawWild) throw makeError(E.EINVAL, 'glob pattern 中 .. 不能出现在通配符之后: ' + pattern, { pattern: pattern });
        if (segs.length === 0) throw makeError(E.EROOT, 'glob pattern 越出工作区根: ' + pattern, { pattern: pattern, dir: dirRaw });
        segs.pop();
        continue;
      }
      if (part === '**' || part.indexOf('*') !== -1 || part.indexOf('?') !== -1) sawWild = true;
      segs.push(part);
    }
    if (segs.length === 0) throw makeError(E.EINVAL, 'glob pattern 为空或只指向根: ' + pattern, { pattern: pattern });

    var entries = await this._collectEntries(ws);
    if (!absolute) {
      if (baseDir !== ROOT) {
        var dirEntry = null;
        for (var d = 0; d < entries.length; d++) {
          if (entries[d] && entries[d].path === baseDir) { dirEntry = entries[d]; break; }
        }
        if (!dirEntry) throw makeError(E.ENOENT, 'glob 基目录不存在: ' + baseDir, { ws: ws, dir: baseDir });
        if (dirEntry.type !== 'dir') throw makeError(E.ENOTDIR, 'glob 基目录不是目录: ' + baseDir, { ws: ws, dir: baseDir });
      }
    }
    var reCache = Object.create(null);
    var out = [];
    for (var i = 0; i < entries.length; i++) {
      var ent = entries[i];
      if (!ent || typeof ent.path !== 'string' || ent.path === ROOT) continue;
      if (ent.type !== 'file' && !(includeDirs && ent.type === 'dir')) continue;
      // 相对 pattern 的 segs 已并入 baseDir（.. 会按段回退），所以统一用绝对段匹配；
      // 相对模式下不把基目录自身作为结果（'**' 的 0 段语义只用于候选后代）。
      if (!absolute && ent.path === baseDir) continue;
      var cand = ent.path.slice(1).split('/');
      if (matchGlobSegments(segs, cand, reCache)) out.push(ent.path);
    }
    out.sort();
    return out;
  };

  /* ---------------------------- 快照 ---------------------------- */

  function snapshotBytes(snap) {
    var files = snap && Array.isArray(snap.files) ? snap.files : [];
    var total = 0;
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (f && typeof f.content === 'string') total += byteLength(f.content);
    }
    return total;
  }

  /*
   * 快照计数口径：
   * - fileCount 只统计 type==='file' 的条目；
   * - dirCount 只统计 type==='dir' 的条目（含快照内的根目录节点）；
   * - entryCount 是 files 数组长度（文件 + 目录；files 仍保持原样，包含目录条目）。
   * 旧快照的 fileCount 可能曾按 files.length（含目录）记录；只要 files 存在就按 files 重算，
   * 不信任历史 fileCount。没有 files 的损坏/降级记录才退回旧字段。
   */
  function snapshotCounts(snap) {
    var files = snap && Array.isArray(snap.files) ? snap.files : null;
    if (!files) {
      var legacy = (snap && typeof snap.fileCount === 'number' && isFinite(snap.fileCount) && snap.fileCount > 0)
        ? Math.floor(snap.fileCount) : 0;
      return { fileCount: legacy, dirCount: 0, entryCount: legacy };
    }
    var fileCount = 0;
    var dirCount = 0;
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (!f || typeof f !== 'object') continue;
      if (f.type === 'file') fileCount++;
      else if (f.type === 'dir') dirCount++;
    }
    return { fileCount: fileCount, dirCount: dirCount, entryCount: files.length };
  }

  function snapshotEntryVersion(raw) {
    return (raw && typeof raw.version === 'number' && isFinite(raw.version) &&
      Math.floor(raw.version) === raw.version && raw.version >= 1) ? raw.version : 1;
  }

  function withSnapshotCounts(snap) {
    if (!snap || typeof snap !== 'object') return snap;
    var counts = snapshotCounts(snap);
    if (snap.fileCount === counts.fileCount && snap.dirCount === counts.dirCount && snap.entryCount === counts.entryCount) {
      return snap;
    }
    return Object.assign({}, snap, counts);
  }

  function snapshotMeta(snap) {
    var counts = snapshotCounts(snap);
    var out = {
      id: snap.id,
      ws: snap.ws,
      sourceWs: snap.ws,
      label: snap.label,
      createdAt: snap.createdAt,
      fileCount: counts.fileCount,
      dirCount: counts.dirCount,
      entryCount: counts.entryCount,
      bytes: snapshotBytes(snap),
      auto: snap.auto === true ? true : false,
      source: snap.auto === true ? 'auto' : ((typeof snap.createdBy === 'string' && snap.createdBy) ? snap.createdBy : 'manual')
    };
    if (snap.autoReason) out.autoReason = snap.autoReason;
    if (snap.target) out.target = snap.target;
    if (typeof snap.createdBy === 'string' && snap.createdBy) out.createdBy = snap.createdBy;
    if (typeof snap.createdBySessionId === 'string' && snap.createdBySessionId) out.createdBySessionId = snap.createdBySessionId;
    return out;
  }

  function compareSnapshotDesc(a, b) {
    var ac = (a && a.createdAt) || '';
    var bc = (b && b.createdAt) || '';
    if (ac !== bc) return ac < bc ? 1 : -1;
    var ai = (a && a.id) || '';
    var bi = (b && b.id) || '';
    return ai < bi ? 1 : (ai > bi ? -1 : 0);
  }

  function isSnapshotSpecialSpace(ws) {
    return ws === WS_SELF || ws === WS_AGENT_FILES || ws === WS_LOGS;
  }

  function snapshotOptString(v, max) {
    if (typeof v !== 'string') return undefined;
    var s = v.trim();
    if (!s) return undefined;
    return s.slice(0, max);
  }

  function snapshotMatchPaths(files, p) {
    var matches = [];
    if (!Array.isArray(files)) return matches;
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (!f || typeof f.path !== 'string') continue;
      if (p === ROOT || f.path === p || f.path.indexOf(p + '/') === 0) matches.push(f.path);
    }
    return matches;
  }

  function pathMatchesAny(p, roots) {
    for (var i = 0; i < roots.length; i++) {
      var r = roots[i];
      if (r === ROOT || p === r || p.indexOf(r + '/') === 0) return true;
    }
    return false;
  }

  Workspace.prototype.snapshot = async function snapshot(ws, label, opts) {
    await this._ready();
    opts = opts || {};
    if (typeof opts !== 'object' || Array.isArray(opts)) throw makeError(E.EINVAL, 'snapshot opts 必须是对象');
    var onlyPaths = null;
    if (Array.isArray(opts.paths) && opts.paths.length) {
      onlyPaths = opts.paths.map(function (p) { return normalizePath(p); });
    }
    var createdBy = snapshotOptString(opts.createdBy, 64);
    var createdBySessionId = snapshotOptString(opts.createdBySessionId, 160);
    var auto = '快照 ' + new Date().toISOString().replace('T', ' ').slice(0, 19);
    var lb = (label == null || String(label).trim() === '') ? auto : String(label).trim().slice(0, 100);
    var self = this;
    return this._enqueue(ws, async function () {
      await self._requireWs(ws);
      if (isSnapshotSpecialSpace(ws)) {
        throw makeError(E.EINVAL, '特殊空间不支持快照: ' + ws, { ws: ws, reason: 'special_space_snapshot_disabled' });
      }
      var entries = await self._collectEntries(ws);
      // 可选：只快照指定路径的子树（显式选择文件/文件夹用）。
      if (onlyPaths) {
        entries = entries.filter(function (e) {
          return pathMatchesAny(e.path, onlyPaths);
        });
      }
      entries.sort(function (a, b) { return comparePaths(a.path, b.path); });
      var bytes = 0;
      for (var bi = 0; bi < entries.length; bi++) {
        var ce = entries[bi];
        if (ce && typeof ce.content === 'string') bytes += byteLength(ce.content);
      }
      // 同一工作区快照时间戳单调递增（毫秒精度），保证 listSnapshots 倒序稳定
      var prevSnaps = await self.db.getAll('snapshots');
      var maxMs = 0;
      for (var pi = 0; pi < prevSnaps.length; pi++) {
        var ps = prevSnaps[pi];
        if (ps && ps.ws === ws) {
          var pm = Date.parse(ps.createdAt);
          if (!isNaN(pm) && pm > maxMs) maxMs = pm;
        }
      }
      var ts = nowIso();
      var nowMs = Date.parse(ts);
      if (!isNaN(nowMs) && nowMs <= maxMs) ts = new Date(maxMs + 1).toISOString();
      var counts = snapshotCounts({ files: entries });
      var snap = {
        id: uid('snap'),
        ws: ws,
        label: lb,
        createdAt: ts,
        files: entries,
        fileCount: counts.fileCount,
        dirCount: counts.dirCount,
        entryCount: counts.entryCount,
        bytes: bytes
      };
      if (createdBy) snap.createdBy = createdBy;
      if (createdBySessionId) snap.createdBySessionId = createdBySessionId;

      // 不会自动创建或自动清理任何快照：只按全局硬配额检查，旧 auto 快照照常计入并保留。
      var projectedCount = 1;
      var projectedBytes = bytes;
      for (var si = 0; si < prevSnaps.length; si++) {
        var es = prevSnaps[si];
        projectedCount++;
        projectedBytes += snapshotBytes(es);
      }
      if (projectedCount > self.maxSnapshots) {
        throw makeError(E.ELIMIT, '快照备份区数量超过全局配额（最多 ' + self.maxSnapshots + ' 个；含手动/AI/导入及历史 auto 快照）', {
          ws: ws, reason: 'snapshot_quota_count', count: projectedCount, limit: self.maxSnapshots
        });
      }
      if (projectedBytes > self.maxSnapshotTotalBytes) {
        throw makeError(E.ELIMIT, '快照备份区总字节数超过全局配额（最多 ' + self.maxSnapshotTotalBytes + ' 字节；含手动/AI/导入及历史 auto 快照）', {
          ws: ws, reason: 'snapshot_quota_bytes', bytes: projectedBytes, limit: self.maxSnapshotTotalBytes
        });
      }
      await self.db.put('snapshots', snap.id, snap);
      return snap;
    });
  };

  function collectSnapshotMetas(all, wsFilter, opts) {
    var onlyPath = null;
    if (typeof opts === 'string' && opts) onlyPath = normalizePath(opts);
    else if (opts && typeof opts === 'object' && opts.path != null && opts.path !== '') onlyPath = normalizePath(opts.path);
    var out = [];
    for (var i = 0; i < all.length; i++) {
      var s = all[i];
      if (!s) continue;
      if (wsFilter != null && s.ws !== wsFilter) continue;
      var meta = snapshotMeta(s);
      if (onlyPath) {
        var matches = snapshotMatchPaths(s.files, onlyPath);
        if (!matches.length) continue;
        meta.matchCount = matches.length;
        meta.matches = matches.slice(0, 50);
      }
      out.push(meta);
    }
    out.sort(compareSnapshotDesc);
    return out;
  }

  /*
   * 全局快照列表：快照是全局文件备份区，不要求来源工作区仍存在。
   * ws 只作为每条快照的来源元数据返回；opts 可传 path 反查（快照内路径）。
   */
  Workspace.prototype.listAllSnapshots = async function listAllSnapshots(opts) {
    await this._ready();
    await this._waitAllWrites();
    var all = await this.db.getAll('snapshots');
    return collectSnapshotMetas(all, null, opts);
  };

  Workspace.prototype.listSnapshots = async function listSnapshots(ws, opts) {
    await this._ready();
    // ws 省略 = 全局备份区列表（兼容 listSnapshots(undefined/opts)）。
    if (ws === undefined || ws === null || ws === '') return this.listAllSnapshots(opts);
    await this._waitWrites(ws);
    await this._requireWs(ws);
    var all = await this.db.getAll('snapshots');
    return collectSnapshotMetas(all, ws, opts);
  };

  Workspace.prototype.getSnapshot = async function getSnapshot(ws, id) {
    await this._ready();
    if (typeof id !== 'string' || !id) throw makeError(E.EINVAL, '快照 id 必须是非空字符串', { id: id });
    await this._waitWrites(ws);
    await this._requireWs(ws);
    var snap = await this.db.get('snapshots', id);
    if (!snap) throw makeError(E.ENOENT, '快照不存在: ' + id, { ws: ws, id: id });
    if (snap.ws !== ws) throw makeError(E.EINVAL, '快照不属于该工作区: ' + id, { ws: ws, id: id, snapshotWs: snap.ws });
    return withSnapshotCounts(snap);
  };

  /*
   * 全局按 id 取快照：不要求来源工作区存在（删除工作区不删快照）。
   */
  Workspace.prototype.getSnapshotById = async function getSnapshotById(id) {
    await this._ready();
    if (typeof id !== 'string' || !id) throw makeError(E.EINVAL, '快照 id 必须是非空字符串', { id: id });
    await this._waitAllWrites();
    var snap = await this.db.get('snapshots', id);
    if (!snap) throw makeError(E.ENOENT, '快照不存在: ' + id, { id: id });
    return withSnapshotCounts(snap);
  };

  function readSnapshotRecord(snap, path) {
    var id = snap.id;
    var ws = snap.ws;
    if (!Array.isArray(snap.files)) throw makeError(E.EINVAL, '快照数据损坏（缺少 files）', { ws: ws, id: id });
    var p = (path === undefined || path === null || path === '') ? ROOT : normalizePath(path);
    var exact = null;
    var children = [];
    for (var i = 0; i < snap.files.length; i++) {
      var raw = snap.files[i];
      if (!raw || typeof raw !== 'object' || typeof raw.path !== 'string') continue;
      var fp;
      try { fp = normalizePath(raw.path); } catch (_e) { continue; }
      if (fp === p && !exact) exact = raw;
      if (parentPath(fp) === p) children.push({ raw: raw, path: fp });
    }
    var meta = snapshotMeta(snap);
    if (exact && exact.type === 'file') {
      var enc = exact.encoding === 'dataurl' ? 'dataurl' : 'utf8';
      var content = (exact.content == null) ? '' : exact.content;
      if (typeof content !== 'string') content = '';
      var size = (typeof exact.size === 'number' && isFinite(exact.size) && exact.size >= 0) ? exact.size : byteLength(content);
      return {
        snapshot: meta,
        path: p,
        type: 'file',
        name: baseName(p),
        size: size,
        mime: validMimeType(exact.mime) ? exact.mime.trim() : inferMime(p, enc, content),
        encoding: enc,
        version: snapshotEntryVersion(exact),
        createdAt: exact.createdAt,
        updatedAt: exact.updatedAt,
        content: content
      };
    }
    if ((exact && exact.type === 'dir') || children.length || p === ROOT) {
      var entries = [];
      for (var ci = 0; ci < children.length; ci++) {
        var ch = children[ci];
        var cr = ch.raw;
        var cp = ch.path;
        var cenc = cr.encoding === 'dataurl' ? 'dataurl' : 'utf8';
        entries.push({
          path: cp,
          name: baseName(cp),
          type: cr.type === 'dir' ? 'dir' : 'file',
          size: cr.type === 'dir' ? 0 : ((typeof cr.size === 'number' && isFinite(cr.size) && cr.size >= 0) ? cr.size : byteLength((typeof cr.content === 'string') ? cr.content : '')),
          mime: validMimeType(cr.mime) ? cr.mime.trim() : inferMime(cp, cenc, cr.content),
          encoding: cenc
        });
      }
      entries.sort(function (a, b) { return comparePaths(a.path, b.path); });
      return {
        snapshot: meta,
        path: p,
        type: 'dir',
        entries: entries
      };
    }
    throw makeError(E.ENOENT, '快照中不存在路径: ' + p, { ws: ws, id: id, path: p });
  }

  Workspace.prototype.readSnapshot = async function readSnapshot(ws, id, path) {
    await this._ready();
    if (typeof id !== 'string' || !id) throw makeError(E.EINVAL, '快照 id 必须是非空字符串', { id: id });
    await this._waitWrites(ws);
    await this._requireWs(ws);
    var snap = await this.db.get('snapshots', id);
    if (!snap) throw makeError(E.ENOENT, '快照不存在: ' + id, { ws: ws, id: id });
    if (snap.ws !== ws) throw makeError(E.EINVAL, '快照不属于该工作区: ' + id, { ws: ws, id: id, snapshotWs: snap.ws });
    return readSnapshotRecord(snap, path);
  };

  /*
   * 全局读取快照内容：不要求来源工作区存在；source ws 只在返回元数据里。
   */
  Workspace.prototype.readSnapshotAny = async function readSnapshotAny(id, path) {
    await this._ready();
    if (typeof id !== 'string' || !id) throw makeError(E.EINVAL, '快照 id 必须是非空字符串', { id: id });
    await this._waitAllWrites();
    var snap = await this.db.get('snapshots', id);
    if (!snap) throw makeError(E.ENOENT, '快照不存在: ' + id, { id: id });
    return readSnapshotRecord(snap, path);
  };

  function findSnapshotFileRecord(snap, srcPath) {
    var id = snap.id;
    var ws = snap.ws;
    if (!Array.isArray(snap.files)) throw makeError(E.EINVAL, '快照数据损坏（缺少 files）', { ws: ws, id: id });
    var found = null;
    for (var i = 0; i < snap.files.length; i++) {
      var raw = snap.files[i];
      if (!raw || typeof raw !== 'object' || typeof raw.path !== 'string') continue;
      var rp;
      try { rp = normalizePath(raw.path); } catch (_e) { continue; }
      if (rp === srcPath) { found = raw; break; }
    }
    if (!found) throw makeError(E.ENOENT, '快照中不存在文件: ' + srcPath, { ws: ws, id: id, path: srcPath });
    if (found.type === 'dir') throw makeError(E.EISDIR, '只支持恢复单个文件，不能恢复目录: ' + srcPath, { ws: ws, id: id, path: srcPath });
    if (found.type !== 'file') throw makeError(E.EINVAL, '快照条目不是文件: ' + srcPath, { ws: ws, id: id, path: srcPath });
    var content = (found.content == null) ? '' : found.content;
    if (typeof content !== 'string') throw makeError(E.EINVAL, '快照内文件内容不是字符串: ' + srcPath, { ws: ws, id: id, path: srcPath });
    return {
      raw: found,
      content: content,
      encoding: found.encoding === 'dataurl' ? 'dataurl' : 'utf8',
      version: snapshotEntryVersion(found)
    };
  }

  Workspace.prototype.deleteSnapshot = async function deleteSnapshot(ws, id) {
    await this._ready();
    if (typeof id !== 'string' || !id) throw makeError(E.EINVAL, '快照 id 必须是非空字符串', { id: id });
    var self = this;
    return this._enqueue(ws, async function () {
      await self._requireWs(ws);
      var snap = await self.db.get('snapshots', id);
      if (!snap) throw makeError(E.ENOENT, '快照不存在: ' + id, { ws: ws, id: id });
      if (snap.ws !== ws) throw makeError(E.EINVAL, '快照不属于该工作区: ' + id, { ws: ws, id: id, snapshotWs: snap.ws });
      var bytes = snapshotBytes(snap);
      var counts = snapshotCounts(snap);
      await self.db.del('snapshots', id);
      return {
        id: snap.id, ws: ws, deleted: true, bytes: bytes,
        fileCount: counts.fileCount, dirCount: counts.dirCount, entryCount: counts.entryCount
      };
    });
  };

  /*
   * 全局按 id 删除单条快照（释放全局配额）：不要求来源工作区存在。
   */
  Workspace.prototype.deleteSnapshotById = async function deleteSnapshotById(id) {
    await this._ready();
    if (typeof id !== 'string' || !id) throw makeError(E.EINVAL, '快照 id 必须是非空字符串', { id: id });
    var self = this;
    return this._enqueue('__snapshot_delete__', async function () {
      var snap = await self.db.get('snapshots', id);
      if (!snap) throw makeError(E.ENOENT, '快照不存在: ' + id, { id: id });
      var bytes = snapshotBytes(snap);
      var counts = snapshotCounts(snap);
      await self.db.del('snapshots', id);
      return {
        id: snap.id, ws: snap.ws, sourceWs: snap.ws, deleted: true, bytes: bytes,
        fileCount: counts.fileCount, dirCount: counts.dirCount, entryCount: counts.entryCount
      };
    });
  };

  /*
   * 批量删除快照（全成或全不成）：
   * - ids 必须是非空数组，去重后 1..MAX_SNAPSHOT_DELETE_BATCH 个；
   * - ws 省略时是“全局备份区”模式，可跨工作区删除（仅供用户侧工具调用；Agent 工具会固定/校验 ws）；
   * - 指定 ws 时，任一 id 不存在或不属于该 ws 都在删除前整体失败，不删任何记录；
   * - 删除失败时回滚已删记录，避免部分删除；删除后全局快照配额自然释放。
   */
  Workspace.prototype.deleteSnapshots = async function deleteSnapshots(ids, ws) {
    await this._ready();
    if (!Array.isArray(ids) || ids.length === 0) {
      throw makeError(E.EINVAL, 'ids 必须是非空数组', { field: 'ids' });
    }
    var seen = Object.create(null);
    var list = [];
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      if (typeof id !== 'string' || !id) {
        throw makeError(E.EINVAL, '快照 id 必须是非空字符串', { field: 'ids', index: i });
      }
      if (seen[id]) continue;
      seen[id] = true;
      list.push(id);
    }
    if (list.length > MAX_SNAPSHOT_DELETE_BATCH) {
      throw makeError(E.ELIMIT, '一次最多批量删除 ' + MAX_SNAPSHOT_DELETE_BATCH + ' 个快照', {
        field: 'ids', count: list.length, limit: MAX_SNAPSHOT_DELETE_BATCH
      });
    }
    var scopedWs = null;
    if (ws !== undefined && ws !== null) {
      if (typeof ws !== 'string' || !ws) {
        throw makeError(E.EINVAL, 'ws 必须是非空字符串', { field: 'ws' });
      }
      scopedWs = ws;
    }
    var self = this;
    var queueKey = scopedWs || '__snapshot_batch_delete__';
    return this._enqueue(queueKey, async function () {
      if (scopedWs) await self._requireWs(scopedWs);
      var records = [];
      for (var j = 0; j < list.length; j++) {
        var sid = list[j];
        var snap = await self.db.get('snapshots', sid);
        if (!snap) {
          throw makeError(E.ENOENT, '快照不存在: ' + sid, { id: sid, ws: scopedWs || undefined });
        }
        if (scopedWs && snap.ws !== scopedWs) {
          throw makeError(E.EINVAL, '快照不属于该工作区: ' + sid, {
            id: sid, ws: scopedWs, snapshotWs: snap.ws, reason: 'snapshot_workspace_mismatch'
          });
        }
        records.push(snap);
      }
      var deletedIds = [];
      var bytesFreed = 0;
      try {
        for (var k = 0; k < records.length; k++) {
          var rec = records[k];
          await self.db.del('snapshots', rec.id);
          deletedIds.push(rec.id);
          bytesFreed += snapshotBytes(rec);
        }
      } catch (delErr) {
        // 删除中途失败：尽量恢复整批记录，保持“全成或全不成”。
        for (var r = 0; r < records.length; r++) {
          try { await self.db.put('snapshots', records[r].id, records[r]); } catch (_eRestore) { /* ignore */ }
        }
        throw delErr;
      }
      return { deleted: deletedIds.length, deletedIds: deletedIds, bytesFreed: bytesFreed };
    });
  };

  Workspace.prototype.restoreSnapshot = async function restoreSnapshot(ws, id) {
    await this._ready();
    if (typeof id !== 'string' || !id) throw makeError(E.EINVAL, '快照 id 必须是非空字符串', { id: id });
    var self = this;
    return this._enqueue(ws, async function () {
      await self._requireWs(ws);
      var snap = await self.db.get('snapshots', id);
      if (!snap) throw makeError(E.ENOENT, '快照不存在: ' + id, { ws: ws, id: id });
      if (snap.ws !== ws) throw makeError(E.EINVAL, '快照不属于该工作区: ' + id, { ws: ws, id: id, snapshotWs: snap.ws });
      if (!Array.isArray(snap.files)) throw makeError(E.EINVAL, '快照数据损坏（缺少 files）', { ws: ws, id: id });

      // 1) 校验快照内容并整理为 desired（路径规范化；不合法则 EINVAL）
      var desiredDirs = new Set();
      var desiredFiles = new Map();
      desiredDirs.add(ROOT);
      for (var i = 0; i < snap.files.length; i++) {
        var raw = snap.files[i];
        if (!raw || typeof raw !== 'object') throw makeError(E.EINVAL, '快照内含非法条目', { ws: ws, id: id, index: i });
        var rp;
        try { rp = normalizePath(raw.path); } catch (err) {
          throw makeError(E.EINVAL, '快照内路径非法: ' + String(raw && raw.path), { ws: ws, id: id, index: i });
        }
        if (raw.type === 'dir') {
          desiredDirs.add(rp);
        } else if (raw.type === 'file') {
          if (rp === ROOT) throw makeError(E.EINVAL, '快照内根路径不能是文件', { ws: ws, id: id });
          var content = raw.content == null ? '' : raw.content;
          if (typeof content !== 'string') throw makeError(E.EINVAL, '快照内文件内容必须为字符串: ' + rp, { ws: ws, id: id });
          var enc = raw.encoding === 'dataurl' ? 'dataurl' : 'utf8';
          if (enc === 'dataurl' && !isDataUrl(content)) throw makeError(E.EINVAL, '快照内 dataurl 非法: ' + rp, { ws: ws, id: id });
          var sz = byteLength(content);
          if (sz > self.maxFileBytes) {
            throw makeError(E.ELIMIT, '快照内文件超过大小上限: ' + rp, { ws: ws, id: id, path: rp, size: sz, limit: self.maxFileBytes });
          }
          desiredFiles.set(rp, { raw: raw, content: content, encoding: enc, size: sz });
        } else {
          throw makeError(E.EINVAL, '快照内条目 type 非法: ' + rp, { ws: ws, id: id });
        }
      }
      // 文件与目录不能互为祖先冲突
      for (var fp of desiredFiles.keys()) {
        var fprefix = fp + '/';
        for (var d of desiredDirs) {
          if (d.indexOf(fprefix) === 0) throw makeError(E.EINVAL, '快照内路径冲突：文件 ' + fp + ' 与目录 ' + d, { ws: ws, id: id });
        }
        for (var fp2 of desiredFiles.keys()) {
          if (fp2 !== fp && fp2.indexOf(fprefix) === 0) throw makeError(E.EINVAL, '快照内路径冲突：文件 ' + fp + ' 下有 ' + fp2, { ws: ws, id: id });
        }
      }
      // 隐含父目录
      for (var fp3 of desiredFiles.keys()) {
        var par = parentPath(fp3);
        while (par && par !== ROOT) { desiredDirs.add(par); par = parentPath(par); }
      }

      // 2) 当前状态
      var currentList = await self._collectEntries(ws);
      var current = new Map();
      currentList.forEach(function (e) { current.set(e.path, e); });
      var ts = nowIso();
      var removed = 0;
      var created = 0;
      var replaced = 0;
      var touched = [];

      // 3) 删除冲突项（快照要 dir 而现有是 file；快照要 file 而现有是 dir 的整棵子树）
      var delSet = new Set();
      desiredDirs.forEach(function (d) {
        if (d === ROOT) return;
        var cur = current.get(d);
        if (cur && cur.type === 'file') delSet.add(d);
      });
      desiredFiles.forEach(function (_v, f) {
        var cur = current.get(f);
        if (cur && cur.type === 'dir') {
          delSet.add(f);
          var fprefix = f + '/';
          current.forEach(function (e, ep) { if (ep.indexOf(fprefix) === 0) delSet.add(ep); });
        }
      });
      // 先删深层再删浅层，避免混淆
      var delPaths = Array.from(delSet).sort(function (a, b) {
        var da = a.split('/').length;
        var db = b.split('/').length;
        return db - da || (a < b ? 1 : -1);
      });
      for (var di = 0; di < delPaths.length; di++) {
        var dp = delPaths[di];
        await self.db.del('entries', entryKey(ws, dp));
        current.delete(dp);
        removed++;
        touched.push({ path: dp, op: 'delete' });
      }

      // 4) 目录：按层级从浅到深创建/确保
      var dirPaths = Array.from(desiredDirs).sort(function (a, b) {
        var da = a === ROOT ? 0 : a.split('/').length;
        var db = b === ROOT ? 0 : b.split('/').length;
        return da - db || comparePaths(a, b);
      });
      for (var dpi = 0; dpi < dirPaths.length; dpi++) {
        var pathD = dirPaths[dpi];
        var curD = current.get(pathD);
        if (curD && curD.type === 'dir') continue;
        if (curD) { // 理论上前一步已删，这里保守再删
          await self.db.del('entries', entryKey(ws, pathD));
          current.delete(pathD);
          removed++;
        }
        var de = self._dirEntry(ws, pathD, ts);
        await self._putEntry(ws, de);
        current.set(pathD, de);
        created++;
        touched.push({ path: pathD, op: 'mkdir' });
      }

      // 5) 文件写回：内容与版本一起恢复为快照内记录（不递增、不沿用目标当前版本）
      var filePaths = Array.from(desiredFiles.keys()).sort(comparePaths);
      for (var fi = 0; fi < filePaths.length; fi++) {
        var fpath = filePaths[fi];
        var info = desiredFiles.get(fpath);
        var rawF = info.raw || {};
        var curF = current.get(fpath);
        if (curF && curF.type === 'dir') {
          // 保守：目录冲突理论上已删，仍在则递归删
          var sub = [];
          current.forEach(function (e, ep) { if (ep === fpath || ep.indexOf(fpath + '/') === 0) sub.push(ep); });
          sub.sort(function (a, b) { return b.length - a.length; });
          for (var si = 0; si < sub.length; si++) {
            await self.db.del('entries', entryKey(ws, sub[si]));
            current.delete(sub[si]);
            removed++;
            touched.push({ path: sub[si], op: 'delete' });
          }
          curF = null;
        }
        var mimeF = validMimeType(rawF.mime) ? rawF.mime.trim() : inferMime(fpath, info.encoding, info.content);
        var restoreVersion = snapshotEntryVersion(rawF);
        if (curF && curF.type === 'file') {
          var upd = Object.assign({}, curF, {
            content: info.content,
            size: info.size,
            encoding: info.encoding,
            mime: mimeF,
            version: restoreVersion,
            updatedAt: ts
          });
          await self._putEntry(ws, upd);
          current.set(fpath, upd);
          replaced++;
          touched.push({ path: fpath, op: 'restore' });
        } else {
          var ne = {
            ws: ws,
            path: fpath,
            name: baseName(fpath),
            parent: parentPath(fpath),
            type: 'file',
            size: info.size,
            mime: mimeF,
            encoding: info.encoding,
            version: restoreVersion,
            content: info.content,
            createdAt: ts,
            updatedAt: ts
          };
          await self._putEntry(ws, ne);
          current.set(fpath, ne);
          created++;
          touched.push({ path: fpath, op: 'restore' });
        }
      }
      for (var ti = 0; ti < touched.length; ti++) {
        self._emit({ type: 'changed', ws: ws, path: touched[ti].path, op: 'restore' });
      }
      return { id: snap.id, ws: ws, restored: filePaths.length, created: created, replaced: replaced, removed: removed };
    });
  };

  /*
   * 从快照恢复单个文件（新 AI 工具使用的简单路径）。
   * - 只接受快照中的 file 条目；目录/整空间恢复走旧 restoreSnapshot API。
   * - target 省略时恢复回原路径；目标可另选工作区内路径；经 core write 校验并
   *   用 restoreVersion 把内容与快照内版本一起恢复（目标已存在也不递增）。
   * - 不做恢复前自动全量快照、不做合并。
   */
  Workspace.prototype.restoreSnapshotFile = async function restoreSnapshotFile(ws, id, path, target) {
    await this._ready();
    if (typeof id !== 'string' || !id) throw makeError(E.EINVAL, '快照 id 必须是非空字符串', { id: id });
    if (typeof path !== 'string' || !path) throw makeError(E.EINVAL, '快照内文件路径必须是非空字符串', { path: path });
    var srcPath = normalizePath(path);
    var snap = await this.getSnapshot(ws, id);
    var found = findSnapshotFileRecord(snap, srcPath);
    var content = found.content;
    var enc = found.encoding;
    var dstPath = (target === undefined || target === null || target === '') ? srcPath : normalizePath(target);
    if (dstPath === ROOT) throw makeError(E.EISDIR, '恢复目标不能是工作区根: ' + dstPath, { ws: ws, path: dstPath });
    var writeOpts = { encoding: enc, restoreVersion: found.version };
    if (validMimeType(found.raw.mime)) writeOpts.mime = found.raw.mime.trim();
    var node = await this.write(ws, dstPath, content, writeOpts);
    return {
      id: snap.id,
      snapshotId: snap.id,
      ws: ws,
      sourceWs: snap.ws,
      path: srcPath,
      target: dstPath,
      sourcePath: srcPath,
      targetPath: dstPath,
      restored: true,
      version: node.version,
      sourceVersion: found.version,
      snapshotVersion: found.version,
      size: node.size,
      encoding: node.encoding,
      mime: node.mime,
      note: '内容与版本一起恢复为快照记录（v' + found.version + '，不递增；后续编辑请用该 version 作 expectedVersion）。' +
        '快照记录的是创建时的来源路径；文件/文件夹改名、移动或工作区改名不会自动追踪。本次恢复到 ' + dstPath +
        '；若要恢复到当前文件，请显式传 targetPath。'
    };
  };

  /*
   * 全局恢复单个文件到指定现有工作区：
   * - 源快照可来自任意工作区（包括已被删除的工作区），不要求源 ws 存在；
   * - targetWs 必须显式指定且是当前存在的工作区；
   * - targetPath 省略时默认快照原路径（由调用方保证目标存在/可写）；
   * - 不恢复整工作区、不删除快照、不做恢复前自动快照。
   */
  Workspace.prototype.restoreSnapshotFileTo = async function restoreSnapshotFileTo(snapshotId, path, targetWs, targetPath) {
    await this._ready();
    if (typeof snapshotId !== 'string' || !snapshotId) throw makeError(E.EINVAL, '快照 id 必须是非空字符串', { id: snapshotId });
    if (typeof path !== 'string' || !path) throw makeError(E.EINVAL, '快照内文件路径必须是非空字符串', { path: path });
    if (typeof targetWs !== 'string' || !targetWs) {
      throw makeError(E.EINVAL, '恢复目标工作区必须显式指定（targetWs 必须是非空字符串）', { field: 'targetWs', targetWs: targetWs });
    }
    var srcPath = normalizePath(path);
    var dstPath = (targetPath === undefined || targetPath === null || targetPath === '') ? srcPath : normalizePath(targetPath);
    if (dstPath === ROOT) throw makeError(E.EISDIR, '恢复目标不能是工作区根: ' + dstPath, { ws: targetWs, path: dstPath });
    await this._requireWs(targetWs);
    var snap = await this.getSnapshotById(snapshotId);
    var found = findSnapshotFileRecord(snap, srcPath);
    var writeOpts = { encoding: found.encoding, restoreVersion: found.version };
    if (validMimeType(found.raw.mime)) writeOpts.mime = found.raw.mime.trim();
    var node = await this.write(targetWs, dstPath, found.content, writeOpts);
    return {
      id: snap.id,
      snapshotId: snap.id,
      ws: targetWs,
      sourceWs: snap.ws,
      path: srcPath,
      target: dstPath,
      sourcePath: srcPath,
      targetPath: dstPath,
      restored: true,
      snapshotDeleted: false,
      version: node.version,
      sourceVersion: found.version,
      snapshotVersion: found.version,
      size: node.size,
      encoding: node.encoding,
      mime: node.mime,
      note: '内容与版本一起恢复为快照记录（v' + found.version + '，不递增；后续编辑请用该 version 作 expectedVersion）。' +
        '从全局快照恢复单个文件到工作区 ' + targetWs + ' 的 ' + dstPath +
        '；快照未删除（来源工作区 ' + snap.ws + ' 仅作元数据）。'
    };
  };
  Workspace.prototype.restoreFile = Workspace.prototype.restoreSnapshotFile;

  /* ---------------------------- 导出 / 导入 ---------------------------- */

  Workspace.prototype.exportWorkspace = async function exportWorkspace(ws, opts) {
    await this._ready();
    opts = opts || {};
    await this._waitWrites(ws);
    var rec = await this._requireWs(ws);
    var entries = await this._collectEntries(ws);
    entries.sort(comparePaths);
    var out = {
      schema: 'devtool-workspace/1',
      workspace: { id: rec.id, name: rec.name, createdAt: rec.createdAt, updatedAt: rec.updatedAt },
      entries: entries
    };
    if (opts.includeSnapshots === true) {
      var all = await this.db.getAll('snapshots');
      var snaps = [];
      for (var i = 0; i < all.length; i++) {
        if (all[i] && all[i].ws === ws) snaps.push(all[i]);
      }
      snaps.sort(function (a, b) {
        var ac = a.createdAt || '';
        var bc = b.createdAt || '';
        if (ac !== bc) return ac < bc ? -1 : 1;
        return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
      });
      out.snapshots = snaps.map(function (s) { return withSnapshotCounts(s); });
    }
    return out;
  };

  function parseImportEntry(ws, raw, fallbackTs, maxBytes, where) {
    if (!raw || typeof raw !== 'object') throw makeError(E.EINVAL, where + ' 条目非法');
    var p;
    try { p = normalizePath(raw.path); } catch (_e) {
      throw makeError(E.EINVAL, where + ' 路径非法: ' + String(raw && raw.path));
    }
    var type = raw.type;
    if (type !== 'dir' && type !== 'file') throw makeError(E.EINVAL, where + ' type 非法: ' + p);
    if (type === 'dir') {
      return {
        ws: ws, path: p, name: baseName(p), parent: parentPath(p), type: 'dir',
        size: 0, mime: 'inode/directory', encoding: 'utf8',
        version: (typeof raw.version === 'number' && isFinite(raw.version) && raw.version >= 1) ? Math.floor(raw.version) : 1,
        createdAt: toIso(raw.createdAt, fallbackTs), updatedAt: toIso(raw.updatedAt, fallbackTs)
      };
    }
    if (p === ROOT) throw makeError(E.EINVAL, where + ' 根路径不能是文件');
    var content = raw.content == null ? '' : raw.content;
    if (typeof content !== 'string') throw makeError(E.EINVAL, where + ' 文件内容必须是字符串: ' + p);
    var encoding = raw.encoding === 'dataurl' ? 'dataurl' : 'utf8';
    if (encoding === 'dataurl' && !isDataUrl(content)) throw makeError(E.EINVAL, where + ' dataurl 格式非法: ' + p);
    var size = byteLength(content);
    if (size > maxBytes) throw makeError(E.ELIMIT, where + ' 文件超过大小上限: ' + p, { path: p, size: size, limit: maxBytes });
    var mime = validMimeType(raw.mime) ? raw.mime.trim() : inferMime(p, encoding, content);
    return {
      ws: ws, path: p, name: baseName(p), parent: parentPath(p), type: 'file',
      size: size, mime: mime, encoding: encoding,
      version: (typeof raw.version === 'number' && isFinite(raw.version) && raw.version >= 1) ? Math.floor(raw.version) : 1,
      content: content,
      createdAt: toIso(raw.createdAt, fallbackTs), updatedAt: toIso(raw.updatedAt, fallbackTs)
    };
  }

  Workspace.prototype.importWorkspace = async function importWorkspace(data, opts) {
    await this._ready();
    opts = opts || {};
    var obj = data;
    if (typeof data === 'string') {
      obj = DT.safeJson ? DT.safeJson(data, null) : null;
      if (!obj) {
        try { obj = JSON.parse(data); } catch (_e) { obj = null; }
      }
      if (!obj) throw makeError(E.EINVAL, '导入数据不是合法 JSON');
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw makeError(E.EINVAL, '导入数据必须是对象');
    if (obj.schema !== 'devtool-workspace/1') {
      throw makeError(E.EINVAL, '不支持的工作区导入格式（schema 需为 devtool-workspace/1）', { schema: obj.schema });
    }
    if (!Array.isArray(obj.entries)) throw makeError(E.EINVAL, '导入数据缺少 entries 数组');
    var newId = uid('ws');
    var ts = nowIso();
    var defaultName = (obj.workspace && typeof obj.workspace.name === 'string' && obj.workspace.name.trim()) ? obj.workspace.name : '导入的空间';
    var name = this._cleanName(opts.name != null ? opts.name : defaultName, '导入的空间');
    var maxBytes = this.maxFileBytes;
    var byPath = new Map();
    var order = [];
    for (var i = 0; i < obj.entries.length; i++) {
      var e = parseImportEntry(newId, obj.entries[i], ts, maxBytes, 'entries[' + i + ']');
      if (!byPath.has(e.path)) order.push(e.path);
      byPath.set(e.path, e);
    }
    // 根目录必须存在
    if (!byPath.has(ROOT)) byPath.set(ROOT, parseImportEntry(newId, { path: ROOT, type: 'dir' }, ts, maxBytes, 'root'));
    else if (byPath.get(ROOT).type !== 'dir') throw makeError(E.EINVAL, '根路径不能是文件');
    // 展开隐含父目录 + 校验文件/目录冲突
    var filePaths = [];
    byPath.forEach(function (e) { if (e.type === 'file') filePaths.push(e.path); });
    for (var fi = 0; fi < filePaths.length; fi++) {
      var fp = filePaths[fi];
      var fprefix = fp + '/';
      var conflict = null;
      byPath.forEach(function (e, ep) { if (ep.indexOf(fprefix) === 0) conflict = ep; });
      if (conflict) throw makeError(E.EINVAL, '路径冲突：文件 ' + fp + ' 下仍有 ' + conflict, { path: fp, conflict: conflict });
      var par = parentPath(fp);
      while (par && par !== ROOT) {
        if (byPath.has(par)) {
          if (byPath.get(par).type !== 'dir') throw makeError(E.EINVAL, '路径冲突：文件 ' + par + ' 下有 ' + fp, { path: par, conflict: fp });
        } else {
          byPath.set(par, parseImportEntry(newId, { path: par, type: 'dir' }, ts, maxBytes, 'implied'));
        }
        par = parentPath(par);
      }
    }
    var entries = order.filter(function (p) { return byPath.has(p); }).map(function (p) { return byPath.get(p); });
    byPath.forEach(function (_e, p) { if (order.indexOf(p) === -1) entries.push(byPath.get(p)); });
    entries.sort(function (a, b) { return comparePaths(a.path, b.path); });

    // 快照（可选）
    var snaps = [];
    if (Array.isArray(obj.snapshots)) {
      for (var si = 0; si < obj.snapshots.length; si++) {
        var s = obj.snapshots[si];
        if (!s || typeof s !== 'object') throw makeError(E.EINVAL, 'snapshots[' + si + '] 非法');
        if (!Array.isArray(s.files)) throw makeError(E.EINVAL, 'snapshots[' + si + '] 缺少 files 数组');
        var sfiles = [];
        for (var sf = 0; sf < s.files.length; sf++) {
          var parsed = parseImportEntry(newId, s.files[sf], ts, maxBytes, 'snapshots[' + si + '].files[' + sf + ']');
          sfiles.push(parsed);
        }
        var importedCounts = snapshotCounts({ files: sfiles });
        var snapRecord = {
          id: (typeof s.id === 'string' && s.id) ? s.id : uid('snap'),
          ws: newId,
          label: (typeof s.label === 'string' && s.label.trim()) ? s.label.trim().slice(0, 100) : '导入的快照',
          createdAt: toIso(s.createdAt, ts),
          files: sfiles,
          fileCount: importedCounts.fileCount,
          dirCount: importedCounts.dirCount,
          entryCount: importedCounts.entryCount,
          bytes: sfiles.reduce(function (n, f) { return n + ((f && typeof f.content === 'string') ? byteLength(f.content) : 0); }, 0)
        };
        var importedBy = snapshotOptString(s.createdBy, 64);
        if (importedBy) snapRecord.createdBy = importedBy;
        var importedBySession = snapshotOptString(s.createdBySessionId, 160);
        if (importedBySession) snapRecord.createdBySessionId = importedBySession;
        // 导入的快照不继承 auto 标记：历史 auto 快照仍可读，但导入副本按手动快照记录。
        snaps.push(snapRecord);
      }
    }

    var importedSnapshotBytes = 0;
    for (var qs = 0; qs < snaps.length; qs++) importedSnapshotBytes += (snaps[qs].bytes || 0);

    var self = this;
    return this._enqueue(newId, async function () {
      var existing = await self.db.get('workspaces', newId);
      if (existing) throw makeError(E.EEXIST, '工作区 id 冲突: ' + newId, { ws: newId });
      // 导入快照计入全局备份区配额（连同库中所有工作区的既有快照）。
      var existingSnaps = await self.db.getAll('snapshots');
      var quotaCount = existingSnaps.length + snaps.length;
      var quotaBytes = importedSnapshotBytes;
      for (var qe = 0; qe < existingSnaps.length; qe++) quotaBytes += snapshotBytes(existingSnaps[qe]);
      if (quotaCount > self.maxSnapshots) {
        throw makeError(E.ELIMIT, '导入快照数量超过全局备份区配额（最多 ' + self.maxSnapshots + ' 个）', {
          reason: 'snapshot_quota_count', count: quotaCount, limit: self.maxSnapshots
        });
      }
      if (quotaBytes > self.maxSnapshotTotalBytes) {
        throw makeError(E.ELIMIT, '导入快照总字节数超过全局备份区配额（最多 ' + self.maxSnapshotTotalBytes + ' 字节）', {
          reason: 'snapshot_quota_bytes', bytes: quotaBytes, limit: self.maxSnapshotTotalBytes
        });
      }
      var written = [];
      try {
        var rec = { id: newId, name: name, createdAt: ts, updatedAt: ts };
        await self.db.put('workspaces', newId, rec);
        written.push(['workspaces', newId]);
        for (var i2 = 0; i2 < entries.length; i2++) {
          await self.db.put('entries', entryKey(newId, entries[i2].path), entries[i2]);
          written.push(['entries', entryKey(newId, entries[i2].path)]);
        }
        for (var j = 0; j < snaps.length; j++) {
          var snap = snaps[j];
          var sid = snap.id;
          if (await self.db.get('snapshots', sid)) sid = uid('snap');
          var record = Object.assign({}, snap, { id: sid });
          await self.db.put('snapshots', sid, record);
          written.push(['snapshots', sid]);
        }
      } catch (err) {
        for (var w = written.length - 1; w >= 0; w--) {
          try { await self.db.del(written[w][0], written[w][1]); } catch (_e) { /* ignore */ }
        }
        throw err;
      }
      self._emit({ type: 'changed', ws: newId, path: ROOT, op: 'import' });
      return rec;
    });
  };

  /* ---------------------------- 占用统计 ---------------------------- */

  /*
   * 只读完整性诊断（不写库、不返回正文）。
   * diagnose(ws?) -> { ws, scanned, valid, corrupt, skipped, issueCounts, issues, truncated, root?, notes }
   * - 用于识别 raw IDB / 旧写入留下的缺字段、非字符串 content、非法 dataurl、超长路径、异常 size/version 等；
   * - 不自动改写或删除记录；修复/删除由用户经现有 workspace API 显式执行；
   * - IndexedDB getAll 不返回主键，因此“键值与记录 path 不一致”无法仅凭值定位原始键（会在 notes 说明）。
   */
  Workspace.prototype.diagnose = async function diagnose(ws) {
    await this._ready();
    var filter = null;
    if (ws !== undefined && ws !== null) {
      this._validateWsId(ws);
      filter = String(ws);
    }
    if (filter != null) await this._waitWrites(filter);
    else await this._waitAllWrites();
    var all = await this.db.getAll('entries');
    var out = {
      ws: filter,
      scanned: 0,
      valid: 0,
      corrupt: 0,
      skipped: 0,
      issueCounts: {},
      issues: [],
      truncated: false,
      notes: ['只读诊断；不返回 entries 正文。IndexedDB getAll 不返回主键，键值与记录 path 不一致时无法仅凭本诊断定位原始键。']
    };
    function countIssue(reason) {
      out.issueCounts[reason] = (out.issueCounts[reason] || 0) + 1;
    }
    function addIssue(path, reasons) {
      if (out.issues.length >= MAX_DIAG_ISSUES) { out.truncated = true; return; }
      out.issues.push({ path: path, issues: reasons.slice() });
    }
    var seen = Object.create(null);
    for (var i = 0; i < all.length; i++) {
      var raw = all[i];
      if (filter != null) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        if (raw.ws !== filter) continue;
      }
      out.scanned++;
      var res;
      try { res = sanitizeEntryRecord(filter != null ? filter : (raw && raw.ws), raw, this.maxFileBytes); } catch (_e) {
        res = { entry: null, issues: ['sanitize_error'], dropped: true };
      }
      if (!res || !res.entry) {
        out.skipped++;
        var skipIssues = (res && res.issues) || ['invalid_record'];
        for (var sk = 0; sk < skipIssues.length; sk++) countIssue(skipIssues[sk]);
        addIssue('(record#' + i + ')' + (raw && typeof raw.path === 'string' ? ' ' + shortIssuePath(raw.path) : ''), skipIssues);
        continue;
      }
      var entry = res.entry;
      var issues = res.issues || [];
      if (seen[entry.path]) {
        out.corrupt++;
        countIssue('duplicate_path');
        addIssue(entry.path, ['duplicate_path']);
      } else {
        seen[entry.path] = true;
        if (issues.length) {
          out.corrupt++;
          for (var ii = 0; ii < issues.length; ii++) countIssue(issues[ii]);
          addIssue(entry.path, issues);
        } else {
          out.valid++;
        }
      }
    }
    if (filter != null) {
      var rootRaw = await this.db.get('entries', entryKey(filter, ROOT));
      if (rootRaw == null) out.root = 'missing';
      else {
        var rootRes;
        try { rootRes = sanitizeEntryRecord(filter, rootRaw, this.maxFileBytes); } catch (_e2) { rootRes = null; }
        if (!rootRes || !rootRes.entry) out.root = 'invalid';
        else if ((rootRes.issues || []).indexOf('invalid_root_type') !== -1) out.root = 'wrong_type';
        else out.root = 'ok';
      }
    }
    if (out.issues.length >= MAX_DIAG_ISSUES) out.truncated = true;
    return out;
  };

  Workspace.prototype.usage = async function usage() {
    await this._ready();
    await this._waitAllWrites();
    var wss = await this.db.getAll('workspaces');
    var entries = await this.db.getAll('entries');
    var files = 0;
    var dirs = 0;
    var bytes = 0;
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (!e) continue;
      if (e.type === 'file') {
        files++;
        bytes += (typeof e.size === 'number' && isFinite(e.size) && e.size > 0) ? e.size : 0;
      } else if (e.type === 'dir') {
        dirs++;
      }
    }
    return { workspaces: wss.length, files: files, dirs: dirs, bytes: bytes };
  };

  /* ================================================================== *
   * 导出
   * ================================================================== */

  Workspace.ROOT = ROOT;
  Workspace.DEFAULT_WORKSPACE = WS_DEFAULT;
  Workspace.SELF_WORKSPACE = WS_SELF;
  Workspace.MAX_FILE_BYTES = MAX_FILE_BYTES;
  Workspace.MAX_SNAPSHOTS = MAX_SNAPSHOTS;
  Workspace.MAX_SNAPSHOT_TOTAL_BYTES = MAX_SNAPSHOT_TOTAL_BYTES;
  Workspace.MAX_SNAPSHOT_DELETE_BATCH = MAX_SNAPSHOT_DELETE_BATCH;
  Workspace.MAX_ENTRY_PATH_CHARS = MAX_ENTRY_PATH_CHARS;
  Workspace.MAX_ENTRY_NAME_CHARS = MAX_ENTRY_NAME_CHARS;
  Workspace.normalizePath = normalizePath;
  Workspace.parentPath = parentPath;
  Workspace.baseName = baseName;
  Workspace.joinPath = joinPath;
  Workspace.entryKey = entryKey;
  Workspace.inferMime = inferMime;
  Workspace.isDataUrl = isDataUrl;
  Workspace.looksBinary = looksBinary;

  DT.Workspace = Workspace;
  DT.normalizePath = normalizePath;
  DT.parentPath = parentPath;
  DT.baseName = baseName;
  DT.joinPath = joinPath;
  DT.entryKey = entryKey;
  DT.inferMime = inferMime;
  DT.isDataUrl = isDataUrl;
  DT.DEFAULT_WORKSPACE = WS_DEFAULT;
  DT.SELF_WORKSPACE = WS_SELF;
  DT.MAX_SNAPSHOTS = MAX_SNAPSHOTS;
  DT.MAX_SNAPSHOT_TOTAL_BYTES = MAX_SNAPSHOT_TOTAL_BYTES;
  DT.MAX_SNAPSHOT_DELETE_BATCH = MAX_SNAPSHOT_DELETE_BATCH;
  DT.MAX_FILE_BYTES = MAX_FILE_BYTES;
  DT.MAX_ENTRY_PATH_CHARS = MAX_ENTRY_PATH_CHARS;
  DT.MAX_ENTRY_NAME_CHARS = MAX_ENTRY_NAME_CHARS;
})(DT);
