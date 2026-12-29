(function (DT) {
  'use strict';

  if (!DT || typeof DT !== 'object') throw new Error('devtool util.js requires DT');

  /* ------------------------------------------------------------------ *
   * 错误码与错误工厂
   * 约定：所有核心/工具/工作区错误都是带 code 的 DevError。
   * 额外错误码 ENOTEMPTY 是 EISDIR 之外的更精确补充（README 允许
   * 非空目录删除用 EISDIR/ENOTEMPTY；本实现用 ENOTEMPTY）。
   * ------------------------------------------------------------------ */

  var ERR = Object.freeze({
    ENOENT: 'ENOENT',
    EEXIST: 'EEXIST',
    ENOTDIR: 'ENOTDIR',
    EISDIR: 'EISDIR',
    ENOTEMPTY: 'ENOTEMPTY',
    EINVAL: 'EINVAL',
    EROOT: 'EROOT',
    STALE_VERSION: 'STALE_VERSION',
    EAPPROVAL: 'EAPPROVAL',
    EABORT: 'EABORT',
    EINTERACTION: 'EINTERACTION',
    EIO: 'EIO',
    ELIMIT: 'ELIMIT'
  });

  var KNOWN_CODES = Object.create(null);
  Object.keys(ERR).forEach(function (k) { KNOWN_CODES[ERR[k]] = true; });

  var PREVIEW_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; " +
    "img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; " +
    "frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'";

  function makeError(code, message, extra) {
    var c = code == null ? ERR.EIO : String(code);
    var msg = message == null ? c : String(message);
    var err = new Error(msg);
    err.name = 'DevError';
    err.code = c;
    err.isDevError = true;
    if (extra && typeof extra === 'object') {
      try {
        Object.keys(extra).forEach(function (k) {
          if (k === 'name' || k === 'message' || k === 'stack' || k === 'code' || k === 'isDevError') return;
          err[k] = extra[k];
        });
      } catch (_e) { /* ignore */ }
      err.extra = extra;
    }
    return err;
  }

  function isDevError(err) {
    return !!(err && typeof err === 'object' &&
      typeof err.code === 'string' &&
      (err.isDevError === true || err.name === 'DevError' || KNOWN_CODES[err.code] === true));
  }

  /* ------------------------------------------------------------------ *
   * 基础工具
   * ------------------------------------------------------------------ */

  var _uidSeq = 0;

  function uid(prefix) {
    var p = prefix == null ? 'id' : String(prefix);
    _uidSeq = (_uidSeq + 1) % 0x100000;
    var t = Date.now().toString(36);
    var r = Math.random().toString(36).slice(2, 10);
    var s = _uidSeq.toString(36);
    return p ? p + '_' + t + s + r : t + s + r;
  }

  function clamp(n, min, max) {
    n = Number(n);
    if (!isFinite(n)) n = min;
    if (max == null) return Math.max(min, n);
    if (min == null) return Math.min(max, n);
    return Math.min(Math.max(n, min), max);
  }

  function formatBytes(bytes) {
    var n = Number(bytes);
    if (!isFinite(n) || n < 0) return '0 B';
    if (n < 1024) return Math.round(n) + ' B';
    var units = ['KB', 'MB', 'GB', 'TB'];
    var v = n;
    var i = -1;
    do {
      v = v / 1024;
      i++;
    } while (v >= 1024 && i < units.length - 1);
    var digits = v >= 100 ? 0 : (v >= 10 ? 1 : 2);
    return v.toFixed(digits) + ' ' + units[i];
  }

  function safeJson(text, fallback) {
    var fb = arguments.length >= 2 ? fallback : null;
    if (typeof text !== 'string') return fb;
    try {
      var v = JSON.parse(text);
      return v === undefined ? fb : v;
    } catch (_e) {
      return fb;
    }
  }

  function safeJsonStringify(value, fallback) {
    var fb = arguments.length >= 2 ? fallback : '';
    try {
      var s = JSON.stringify(value);
      return s === undefined ? fb : s;
    } catch (_e) {
      return fb;
    }
  }

  function byteLength(str) {
    var s = str == null ? '' : String(str);
    if (typeof TextEncoder !== 'undefined') {
      try { return new TextEncoder().encode(s).length; } catch (_e) { /* fall through */ }
    }
    if (typeof Buffer !== 'undefined' && Buffer && typeof Buffer.byteLength === 'function') {
      try { return Buffer.byteLength(s, 'utf8'); } catch (_e2) { /* fall through */ }
    }
    try { return unescape(encodeURIComponent(s)).length; } catch (_e3) { return s.length; }
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function toIso(v, fallback) {
    if (typeof v === 'number' && isFinite(v)) {
      try { return new Date(v).toISOString(); } catch (_e) { /* ignore */ }
    }
    if (typeof v === 'string' && v) {
      var t = Date.parse(v);
      if (!isNaN(t)) return new Date(t).toISOString();
    }
    return fallback || nowIso();
  }

  function cloneJson(value, fallback) {
    try {
      if (typeof structuredClone === 'function') return structuredClone(value);
    } catch (_e) { /* fall through */ }
    var s = safeJsonStringify(value, null);
    if (s == null) return fallback === undefined ? null : fallback;
    var p = safeJson(s, fallback === undefined ? null : fallback);
    return p;
  }

  function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  /* ------------------------------------------------------------------ *
   * 导出
   * ------------------------------------------------------------------ */

  DT.ERR = ERR;
  DT.PREVIEW_CSP = PREVIEW_CSP;
  DT.ERROR_CODES = ERR;
  DT.makeError = makeError;
  DT.isDevError = isDevError;
  DT.uid = uid;
  DT.clamp = clamp;
  DT.formatBytes = formatBytes;
  DT.safeJson = safeJson;
  DT.safeJsonStringify = safeJsonStringify;
  DT.byteLength = byteLength;
  DT.nowIso = nowIso;
  DT.toIso = toIso;
  DT.cloneJson = cloneJson;
  DT.isPlainObject = isPlainObject;

  DT.util = {
    ERR: ERR,
    ERROR_CODES: ERR,
    makeError: makeError,
    isDevError: isDevError,
    uid: uid,
    clamp: clamp,
    formatBytes: formatBytes,
    safeJson: safeJson,
    safeJsonStringify: safeJsonStringify,
    byteLength: byteLength,
    nowIso: nowIso,
    toIso: toIso,
    cloneJson: cloneJson,
    isPlainObject: isPlainObject
  };
})(DT);
