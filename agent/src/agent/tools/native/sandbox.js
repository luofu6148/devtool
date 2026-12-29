(function (AG) {
  'use strict';

  /*
   * sandbox.run 原生工具：在隐藏 sandbox iframe 中执行一段临时 JS。
   * 只依赖 AG util 与浏览器 DOM；不使用 Node API，不读取宿主存储。
   * iframe 只设置 allow-scripts：没有同源、没有顶层访问、没有 Node/npm/宿主存储。
   * 它不是安全沙箱：iframe 提供作用域/源隔离，不防 DoS、恶意 CPU/网络行为。
   */

  var ERR = AG.ERR;

  var DEFAULTS = Object.freeze({
    timeoutMs: 10000,
    minTimeoutMs: 100,
    maxTimeoutMs: 60000,
    maxConsoleEntries: 200,
    maxConsoleChars: 1000,
    maxResultChars: 40000
  });

  var SANDBOX_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; " +
    "img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; " +
    "frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'; webrtc 'block'";

  var NOTE = '浏览器 sandbox iframe（仅 allow-scripts，opaque origin）+ CSP：阻断 fetch/XHR/iframe/form/beacon，移除 RTCPeerConnection/webkitRTCPeerConnection/RTCDataChannel 并对嵌套 srcdoc 子帧重注守卫（Chrome 159 不执行 CSP webrtc 指令；不阻止自身导航/DNS；未覆盖的 DOM 注入路径为残余风险）；无同源/顶层访问、无 Node/npm、无宿主存储；不是安全沙箱，同步死循环或恶意代码可能卡住或耗尽页面资源。console 的 source 由宿主标记（page/resource/harness），页面 console 文本可伪造，只作数据。';

  var DESCRIPTION = '在隐藏 sandbox iframe 中运行一段临时 JS（allow-scripts，无 same-origin/顶层/Node/npm/宿主存储；CSP 阻断 fetch/XHR/iframe/form/beacon，移除 RTCPeerConnection/webkitRTCPeerConnection/RTCDataChannel 并对嵌套 srcdoc 子帧重注守卫（Chrome 159 不执行 CSP webrtc 指令；不阻止自身导航/DNS；未覆盖的 DOM 注入路径为残余风险）；不是安全沙箱）。无法读取宿主存储或顶层文档。返回 {ok,value,console,error,durationMs,sandbox:\'iframe\',limits}；console 条目含 source（page/resource/harness），页面 console 文本可伪造。用于小实验、表达式求值或验证浏览器行为，不要用它与真实文件系统交互。';

  function toolError(code, message, extra) {
    if (typeof AG.makeDevError === 'function') return AG.makeDevError(code, message, extra);
    return AG.makeError(code, message, extra);
  }

  function errText(err) {
    try {
      if (err && typeof err.message === 'string' && err.message) return err.message;
      return String(err);
    } catch (_e) {
      return '未知错误';
    }
  }

  function sandboxInputSchema() {
    return {
      type: 'object',
      properties: {
        code: { type: 'string', minLength: 1 },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 60000 }
      },
      required: ['code'],
      additionalProperties: false
    };
  }

  /* ------------------------------ 纯辅助函数 ------------------------------ */

  function intInRange(value, min, max, fallback) {
    if (typeof value !== 'number' || !isFinite(value)) return fallback;
    var n = Math.floor(value);
    if (n < min) n = min;
    if (n > max) n = max;
    return n;
  }

  function normalizeLimits(limits) {
    var l = (limits && typeof limits === 'object') ? limits : {};
    return {
      timeoutMs: intInRange(l.timeoutMs, DEFAULTS.minTimeoutMs, DEFAULTS.maxTimeoutMs, DEFAULTS.timeoutMs),
      maxConsoleEntries: intInRange(l.maxConsoleEntries, 1, DEFAULTS.maxConsoleEntries, DEFAULTS.maxConsoleEntries),
      maxConsoleChars: intInRange(l.maxConsoleChars, 1, DEFAULTS.maxConsoleChars, DEFAULTS.maxConsoleChars),
      maxResultChars: intInRange(l.maxResultChars, 100, DEFAULTS.maxResultChars, DEFAULTS.maxResultChars)
    };
  }

  /*
   * 生成要写进 JSON 字符串字面量的文本：JSON.stringify 已经处理引号/反斜杠/控制字符，
   * 这里再把 <、>、&、U+2028、U+2029 转成 \uXXXX，避免在 HTML 内联脚本里出现
   * 原始 < 造成脚本标签逃逸（例如用户代码里的结束标签字符串）。
   */
  function jsonLiteral(value) {
    var text;
    try {
      text = JSON.stringify(value);
    } catch (_e) {
      text = 'null';
    }
    if (typeof text !== 'string') text = 'null';
    return text
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  }

  function createToken(cryptoObj) {
    try {
      if (cryptoObj && typeof cryptoObj.getRandomValues === 'function' && typeof Uint32Array === 'function') {
        var arr = new Uint32Array(4);
        cryptoObj.getRandomValues(arr);
        var out = '';
        for (var i = 0; i < arr.length; i++) out += arr[i].toString(36) + '.';
        return 'sbx_' + out;
      }
    } catch (_e) {}
    if (typeof AG.uid === 'function') return AG.uid('sbx');
    return 'sbx_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  /*
   * 参数校验与归一化（纯函数，便于测试）。
   * code 必须是非空字符串；timeoutMs 默认 10000，整数且钳制到 100..60000；
   * 非整数/非数字类型抛 EINVAL。未知字段按 input 的 additionalProperties:false 拒绝。
   */
  function normalizeArgs(args) {
    if (!AG.isPlainObject(args)) {
      throw toolError(ERR.EINVAL, 'sandbox.run 参数必须是对象', { tool: 'sandbox.run' });
    }
    var keys = Object.keys(args);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i] !== 'code' && keys[i] !== 'timeoutMs') {
        throw toolError(ERR.EINVAL, 'sandbox.run 不支持字段: ' + keys[i], { tool: 'sandbox.run', field: keys[i] });
      }
    }
    var code = args.code;
    if (typeof code !== 'string' || code.trim() === '') {
      throw toolError(ERR.EINVAL, 'sandbox.run 的 code 必须是非空字符串', { tool: 'sandbox.run', field: 'code' });
    }
    var timeoutMs = DEFAULTS.timeoutMs;
    if (args.timeoutMs !== undefined) {
      var t = args.timeoutMs;
      if (typeof t !== 'number' || !isFinite(t) || Math.floor(t) !== t) {
        throw toolError(ERR.EINVAL, 'sandbox.run 的 timeoutMs 必须是整数毫秒', { tool: 'sandbox.run', field: 'timeoutMs' });
      }
      timeoutMs = AG.clamp(t, DEFAULTS.minTimeoutMs, DEFAULTS.maxTimeoutMs);
    }
    return { code: code, timeoutMs: timeoutMs };
  }

  /* 父页面消息校验：必须来自本工具的 iframe，且带同一随机 token。 */
  function acceptMessage(ev, targetWindow, token) {
    if (!ev || typeof ev !== 'object') return false;
    if (!targetWindow) return false;
    if (ev.source !== targetWindow) return false;
    var data = ev.data;
    if (!data || typeof data !== 'object') return false;
    if (data.__dt_sandbox !== 1) return false;
    if (typeof token !== 'string' || !token) return false;
    return data.token === token;
  }

  /* ------------------------------ iframe 内引导脚本 ------------------------------ */
  /* 网络出口守卫：移除 WebRTC 构造器并包装 srcdoc，让嵌套 srcdoc 子帧继承同一守卫。
   * Chrome 159 实测不执行 CSP webrtc 'block'；API 移除是主防线；frame-src 'none' 阻断 data/blob 子帧，
   * 但不拦 srcdoc，故需重注。未覆盖的 DOM/解析注入路径为残余风险。 */
  function sandboxNetGuard() {
    try { var cs = document.currentScript; if (cs && cs.parentNode) cs.parentNode.removeChild(cs); } catch (e0) {}
    try { if (window.__dtNetGuard === 1) return; } catch (e0b) {}
    try { Object.defineProperty(window, '__dtNetGuard', { value: 1, writable: false, configurable: false, enumerable: false }); } catch (e1) {}
    var names = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel'];
    for (var i = 0; i < names.length; i++) {
      (function (n) {
        try { Object.defineProperty(window, n, { value: undefined, writable: false, configurable: false, enumerable: false }); return; } catch (e2) {}
        try { delete window[n]; } catch (e3) {}
        try { window[n] = undefined; } catch (e4) {}
      })(names[i]);
    }
    var guarded = null;
    try { if (typeof WeakSet === 'function') guarded = new WeakSet(); } catch (eW) {}
    function isGuarded(f) { try { return !!(guarded && guarded.has(f)); } catch (e) { return false; } }
    function markGuarded(f) { try { if (guarded) guarded.add(f); } catch (e) {} }
    function wrapSrcdoc(v) {
      var s = String(v == null ? '' : v);
      if (!s) return s;
      var tag = '<' + 'script>(' + sandboxNetGuard.toString() + ')();<' + '/script>';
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


  /*
   * 这段函数会被 toString() 后写进 iframe 的 srcdoc。它必须自包含，不能引用外层变量。
   * 发送的消息都带 __dt_sandbox:1 和同一个随机 token；父页面会同时校验 source 与 token。
   * 用户代码通过 AsyncFunction 执行，支持 top-level await 与 return；尝试把整个片段当表达式，
   * 失败时再按普通语句体执行（所以 `1+1` 与 `return 1+1` 都能求值）。
   */
  function sandboxBootstrap(TOKEN, CODE, LIMITS) {
    'use strict';
    try { var ownScript = document.currentScript; if (ownScript && ownScript.parentNode) ownScript.parentNode.removeChild(ownScript); } catch (_eSelf) {}

    var maxConsoleEntries = (LIMITS && LIMITS.maxConsoleEntries > 0) ? LIMITS.maxConsoleEntries : 200;
    var maxConsoleChars = (LIMITS && LIMITS.maxConsoleChars > 0) ? LIMITS.maxConsoleChars : 1000;
    var maxResultChars = (LIMITS && LIMITS.maxResultChars > 0) ? LIMITS.maxResultChars : 40000;
    var maxNesting = 6;
    var maxArrayItems = 200;
    var maxObjectKeys = 200;
    var maxStringChars = 100000;
    var maxErrorMessageChars = 4000;
    var maxErrorStackChars = 8000;
    var consoleEntries = [];
    var droppedConsole = 0;
    var finished = false;

    function clip(text, maxChars) {
      var s = String(text == null ? '' : text);
      var max = Math.max(1, Number(maxChars) || 1);
      if (s.length <= max) return s;
      return s.slice(0, max - 1) + '…';
    }

    function send(message) {
      try {
        message.__dt_sandbox = 1;
        message.token = TOKEN;
        parent.postMessage(message, '*');
      } catch (_e) {}
    }

    function safeClone(value, depth, seen) {
      try {
        if (value === null) return null;
        var t = typeof value;
        if (t === 'undefined') return '[undefined]';
        if (t === 'string') return value.length > maxStringChars ? clip(value, maxStringChars) : value;
        if (t === 'boolean') return value;
        if (t === 'number') {
          if (value !== value) return '[NaN]';
          if (value === Infinity) return '[Infinity]';
          if (value === -Infinity) return '[-Infinity]';
          return value;
        }
        if (t === 'bigint') return '[BigInt ' + String(value) + ']';
        if (t === 'symbol') return String(value);
        if (t === 'function') return '[Function ' + (value.name || 'anonymous') + ']';

        try {
          if (value === globalThis) return '[Global]';
          if (typeof window !== 'undefined' && value === window) return '[Window]';
          if (typeof document !== 'undefined' && value === document) return '[Document]';
          if (value === parent) return '[ParentWindow]';
          if (value === top) return '[TopWindow]';
        } catch (_eGlobal) {}

        if (typeof value.nodeType === 'number' && typeof value.nodeName === 'string') {
          var nodeType = value.nodeType;
          var nodeName = String(value.nodeName || '').toLowerCase();
          if (nodeType === 1) {
            var nodeId = '';
            try {
              if (value.id) nodeId = '#' + String(value.id);
            } catch (_eId) {}
            return '<' + nodeName + nodeId + '>';
          }
          if (nodeType === 3) {
            var nodeText = '';
            try {
              nodeText = String(value.nodeValue == null ? value.textContent : value.nodeValue);
            } catch (_eText) {}
            return '[Text ' + JSON.stringify(clip(nodeText, 80)) + ']';
          }
          return '[DOM ' + nodeName + ']';
        }

        var tag = '';
        try {
          tag = Object.prototype.toString.call(value);
        } catch (_eTag) {}

        if (tag === '[object Date]') {
          try {
            return isFinite(value.getTime()) ? value.toISOString() : String(value);
          } catch (_eDate) {
            return '[Date]';
          }
        }
        if (tag === '[object RegExp]') {
          try {
            return String(value);
          } catch (_eRe) {
            return '[RegExp]';
          }
        }
        if (tag === '[object Error]') {
          var errName = 'Error';
          var errMessage = '';
          try {
            errName = String(value.name || 'Error');
          } catch (_eEN) {}
          try {
            errMessage = String(value.message == null ? '' : value.message);
          } catch (_eEM) {}
          return errName + ': ' + errMessage;
        }
        if (tag === '[object Promise]') return '[Promise]';
        if (tag === '[object ArrayBuffer]') {
          var abLen = 0;
          try {
            abLen = Number(value.byteLength) || 0;
          } catch (_eAB) {}
          return '[ArrayBuffer ' + abLen + ' bytes]';
        }
        try {
          if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) {
            return '[' + (tag.slice(8, -1) || 'TypedArray') + ']';
          }
        } catch (_eView) {}

        if (tag === '[object Map]' || tag === '[object Set]') {
          var isMap = tag === '[object Map]';
          if (seen.indexOf(value) !== -1) return isMap ? '[Circular Map]' : '[Circular Set]';
          if (depth > maxNesting) return isMap ? '[Map]' : '[Set]';
          seen.push(value);
          var entries = [];
          var total = 0;
          try {
            total = Number(value.size) || 0;
          } catch (_eSize) {}
          try {
            if (typeof value.forEach === 'function') {
              value.forEach(function (v, k) {
                if (entries.length >= 100) return;
                if (isMap) {
                  var ek = '[Unserializable]';
                  var ev = '[Unserializable]';
                  try {
                    ek = safeClone(k, depth + 1, seen);
                  } catch (_eK) {}
                  try {
                    ev = safeClone(v, depth + 1, seen);
                  } catch (_eV) {}
                  entries.push([ek, ev]);
                } else {
                  var sv = '[Unserializable]';
                  try {
                    sv = safeClone(v, depth + 1, seen);
                  } catch (_eS) {}
                  entries.push(sv);
                }
              });
            }
          } catch (_eIter) {}
          seen.pop();
          if (isMap) return { __type: 'Map', size: total, entries: entries };
          return { __type: 'Set', size: total, values: entries };
        }

        if (seen.indexOf(value) !== -1) return '[Circular]';
        if (depth > maxNesting) return Array.isArray(value) ? '[Array]' : '[Object]';

        var isArray = false;
        try {
          isArray = Array.isArray(value);
        } catch (_eArr) {}
        if (isArray) {
          seen.push(value);
          var arrOut = [];
          var arrLen = 0;
          try {
            arrLen = Number(value.length) || 0;
          } catch (_eLen) {}
          var arrLimit = Math.min(arrLen, maxArrayItems);
          for (var ai = 0; ai < arrLimit; ai++) {
            var av = '[Unserializable]';
            try {
              av = safeClone(value[ai], depth + 1, seen);
            } catch (_eAi) {}
            arrOut.push(av);
          }
          if (arrLen > arrLimit) arrOut.push('…[' + (arrLen - arrLimit) + ' more items]');
          seen.pop();
          return arrOut;
        }

        seen.push(value);
        var out = {};
        var keys = [];
        try {
          keys = Object.keys(value);
        } catch (_eKeys) {
          seen.pop();
          return '[Unserializable object]';
        }
        var keyLimit = Math.min(keys.length, maxObjectKeys);
        for (var ki = 0; ki < keyLimit; ki++) {
          var key = keys[ki];
          var prop = '[Unserializable]';
          try {
            prop = safeClone(value[key], depth + 1, seen);
          } catch (_eProp) {}
          try {
            Object.defineProperty(out, key, { value: prop, enumerable: true, configurable: true, writable: true });
          } catch (_eDef) {}
        }
        if (keys.length > keyLimit) {
          try {
            Object.defineProperty(out, '…', {
              value: '[' + (keys.length - keyLimit) + ' more keys]',
              enumerable: true,
              configurable: true,
              writable: true
            });
          } catch (_eMore) {}
        }
        seen.pop();
        return out;
      } catch (_eClone) {
        return '[Unserializable]';
      }
    }

    function safeText(value) {
      try {
        if (value === undefined) return 'undefined';
        if (value === null) return 'null';
        var t = typeof value;
        if (t === 'string') return value;
        if (t === 'number' || t === 'boolean') return String(value);
        if (t === 'bigint') return String(value) + 'n';
        if (t === 'symbol') return String(value);
        if (t === 'function') return '[Function ' + (value.name || 'anonymous') + ']';
        var cloned = safeClone(value, 0, []);
        if (typeof cloned === 'string') return cloned;
        var json = JSON.stringify(cloned);
        return typeof json === 'string' ? json : String(cloned);
      } catch (_e) {
        return '[unserializable]';
      }
    }

    function pushConsole(level, text, source) {
      if (consoleEntries.length >= maxConsoleEntries) { droppedConsole++; return; }
      var src = (source === 'resource' || source === 'harness') ? source : 'page';
      var entry = { level: String(level || 'log'), text: clip(text, maxConsoleChars), source: src };
      consoleEntries.push(entry);
      send({ type: 'console', level: entry.level, text: entry.text, source: entry.source });
    }

    function installConsole() {
      if (typeof console === 'undefined' || !console) return;
      var levels = ['log', 'info', 'warn', 'error', 'debug'];
      for (var i = 0; i < levels.length; i++) {
        (function (level) {
          var original = console[level];
          try {
            console[level] = function () {
              var parts = [];
              for (var j = 0; j < arguments.length; j++) {
                var part = '[Unserializable]';
                try {
                  part = safeText(arguments[j]);
                } catch (_eArg) {}
                parts.push(part);
              }
              pushConsole(level, parts.join(' '), 'page');
              try {
                if (typeof original === 'function') original.apply(console, arguments);
              } catch (_eOrig) {}
            };
          } catch (_eHook) {}
        })(levels[i]);
      }
    }

    function errorInfo(err) {
      try {
        if (err && (typeof err === 'object' || typeof err === 'function')) {
          var name = 'Error';
          try {
            if (typeof err.name === 'string' && err.name) name = err.name;
          } catch (_eN) {}
          var message = '';
          try {
            message = typeof err.message === 'string' ? err.message : safeText(err);
          } catch (_eM) {
            message = '[unreadable error message]';
          }
          var info = { name: clip(name, 100), message: clip(message, maxErrorMessageChars) };
          var stack = '';
          try {
            if (typeof err.stack === 'string') stack = err.stack;
          } catch (_eSt) {}
          if (stack) info.stack = clip(stack, maxErrorStackChars);
          return info;
        }
        return { name: 'Error', message: clip(safeText(err), maxErrorMessageChars) };
      } catch (_eInfo) {
        return { name: 'Error', message: '[error could not be serialized]' };
      }
    }

    function jsonStringWithin(text, maxChars) {
      var s = String(text == null ? '' : text);
      var json = JSON.stringify(s);
      if (json.length <= maxChars) return json;
      var lo = 0;
      var hi = s.length;
      while (lo < hi) {
        var mid = Math.ceil((lo + hi) / 2);
        var candidate = JSON.stringify(s.slice(0, mid) + '…');
        if (candidate.length <= maxChars) lo = mid;
        else hi = mid - 1;
      }
      var result = JSON.stringify(s.slice(0, lo) + '…');
      if (result.length > maxChars) {
        result = JSON.stringify('…');
        if (result.length > maxChars) result = '""';
      }
      return result;
    }

    function serializeResult(value) {
      var valueJson;
      try {
        var cloned = safeClone(value, 0, []);
        valueJson = JSON.stringify(cloned);
        if (typeof valueJson !== 'string') valueJson = JSON.stringify('[undefined]');
      } catch (_e) {
        valueJson = JSON.stringify('[结果无法序列化]');
      }
      if (valueJson.length <= maxResultChars) {
        return { valueJson: valueJson, truncated: false };
      }
      var header = '[结果过大，已截断：原 JSON 约 ' + valueJson.length + ' 字符，超过上限 ' + maxResultChars + ' 字符]\n';
      var out = jsonStringWithin(header + valueJson, maxResultChars);
      if (out.length > maxResultChars) out = jsonStringWithin(valueJson, maxResultChars);
      return { valueJson: out, truncated: true };
    }

    function finishOk(value) {
      if (finished) return;
      finished = true;
      var ser;
      try {
        ser = serializeResult(value);
      } catch (_eSer) {
        ser = { valueJson: JSON.stringify('[结果无法序列化]'), truncated: false };
      }
      send({ type: 'done', ok: true, valueJson: ser.valueJson, truncated: ser.truncated, error: null, droppedConsole: droppedConsole });
    }

    function finishErr(err) {
      if (finished) return;
      finished = true;
      send({ type: 'done', ok: false, valueJson: null, truncated: false, error: errorInfo(err), droppedConsole: droppedConsole });
    }

    function execute() {
      var AsyncFunction;
      try {
        AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      } catch (_eAF) {
        finishErr(new Error('当前浏览器不支持 AsyncFunction'));
        return;
      }
      var fn = null;
      try {
        fn = new AsyncFunction('return (\n' + CODE + '\n);');
      } catch (_eExpr) {
        fn = null;
      }
      if (!fn) {
        try {
          fn = new AsyncFunction(CODE);
        } catch (bodyErr) {
          finishErr(bodyErr);
          return;
        }
      }
      var result;
      try {
        result = fn();
      } catch (callErr) {
        finishErr(callErr);
        return;
      }
      Promise.resolve(result).then(finishOk, finishErr);
    }

    installConsole();

    window.addEventListener('error', function (ev) {
      try {
        var target = ev && ev.target;
        if (target && target !== window && target.nodeType === 1) {
          var tag = 'element';
          var src = '';
          try {
            tag = target.tagName ? String(target.tagName).toLowerCase() : 'element';
          } catch (_eT) {}
          try {
            src = target.src || target.href || '';
          } catch (_eS) {}
          pushConsole('error', '资源加载失败: <' + tag + '>' + (src ? ' ' + String(src) : ''), 'resource');
          return;
        }
        var err = (ev && ev.error) ? ev.error : new Error((ev && ev.message) ? String(ev.message) : 'Uncaught error');
        var label = 'Uncaught ';
        try {
          label += (err && err.name) ? String(err.name) : 'Error';
          label += ': ' + ((err && err.message != null) ? String(err.message) : safeText(err));
        } catch (_eL) {
          label += 'error';
        }
        pushConsole('error', label, 'page');
        finishErr(err);
      } catch (_eHandler) {}
    }, true);

    window.addEventListener('unhandledrejection', function (ev) {
      try {
        var reason = ev ? ev.reason : undefined;
        pushConsole('error', 'Unhandled rejection: ' + safeText(reason), 'page');
        finishErr(reason);
      } catch (_eRej) {}
    });

    execute();
  }

  function sandboxSrcdoc(code, token, limits) {
    var lim = normalizeLimits(limits);
    var source = sandboxBootstrap.toString();
    return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<meta http-equiv="Content-Security-Policy" content="' + SANDBOX_CSP + '">' +
      '<title>devtool sandbox.run</title></head><body>' +
      '<script>(' + sandboxNetGuard.toString() + ')();(' + source + ')(' +
      jsonLiteral(String(token == null ? '' : token)) + ',' +
      jsonLiteral(String(code == null ? '' : code)) + ',' +
      jsonLiteral(lim) + ');' +
      '<' + '/script></body></html>';
  }

  /* ------------------------------ 父页面执行 ------------------------------ */

  function resolveEnv(options) {
    options = options || {};
    var g = (typeof globalThis !== 'undefined') ? globalThis : {};
    var doc = (options.document !== undefined) ? options.document : (g && g.document ? g.document : null);
    var win = (options.window !== undefined) ? options.window : (g && g.window ? g.window : ((g && typeof g.addEventListener === 'function') ? g : null));

    var setT = null;
    if (typeof options.setTimeout === 'function') setT = options.setTimeout;
    else if (g && typeof g.setTimeout === 'function') setT = function (fn, ms) { return g.setTimeout(fn, ms); };

    var clearT = null;
    if (typeof options.clearTimeout === 'function') clearT = options.clearTimeout;
    else if (g && typeof g.clearTimeout === 'function') clearT = function (id) { return g.clearTimeout(id); };

    var now = (typeof options.now === 'function') ? options.now : function () { return Date.now(); };
    var cryptoObj = options.crypto || (g && g.crypto ? g.crypto : null);
    var makeToken = (typeof options.makeToken === 'function') ? options.makeToken : null;

    return {
      doc: doc,
      win: win,
      setTimeout: setT,
      clearTimeout: clearT,
      now: now,
      crypto: cryptoObj,
      makeToken: makeToken
    };
  }

  function resolveToken(env) {
    if (env && env.makeToken) {
      try {
        var custom = env.makeToken();
        if (typeof custom === 'string' && custom) return custom;
      } catch (_e) {}
    }
    return createToken(env ? env.crypto : null);
  }

  function normalizeRemoteError(raw) {
    if (!raw || typeof raw !== 'object') {
      var fallback = (typeof raw === 'string' && raw) ? raw : '用户代码执行失败';
      return { name: 'Error', message: fallback.length > 4000 ? fallback.slice(0, 3999) + '…' : fallback };
    }
    var name = (typeof raw.name === 'string' && raw.name) ? raw.name : 'Error';
    var message = (typeof raw.message === 'string') ? raw.message : String(raw.message == null ? '' : raw.message);
    if (name.length > 100) name = name.slice(0, 99) + '…';
    if (message.length > 4000) message = message.slice(0, 3999) + '…';
    var out = { name: name, message: message };
    if (typeof raw.stack === 'string' && raw.stack) {
      out.stack = raw.stack.length > 8000 ? raw.stack.slice(0, 7999) + '…' : raw.stack;
    }
    return out;
  }

  function normalizeConsoleLevel(level) {
    if (level === 'log' || level === 'info' || level === 'warn' || level === 'error' || level === 'debug') return level;
    return 'log';
  }

  function runSandbox(args, ctx, options) {
    var parsed = normalizeArgs(args);
    var timeoutMs = parsed.timeoutMs;
    var env = resolveEnv(options);
    var signal = (ctx && typeof ctx === 'object') ? ctx.signal : null;

    if (signal && signal.aborted) {
      throw toolError(ERR.EABORT, 'sandbox.run 已取消（signal 已中止）', { tool: 'sandbox.run', reason: 'aborted' });
    }
    if (!env.doc || typeof env.doc.createElement !== 'function' ||
        !env.win || typeof env.win.addEventListener !== 'function' ||
        typeof env.setTimeout !== 'function' || typeof env.clearTimeout !== 'function') {
      throw toolError(ERR.EIO, '当前环境没有 DOM，sandbox.run 需要在浏览器页面内运行', { tool: 'sandbox.run', reason: 'no_dom' });
    }

    var token = resolveToken(env);
    var startedAt = env.now();
    var html = sandboxSrcdoc(parsed.code, token, {
      timeoutMs: timeoutMs,
      maxConsoleEntries: DEFAULTS.maxConsoleEntries,
      maxConsoleChars: DEFAULTS.maxConsoleChars,
      maxResultChars: DEFAULTS.maxResultChars
    });

    return new Promise(function (resolve, reject) {
      var ended = false;
      var frame = null;
      var timer = null;
      var appendedParent = null;
      var consoleEntries = [];
      var onMsg = null;
      var onAbort = null;

      function cleanup() {
        if (timer !== null) {
          try {
            env.clearTimeout(timer);
          } catch (_e) {}
          timer = null;
        }
        if (onMsg && env.win && typeof env.win.removeEventListener === 'function') {
          try {
            env.win.removeEventListener('message', onMsg);
          } catch (_e) {}
        }
        onMsg = null;
        if (onAbort && signal && typeof signal.removeEventListener === 'function') {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch (_e) {}
        }
        onAbort = null;
        if (frame) {
          try {
            frame.srcdoc = '';
          } catch (_e) {}
          try {
            if (frame.parentNode && typeof frame.parentNode.removeChild === 'function') frame.parentNode.removeChild(frame);
            else if (appendedParent && typeof appendedParent.removeChild === 'function') appendedParent.removeChild(frame);
          } catch (_e) {}
        }
        frame = null;
        appendedParent = null;
      }

      function baseResult() {
        return {
          ok: false,
          value: null,
          console: consoleEntries.slice(),
          error: null,
          durationMs: Math.max(0, env.now() - startedAt),
          sandbox: 'iframe',
          limits: { timeoutMs: timeoutMs },
          truncated: false,
          note: NOTE
        };
      }

      function finishWith(result) {
        if (ended) return;
        ended = true;
        cleanup();
        resolve(result);
      }

      function failAbort() {
        if (ended) return;
        ended = true;
        cleanup();
        reject(toolError(ERR.EABORT, 'sandbox.run 已取消（signal aborted）', { tool: 'sandbox.run', reason: 'aborted' }));
      }

      function collectConsole(raw) {
        if (!raw || typeof raw !== 'object') return;
        if (consoleEntries.length >= DEFAULTS.maxConsoleEntries) return;
        var level = normalizeConsoleLevel(raw.level);
        var text = (typeof raw.text === 'string') ? raw.text : String(raw.text == null ? '' : raw.text);
        if (text.length > DEFAULTS.maxConsoleChars) text = text.slice(0, DEFAULTS.maxConsoleChars - 1) + '…';
        var src = (raw.source === 'resource' || raw.source === 'harness') ? raw.source : 'page';
        consoleEntries.push({ level: level, text: text, source: src });
      }

      function onTimeout() {
        if (ended) return;
        var result = baseResult();
        result.ok = false;
        result.value = null;
        result.error = { name: 'TimeoutError', message: '执行超时（' + timeoutMs + 'ms）' };
        finishWith(result);
      }

      onMsg = function (ev) {
        if (ended) return;
        var contentWindow = frame ? frame.contentWindow : null;
        if (!acceptMessage(ev, contentWindow, token)) return;
        var data = ev.data;
        if (data.type === 'console') {
          collectConsole(data);
          return;
        }
        if (data.type !== 'done') return;

        var result = baseResult();
        result.truncated = data.truncated === true;
        result.consoleDropped = (typeof data.droppedConsole === 'number' && isFinite(data.droppedConsole) && data.droppedConsole > 0) ? Math.floor(data.droppedConsole) : 0;
        if (data.ok === true) {
          var value = null;
          if (typeof data.valueJson === 'string') {
            try {
              value = JSON.parse(data.valueJson);
            } catch (_eParse) {
              value = data.valueJson;
            }
          }
          result.ok = true;
          result.value = value;
          result.error = null;
        } else {
          result.ok = false;
          result.value = null;
          result.error = normalizeRemoteError(data.error);
        }
        finishWith(result);
      };

      onAbort = function () { failAbort(); };

      try {
        if (signal && typeof signal.addEventListener === 'function') {
          signal.addEventListener('abort', onAbort);
        }
        if (signal && signal.aborted) {
          failAbort();
          return;
        }
        env.win.addEventListener('message', onMsg);
        timer = env.setTimeout(onTimeout, timeoutMs);

        var parentNode = env.doc.body || env.doc.documentElement;
        if (!parentNode || typeof parentNode.appendChild !== 'function') {
          throw toolError(ERR.EIO, '当前环境没有可用的 document.body/documentElement');
        }
        frame = env.doc.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.setAttribute('allow', "camera 'none'; microphone 'none'");
        frame.setAttribute('title', 'devtool sandbox.run（隐藏，临时）');
        frame.setAttribute('aria-hidden', 'true');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.setAttribute('data-dev-sandbox-run', '1');
        frame.tabIndex = -1;
        try {
          frame.style.cssText = 'display:none;position:fixed;left:-10000px;top:-10000px;width:0;height:0;border:0;visibility:hidden;pointer-events:none;';
        } catch (_eStyle) {}
        appendedParent = parentNode;
        parentNode.appendChild(frame);
        frame.srcdoc = html;
      } catch (err) {
        if (ended) return;
        ended = true;
        cleanup();
        reject(toolError(ERR.EIO, '创建 sandbox iframe 失败: ' + errText(err), { tool: 'sandbox.run', cause: err }));
      }
    });
  }

  /* ------------------------------ 工具工厂 ------------------------------ */

  function createSandboxTools(options) {
    options = options || {};
    return [
      {
        id: 'sandbox.run',
        title: '运行 JS 片段',
        group: '沙箱',
        risk: 'advanced',
        description: DESCRIPTION,
        input: sandboxInputSchema(),
        run: function (args, ctx) {
          return runSandbox(args, ctx, options);
        }
      }
    ];
  }

  AG.SANDBOX_DEFAULTS = DEFAULTS;
  AG.sandboxSrcdoc = sandboxSrcdoc;
  AG.sandboxNetGuard = sandboxNetGuard;
  AG.sandboxNormalizeArgs = normalizeArgs;
  AG.sandboxAcceptMessage = acceptMessage;
  AG.sandboxNormalizeLimits = normalizeLimits;
  AG.createSandboxTools = createSandboxTools;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
