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
    "frame-src 'none'; object-src 'none'; base-uri about:; form-action 'none'; worker-src 'none'; " +
    "navigate-to 'none'";

  /* 沙箱文档统一加固：去掉非 stylesheet/icon 的 link、meta refresh、base、ping/formaction；
   * 不改 <script> 里的字符串。 */
  function hardenHtml(html) {
    var s = String(html == null ? '' : html);
    var keep = [];
    s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, function (m) {
      keep.push(m);
      return '<!--DT_HD_' + (keep.length - 1) + '-->';
    });
    s = s.replace(/<link\b[^>]*>/gi, function (tag) {
      var m = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
      var rel = m ? (m[1] || m[2] || m[3] || '') : '';
      return /\bstylesheet\b|icon/i.test(rel) ? tag : '';
    });
    s = s.replace(/<meta\b[^>]*>/gi, function (tag) {
      return /\bhttp-equiv\s*=\s*["']?refresh/i.test(tag) ? '' : tag;
    });
    s = s.replace(/\s(?:ping|formaction)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    s = s.replace(/<base\b[^>]*>/gi, '');
    return s.replace(/<!--DT_HD_(\d+)-->/g, function (m, i) {
      return keep[Number(i)] || '';
    });
  }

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

  /* 共用网络/导航守卫；会被 toString 注入 iframe，必须自包含。 */
  function dtPreviewNetGuard(tok) {
    try { if (window.__dtNetGuard === 1) return; } catch (e0) {}
    try { Object.defineProperty(window, '__dtNetGuard', { value: 1, writable: false, configurable: false, enumerable: false }); } catch (e1) {}
    var token = (typeof tok === 'string') ? tok : '';
    var names = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel'];
    for (var i = 0; i < names.length; i++) {
      (function (n) {
        try { Object.defineProperty(window, n, { value: undefined, writable: false, configurable: false, enumerable: false }); return; } catch (e2) {}
        try { delete window[n]; } catch (e3) {}
        try { window[n] = undefined; } catch (e4) {}
      })(names[i]);
    }
    try {
      var navMsg = function () {
        try { parent.postMessage({ __dtNav: 1, token: token }, '*'); } catch (e5) {}
      };
      window.addEventListener('beforeunload', navMsg);
      window.addEventListener('pagehide', navMsg);
      window.addEventListener('message', function (ev) {
        var d = ev && ev.data;
        if (d && d.__dtNav === 1 && d.token === token) {
          try { parent.postMessage(d, '*'); } catch (e6) {}
        }
      });
    } catch (eNav) {}
    var guarded = null;
    try { if (typeof WeakSet === 'function') guarded = new WeakSet(); } catch (eW) {}
    function isGuarded(f) { try { return !!(guarded && guarded.has(f)); } catch (e) { return false; } }
    function markGuarded(f) { try { if (guarded) guarded.add(f); } catch (e) {} }
    function wrapSrcdoc(v) {
      var s = String(v == null ? '' : v);
      if (!s) return s;
      var tag = '<' + 'script>(' + dtPreviewNetGuard.toString() + ')(' + JSON.stringify(token) + ');<' + '/script>';
      var dm = /^\s*<!doctype\b[^>]*>/i.exec(s);
      return dm ? s.slice(0, dm[0].length) + tag + s.slice(dm[0].length) : tag + s;
    }
    function isFrame(n) {
      try { return !!(n && n.tagName && String(n.tagName).toLowerCase() === 'iframe'); } catch (e) { return false; }
    }
    var origSetAttr = (window.Element && Element.prototype && typeof Element.prototype.setAttribute === 'function') ? Element.prototype.setAttribute : null;
    var origSrcdocSet = null;
    try {
      var IP = window.HTMLIFrameElement && HTMLIFrameElement.prototype;
      var d = IP ? Object.getOwnPropertyDescriptor(IP, 'srcdoc') : null;
      if (d && d.set && d.get) {
        origSrcdocSet = d.set;
        Object.defineProperty(IP, 'srcdoc', {
          configurable: true,
          enumerable: d.enumerable,
          get: function () { return d.get.call(this); },
          set: function (v) { origSrcdocSet.call(this, wrapSrcdoc(v)); markGuarded(this); }
        });
      }
      if (origSetAttr) {
        Element.prototype.setAttribute = function (name, value) {
          if (String(name).toLowerCase() === 'srcdoc') { value = wrapSrcdoc(value); markGuarded(this); }
          return origSetAttr.call(this, name, value);
        };
      }
      if (window.Element && Element.prototype) {
        var iDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
        if (iDesc && iDesc.set) {
          Object.defineProperty(Element.prototype, 'innerHTML', {
            configurable: true,
            enumerable: iDesc.enumerable,
            get: iDesc.get,
            set: function (v) { var r = iDesc.set.call(this, v); fixTree(this); return r; }
          });
        }
      }
    } catch (ePatch) {}
    function fixFrame(f) {
      if (isGuarded(f)) return;
      try {
        var cur = f.getAttribute('srcdoc');
        if (cur != null) {
          var g = wrapSrcdoc(cur);
          if (g !== cur) { if (origSetAttr) origSetAttr.call(f, 'srcdoc', g); else f.setAttribute('srcdoc', g); }
          markGuarded(f);
        }
      } catch (eFix) {}
    }
    function fixTree(root) {
      try {
        if (!root) return;
        if (isFrame(root)) fixFrame(root);
        if (root.querySelectorAll) {
          var list = root.querySelectorAll('iframe[srcdoc]');
          for (var j = 0; j < list.length; j++) fixFrame(list[j]);
        }
      } catch (eTree) {}
    }
    try {
      var MO = window.MutationObserver;
      if (MO && document.documentElement) {
        var mo = new MO(function (muts) {
          for (var m = 0; m < muts.length; m++) {
            var added = muts[m].addedNodes || [];
            for (var k = 0; k < added.length; k++) fixTree(added[k]);
          }
        });
        mo.observe(document.documentElement, { childList: true, subtree: true });
      }
    } catch (eMO) {}
  }

  /* ------------------------------------------------------------------ *
   * 导出
   * ------------------------------------------------------------------ */

  DT.ERR = ERR;
  DT.PREVIEW_CSP = PREVIEW_CSP;
  DT.PREVIEW_BASE = '<base href="about:blank">';
  DT.NAV_MSG = '检测到预览文档跳转，已中止以防止数据外带';
  DT.hardenHtml = hardenHtml;
  DT.dtPreviewNetGuard = dtPreviewNetGuard;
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
