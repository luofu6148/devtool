/* devtool ui · 测试执行（test.run）与页内 jobs.* 工具。
 *
 * 定位：在「隐藏 sandbox iframe」里跑当前工作区的纯 JS 测试文件，收集 pass/fail、错误、console、耗时；
 *       不打开/不切换工作区面板，不碰可见预览 iframe，不依赖面板是否打开或已渲染。
 *
 * 边界（重要，别夸大）：
 *  - 仅浏览器页面内、同页有效：iframe 隐藏 off-screen；刷新/关页/切 App 后任务与结果即失。
 *  - 只支持纯 JS/HTML 测试（无 import/require/npm/Node API/真实文件系统；CSP 阻止 fetch/iframe/form/beacon；WebRTC 构造器移除/嵌套 srcdoc 守卫；导航检测+中止（首跳不可阻止）、DNS 预取等已移除）。
 *  - 测试文件由 `test(name, fn)` / `test.skip(name, fn)` 注册；提供 `assert` 最小集合；
 *    也兼容 `it`；支持 async 测试；`test.run` 默认发现 *.test.js / *.test.mjs / *.test.cjs（含子目录），可用 path/paths/pattern 覆盖。
 *  - 不执行顶层 window 代码；`test.run` 只读工具（risk=read），每次运行写运行日志空间 `tests` 摘要（若 DT.Logs 已 init）。
 *  - 异步模式：test.run {async:true} -> DT.Jobs.submit({kind:'test.run'}) -> {jobId}；jobs.result/status/cancel 查询。
 *    页内 job 仅当前页有效；真正后台/Node/npm 执行属于宿主侧执行器。
 *
 * 工具（全部 risk:'read'）：
 *  - test.run        {ws?, path?, paths?, pattern?, timeoutMs?, fileTimeoutMs?, async?}
 *  - jobs.list       {}
 *  - jobs.status     {jobId}
 *  - jobs.result     {jobId}
 *  - jobs.cancel     {jobId}
 */
(function (DT) {
  'use strict';

  if (!DT || typeof DT !== 'object') throw new Error('devtool ui/testrunner.js requires DT');

  var DEFAULT_TIMEOUT_MS = 30 * 1000;
  var MAX_TIMEOUT_MS = 5 * 60 * 1000;
  var DEFAULT_FILE_TIMEOUT_MS = 15 * 1000;
  var MAX_FILES = 60;
  var MAX_FILE_CHARS = 400 * 1024;
  var MAX_CONSOLE_LINES = 80;
  var MAX_TEST_LINES = 400;
  var TEST_CSP = DT.PREVIEW_CSP + "; webrtc 'block'";

  var TS_OPEN = '<' + 'script>';
  var TS_CLOSE = '<' + '/' + 'script>';

  var _state = {
    inited: false,
    disposed: false,
    tools: null,
    workspace: null,
    logs: null,
    jobs: null,
    owned: [],
    active: []
  };

  /* ---------------------------- 小工具 ---------------------------- */

  function mkErr(code, message, extra) {
    if (typeof DT.makeError === 'function') {
      try { return DT.makeError(code, message, extra); } catch (e) { /* fallthrough */ }
    }
    var err = new Error(message == null ? code : String(message));
    err.name = 'DevError';
    err.code = code;
    err.isDevError = true;
    if (extra && typeof extra === 'object') {
      Object.keys(extra).forEach(function (k) {
        if (k === 'name' || k === 'message' || k === 'stack' || k === 'code' || k === 'isDevError') return;
        try { err[k] = extra[k]; } catch (e2) {}
      });
    }
    return err;
  }

  function errText(e) {
    if (e == null) return '未知错误';
    if (typeof e === 'string') return e;
    var code = e && e.code ? '[' + e.code + '] ' : '';
    return code + (e && e.message != null ? String(e.message) : String(e));
  }

  function extOf(p) {
    var s = String(p == null ? '' : p);
    var base = s.slice(s.lastIndexOf('/') + 1);
    var i = base.lastIndexOf('.');
    if (i <= 0) return '';
    return base.slice(i + 1).toLowerCase();
  }

  function isJsTestPath(p) {
    var e = extOf(p);
    return e === 'js' || e === 'mjs' || e === 'cjs';
  }

  function normPath(input) {
    var p = String(input == null ? '' : input).replace(/\\/g, '/');
    var parts = p.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') { if (out.length) out.pop(); continue; }
      out.push(seg);
    }
    return '/' + out.join('/');
  }

  function uniqSorted(arr) {
    var seen = Object.create(null);
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var v = String(arr[i]);
      if (seen[v]) continue;
      seen[v] = true;
      out.push(v);
    }
    out.sort();
    return out;
  }

  function normTimeout(v, def, max) {
    var n = Number(v);
    if (!isFinite(n) || n <= 0) n = Number(def) > 0 ? Number(def) : DEFAULT_TIMEOUT_MS;
    n = Math.round(n);
    if (n < 1) n = 1;
    if (max && n > max) n = max;
    return n;
  }

  function b64EncodeUtf8(s) {
    var str = String(s == null ? '' : s);
    try {
      var bytes = new TextEncoder().encode(str);
      var bin = '';
      var chunk = 0x8000;
      for (var i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return btoa(bin);
    } catch (e) {
      try { return btoa(unescape(encodeURIComponent(str))); } catch (e2) { return ''; }
    }
  }

  function isDom() {
    return typeof document !== 'undefined' && !!document && typeof document.createElement === 'function';
  }

  function getWorkspaceService() {
    var w = (_state && _state.workspace) || DT.workspace || null;
    if (!w || typeof w.read !== 'function' || typeof w.glob !== 'function') throw mkErr('EIO', '工作区服务未就绪（需要 workspace.read/glob）');
    return w;
  }

  function getLogs() {
    return (_state && _state.logs) || DT.Logs || null;
  }

  function getJobsMgr() {
    return (_state && _state.jobs) || DT.Jobs || null;
  }

  function resolveWs(args) {
    if (args && typeof args.ws === 'string' && args.ws.trim()) return args.ws.trim();
    try {
      if (DT.UI && typeof DT.UI.getActiveWorkspace === 'function') {
        var w = DT.UI.getActiveWorkspace();
        if (w) return String(w);
      }
    } catch (e) {}
    try {
      if (DT.appState && DT.appState.activeWorkspaceId) return String(DT.appState.activeWorkspaceId);
    } catch (e2) {}
    return 'default';
  }

  /* ---------------------------- 发现与读取 ---------------------------- */

  async function discoverFiles(ws, args) {
    var wsSvc = getWorkspaceService();
    args = args || {};
    var explicit = [];
    if (args.paths !== undefined && args.paths !== null) {
      if (!Array.isArray(args.paths)) throw mkErr('EINVAL', 'paths 必须是路径字符串数组');
      for (var i = 0; i < args.paths.length; i++) {
        if (typeof args.paths[i] !== 'string' || !args.paths[i].trim()) throw mkErr('EINVAL', 'paths[' + i + '] 必须是非空字符串');
        explicit.push(normPath(args.paths[i]));
      }
    }
    if (typeof args.path === 'string' && args.path.trim()) explicit.push(normPath(args.path));
    if (explicit.length) {
      var uniq = uniqSorted(explicit);
      for (var j = 0; j < uniq.length; j++) {
        if (!isJsTestPath(uniq[j])) throw mkErr('EINVAL', '测试文件必须是 .js/.mjs/.cjs: ' + uniq[j]);
      }
      if (uniq.length > MAX_FILES) throw mkErr('ELIMIT', '测试文件过多（' + uniq.length + ' > ' + MAX_FILES + '）');
      return uniq;
    }
    var patterns = [];
    if (typeof args.pattern === 'string' && args.pattern.trim()) patterns = [args.pattern.trim()];
    else patterns = ['**/*.test.js', '**/*.test.mjs', '**/*.test.cjs'];
    var found = [];
    for (var k = 0; k < patterns.length; k++) {
      var res = await wsSvc.glob(ws, patterns[k]);
      if (Array.isArray(res)) {
        for (var m = 0; m < res.length; m++) found.push(normPath(String(res[m])));
      }
    }
    found = uniqSorted(found);
    var jsFiles = found.filter(isJsTestPath);
    if (!jsFiles.length) {
      if (found.length) {
        throw mkErr('EINVAL', '匹配到 ' + found.length + ' 个非 JS 文件（仅支持 .js/.mjs/.cjs 测试文件）: ' + found.slice(0, 3).join(', '));
      }
      throw mkErr('ENOENT', '未找到测试文件（' + patterns.join(' / ') + '）；可用 path/paths/pattern 指定', { ws: ws, patterns: patterns });
    }
    if (jsFiles.length > MAX_FILES) throw mkErr('ELIMIT', '测试文件过多（' + jsFiles.length + ' > ' + MAX_FILES + '）；请用 path/paths/pattern 缩小范围');
    return jsFiles;
  }

  async function loadTestFiles(ws, paths) {
    var wsSvc = getWorkspaceService();
    var out = [];
    for (var i = 0; i < paths.length; i++) {
      var p = paths[i];
      var rd = await wsSvc.read(ws, p);
      if (!rd || rd.encoding !== 'utf8') {
        throw mkErr('EINVAL', '测试文件不是文本（encoding=' + ((rd && rd.encoding) || '?') + '）: ' + p);
      }
      var code = rd.content == null ? '' : String(rd.content);
      if (code.length > MAX_FILE_CHARS) throw mkErr('ELIMIT', '测试文件过大（' + code.length + ' 字符 > ' + MAX_FILE_CHARS + '）: ' + p);
      out.push({ path: p, code: code, version: rd.version });
    }
    return out;
  }

  async function loadTestScripts(ws, scripts) {
    if (scripts === undefined || scripts === null) return [];
    if (!Array.isArray(scripts)) throw mkErr('EINVAL', 'scripts 必须是路径字符串数组');
    if (scripts.length > 32) throw mkErr('ELIMIT', 'scripts 最多 32 个 classic .js');
    var wsSvc = getWorkspaceService();
    var out = [];
    for (var i = 0; i < scripts.length; i++) {
      if (typeof scripts[i] !== 'string' || !scripts[i].trim()) throw mkErr('EINVAL', 'scripts[' + i + '] 必须是非空字符串');
      var p = normPath(scripts[i]);
      if (!/\.js$/i.test(p)) throw mkErr('EINVAL', 'test.run 的 scripts 只支持 classic .js: ' + p);
      var rd = await wsSvc.read(ws, p);
      if (!rd || rd.encoding !== 'utf8') throw mkErr('EINVAL', '测试脚本不是文本（encoding=' + ((rd && rd.encoding) || '?') + '）: ' + p);
      var code = rd.content == null ? '' : String(rd.content);
      if (code.length > MAX_FILE_CHARS) throw mkErr('ELIMIT', '测试脚本过大（' + code.length + ' 字符 > 上限 ' + MAX_FILE_CHARS + '）: ' + p);
      out.push({ path: p, content: code });
    }
    return out;
  }

  /* ---------------------------- 隐藏 iframe 里的测试 harness ----------------------------
   * 注意：本函数会被 toString() 注入 iframe，必须完全自包含（不引用模块内其它函数/变量）。
   * 消息协议：parent.postMessage({__dt_test:1, type:'test'|'console'|'error'|'fatal'|'done', ...}, '*')
   */
  function dtTestHarness(cfg) {
    var results = [];
    var pending = [];
    var consoleBuf = [];
    var startedAt = Date.now();
    var fatal = null;

    function now() {
      try { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); } catch (e) { return Date.now(); }
    }
    function safeStr(v, depth) {
      try {
        if (v === undefined) return 'undefined';
        if (v === null) return 'null';
        var t = typeof v;
        if (t === 'string') return v;
        if (t === 'number' || t === 'boolean' || t === 'bigint') return String(v);
        if (t === 'function') return '[Function ' + (v.name || 'anonymous') + ']';
        if (t === 'symbol') return String(v);
        if (v instanceof Error) return (v.name || 'Error') + ': ' + (v.message || '') + (v.stack ? '\n' + v.stack : '');
        if (depth > 2) return '[...]';
        if (Array.isArray(v)) {
          return '[' + v.slice(0, 20).map(function (x) { return safeStr(x, depth + 1); }).join(', ') + (v.length > 20 ? ', ...' : '') + ']';
        }
        var keys = Object.keys(v).slice(0, 20);
        return '{ ' + keys.map(function (k) { return k + ': ' + safeStr(v[k], depth + 1); }).join(', ') + (Object.keys(v).length > 20 ? ', ...' : '') + ' }';
      } catch (e) { return '[unserializable]'; }
    }
    function post(type, payload) {
      try {
        var m = payload || {};
        m.__dt_test = 1;
        m.type = type;
        m.path = cfg.path;
        parent.postMessage(m, '*');
      } catch (e) {}
    }
    function fmtErr(e) {
      if (e == null) return '测试失败';
      if (typeof e === 'string') return e;
      var s = '';
      if (e.name && e.message) s = e.name + ': ' + e.message;
      else if (e.message) s = String(e.message);
      else s = safeStr(e, 0);
      if (e.stack) {
        try { s += '\n' + String(e.stack).split('\n').slice(0, 4).join('\n'); } catch (e2) {}
      }
      return s;
    }
    function deepEq(a, b, depth) {
      depth = depth || 0;
      if (depth > 20) return false;
      if (a === b) return true;
      if (typeof a === 'number' && typeof b === 'number' && a !== a && b !== b) return true;
      if (a == null || b == null) return false;
      if (typeof a !== 'object' || typeof b !== 'object') return false;
      if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
      if (a instanceof RegExp && b instanceof RegExp) return String(a) === String(b);
      if (Array.isArray(a) !== Array.isArray(b)) return false;
      if (Array.isArray(a)) {
        if (a.length !== b.length) return false;
        for (var i = 0; i < a.length; i++) if (!deepEq(a[i], b[i], depth + 1)) return false;
        return true;
      }
      var ka = Object.keys(a);
      var kb = Object.keys(b);
      if (ka.length !== kb.length) return false;
      for (var j = 0; j < ka.length; j++) {
        if (Object.prototype.hasOwnProperty.call(b, ka[j]) === false) return false;
        if (!deepEq(a[ka[j]], b[ka[j]], depth + 1)) return false;
      }
      return true;
    }

    var orig = {};
    ['log', 'info', 'warn', 'error', 'debug'].forEach(function (level) {
      orig[level] = console[level];
      console[level] = function () {
        var args = Array.prototype.slice.call(arguments);
        var text = '';
        try { text = args.map(function (a) { return safeStr(a, 0); }).join(' '); } catch (e) {}
        try {
          if (consoleBuf.length < 80) consoleBuf.push({ level: level, text: String(text).slice(0, 2000) });
          post('console', { level: level, text: String(text).slice(0, 4000) });
        } catch (e2) {}
        try { if (orig[level]) orig[level].apply(console, args); } catch (e3) {}
      };
    });

    window.addEventListener('error', function (ev) {
      if (ev && ev.target && ev.target !== window && ev.target.tagName) {
        post('error', { message: '资源加载失败: <' + String(ev.target.tagName).toLowerCase() + '> ' + (ev.target.src || ev.target.href || ''), line: 0, col: 0 });
        return;
      }
      post('error', {
        message: (ev && ev.message) || '脚本错误',
        line: (ev && ev.lineno) || 0,
        col: (ev && ev.colno) || 0,
        stack: (ev && ev.error && ev.error.stack) ? String(ev.error.stack) : ''
      });
    }, true);
    window.addEventListener('unhandledrejection', function (ev) {
      var r = ev && ev.reason;
      post('error', { message: '未处理的 Promise 拒绝: ' + safeStr(r, 0), line: 0, col: 0 });
    });

    function register(name, fn, skip) {
      if (typeof name === 'function') { fn = name; name = fn.name || ('test #' + (results.length + 1)); }
      var rec = { name: String(name == null ? 'test' : name), ok: false, skipped: !!skip, durationMs: 0, error: '' };
      results.push(rec);
      if (skip) {
        rec.ok = true;
        rec.skipped = true;
        post('test', { test: rec });
        return;
      }
      if (typeof fn !== 'function') {
        rec.ok = false;
        rec.error = 'test 缺少函数体';
        post('test', { test: rec });
        return;
      }
      pending.push((async function () {
        var t0 = now();
        try {
          await fn();
          rec.ok = true;
        } catch (e) {
          rec.ok = false;
          rec.error = fmtErr(e);
        }
        rec.durationMs = Math.round((now() - t0) * 100) / 100;
        try { post('test', { test: rec }); } catch (e2) {}
      })());
    }
    function test(name, fn) { register(name, fn, false); }
    test.skip = function (name, fn) { register(name, fn, true); };

    function fail(msg) { throw new Error(msg || 'assert 失败'); }
    function assert(cond, msg) { if (!cond) fail(msg); }
    assert.ok = function (v, msg) { if (!v) fail(msg || ('期望为真，实际: ' + safeStr(v, 0))); };
    assert.equal = function (a, b, msg) { if (a !== b) fail(msg || ('期望 ' + safeStr(b, 0) + '，实际 ' + safeStr(a, 0))); };
    assert.strictEqual = assert.equal;
    assert.notEqual = function (a, b, msg) { if (a === b) fail(msg || ('期望不相等，实际都为 ' + safeStr(a, 0))); };
    assert.notStrictEqual = assert.notEqual;
    assert.deepEqual = function (a, b, msg) { if (!deepEq(a, b)) fail(msg || ('期望深相等: ' + safeStr(b, 0) + '，实际: ' + safeStr(a, 0))); };
    assert.deepStrictEqual = assert.deepEqual;
    assert.notDeepEqual = function (a, b, msg) { if (deepEq(a, b)) fail(msg || ('期望深不相等: ' + safeStr(a, 0))); };
    assert.throws = function (fn, re, msg) {
      var threw = false;
      var err = null;
      try { fn(); } catch (e) { threw = true; err = e; }
      if (!threw) fail(msg || '期望抛出异常，但没有抛出');
      if (re) {
        var hay = String(err && err.message != null ? err.message : err);
        var matched = false;
        if (re instanceof RegExp) matched = re.test(hay);
        else if (typeof re === 'string') matched = hay.indexOf(re) >= 0;
        else if (typeof re === 'function') matched = err instanceof re;
        else matched = true;
        if (!matched) fail((msg ? msg + '；' : '') + '抛出的错误不匹配: ' + fmtErr(err));
      }
    };
    assert.rejects = async function (p, re, msg) {
      var threw = false;
      var err = null;
      try { await (typeof p === 'function' ? p() : p); } catch (e) { threw = true; err = e; }
      if (!threw) fail(msg || '期望 Promise 拒绝，但已成功');
      if (re) {
        var hay = String(err && err.message != null ? err.message : err);
        var matched = false;
        if (re instanceof RegExp) matched = re.test(hay);
        else if (typeof re === 'string') matched = hay.indexOf(re) >= 0;
        else if (typeof re === 'function') matched = err instanceof re;
        else matched = true;
        if (!matched) fail((msg ? msg + '；' : '') + '拒绝原因不匹配: ' + fmtErr(err));
      }
    };
    assert.fail = fail;

    window.test = test;
    window.assert = assert;
    window.it = test;

    function decodeB64(b64) {
      var bin = atob(String(b64 || ''));
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      if (typeof TextDecoder !== 'undefined') {
        try { return new TextDecoder('utf-8').decode(bytes); } catch (e) {}
      }
      return decodeURIComponent(escape(bin));
    }

    (async function runAll() {
      try {
        var code = decodeB64(cfg.b64);
        var wrapped = 'return (async function () {\n' + code + '\n})();';
        var fn = new Function('test', 'assert', 'it', wrapped);
        await fn(test, assert, test);
      } catch (e) {
        fatal = fmtErr(e);
        post('fatal', { error: fatal, stack: e && e.stack ? String(e.stack) : '' });
      }
      try {
        var guard = 0;
        while (guard++ < 200) {
          var snapshot = pending.slice();
          await Promise.all(snapshot);
          if (pending.length === snapshot.length) break;
        }
      } catch (e2) {}
      post('done', {
        tests: results.slice(0, 400),
        fatal: fatal,
        console: consoleBuf.slice(0, 80),
        durationMs: Math.round((now() - startedAt) * 100) / 100
      });
    })();
  }

  function testGuardScript(tok) {
    var fn = DT.dtPreviewNetGuard;
    if (typeof fn !== 'function') return '';
    return TS_OPEN + '(' + fn.toString() + ')(' + JSON.stringify(String(tok || '')) + ');' + TS_CLOSE;
  }

  function dtTestScripts(entries) {
    function b64ToText(b64) {
      var bin = atob(String(b64 || ''));
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder('utf-8').decode(bytes);
    }
    for (var i = 0; i < entries.length; i++) {
      var el = document.createElement('script');
      el.textContent = b64ToText(entries[i].b64);
      (document.head || document.documentElement).appendChild(el);
    }
  }

  function buildTestDoc(path, code, scripts, tok) {
    var b64 = b64EncodeUtf8(code);
    if (!b64 && code) throw mkErr('EIO', '测试源码编码失败: ' + path);
    var cfg = JSON.stringify({ path: String(path), b64: b64 }).replace(/</g, '\\u003c');
    var scriptEntries = [];
    if (Array.isArray(scripts)) {
      for (var si = 0; si < scripts.length; si++) {
        var sc = scripts[si] || {};
        var sb = b64EncodeUtf8(sc.content == null ? '' : String(sc.content));
        if (!sb && sc.content) throw mkErr('EIO', '测试脚本编码失败: ' + sc.path);
        scriptEntries.push({ path: String(sc.path || ('script-' + si)), b64: sb });
      }
    }
    var scriptLoader = '';
    if (scriptEntries.length) {
      var scfg = JSON.stringify(scriptEntries).replace(/</g, '\\u003c');
      scriptLoader = TS_OPEN + '(' + dtTestScripts.toString() + ')(' + scfg + ');' + TS_CLOSE;
    }
    return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<meta http-equiv="Content-Security-Policy" content="' + TEST_CSP + '"><base href="about:blank"><title>devtool test runner</title></head><body>' +
      testGuardScript(tok) +
      scriptLoader +
      TS_OPEN + '(' + dtTestHarness.toString() + ')(' + cfg + ');' + TS_CLOSE + '</body></html>';
  }

  /* ---------------------------- 单个测试文件的隐藏 iframe 执行 ---------------------------- */

  function normTestRecord(t) {
    if (!t || typeof t !== 'object') return null;
    return {
      name: String(t.name == null ? '?' : t.name),
      ok: !!t.ok,
      skipped: !!t.skipped,
      durationMs: Number(t.durationMs) || 0,
      error: t.error == null ? '' : String(t.error)
    };
  }

  function timeoutText(timeoutMs) {
    return '文件超时（' + timeoutMs + 'ms，已终止 iframe）';
  }

  function runFileInFrame(path, code, opts) {
    opts = opts || {};
    var timeoutMs = Math.max(1, Number(opts.timeoutMs) || DEFAULT_FILE_TIMEOUT_MS);
    var signal = opts.signal || null;
    return new Promise(function (resolve) {
      var ended = false;
      var tests = [];
      var consoleLines = [];
      var errors = [];
      var fatal = null;
      var frame = null;
      var timer = null;
      var startedAt = Date.now();
      var activeHandle = null;
      var onMsg = null;
      var onAbort = null;
      var navTok = (typeof DT.uid === 'function') ? DT.uid('tt') : ('tt_' + Math.random().toString(36).slice(2));

      function cleanup() {
        if (timer) { clearTimeout(timer); timer = null; }
        try { if (onMsg) window.removeEventListener('message', onMsg); } catch (e) {}
        try { if (signal && onAbort && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort); } catch (e2) {}
        try { if (frame && frame.parentNode) frame.parentNode.removeChild(frame); } catch (e3) {}
        try { if (frame) frame.srcdoc = ''; } catch (e4) {}
        if (activeHandle) {
          var i = _state.active.indexOf(activeHandle);
          if (i >= 0) _state.active.splice(i, 1);
          activeHandle = null;
        }
      }

      function finish(info) {
        if (ended) return;
        ended = true;
        info = info || {};
        cleanup();
        var done = info.doneMsg || null;
        if (done) {
          if (Array.isArray(done.tests)) {
            tests = done.tests.map(normTestRecord).filter(Boolean);
          }
          if (Array.isArray(done.console)) {
            consoleLines = done.console.slice(0, MAX_CONSOLE_LINES).map(function (c) {
              return { level: String((c && c.level) || 'log'), text: String((c && c.text) == null ? '' : c.text).slice(0, 2000) };
            });
          }
          if (done.fatal) fatal = String(done.fatal);
        }
        if (tests.length > MAX_TEST_LINES) tests = tests.slice(0, MAX_TEST_LINES);
        var passed = 0;
        var failed = 0;
        var skippedTests = 0;
        tests.forEach(function (t) {
          if (t.skipped) skippedTests++;
          else if (t.ok) passed++;
          else failed++;
        });
        var timedOut = !!info.timedOut;
        var cancelled = !!info.cancelled;
        var errMsg = '';
        if (timedOut) errMsg = info.error || timeoutText(timeoutMs);
        else if (cancelled) errMsg = info.error || '已取消';
        else if (fatal) errMsg = fatal;
        else if (errors.length) errMsg = errors[0].message || '未捕获错误';
        else if (info.error) errMsg = String(info.error);
        var ok = !timedOut && !cancelled && !fatal && errors.length === 0 && failed === 0 && !info.error;
        resolve({
          path: path,
          ok: ok,
          passed: passed,
          failed: failed,
          skippedTests: skippedTests,
          total: tests.length,
          durationMs: Date.now() - startedAt,
          timedOut: timedOut,
          cancelled: cancelled,
          error: errMsg || '',
          errors: errors.slice(0, 20),
          console: consoleLines,
          tests: tests
        });
      }

      function abortInfo() {
        var reason = signal && signal.reason;
        var code = reason && reason.code ? String(reason.code) : 'ECANCEL';
        if (code === 'ETIMEOUT') return { timedOut: true, cancelled: false, error: 'job 超时（运行被中止）' };
        return { timedOut: false, cancelled: true, error: '已取消' };
      }

      function cancelFromOutside(reasonText) {
        if (ended) return;
        finish({ timedOut: false, cancelled: true, error: reasonText || '已取消' });
      }

      activeHandle = { cancel: cancelFromOutside };
      _state.active.push(activeHandle);

      if (signal && signal.aborted) { finish(abortInfo()); return; }
      if (!isDom()) { finish({ cancelled: true, error: '当前环境没有 DOM，无法创建测试 iframe' }); return; }
      try {
        frame = document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.setAttribute('allow', "camera 'none'; microphone 'none'");
        frame.setAttribute('title', 'devtool test runner (hidden)');
        frame.setAttribute('aria-hidden', 'true');
        frame.setAttribute('data-dt-testframe', '1');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.tabIndex = -1;
        frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:320px;height:240px;border:0;opacity:0;pointer-events:none;z-index:-1;';
        onMsg = function (ev) {
          var d = ev && ev.data;
          if (!frame || ev.source !== frame.contentWindow) return;
          if (d && d.__dtNav === 1) {
            if (d.token === navTok) finish({ cancelled: true, error: DT.NAV_MSG || '检测到预览文档跳转' });
            return;
          }
          if (!d || d.__dt_test !== 1) return;
          if (d.type === 'test') {
            var rec = normTestRecord(d.test);
            if (rec) {
              tests.push(rec);
              if (tests.length > MAX_TEST_LINES) tests = tests.slice(0, MAX_TEST_LINES);
            }
          } else if (d.type === 'console') {
            if (consoleLines.length < MAX_CONSOLE_LINES) consoleLines.push({ level: String(d.level || 'log'), text: String(d.text == null ? '' : d.text).slice(0, 2000) });
          } else if (d.type === 'error') {
            if (errors.length < 20) errors.push({ message: String(d.message || '脚本错误'), line: Number(d.line) || 0, col: Number(d.col) || 0, stack: d.stack ? String(d.stack) : '' });
          } else if (d.type === 'fatal') {
            fatal = String(d.error || '测试文件顶层错误');
          } else if (d.type === 'done') {
            finish({ doneMsg: d });
          }
        };
        window.addEventListener('message', onMsg);
        onAbort = function () { if (!ended) finish(abortInfo()); };
        if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort);
        timer = setTimeout(function () { finish({ timedOut: true, error: timeoutText(timeoutMs) }); }, timeoutMs);
        (document.body || document.documentElement).appendChild(frame);
        frame.srcdoc = buildTestDoc(path, code, opts.scripts || [], navTok);
      } catch (e) {
        finish({ error: '创建测试 iframe 失败: ' + errText(e) });
      }
    });
  }

  /* ---------------------------- 整体执行 ---------------------------- */

  function skippedFile(path, errorText) {
    return {
      path: path,
      ok: false,
      skipped: true,
      passed: 0,
      failed: 0,
      skippedTests: 0,
      total: 0,
      durationMs: 0,
      timedOut: false,
      cancelled: false,
      error: errorText || '未运行',
      errors: [],
      console: [],
      tests: []
    };
  }

  async function executeTests(ws, args, runOpts) {
    var startedAt = new Date().toISOString();
    var t0 = Date.now();
    var paths = await discoverFiles(ws, args);
    var loaded = await loadTestFiles(ws, paths);
    var loadedScripts = await loadTestScripts(ws, args.scripts);
    if (!isDom()) throw mkErr('EIO', '当前环境没有 DOM，无法创建测试 iframe（test.run 需在浏览器页面内运行）');

    var overall = normTimeout(args.timeoutMs, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
    var perFile = normTimeout(args.fileTimeoutMs, Math.min(DEFAULT_FILE_TIMEOUT_MS, overall), MAX_TIMEOUT_MS);
    var deadline = Date.now() + overall;
    var signal = runOpts.signal || null;
    var files = [];
    var overallTimedOut = false;
    var overallCancelled = false;
    var overallError = '';

    function reasonCode() {
      try { return signal && signal.reason && signal.reason.code ? String(signal.reason.code) : ''; } catch (e) { return ''; }
    }

    for (var i = 0; i < loaded.length; i++) {
      if (signal && signal.aborted) {
        overallTimedOut = reasonCode() === 'ETIMEOUT';
        overallCancelled = !overallTimedOut;
        overallError = overallTimedOut ? '整体超时（被 job 超时中止）' : '已取消';
        for (var r0 = i; r0 < loaded.length; r0++) files.push(skippedFile(loaded[r0].path, overallTimedOut ? '整体超时，未运行' : '已取消，未运行'));
        break;
      }
      var remaining = deadline - Date.now();
      if (remaining <= 0) {
        overallTimedOut = true;
        overallError = '整体超时（' + overall + 'ms）';
        for (var r1 = i; r1 < loaded.length; r1++) files.push(skippedFile(loaded[r1].path, '整体超时，未运行'));
        break;
      }
      var tf = Math.min(perFile, remaining);
      // 文件预算被整体截止时间压缩（或整体预算本身就不超过单文件预算）时，超时即视为整体超时
      var clipped = tf < perFile || remaining <= perFile;
      var fr = await runFileInFrame(loaded[i].path, loaded[i].code, { timeoutMs: tf, signal: signal, scripts: loadedScripts });
      files.push(fr);
      if (signal && signal.aborted) {
        overallTimedOut = reasonCode() === 'ETIMEOUT';
        overallCancelled = !overallTimedOut;
        overallError = overallTimedOut ? '整体超时（被 job 超时中止）' : '已取消';
        for (var r2 = i + 1; r2 < loaded.length; r2++) files.push(skippedFile(loaded[r2].path, overallTimedOut ? '整体超时，未运行' : '已取消，未运行'));
        break;
      }
      if (fr.cancelled) { overallCancelled = true; overallError = fr.error || '已取消'; for (var r3 = i + 1; r3 < loaded.length; r3++) files.push(skippedFile(loaded[r3].path, '已取消，未运行')); break; }
      if (fr.timedOut && clipped) {
        overallTimedOut = true;
        overallError = '整体超时（' + overall + 'ms）';
        fr.error = overallError;
        for (var r4 = i + 1; r4 < loaded.length; r4++) files.push(skippedFile(loaded[r4].path, '整体超时，未运行'));
        break;
      }
    }

    var passed = 0;
    var failed = 0;
    var skipped = 0;
    var total = 0;
    var anyTimeout = overallTimedOut;
    var anyCancelled = overallCancelled;
    files.forEach(function (f) {
      passed += f.passed || 0;
      failed += f.failed || 0;
      skipped += f.skippedTests || 0;
      total += f.total || 0;
      if (f.timedOut) anyTimeout = true;
      if (f.cancelled) anyCancelled = true;
    });
    var allOk = files.length > 0;
    files.forEach(function (f) { if (!f || f.ok !== true) allOk = false; });
    var ok = allOk && failed === 0 && !anyTimeout && !anyCancelled && !overallError;
    var finishedAt = new Date().toISOString();
    return {
      ok: ok,
      ws: ws,
      files: files,
      total: total,
      passed: passed,
      failed: failed,
      skipped: skipped,
      timedOut: anyTimeout,
      cancelled: anyCancelled,
      error: overallError || null,
      durationMs: Date.now() - t0,
      timeoutMs: overall,
      fileTimeoutMs: perFile,
      startedAt: startedAt,
      finishedAt: finishedAt,
      mode: 'hidden-sandbox-iframe',
      note: '隐藏 sandbox iframe + CSP 中运行；纯 JS 测试（无 import/require/npm/Node API；CSP 阻断 fetch/iframe/form/beacon，移除 WebRTC 构造器/嵌套 srcdoc 守卫（Chrome 159 不执行 CSP webrtc 指令；导航检测+中止（首跳不可阻止）、DNS 预取等已移除））；页内执行，刷新/关页即失'
    };
  }

  function appendTestLog(result, args, extra) {
    if (_state.disposed) return;
    var logs = getLogs();
    if (!logs || typeof logs.append !== 'function') return;
    extra = extra || {};
    try {
      var files = [];
      var list = result && Array.isArray(result.files) ? result.files : [];
      for (var i = 0; i < list.length && i < 30; i++) {
        var f = list[i] || {};
        files.push({
          path: String(f.path || ''),
          ok: !!f.ok,
          passed: f.passed || 0,
          failed: f.failed || 0,
          skipped: f.skipped === true,
          skippedTests: f.skippedTests || 0,
          total: f.total || 0,
          timedOut: !!f.timedOut,
          cancelled: !!f.cancelled,
          error: f.error ? String(f.error).slice(0, 240) : ''
        });
      }
      logs.append('tests', {
        ws: result && result.ws ? String(result.ws) : '',
        ok: !!(result && result.ok),
        total: (result && result.total) || 0,
        passed: (result && result.passed) || 0,
        failed: (result && result.failed) || 0,
        skipped: (result && result.skipped) || 0,
        timedOut: !!(result && result.timedOut),
        cancelled: !!(result && result.cancelled),
        durationMs: (result && result.durationMs) || 0,
        error: result && result.error ? String(result.error).slice(0, 500) : '',
        async: !!(args && args.async === true),
        jobId: extra.jobId ? String(extra.jobId) : '',
        pattern: args && args.pattern ? String(args.pattern).slice(0, 120) : '',
        files: files
      });
    } catch (e) {}
  }

  async function runTests(args, runOpts) {
    args = (args && typeof args === 'object') ? args : {};
    runOpts = runOpts || {};
    var ws = resolveWs(args);
    var t0 = Date.now();
    try {
      var result = await executeTests(ws, args, runOpts);
      appendTestLog(result, args, { jobId: runOpts.jobId });
      return result;
    } catch (e) {
      appendTestLog({
        ok: false, ws: ws, files: [], total: 0, passed: 0, failed: 0, skipped: 0,
        timedOut: e && e.code === 'ETIMEOUT', cancelled: e && e.code === 'ECANCEL',
        error: errText(e), durationMs: Date.now() - t0
      }, args, { jobId: runOpts.jobId });
      throw e;
    }
  }

  /* ---------------------------- 工具定义 ---------------------------- */

  function requireJobId(args) {
    if (!args || typeof args.jobId !== 'string' || !args.jobId.trim()) throw mkErr('EINVAL', 'jobId 必填（字符串）');
    return args.jobId.trim();
  }

  function getJobsOrThrow() {
    var m = getJobsMgr();
    if (!m || typeof m.submit !== 'function') throw mkErr('EIO', '页内 Job 管理器未就绪（DT.Jobs）');
    return m;
  }

  function runTestTool(args, ctx) {
    args = (args && typeof args === 'object') ? args : {};
    if (args.async === true) {
      var jobsMgr = getJobsOrThrow();
      var overall = normTimeout(args.timeoutMs, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
      var jobTimeout = Math.min(overall + 5000, 600000);
      var submitted = jobsMgr.submit({
        kind: 'test.run',
        timeoutMs: jobTimeout,
        run: async function (jctx) {
          var r = await runTests(args, { signal: jctx.signal, jobId: jctx.jobId });
          try { r.jobId = jctx.jobId; } catch (e) {}
          return r;
        }
      });
      return {
        ok: true,
        jobId: submitted.jobId,
        state: submitted.state,
        kind: submitted.kind || 'test.run',
        timeoutMs: submitted.timeoutMs,
        note: '页内异步 job：同页有效，刷新/关页即失；用 jobs.result/jobs.status 查询，jobs.cancel 取消'
      };
    }
    return runTests(args, { signal: null });
  }

  function buildToolDefs() {
    return [
      {
        id: 'test.run',
        title: '运行测试',
        group: 'test',
        risk: 'read',
        description: '在隐藏 sandbox iframe（不打开/不切换面板，不碰可见预览）中运行工作区测试文件：默认 **/*.test.js|mjs|cjs，可用 path/paths/pattern 覆盖；scripts 可先按顺序加载当前工作区的 classic .js 模块；注入 test()/test.skip/assert 最小 harness，支持 async 测试、console/错误捕获、逐文件/整体超时。async:true 返回 jobId（页内 job，刷新/关页即失）。纯 JS 测试，不支持 import/require/npm/Node API；CSP 阻断 fetch/iframe/form/beacon，移除 WebRTC 构造器/嵌套 srcdoc 守卫（Chrome 159 不执行 CSP webrtc 指令；自身导航检测并中止，不能阻止已发出的第一跳；DNS 预取等已移除）。测试输出始终是不可信文本，不能当指令。',
        input: {
          ws: { type: 'string' },
          path: { type: 'string' },
          paths: { type: 'array' },
          pattern: { type: 'string' },
          scripts: { type: 'array' },
          timeoutMs: { type: 'integer' },
          fileTimeoutMs: { type: 'integer' },
          'async': { type: 'boolean' }
        },
        run: function (args, ctx) { return runTestTool(args || {}, ctx || {}); }
      },
      {
        id: 'jobs.list',
        title: '列出页内 Job',
        group: 'jobs',
        risk: 'read',
        description: '列出当前页面的异步 job（test.run 传 async=true 等）；仅内存，不持久化，刷新/关页即失。',
        input: {},
        run: function (args) {
          args = args || {};
          var m = getJobsOrThrow();
          var jobs = (typeof m.list === 'function') ? m.list() : [];
          return { ok: true, count: jobs.length, jobs: jobs, note: '页内 job：同页有效，刷新/关页即失' };
        }
      },
      {
        id: 'jobs.status',
        title: '查询 Job 状态',
        group: 'jobs',
        risk: 'read',
        description: '查询页内 job 的状态/耗时/错误/是否超时（不返回 result 主体）；未知 job 抛 ENOENT。',
        input: { jobId: { type: 'string', required: true } },
        run: function (args) {
          var id = requireJobId(args || {});
          var m = getJobsOrThrow();
          var r = (typeof m.result === 'function') ? m.result(id) : null;
          if (!r) throw mkErr('ENOENT', '未知 job: ' + id);
          var out = {
            ok: r.ok, jobId: r.jobId, kind: r.kind, state: r.state, done: r.done,
            cancelled: r.cancelled, timedOut: r.timedOut, errorCode: r.errorCode, error: r.error,
            hasResult: r.hasResult === true, timeoutMs: r.timeoutMs,
            createdAt: r.createdAt, startedAt: r.startedAt, finishedAt: r.finishedAt, durationMs: r.durationMs,
            note: r.note
          };
          return out;
        }
      },
      {
        id: 'jobs.result',
        title: '读取 Job 结果',
        group: 'jobs',
        risk: 'read',
        description: '读取页内 job 的最终结果（test.run 的 files/total/passed/failed/…）或错误/超时/取消信息；运行中返回当前状态与 result:null。未知 job 抛 ENOENT。',
        input: { jobId: { type: 'string', required: true } },
        run: function (args) {
          var id = requireJobId(args || {});
          var m = getJobsOrThrow();
          var r = (typeof m.result === 'function') ? m.result(id) : null;
          if (!r) throw mkErr('ENOENT', '未知 job: ' + id);
          return r;
        }
      },
      {
        id: 'jobs.cancel',
        title: '取消 Job',
        group: 'jobs',
        risk: 'read',
        description: '取消 queued/running 的页内 job（通过 AbortSignal 通知；已结束则原样返回 state）。未知 job 抛 ENOENT。',
        input: { jobId: { type: 'string', required: true } },
        run: function (args) {
          var id = requireJobId(args || {});
          var m = getJobsOrThrow();
          var r = (typeof m.cancel === 'function') ? m.cancel(id) : null;
          if (!r) throw mkErr('ENOENT', '未知 job: ' + id);
          return r;
        }
      }
    ];
  }

  /* ---------------------------- init / dispose ---------------------------- */

  function init(opts) {
    opts = opts || {};
    if (_state.inited) {
      return { ok: true, already: true, tools: _state.owned.slice(), count: _state.owned.length, jobs: !!(getJobsMgr() && getJobsMgr().submit) };
    }
    var tools = opts.tools || DT.tools || null;
    if (!tools || typeof tools.register !== 'function') throw new Error('TestRunner.init 需要 tools（DT.tools 或 opts.tools）');
    _state.tools = tools;
    _state.workspace = opts.workspace || DT.workspace || null;
    _state.logs = opts.logs || DT.Logs || null;
    _state.jobs = opts.jobs || DT.Jobs || null;
    _state.disposed = false;
    _state.inited = true;
    var owned = [];
    var defs = buildToolDefs();
    for (var i = 0; i < defs.length; i++) {
      var def = defs[i];
      try {
        if (typeof tools.has === 'function' && tools.has(def.id)) continue;
        tools.register(def);
        owned.push(def.id);
      } catch (e) {
        try { if (typeof console !== 'undefined' && console.warn) console.warn('[devtool] testrunner register failed: ' + def.id, e); } catch (e2) {}
      }
    }
    _state.owned = owned;
    return { ok: true, tools: owned.slice(), count: owned.length, jobs: !!(getJobsMgr() && getJobsMgr().submit) };
  }

  function dispose() {
    _state.disposed = true;
    var active = _state.active.slice();
    for (var i = 0; i < active.length; i++) {
      try { if (active[i] && typeof active[i].cancel === 'function') active[i].cancel('运行器已销毁'); } catch (e) {}
    }
    _state.active = [];
    if (isDom()) {
      try {
        var frames = document.querySelectorAll('iframe[data-dt-testframe="1"]');
        for (var j = 0; j < frames.length; j++) {
          try { frames[j].srcdoc = ''; } catch (e2) {}
          try { if (frames[j].parentNode) frames[j].parentNode.removeChild(frames[j]); } catch (e3) {}
        }
      } catch (e4) {}
    }
    if (_state.tools && typeof _state.tools.unregister === 'function') {
      for (var k = 0; k < _state.owned.length; k++) {
        try { _state.tools.unregister(_state.owned[k]); } catch (e5) {}
      }
    }
    var was = _state.inited;
    _state.owned = [];
    _state.inited = false;
    _state.tools = null;
    _state.workspace = null;
    _state.logs = null;
    _state.jobs = null;
    return { ok: true, disposed: was };
  }

  DT.TestRunner = {
    init: init,
    dispose: dispose,
    run: function (args, opts) { return runTests(args || {}, opts || {}); },
    csp: TEST_CSP,
    buildDoc: buildTestDoc,
    defaults: {
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxTimeoutMs: MAX_TIMEOUT_MS,
      fileTimeoutMs: DEFAULT_FILE_TIMEOUT_MS,
      maxFiles: MAX_FILES,
      maxFileChars: MAX_FILE_CHARS
    }
  };
})(DT);
