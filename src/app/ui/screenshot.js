/* devtool UI · HTML 截图引擎（HTML-in-Canvas）。
 *
 * 定位：把 HTML（AI 生成的自包含字符串，或工作区 .html 文件+相对资源内联）或
 * classic JS 入口（path=.js/.mjs/.cjs，可选 scripts 按序，最后执行入口；内部包
 * <div id="app"> 最小 harness，不解析 ESM/require/Node）渲染成 PNG。
 * 不截外部网页；跨源 iframe/图片/字体按浏览器安全设计被剔除，且我们用 CSP 阻断所有网络。
 *
 * 设计（对齐用户 2026-12-26 实测报告）：
 *  - 每次截图新建一个 iframe，只画一次；finally 移除，不复用/不 resize。
 *  - iframe 固定在视口左上角、参与布局、opacity:0（不能 display:none/移出视口）；
 *    iframe 尺寸 = 请求的 CSS 视口（W×H），内部 canvas 位图 = W*dpr × H*dpr。
 *  - AI HTML 在 sandbox="allow-scripts"（opaque origin，无 allow-same-origin）里执行；
 *    截图由 iframe 内注入的 bootstrap 自绘（drawElementImage + requestPaint 重试），
 *    通过 postMessage 自上报 dataURL；父侧严格校验 event.origin === 'null'、
 *    event.source === iframe.contentWindow、请求 id、PNG 魔数/尺寸。
 *  - 完整文档（head/body/CSS/脚本）支持方式：文档在正确尺寸的 iframe 里先按原样加载/执行，
 *    截图前把 body 子节点搬进 canvas 直接子节点 <div drawable>（HTML-in-Canvas 要求被画元素
 *    必须是 canvas 直接子节点），并把 body/html 的计算样式（背景、盒模型、布局、继承文本样式）
 *    复制到该根容器。这是真实 DOM 绘制，不是克隆 DOM/html2canvas。
 *    不支持/近似：body::before/after 伪元素、body 直接子选择器、跨源资源、外部字体、
 *    顶层 dialog/popover、动画中间态、依赖定时器的延迟渲染（非精确逐像素还原）。
 *  - 滚动（F4）：搬 body 子节点前保存可滚动元素的 scrollTop/scrollLeft（含 open Shadow DOM），
 *    搬后/排版后恢复；结果 scrollRestored=恢复数量。整体文档滚动（window.scrollTo）不生效，
 *    结果 documentScroll:'unsupported'，检测到文档已滚动时给 warning。
 *  - canvas（F1）：canvasMode 默认 'off'（不改 DOM）；'convert' 时在捕获前把可 toDataURL()
 *    的 2D canvas 换成同尺寸/样式的 <img> 并隐藏原 canvas；WebGL/tainted/异常保留原元素并
 *    warning，结果 canvas:{found,converted,skipped:[{reason}]}。转换是静态快照：页面 JS
 *    若继续持有 canvas 引用可能报错；动画只能取当前帧。canvasMode 也接受 true/false 兼容。
 *  - 不截顶层页面、不用 runtime_topEval/开发者模式、不改可见预览状态。
 *  - 能力探测最小化：仅查 CanvasRenderingContext2D.prototype.drawElementImage 与
 *    HTMLCanvasElement.prototype.requestPaint；不支持时返回 EUNSUPPORTED（需 Chrome 157+）。
 *
 * 输出落盘不在这里做（引擎只回 dataURL + 元数据）；写附件库/工作区由调用方
 * （Agent 的 screenshot_html 原生工具，或本文件的 devtool 工具 screenshot.capture）负责。
 */
(function (DT) {
  'use strict';

  if (!DT) throw new Error('devtool ui/screenshot.js requires DT');

  var E = DT.ERR || {
    EINVAL: 'EINVAL', EROOT: 'EROOT', EIO: 'EIO', ELIMIT: 'ELIMIT', ETIMEOUT: 'ETIMEOUT',
    EEXIST: 'EEXIST', EUNSUPPORTED: 'EUNSUPPORTED'
  };
  var ENOTFOUND = E.ENOENT || 'ENOENT';

  function mkErr(code, message, extra) {
    if (typeof DT.makeError === 'function') return DT.makeError(code, message, extra);
    var e = new Error(message || code);
    e.name = 'DevError';
    e.code = code;
    e.isDevError = true;
    if (extra) Object.keys(extra).forEach(function (k) { e[k] = extra[k]; });
    return e;
  }

  /* ================================================================== *
   * 常量与纯函数（可被 Node 测试）
   * ================================================================== */

  var DEFAULTS = Object.freeze({ width: 390, height: 844, timeoutMs: 15000, settleMs: 160, waitMs: 0, canvasMode: 'off' });
  var LIMITS = Object.freeze({
    minWidth: 1, maxWidth: 2000,
    minHeight: 1, maxHeight: 4000,
    minDpr: 1, maxDpr: 3,
    maxCanvasSide: 4096,
    maxCanvasPixels: 8000000,
    maxSourceChars: 400000,
    maxDocChars: 6000000,
    maxPngBytes: 3000000,
    maxDataUrlChars: 4100000,
    minTimeoutMs: 1000, maxTimeoutMs: 30000,
    maxWaitMs: 5000,
    maxAtMs: 300000,
    maxScripts: 32
  });

  /* 尽可能严的 CSP：禁止一切网络/嵌套浏览上下文/外部脚本，只允许内联脚本与内联样式、
   * data/blob 图片/字体/媒体。跨源资源即使写进 HTML 也不会被加载或绘制。 */
  var CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
    "img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; " +
    "frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'; webrtc 'block'";
  var CSP_META = '<meta http-equiv="Content-Security-Policy" content="' + CSP + '">';

  /* 网络出口守卫：移除 WebRTC 构造器（Chrome 159 实测不执行 CSP webrtc 'block'，API 移除是主防线），
   * 并给嵌套 srcdoc 子帧重新注入同一守卫（frame-src 'none' 不拦 srcdoc；data/blob 子帧被其阻断）。
   * 不改变普通 DOM/样式/脚本；未覆盖的 DOM 注入路径是残余风险。 */
  function dtShotNetGuard() {
    try { if (window.__dtNetGuard === 1) return; } catch (e0) {}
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
      var tag = '<' + 'script>(' + dtShotNetGuard.toString() + ')();<' + '/script>';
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
  function capStr(v, n) { return typeof v === 'string' ? v.slice(0, n) : ''; }
  function capInt(v, lo, hi) {
    return (typeof v === 'number' && isFinite(v)) ? Math.min(hi, Math.max(lo, Math.floor(v))) : lo;
  }
  function cleanWarnings(v) {
    var out = [];
    if (!Array.isArray(v)) return out;
    for (var i = 0; i < v.length && out.length < 20; i++) {
      var s = (typeof v[i] === 'string') ? v[i] : ((typeof v[i] === 'number' || typeof v[i] === 'boolean') ? String(v[i]) : '');
      if (s) out.push(s.slice(0, 500));
    }
    return out;
  }
  function cleanScriptErrors(v) {
    var out = [];
    if (!Array.isArray(v)) return out;
    for (var i = 0; i < v.length && out.length < 20; i++) {
      var e = v[i];
      if (!e || typeof e !== 'object') continue;
      var o = {};
      if (typeof e.kind === 'string') o.kind = e.kind.slice(0, 40);
      if (e.message != null) o.message = String(e.message).slice(0, 500);
      out.push(o);
    }
    return out;
  }
  function cleanCanvas(v, mode) {
    if (mode !== 'convert' || !v || typeof v !== 'object') return { found: 0, converted: 0, skipped: [] };
    var skipped = [];
    if (Array.isArray(v.skipped)) {
      for (var i = 0; i < v.skipped.length && skipped.length < 50; i++) {
        var s = v.skipped[i];
        if (!s || typeof s !== 'object') continue;
        var o = { reason: capStr(s.reason, 40) || 'error' };
        if (s.id != null) o.id = capStr(String(s.id), 80);
        if (s.detail != null) o.detail = capStr(String(s.detail), 160);
        skipped.push(o);
      }
    }
    return { found: capInt(v.found, 0, 1000000), converted: capInt(v.converted, 0, 1000000), skipped: skipped };
  }
  function cleanTiming(v) {
    if (!v || typeof v !== 'object') return null;
    var o = {};
    var keys = ['loadMs', 'fontsMs', 'settleMs', 'settleElapsedMs', 'waitMs', 'waitElapsedMs', 'pageSeekMs', 'seekMs', 'paintWaitMs', 'drawMs', 'totalMs'];
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (typeof v[k] === 'number' && isFinite(v[k])) o[k] = Math.min(1000000000, Math.max(0, v[k]));
    }
    return o;
  }
  function cleanAnimation(v, atMs) {
    if (atMs === undefined || atMs === null || !v || typeof v !== 'object') return null;
    var o = {
      requestedAtMs: capInt(v.requestedAtMs, 0, 300000),
      getAnimationsSupported: v.getAnimationsSupported === true,
      cssSkipped: v.cssSkipped === true, warnings: cleanWarnings(v.warnings),
      warning: capStr(v.warning, 500), error: capStr(v.error, 500),
      pageSeek: { defined: false, called: false, ok: false, timedOut: false, returnedPromise: false, takesCSS: false, error: '' }
    };
    var nums = ['found', 'cssSeeked', 'waapiSeeked', 'smilSeeked', 'failed', 'addedOnSecondPass', 'smilFound', 'smilFailed', 'atMsApplied'];
    for (var i = 0; i < nums.length; i++) o[nums[i]] = capInt(v[nums[i]], 0, 1000000);
    if (v.pageSeek && typeof v.pageSeek === 'object') {
      var p = v.pageSeek;
      o.pageSeek = {
        defined: p.defined === true, called: p.called === true, ok: p.ok === true,
        timedOut: p.timedOut === true, returnedPromise: p.returnedPromise === true,
        takesCSS: p.takesCSS === true, error: capStr(p.error, 500)
      };
    }
    return o;
  }
  var REQUIRED_REASON = '需要 Chrome/Chromium 157+ 的 HTML-in-Canvas API（CanvasRenderingContext2D.drawElementImage、HTMLCanvasElement.requestPaint、canvas content="drawable"）；' +
    'Chromium 147–156 需开启 chrome://flags/#canvas-draw-element；Firefox/Safari 暂无实现；' +
    '若浏览器已是 Chrome 157+ 仍不可用，请确认页面运行在 HTTPS 或 localhost 安全上下文。';

  function defaultDpr() {
    var d = (typeof devicePixelRatio !== 'undefined' && typeof devicePixelRatio === 'number' && isFinite(devicePixelRatio) && devicePixelRatio > 0)
      ? devicePixelRatio : 1;
    return Math.min(Math.max(d, 1), 2);
  }

  /* 最小能力探测：只看真正用到的两个原型方法；不启动 iframe、不探测 IDB/其它能力。 */
  function capabilities() {
    var api = { drawElementImage: false, requestPaint: false, canvasContent: false, captureElementImage: false };
    try {
      if (typeof CanvasRenderingContext2D !== 'undefined' && CanvasRenderingContext2D.prototype) {
        api.drawElementImage = typeof CanvasRenderingContext2D.prototype.drawElementImage === 'function';
      }
    } catch (_e1) {}
    try {
      if (typeof HTMLCanvasElement !== 'undefined' && HTMLCanvasElement.prototype) {
        api.requestPaint = typeof HTMLCanvasElement.prototype.requestPaint === 'function';
        api.captureElementImage = typeof HTMLCanvasElement.prototype.captureElementImage === 'function';
        api.canvasContent = ('content' in HTMLCanvasElement.prototype);
      }
    } catch (_e2) {}
    var supported = api.drawElementImage === true && api.requestPaint === true;
    return {
      supported: supported,
      reason: supported ? '' : REQUIRED_REASON,
      required: 'Chrome 157+',
      api: api
    };
  }

  function intArg(value, fallback, min, max, field) {
    if (value === undefined || value === null) return fallback;
    var n = Number(value);
    if (!isFinite(n) || Math.floor(n) !== n) throw mkErr(E.EINVAL, field + ' 必须是整数', { field: field });
    if (n < min || n > max) throw mkErr(E.EINVAL, field + ' 超出范围（' + min + '–' + max + '）: ' + n, { field: field });
    return n;
  }

  function normalizeOptions(opts) {
    opts = opts || {};
    var width = intArg(opts.width, DEFAULTS.width, LIMITS.minWidth, LIMITS.maxWidth, 'width');
    var height = intArg(opts.height, DEFAULTS.height, LIMITS.minHeight, LIMITS.maxHeight, 'height');
    var dpr;
    if (opts.dpr === undefined || opts.dpr === null) {
      dpr = defaultDpr();
    } else {
      var d = Number(opts.dpr);
      if (typeof opts.dpr !== 'number' || !isFinite(d) || d < LIMITS.minDpr || d > LIMITS.maxDpr) {
        throw mkErr(E.EINVAL, 'dpr 必须是 ' + LIMITS.minDpr + '–' + LIMITS.maxDpr + ' 之间的数字', { field: 'dpr' });
      }
      dpr = Math.round(d * 100) / 100;
    }
    var canvasWidth = Math.round(width * dpr);
    var canvasHeight = Math.round(height * dpr);
    if (canvasWidth > LIMITS.maxCanvasSide || canvasHeight > LIMITS.maxCanvasSide || canvasWidth * canvasHeight > LIMITS.maxCanvasPixels) {
      throw mkErr(E.ELIMIT,
        '截图分辨率过大：' + canvasWidth + '×' + canvasHeight + '（上限单边 ' + LIMITS.maxCanvasSide +
        '、总像素 ' + LIMITS.maxCanvasPixels + '）；请降低 width/height/dpr', {
          field: 'dpr', canvasWidth: canvasWidth, canvasHeight: canvasHeight
        });
    }
    var timeoutMs = intArg(opts.timeoutMs, DEFAULTS.timeoutMs, LIMITS.minTimeoutMs, LIMITS.maxTimeoutMs, 'timeoutMs');
    var settleMs = intArg(opts.settleMs, DEFAULTS.settleMs, 0, 5000, 'settleMs');
    var waitMs = intArg(opts.waitMs, DEFAULTS.waitMs, 0, LIMITS.maxWaitMs, 'waitMs');
    var atMs = intArg(opts.atMs, null, 0, LIMITS.maxAtMs, 'atMs');
    var canvasMode = DEFAULTS.canvasMode;
    if (opts.canvasMode === true) {
      canvasMode = 'convert';
    } else if (opts.canvasMode === false || opts.canvasMode === undefined || opts.canvasMode === null) {
      canvasMode = 'off';
    } else if (typeof opts.canvasMode === 'string') {
      var cm = opts.canvasMode.trim().toLowerCase();
      if (cm !== 'off' && cm !== 'convert') {
        throw mkErr(E.EINVAL, 'canvasMode 只支持 off/convert', { field: 'canvasMode' });
      }
      canvasMode = cm;
    } else {
      throw mkErr(E.EINVAL, 'canvasMode 只支持 off/convert', { field: 'canvasMode' });
    }
    return {
      width: width, height: height, dpr: dpr,
      canvasWidth: canvasWidth, canvasHeight: canvasHeight,
      timeoutMs: timeoutMs, settleMs: settleMs, waitMs: waitMs, atMs: atMs,
      canvasMode: canvasMode
    };
  }

  function isExternalUrl(ref) {
    var s = String(ref || '').trim();
    if (!s) return false;
    if (/^data:/i.test(s) || /^blob:/i.test(s) || s.charAt(0) === '#') return false;
    if (/^(https?:|ftp:|ws:|wss:|file:)/i.test(s)) return true;
    if (s.slice(0, 2) === '//') return true;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return true; // 其它 scheme 也不在本地渲染范围
    return false;
  }

  /* 静态扫描 HTML 里的资源引用，用于结果提示（真正阻断靠 CSP）。
   * external: http(s)/协议相对/其它 scheme；relative: 相对路径（html 自包含模式下不会被加载）。 */
  function findResources(html) {
    var src = String(html == null ? '' : html);
    var external = [];
    var relative = [];
    var seen = Object.create(null);
    function push(list, ref) {
      var r = String(ref || '').trim();
      if (!r || r.length > 500) return;
      if (/^(data|blob):/i.test(r) || r.charAt(0) === '#') return;
      var key = (isExternalUrl(r) ? 'x:' : 'r:') + r;
      if (seen[key]) return;
      seen[key] = true;
      if (list.length < 20) list.push(r);
    }
    function add(ref) {
      var r = String(ref || '').trim();
      if (!r || /^(data|blob):/i.test(r) || r.charAt(0) === '#') return;
      if (isExternalUrl(r)) push(external, r); else push(relative, r);
    }
    var tagRe = /<(script|link|img|source|video|audio|iframe|embed|object|track|input)\b[^>]*?\b(?:src|href|poster|data)\s*=\s*(["'])([^"']+)\2/gi;
    var m;
    while ((m = tagRe.exec(src))) add(m[3]);
    var cssUrlRe = /url\(\s*(["']?)([^"')\s]+)\1\s*\)/gi;
    while ((m = cssUrlRe.exec(src))) add(m[2]);
    var importRe = /@import\s+(?:url\(\s*)?(["']?)([^"')\s;]+)\1/gi;
    while ((m = importRe.exec(src))) add(m[2]);
    return { external: external, relative: relative, externalCount: external.length, relativeCount: relative.length };
  }

  function base64ByteLength(b64) {
    if (typeof b64 !== 'string') return null;
    var s = b64.replace(/\s+/g, '');
    if (!s || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null;
    var pad = 0;
    if (s.charAt(s.length - 1) === '=') pad++;
    if (s.charAt(s.length - 2) === '=') pad++;
    var body = s.length - pad;
    if (body % 4 === 1) return null;
    return Math.floor(body * 3 / 4);
  }

  function decodeFirstBase64(b64, count) {
    var s = String(b64 || '').replace(/\s+/g, '');
    var want = Math.max(16, Number(count) || 32);
    var take = Math.min(s.length, Math.ceil(want / 3) * 4);
    var chunk = s.slice(0, take).replace(/=+$/, '');
    if (chunk.length % 4 === 1) chunk = chunk.slice(0, chunk.length - 1);
    var atobFn = (typeof globalThis !== 'undefined' && typeof globalThis.atob === 'function') ? globalThis.atob : null;
    if (!atobFn) return null;
    var bin;
    try { bin = atobFn(chunk); } catch (_e) { return null; }
    var out = new Uint8Array(Math.min(bin.length, want));
    for (var i = 0; i < out.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
    return out;
  }

  /* 校验 PNG dataURL：签名 + IHDR 尺寸 + 字节数。失败返回 null。 */
  function parsePngDataUrl(dataUrl) {
    if (typeof dataUrl !== 'string') return null;
    var m = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
    if (!m) return null;
    var b64 = m[1];
    var rawSize = base64ByteLength(b64);
    if (rawSize == null || rawSize < 24) return null;
    var bytes = decodeFirstBase64(b64, 32);
    if (!bytes || bytes.length < 24) return null;
    if (!(bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
          bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a)) return null;
    if (!(bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52)) return null;
    var w = bytes[16] * 0x1000000 + (bytes[17] << 16) + (bytes[18] << 8) + bytes[19];
    var h = bytes[20] * 0x1000000 + (bytes[21] << 16) + (bytes[22] << 8) + bytes[23];
    if (!(w > 0 && h > 0)) return null;
    return { width: w, height: h, rawSize: rawSize, dataUrlChars: dataUrl.length };
  }

  /*
   * atMs 专用早期收集器：在用户内容之前注入。
   * CSS/WAAPI 动画可能在 load/settle 前就结束（fill:none 会被 document.getAnimations() 丢弃），
   * 因此尽早记住每个动画并暂停，等 atMs 时统一 pause + currentTime 定位。
   * 只收集/暂停 animation/transition/WAAPI；不碰 JS/rAF/定时器/GSAP。
   */
  function dtShotEarlyCollector() {
    var seen = [];
    function takesCSS() {
      try { return !!(window.__screenshotSeek && window.__screenshotSeek.takesCSS === true); } catch (_e0) { return false; }
    }
    function remember(a) {
      if (!a || typeof a !== 'object') return;
      if (seen.indexOf(a) >= 0) return;
      seen.push(a);
    }
    function collect() {
      try {
        if (typeof document.getAnimations === 'function') {
          var list = document.getAnimations() || [];
          for (var i = 0; i < list.length; i++) remember(list[i]);
        }
      } catch (_e) {}
    }
    function pauseNew() {
      if (takesCSS()) return;
      for (var i = 0; i < seen.length; i++) {
        var a = seen[i];
        try {
          if (!a || a.playState === 'idle') continue;
          if (a.effect && a.effect.target && a.effect.target.isConnected === false) continue;
          if (typeof a.pause === 'function') a.pause();
        } catch (_e) {}
      }
    }
    function tick() {
      try { collect(); pauseNew(); } catch (_e0) {}
      try { requestAnimationFrame(tick); } catch (_e1) {}
    }
    try {
      if (typeof Element !== 'undefined' && Element.prototype && typeof Element.prototype.animate === 'function') {
        var origAnimate = Element.prototype.animate;
        Element.prototype.animate = function () {
          var a = origAnimate.apply(this, arguments);
          try {
            remember(a);
            if (a && a.playState !== 'idle' && !takesCSS() && typeof a.pause === 'function') a.pause();
          } catch (_e2) {}
          return a;
        };
      }
    } catch (_e3) {}
    try {
      if (typeof Animation !== 'undefined' && Animation.prototype && typeof Animation.prototype.play === 'function') {
        var origPlay = Animation.prototype.play;
        Animation.prototype.play = function () {
          var out = origPlay.apply(this, arguments);
          try {
            remember(this);
            if (this && this.playState !== 'idle' && !takesCSS() && typeof this.pause === 'function') this.pause();
          } catch (_e4) {}
          return out;
        };
      }
    } catch (_e5) {}
    try {
      document.addEventListener('animationstart', function () { collect(); pauseNew(); }, true);
      document.addEventListener('transitionrun', function () { collect(); pauseNew(); }, true);
      document.addEventListener('transitionstart', function () { collect(); pauseNew(); }, true);
      document.addEventListener('animationiteration', function () { collect(); pauseNew(); }, true);
      document.addEventListener('transitionend', function () { collect(); pauseNew(); }, true);
      document.addEventListener('animationend', function () { collect(); pauseNew(); }, true);
      document.addEventListener('DOMContentLoaded', function () { collect(); pauseNew(); }, true);
      window.addEventListener('load', function () { collect(); pauseNew(); }, true);
      document.addEventListener('readystatechange', function () { collect(); pauseNew(); }, true);
    } catch (_e6) {}
    try { requestAnimationFrame(tick); } catch (_e7) {}
    window.__dtShotAnim = { set: seen, collect: collect, pauseNew: pauseNew };
  }

  /*
   * JS-only 入口的错误收集器：在用户脚本之前注入，供 bootstrap 回报 scriptErrors。
   * 只记录 window error（含内联脚本语法错误如 ESM import）/unhandledrejection，不拦截执行。
   */
  function dtShotErrorCollector() {
    var errors = [];
    window.__dtShotErrors = errors;
    function push(kind, message) {
      try {
        if (errors.length >= 20) return;
        errors.push({ kind: kind, message: String(message == null ? '' : message).slice(0, 500) });
      } catch (_e) {}
    }
    try {
      window.addEventListener('error', function (ev) {
        try {
          if (ev && ev.target && ev.target !== window && ev.target.nodeType === 1) {
            var tag = ev.target.tagName ? String(ev.target.tagName).toLowerCase() : 'element';
            push('resource', '<' + tag + '> ' + String(ev.target.src || ev.target.href || ''));
            return;
          }
          var err = ev && ev.error;
          var name = (err && err.name) ? String(err.name) : 'Error';
          var msg = (err && err.message != null) ? String(err.message) : (ev && ev.message ? String(ev.message) : 'Script error');
          push('error', name + ': ' + msg);
        } catch (_e1) {}
      }, true);
      window.addEventListener('unhandledrejection', function (ev) {
        try {
          var r = ev && ev.reason;
          push('unhandledrejection', (r && (r.stack || r.message)) || String(r));
        } catch (_e2) {}
      });
    } catch (_e0) {}
  }

  /*
   * F4 早期滚动观察器：
   * 1) 记录页面是否调用 window.scrollTo/scrollBy/scroll（文档级滚动不可恢复）。
   * 2) 隐藏 iframe 的首次布局在第一个 rAF 才可用；此前脚本对 scrollTop/scrollLeft 的同步赋值
   *    会被浏览器忽略。这里暂存无布局元素的值，供 bootstrap 首帧布局后重放。
   */
  function dtShotScrollWatch() {
    try { window.__dtShotDocScroll = false; } catch (_e0) {}
    try {
      var names = ['scrollTo', 'scrollBy', 'scroll'];
      for (var ni = 0; ni < names.length; ni++) {
        (function (name) {
          var orig = window[name];
          if (typeof orig !== 'function') return;
          window[name] = function () {
            try { window.__dtShotDocScroll = true; } catch (_e1) {}
            return orig.apply(window, arguments);
          };
        })(names[ni]);
      }
    } catch (_e2) {}
    try {
      if (typeof Element === 'undefined' || !Element.prototype) return;
      var state = {
        list: [],
        tops: (typeof WeakMap === 'function') ? new WeakMap() : null,
        lefts: (typeof WeakMap === 'function') ? new WeakMap() : null
      };
      try { window.__dtShotPendingScroll = state; } catch (_e3) {}
      var axes = ['scrollTop', 'scrollLeft'];
      for (var ai = 0; ai < axes.length; ai++) {
        (function (axis) {
          var desc = Object.getOwnPropertyDescriptor(Element.prototype, axis);
          if (!desc || typeof desc.get !== 'function' || typeof desc.set !== 'function') return;
          Object.defineProperty(Element.prototype, axis, {
            configurable: true,
            enumerable: desc.enumerable,
            get: desc.get,
            set: function (v) {
              try {
                if (this && this.nodeType === 1) {
                  var lay = false;
                  try {
                    lay = this.clientHeight !== 0 || this.scrollHeight !== 0 || this.clientWidth !== 0 || this.scrollWidth !== 0;
                  } catch (_eL) {}
                  var map = axis === 'scrollTop' ? state.tops : state.lefts;
                  if (!lay) {
                    if (map) map.set(this, v); else if (axis === 'scrollTop') this.__dtPendingScrollTop = v; else this.__dtPendingScrollLeft = v;
                    if (state.list.indexOf(this) < 0 && state.list.length < 500) state.list.push(this);
                  } else if (map) {
                    map.delete(this);
                  } else if (axis === 'scrollTop') {
                    this.__dtPendingScrollTop = undefined;
                  } else {
                    this.__dtPendingScrollLeft = undefined;
                  }
                }
              } catch (_e4) {}
              return desc.set.call(this, v);
            }
          });
        })(axes[ai]);
      }
    } catch (_e5) {}
  }

  /* JS-only 最小 harness（语义对齐 workspace.buildJsHarness / 编辑器预览）：
   * <div id="app"> + classic 内联脚本按序执行；不做 ESM 解析、不提供 require/Node。
   * scripts 是已读取的源码数组（顺序已由调用方排好，入口最后）。 */
  function buildJsHarness(sources) {
    var list = Array.isArray(sources) ? sources : [sources];
    var tags = '';
    for (var i = 0; i < list.length; i++) {
      var code = String(list[i] == null ? '' : list[i]).replace(/<\/script/gi, '<\\/script');
      tags += '<script>' + code + '</script>';
    }
    return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<style>html,body{margin:0;padding:0;font-family:system-ui,-apple-system,sans-serif}' +
      'body{padding:12px;background:#0f1424;color:#e8ecf8}#app{min-height:40px}</style></head>' +
      '<body><div id="app"></div>' + tags + '</body></html>';
  }

  /* 把用户 HTML 包装成截图文档：文档级 doctype/charset + CSP 前置 +（atMs 时）早期动画收集器 + 末尾 bootstrap。
   * 不提供任何回退到克隆 DOM/html2canvas 的路径。 */
  function buildShotDocument(html, cfg) {
    var src = String(html == null ? '' : html);
    if (!src.trim()) throw mkErr(E.EINVAL, 'HTML 内容为空');
    if (src.length > LIMITS.maxDocChars) {
      throw mkErr(E.ELIMIT, 'HTML 过大（' + src.length + ' 字符 > 上限 ' + LIMITS.maxDocChars + '）；请精简内联资源/文件', { chars: src.length, limit: LIMITS.maxDocChars });
    }
    var early = (cfg.atMs !== undefined && cfg.atMs !== null)
      ? ('<script>(' + dtShotEarlyCollector.toString() + ')();<' + '/script>')
      : '';
    var errs = cfg.collectScriptErrors
      ? ('<script>(' + dtShotErrorCollector.toString() + ')();<' + '/script>')
      : '';
    var net = '<script>(' + dtShotNetGuard.toString() + ')();<' + '/script>';
    var watch = '<script>(' + dtShotScrollWatch.toString() + ')();<' + '/script>';
    var doc;
    var dm = /^\s*<!doctype\b[^>]*>/i.exec(src);
    if (dm) {
      doc = src.slice(0, dm[0].length) + '<meta charset="utf-8">' + CSP_META + net + watch + errs + early + src.slice(dm[0].length);
    } else {
      doc = '<!doctype html><meta charset="utf-8">' + CSP_META + net + watch + errs + early + src;
    }
    var cfgJson = JSON.stringify({
      id: cfg.id, width: cfg.width, height: cfg.height, dpr: cfg.dpr,
      settleMs: cfg.settleMs, waitMs: cfg.waitMs, atMs: (cfg.atMs === undefined ? null : cfg.atMs),
      canvasMode: cfg.canvasMode || 'off', collectScriptErrors: cfg.collectScriptErrors === true
    });
    doc += '<script>(' + dtShotBootstrap.toString() + ')(' + cfgJson + ');<' + '/script>';
    if (doc.length > LIMITS.maxDocChars + 100000) {
      throw mkErr(E.ELIMIT, '截图文档过大（包装后 ' + doc.length + ' 字符）；请精简 HTML/内联资源', { chars: doc.length });
    }
    return doc;
  }

  /* ================================================================== *
   * iframe 内 bootstrap（会被 toString 后内联进 srcdoc）
   * 自绘自报：等 load → 构建 drawable 根 → 等字体/稳定 → requestPaint →
   * 重试 drawElementImage → toDataURL → postMessage。
   * ================================================================== */

  function dtShotBootstrap(cfg) {
    function send(payload) {
      try {
        var msg = { __dtShot: 1, id: cfg.id };
        if (payload) {
          for (var k in payload) {
            if (Object.prototype.hasOwnProperty.call(payload, k)) msg[k] = payload[k];
          }
        }
        parent.postMessage(msg, '*');
      } catch (_e) {}
    }
    function fail(code, err) {
      var text = '截图失败';
      try {
        if (err && err.message) text = String(err.message);
        else if (err != null) text = String(err);
      } catch (_e2) {}
      send({ ok: false, code: code || 'EShotFailed', error: text });
    }
    function sleep(ms) {
      return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }
    function raf2() {
      return new Promise(function (resolve) {
        requestAnimationFrame(function () {
          requestAnimationFrame(function () { resolve(); });
        });
      });
    }
    function raf1() {
      return new Promise(function (resolve) {
        try { requestAnimationFrame(function () { resolve(); }); } catch (_e) { resolve(); }
      });
    }
    function waitLoad() {
      return new Promise(function (resolve) {
        if (document.readyState === 'complete') { resolve(); return; }
        var done = false;
        function fin() { if (done) return; done = true; resolve(); }
        try { window.addEventListener('load', fin, { once: true }); } catch (_e) {}
        setTimeout(fin, 4500);
      });
    }
    /* 真实时钟：performance.now（优先）+ document.timeline.currentTime 兜底。
     * 隐藏 iframe 的 setTimeout 可能被节流 2–6 倍，waitMs/settle 不能用单次 setTimeout 计时。 */
    var perfNow = null;
    try { if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') perfNow = performance.now.bind(performance); } catch (_eP) {}
    function nowMs() {
      if (perfNow) { try { return perfNow(); } catch (_eN0) {} }
      try {
        var tl = document.timeline && document.timeline.currentTime;
        if (typeof tl === 'number' && isFinite(tl)) return tl;
      } catch (_eN1) {}
      return Date.now();
    }
    /* 用 rAF/真实时钟等到至少 ms 毫秒，不依赖单次 setTimeout 的触发时刻；rAF 被挂起时用单次兜底计时器。
     * 不会早于目标时间返回（overshoot 只可能由 rAF 帧间隔/节流造成）。 */
    function waitReal(ms) {
      return new Promise(function (resolve) {
        if (!(ms > 0)) { resolve(); return; }
        var start = nowMs();
        var target = start + ms;
        var done = false;
        function fin() { if (done) return; done = true; resolve(); }
        function tick() {
          if (done) return;
          if (nowMs() >= target) { fin(); return; }
          try { requestAnimationFrame(tick); } catch (_eW0) { try { setTimeout(tick, 16); } catch (_eW1) { fin(); } }
        }
        try { requestAnimationFrame(tick); } catch (_eW2) { try { setTimeout(tick, 16); } catch (_eW3) { fin(); } }
        try { setTimeout(function () { if (done) return; if (nowMs() >= target) fin(); else tick(); }, ms + 80); } catch (_eW4) {}
      });
    }
    function px(v) {
      var n = parseFloat(v);
      return isFinite(n) ? n : 0;
    }
    function isTransparent(c) {
      return !c || c === 'transparent' || c === 'rgba(0, 0, 0, 0)' || c === 'rgba(0,0,0,0)';
    }

    /* 遍历元素（含 open Shadow DOM）；scope 可为 Element/Document/ShadowRoot。 */
    function eachElement(scope, fn) {
      var list;
      try { list = scope && scope.querySelectorAll ? scope.querySelectorAll('*') : []; } catch (_e0) { list = []; }
      for (var i = 0; i < list.length; i++) {
        var el = list[i];
        try { fn(el); } catch (_e1) {}
        try { if (el.shadowRoot) eachElement(el.shadowRoot, fn); } catch (_e2) {}
      }
    }

    /* F4 滚动保存/恢复：元素级（含 open shadow）+ 文档滚动标记。 */
    function scrollKeeper(doc) {
      var saved = [];
      var restoredCount = 0;
      var docScrolled = false;
      function findRec(el) {
        for (var i = 0; i < saved.length; i++) if (saved[i].el === el) return saved[i];
        return null;
      }
      function isDocScroller(el) {
        try { return el === doc.documentElement || el === doc.body || el === doc.scrollingElement; } catch (_e) { return false; }
      }
      function captureElement(el, all, out) {
        if (!el || el.nodeType !== 1 || isDocScroller(el)) return;
        var top = 0, left = 0, sh = 0, sw = 0, ch = 0, cw = 0;
        try {
          top = Number(el.scrollTop) || 0; left = Number(el.scrollLeft) || 0;
          sh = Number(el.scrollHeight) || 0; sw = Number(el.scrollWidth) || 0;
          ch = Number(el.clientHeight) || 0; cw = Number(el.clientWidth) || 0;
        } catch (_e1) { return; }
        var scrollable = sh > ch + 1 || sw > cw + 1 || top !== 0 || left !== 0;
        if (!scrollable) return;
        var rec = findRec(el);
        if (rec) {
          if (all) { rec.top = top; rec.left = left; }
        } else {
          rec = { el: el, top: top, left: left, counted: false };
          saved.push(rec);
        }
        if (out && out.indexOf(rec) < 0) out.push(rec);
      }
      function detectDocScroll() {
        var se = doc.scrollingElement || doc.documentElement;
        try { if (window.__dtShotDocScroll === true) docScrolled = true; } catch (_eW) {}
        try {
          if (Number(window.scrollY || window.pageYOffset) || Number(window.scrollX || window.pageXOffset)) docScrolled = true;
        } catch (_e2) {}
        try {
          if (se && (Number(se.scrollTop) || Number(se.scrollLeft))) docScrolled = true;
        } catch (_e3) {}
      }
      function saveAll() {
        eachElement(doc, function (el) { captureElement(el, true, null); });
        detectDocScroll();
      }
      function saveSubtree(node) {
        var out = [];
        if (!node || node.nodeType !== 1) return out;
        captureElement(node, false, out);
        eachElement(node, function (el) { captureElement(el, false, out); });
        return out;
      }
      function restoreList(recs, onlyZero) {
        for (var i = 0; i < recs.length; i++) {
          var rec = recs[i];
          var el = rec.el;
          if (!el || el.nodeType !== 1) continue;
          try { if (el.isConnected === false) continue; } catch (_e4) {}
          try {
            var curT = Number(el.scrollTop) || 0;
            var curL = Number(el.scrollLeft) || 0;
            if (rec.top !== 0 && (!onlyZero || curT === 0)) el.scrollTop = rec.top;
            if (rec.left !== 0 && (!onlyZero || curL === 0)) el.scrollLeft = rec.left;
            if (!rec.counted && (rec.top !== 0 || rec.left !== 0)) {
              var afterT = Number(el.scrollTop) || 0;
              var afterL = Number(el.scrollLeft) || 0;
              if ((rec.top === 0 || afterT === rec.top) && (rec.left === 0 || afterL === rec.left)) {
                rec.counted = true;
                restoredCount++;
              }
            }
          } catch (_e5) {}
        }
      }
      return {
        saveAll: saveAll,
        saveSubtree: saveSubtree,
        restoreAll: function (onlyZero) { restoreList(saved, onlyZero); },
        restoreList: restoreList,
        finish: function () {
          detectDocScroll();
          return { restored: restoredCount, documentScroll: 'unsupported', documentScrolled: docScrolled };
        }
      };
    }

    function applyPendingScroll() {
      try {
        var state = window.__dtShotPendingScroll;
        var list = state && state.list;
        if (!list || !list.length) return;
        for (var i = 0; i < list.length; i++) {
          var el = list[i];
          if (!el || el.nodeType !== 1) continue;
          try {
            var top = state.tops ? state.tops.get(el) : el.__dtPendingScrollTop;
            var left = state.lefts ? state.lefts.get(el) : el.__dtPendingScrollLeft;
            if (top !== undefined) el.scrollTop = top;
            if (left !== undefined) el.scrollLeft = left;
          } catch (_e1) {}
        }
        list.length = 0;
        if (typeof WeakMap === 'function') {
          state.tops = new WeakMap();
          state.lefts = new WeakMap();
        }
      } catch (_e0) {}
    }

    function collectCanvases(root) {
      var list = [];
      eachElement(root, function (el) {
        try { if (el.tagName && String(el.tagName).toLowerCase() === 'canvas') list.push(el); } catch (_e) {}
      });
      return list;
    }

    function waitImage(img) {
      return new Promise(function (resolve) {
        var done = false;
        function fin() { if (done) return; done = true; resolve(); }
        try {
          if (img.complete) { fin(); return; }
          img.addEventListener('load', fin, { once: true });
          img.addEventListener('error', fin, { once: true });
        } catch (_e) {}
        try { setTimeout(fin, 1200); } catch (_e2) {}
      });
    }

    /* F1 canvasMode=convert：只转 2D canvas；WebGL/tainted/异常保留原元素并记 skipped。 */
    async function convertCanvases(root) {
      var canvases = collectCanvases(root);
      var info = { found: canvases.length, converted: 0, skipped: [] };
      var imgs = [];
      for (var ci = 0; ci < canvases.length; ci++) {
        var c = canvases[ci];
        var reason = '', detail = '';
        if (!c.parentNode) { info.skipped.push({ reason: 'detached' }); continue; }
        var ctx2 = null;
        try { ctx2 = c.getContext ? c.getContext('2d') : null; } catch (e0) {
          reason = 'error'; detail = String((e0 && e0.message) || e0);
        }
        if (!reason && !ctx2) {
          var gl = null;
          try { gl = c.getContext('webgl2') || c.getContext('webgl') || c.getContext('experimental-webgl'); } catch (_e1) {}
          reason = gl ? 'webgl' : 'no-2d';
        }
        var dataUrl = null;
        if (!reason) {
          try { dataUrl = c.toDataURL('image/png'); } catch (e2) {
            reason = ((e2 && e2.name) === 'SecurityError') ? 'tainted' : 'error';
            detail = String((e2 && e2.message) || e2);
          }
          if (!reason && (typeof dataUrl !== 'string' || dataUrl.indexOf('data:image/png') !== 0)) {
            reason = 'encode'; detail = 'toDataURL 未返回 PNG data URL';
          }
        }
        if (reason) {
          var sk = { reason: reason };
          try { if (c.id) sk.id = String(c.id); } catch (_e3) {}
          if (detail) sk.detail = String(detail).slice(0, 160);
          info.skipped.push(sk);
          continue;
        }
        try {
          var img = document.createElement('img');
          try { img.width = c.width || 0; img.height = c.height || 0; } catch (_e4) {}
          img.alt = '';
          img.decoding = 'sync';
          img.setAttribute('data-dt-canvas-converted', '1');
          var cs = window.getComputedStyle(c);
          var props = ['display', 'position', 'top', 'right', 'bottom', 'left', 'zIndex', 'float', 'clear', 'verticalAlign', 'boxSizing',
            'width', 'height', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
            'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
            'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
            'borderTopStyle', 'borderRightStyle', 'borderBottomStyle', 'borderLeftStyle',
            'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor',
            'borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomLeftRadius', 'borderBottomRightRadius',
            'boxShadow', 'background', 'backgroundColor', 'backgroundImage', 'backgroundSize', 'backgroundPosition',
            'backgroundRepeat', 'backgroundClip', 'backgroundOrigin', 'opacity', 'transform', 'transformOrigin',
            'transformStyle', 'perspective', 'perspectiveOrigin', 'filter', 'backdropFilter', 'objectFit', 'objectPosition',
            'overflow', 'overflowX', 'overflowY', 'clipPath', 'mixBlendMode', 'visibility', 'imageRendering',
            'flexGrow', 'flexShrink', 'flexBasis', 'alignSelf', 'justifySelf', 'order', 'gridColumn', 'gridRow',
            'gridArea', 'placeSelf', 'aspectRatio'];
          for (var pi = 0; pi < props.length; pi++) {
            var pn = props[pi];
            var pv = cs[pn];
            if (pv != null && pv !== '') {
              try { img.style[pn] = pv; } catch (_e5) {}
            }
          }
          img.src = dataUrl;
          c.parentNode.insertBefore(img, c);
          try { c.style.display = 'none'; } catch (_e6) {}
          info.converted++;
          imgs.push(img);
        } catch (e7) {
          var sk2 = { reason: 'error' };
          var d7 = String((e7 && e7.message) || e7).slice(0, 160);
          if (d7) sk2.detail = d7;
          info.skipped.push(sk2);
        }
      }
      if (imgs.length) {
        try {
          await Promise.race([
            Promise.all(imgs.map(function (img) { return waitImage(img); })),
            waitReal(1500)
          ]);
        } catch (_e8) {}
      }
      return info;
    }

    /* 把 body 子节点搬进 canvas 直接子节点 drawable 根，并复制 body/html 计算样式。
     * syncStyles 可在 atMs 暂停动画后再同步一次 body 自身被动画/过渡影响的样式。 */
    function buildDrawableRoot(doc) {
      var de = doc.documentElement;
      var body = doc.body;
      if (!body) throw new Error('截图文档没有 body');

      var canvas = doc.createElement('canvas');
      canvas.width = Math.round(cfg.width * cfg.dpr);
      canvas.height = Math.round(cfg.height * cfg.dpr);
      canvas.setAttribute('content', 'drawable');
      canvas.setAttribute('layoutsubtree', '');
      canvas.setAttribute('aria-hidden', 'true');
      canvas.style.cssText = 'position:fixed;left:0;top:0;display:block;border:0;margin:0;padding:0;';

      var root = doc.createElement('div');
      root.id = '__dt_shot_root';
      root.setAttribute('drawable', '');
      root.setAttribute('aria-hidden', 'true');
      var st = root.style;

      function syncStyles() {
        var bcs = window.getComputedStyle(body);
        var hcs = window.getComputedStyle(de);
        var bgColor = bcs.backgroundColor;
        var bgImage = bcs.backgroundImage;
        var bgSize = bcs.backgroundSize;
        var bgPos = bcs.backgroundPosition;
        var bgRepeat = bcs.backgroundRepeat;
        var bgOrigin = bcs.backgroundOrigin;
        var bgClip = bcs.backgroundClip;
        if (isTransparent(bgColor) && (!bgImage || bgImage === 'none')) {
          bgColor = hcs.backgroundColor;
          bgImage = hcs.backgroundImage;
          bgSize = hcs.backgroundSize;
          bgPos = hcs.backgroundPosition;
          bgRepeat = hcs.backgroundRepeat;
          bgOrigin = hcs.backgroundOrigin;
          bgClip = hcs.backgroundClip;
        }
        st.width = cfg.width + 'px';
        st.height = cfg.height + 'px';
        st.boxSizing = 'border-box';
        st.overflow = 'hidden';
        st.margin = '0';
        st.position = 'relative';
        /* body 的 margin+padding 折进根容器 padding：内容起点/可用宽度与 body 内容盒一致。 */
        st.paddingTop = (px(bcs.marginTop) + px(bcs.paddingTop)) + 'px';
        st.paddingRight = (px(bcs.marginRight) + px(bcs.paddingRight)) + 'px';
        st.paddingBottom = (px(bcs.marginBottom) + px(bcs.paddingBottom)) + 'px';
        st.paddingLeft = (px(bcs.marginLeft) + px(bcs.paddingLeft)) + 'px';
        /* 背景：body 背景（无则 html 背景）铺满整个截图视口（与浏览器根背景传播一致）。 */
        st.backgroundColor = bgColor || 'transparent';
        st.backgroundImage = bgImage || 'none';
        st.backgroundSize = bgSize || 'auto';
        st.backgroundPosition = bgPos || '0% 0%';
        st.backgroundRepeat = bgRepeat || 'repeat';
        st.backgroundOrigin = bgOrigin || 'padding-box';
        st.backgroundClip = bgClip || 'border-box';
        var props = ['display', 'flexDirection', 'flexWrap', 'justifyContent', 'alignItems', 'alignContent',
          'alignSelf', 'gap', 'rowGap', 'columnGap', 'gridTemplateColumns', 'gridTemplateRows', 'gridAutoFlow',
          'gridAutoRows', 'gridAutoColumns', 'justifyItems', 'textAlign', 'textAlignLast', 'direction',
          'whiteSpace', 'textTransform', 'textIndent', 'letterSpacing', 'wordSpacing', 'wordBreak', 'overflowWrap',
          'color', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant', 'lineHeight', 'fontStretch'];
        for (var i = 0; i < props.length; i++) {
          var name = props[i];
          var val = bcs[name];
          if (val != null && val !== '') {
            try { st[name] = val; } catch (_eP) {}
          }
        }
        if (!/^(block|flex|grid|flow-root|table|inline-block)$/.test(String(st.display || ''))) st.display = 'block';
        if (!st.color) st.color = bcs.color;
      }

      syncStyles();
      var nodes = Array.prototype.slice.call(body.childNodes);
      for (var j = 0; j < nodes.length; j++) root.appendChild(nodes[j]);
      canvas.appendChild(root);

      /* 让 html/body 不再制造滚动/背景（背景已复制到根容器）；!important 防止用户样式把画布挤开。 */
      try {
        var ov = doc.createElement('style');
        ov.textContent = 'html,body{margin:0!important;padding:0!important;overflow:hidden!important;background:transparent!important;}';
        (doc.head || de).appendChild(ov);
      } catch (_eS) {}
      body.appendChild(canvas);
      return { canvas: canvas, root: root, syncStyles: syncStyles };
    }

    async function run() {
      try {
        var tStart = nowMs();
        await waitLoad();
        var tAfterLoad = nowMs();
        var doc = document;
        if (typeof CanvasRenderingContext2D === 'undefined' || !CanvasRenderingContext2D.prototype ||
            typeof CanvasRenderingContext2D.prototype.drawElementImage !== 'function' ||
            typeof HTMLCanvasElement === 'undefined' || !HTMLCanvasElement.prototype ||
            typeof HTMLCanvasElement.prototype.requestPaint !== 'function') {
          fail('EUNSUPPORTED', '当前浏览器缺少 HTML-in-Canvas API（drawElementImage/requestPaint）');
          return;
        }
        /* 等首帧布局：隐藏 iframe 在 load 时布局盒尚为 0；一帧后同步 scrollTop 才算数。
         * 解析期/首帧前被浏览器忽略的 scrollTop 赋值由 dtShotScrollWatch 暂存，这里重放。 */
        try { await raf1(); } catch (_eLayout) {}
        applyPendingScroll();
        var scrolls = scrollKeeper(doc);
        /* F4：搬节点前保存可滚动元素位置（含 open Shadow DOM）；文档整体滚动另记 warning。 */
        scrolls.saveAll();
        var built = buildDrawableRoot(doc);
        var canvas = built.canvas;
        var root = built.root;
        scrolls.restoreAll(false);
        /* waitMs/钩子期间页面可能把新节点 append 到 body；统一搬进截图根再绘制。 */
        function sweepBody() {
          var nodes = Array.prototype.slice.call(doc.body.childNodes);
          var movedScroll = [];
          for (var si = 0; si < nodes.length; si++) {
            var n = nodes[si];
            if (n === canvas || n === root) continue;
            movedScroll = movedScroll.concat(scrolls.saveSubtree(n));
            try { root.appendChild(n); } catch (_eSweep) {}
          }
          if (movedScroll.length) scrolls.restoreList(movedScroll, false);
        }
        try {
          if (doc.fonts && doc.fonts.ready && typeof doc.fonts.ready.then === 'function') {
            await Promise.race([doc.fonts.ready, waitReal(2500)]);
          }
        } catch (_eF) {}
        var tAfterFonts = nowMs();
        try { await waitReal(cfg.settleMs || 0); } catch (_eW) {}
        var tAfterSettle = nowMs();
        scrolls.restoreAll(true);
        /* 真实等待（推进 setTimeout/JS/异步渲染）；用真实时钟 + rAF 判定，不依赖被节流的单次 setTimeout。
         * atMs 不会推进定时器/JS 时间；两者同传时先 waitMs 再 atMs。 */
        if (cfg.waitMs && cfg.waitMs > 0) {
          try { await waitReal(cfg.waitMs); } catch (_eW2) {}
        }
        var tAfterWait = nowMs();
        sweepBody();
        var tAfterHook = tAfterWait;
        var tAfterSeek = tAfterWait;
        var animInfo = null;
        if (cfg.atMs != null) {
          animInfo = {
            requestedAtMs: cfg.atMs,
            getAnimationsSupported: (typeof doc.getAnimations === 'function'),
            found: 0, cssSeeked: 0, waapiSeeked: 0, smilSeeked: 0, failed: 0, addedOnSecondPass: 0,
            smilFound: 0, smilFailed: 0,
            pageSeek: { defined: false, called: false, ok: false, timedOut: false, returnedPromise: false, takesCSS: false, error: null },
            cssSkipped: false,
            atMsApplied: 0, warnings: [], warning: null, error: null
          };
          var ps = animInfo.pageSeek;
          /* 1) 页面 seek 钩子（GSAP/自定义 JS/Canvas）：每次 capture 只调一次；只 await 原生 Promise
           *    （忽略 GSAP timeline 等 thenable，避免永不 settle）；超时约 800ms；抛错/超时 warning 后继续。 */
          var hookFn = null;
          try { hookFn = window.__screenshotSeek; } catch (_eH0) { hookFn = null; }
          if (typeof hookFn === 'function') {
            ps.defined = true;
            ps.takesCSS = hookFn.takesCSS === true;
            ps.called = true;
            var hookRet;
            var hookThrew = false;
            try {
              hookRet = hookFn.call(window, cfg.atMs);
            } catch (eH1) {
              hookThrew = true;
              ps.error = '页面 __screenshotSeek 抛出错误：' + ((eH1 && eH1.message) || eH1);
            }
            if (!hookThrew) {
              var hookIsPromise = false;
              try {
                hookIsPromise = !!(hookRet && ((typeof Promise !== 'undefined' && hookRet instanceof Promise) || Object.prototype.toString.call(hookRet) === '[object Promise]'));
              } catch (_eH2) { hookIsPromise = false; }
              if (hookIsPromise) {
                ps.returnedPromise = true;
                var hookSettled = false;
                try {
                  await Promise.race([
                    Promise.resolve(hookRet).then(
                      function () { hookSettled = true; },
                      function (eH3) {
                        hookSettled = true;
                        ps.error = '页面 __screenshotSeek 返回的 Promise 失败：' + ((eH3 && eH3.message) || eH3);
                      }
                    ),
                    waitReal(800).then(function () {
                      if (!hookSettled) { ps.timedOut = true; ps.error = '页面 __screenshotSeek 超时（800ms）'; }
                    })
                  ]);
                } catch (_eH4) {}
              }
              ps.ok = !ps.error && !ps.timedOut;
            }
          }
          tAfterHook = nowMs();
          /* 2) 钩子可能新增 DOM；搬进截图根后再 seek（移动可能让 CSS 动画重启，所以 seek 放在移动之后）。 */
          sweepBody();
          try { built.syncStyles(); } catch (_eS0) {}
          var skipCss = !!(ps.ok && ps.takesCSS === true);
          animInfo.cssSkipped = skipCss;
          var seenAnims = [];
          var seenSvgs = [];
          function readAnims() {
            var arr = [];
            var rec = null;
            try { rec = window.__dtShotAnim; } catch (_eR0) { rec = null; }
            if (rec && rec.set && rec.set.length) {
              for (var ri = 0; ri < rec.set.length; ri++) arr.push(rec.set[ri]);
            }
            try {
              if (typeof doc.getAnimations === 'function') {
                var cur = doc.getAnimations() || [];
                for (var ci = 0; ci < cur.length; ci++) if (arr.indexOf(cur[ci]) < 0) arr.push(cur[ci]);
              }
            } catch (eR1) {
              animInfo.error = 'getAnimations 失败：' + ((eR1 && eR1.message) || eR1);
            }
            return arr;
          }
          function isCssAnim(a) {
            try {
              if (typeof CSSAnimation !== 'undefined' && a instanceof CSSAnimation) return true;
              if (typeof CSSTransition !== 'undefined' && a instanceof CSSTransition) return true;
              var cn = (a && a.constructor && a.constructor.name) ? String(a.constructor.name) : '';
              if (cn === 'CSSAnimation' || cn === 'CSSTransition') return true;
            } catch (_eK) {}
            return false;
          }
          function animEndMs(a) {
            try {
              var eff = a && a.effect;
              if (!eff) return null;
              if (typeof eff.getComputedTiming === 'function') {
                var ct = eff.getComputedTiming();
                if (ct && typeof ct.endTime === 'number' && isFinite(ct.endTime)) return ct.endTime;
              }
              if (typeof eff.getTiming === 'function') {
                var tm = eff.getTiming();
                var delay = Number(tm.delay) || 0;
                var dur = Number(tm.duration);
                var iter = Number(tm.iterations);
                if (isFinite(dur) && isFinite(iter)) return delay + dur * iter + (Number(tm.endDelay) || 0);
              }
            } catch (_eE) {}
            return null;
          }
          /* 端点：atMs 是动画本地时间（含 delay）；fill:none 在 endTime 会变 none → clamp 到 [0, endTime-1] 保留结束帧。 */
          function targetTime(a, atMs) {
            var end = animEndMs(a);
            if (end != null && end > 0) {
              if (atMs < 0) return 0;
              if (atMs >= end) return Math.max(0, end - 1);
              return atMs;
            }
            return atMs < 0 ? 0 : atMs;
          }
          function seekAnimations(doSeek) {
            var list = readAnims();
            var added = 0;
            for (var ai = 0; ai < list.length; ai++) {
              var a = list[ai];
              if (!a || seenAnims.indexOf(a) >= 0) continue;
              var eligible = true;
              try {
                if (a.playState === 'idle') eligible = false;
                else if (a.effect && a.effect.target && a.effect.target.isConnected === false) eligible = false;
              } catch (_eA0) {}
              if (!eligible) continue;
              seenAnims.push(a);
              animInfo.found++;
              added++;
              if (!doSeek) continue;
              try {
                if (typeof a.pause === 'function') a.pause();
                a.currentTime = targetTime(a, cfg.atMs);
                if (isCssAnim(a)) animInfo.cssSeeked++;
                else animInfo.waapiSeeked++;
              } catch (_eA1) { animInfo.failed++; }
            }
            return added;
          }
          function seekSmil() {
            var svgs = [];
            try { svgs = doc.querySelectorAll('svg') || []; } catch (_eSvg0) { svgs = []; }
            for (var vi = 0; vi < svgs.length; vi++) {
              var svg = svgs[vi];
              if (!svg || seenSvgs.indexOf(svg) >= 0) continue;
              var hasSmil = false;
              try { hasSmil = !!(svg.querySelector && svg.querySelector('animate, animateTransform, animateMotion, set, animateColor')); } catch (_eSvg1) { hasSmil = false; }
              if (!hasSmil) continue;
              seenSvgs.push(svg);
              animInfo.smilFound++;
              try {
                if (typeof svg.pauseAnimations === 'function' && typeof svg.setCurrentTime === 'function') {
                  svg.pauseAnimations();
                  svg.setCurrentTime(cfg.atMs / 1000);
                  animInfo.smilSeeked++;
                } else {
                  animInfo.smilFailed++;
                }
              } catch (_eSvg2) { animInfo.smilFailed++; }
            }
          }
          seekAnimations(!skipCss);
          seekSmil();
          try { built.syncStyles(); } catch (_eS1) {}
          await raf2();
          /* 有些动画/节点在 rAF/钩子之后才创建：再扫一遍（不重复处理已见过的）。 */
          sweepBody();
          var lateAnims = seekAnimations(!skipCss);
          seekSmil();
          animInfo.addedOnSecondPass = lateAnims;
          try { built.syncStyles(); } catch (_eS2) {}
          await raf2();
          tAfterSeek = nowMs();
          animInfo.atMsApplied = animInfo.cssSeeked + animInfo.waapiSeeked + animInfo.smilSeeked;
          var warns = [];
          if (animInfo.error) warns.push(String(animInfo.error));
          if (!animInfo.getAnimationsSupported && animInfo.cssSeeked === 0 && animInfo.waapiSeeked === 0 && !skipCss) warns.push('当前浏览器不支持 document.getAnimations()（CSS/WAAPI 动画未 seek）');
          if (ps.error) warns.push(String(ps.error));
          if (!skipCss && animInfo.found === 0 && animInfo.smilFound === 0) {
            warns.push(ps.ok
              ? '未找到可 seek 的 CSS/WAAPI/SMIL 动画；已调用页面钩子 __screenshotSeek（JS/Canvas 动画由页面钩子负责；JS 动画不会自动快进，必要时用 waitMs）'
              : '未找到可 seek 的 CSS/WAAPI/SMIL 动画；JS 动画（rAF/setTimeout/GSAP/Canvas）不会自动快进，请用 waitMs 或页面钩子 window.__screenshotSeek(ms)');
          }
          if (animInfo.failed > 0) warns.push(animInfo.failed + ' 个 CSS/WAAPI 动画 seek 失败');
          if (animInfo.smilFailed > 0) warns.push(animInfo.smilFailed + ' 个 SMIL 动画 seek 失败');
          animInfo.warnings = warns;
          animInfo.warning = warns.length ? warns.join('；') : null;
        } else {
          await raf2();
        }
        var canvasInfo = { found: 0, converted: 0, skipped: [] };
        if (cfg.canvasMode === 'convert') {
          try {
            canvasInfo = await convertCanvases(root);
          } catch (eCanvas) {
            canvasInfo = { found: 0, converted: 0, skipped: [{ reason: 'error', detail: String((eCanvas && eCanvas.message) || eCanvas).slice(0, 160) }] };
          }
        } else {
          try { canvasInfo.found = collectCanvases(root).length; } catch (_eCanvasCount) {}
        }
        scrolls.restoreAll(true);
        try { canvas.requestPaint(); } catch (_eR) {}
        await waitReal(60);
        var tAfterPaintWait = nowMs();
        var ctx = canvas.getContext('2d');
        if (!ctx) { fail('EShotFailed', '无法获取 2D 上下文'); return; }
        var drawn = false;
        var lastErr = null;
        var attempts = 0;
        for (var i = 0; i < 30 && !drawn; i++) {
          attempts = i + 1;
          try {
            ctx.reset();
            ctx.scale(cfg.dpr, cfg.dpr);
            ctx.drawElementImage(root, 0, 0);
            drawn = true;
          } catch (e) {
            lastErr = e;
            if (i > 0 && i % 3 === 0) {
              try { canvas.requestPaint(); } catch (_eP2) {}
            }
            await waitReal(80);
          }
        }
        if (!drawn) {
          fail('EShotFailed', 'drawElementImage 失败：' +
            ((lastErr && lastErr.name ? lastErr.name + ': ' : '') + (lastErr && lastErr.message ? lastErr.message : '未知错误')));
          return;
        }
        var dataUrl;
        try {
          dataUrl = canvas.toDataURL('image/png');
        } catch (eT) {
          fail('EShotFailed', 'toDataURL 失败：' + ((eT && eT.message) || eT));
          return;
        }
        if (typeof dataUrl !== 'string' || dataUrl.indexOf('data:image/png') !== 0) {
          fail('EShotFailed', 'toDataURL 未返回 PNG data URL');
          return;
        }
        var tAfterDraw = nowMs();
        var timing = {
          loadMs: Math.round(tAfterLoad - tStart),
          fontsMs: Math.round(tAfterFonts - tAfterLoad),
          settleMs: cfg.settleMs,
          settleElapsedMs: Math.round(tAfterSettle - tAfterFonts),
          waitMs: cfg.waitMs,
          waitElapsedMs: Math.round(tAfterWait - tAfterSettle),
          pageSeekMs: Math.round(tAfterHook - tAfterWait),
          seekMs: Math.round(tAfterSeek - tAfterHook),
          paintWaitMs: Math.round(tAfterPaintWait - tAfterSeek),
          drawMs: Math.round(tAfterDraw - tAfterPaintWait),
          totalMs: Math.round(tAfterDraw - tStart)
        };
        var scrollInfo = scrolls.finish();
        var allWarnings = [];
        if (animInfo && Array.isArray(animInfo.warnings)) allWarnings = animInfo.warnings.slice();
        if (scrollInfo.documentScrolled) {
          allWarnings.push('页面整体滚动（document/window，window.scrollTo）无法恢复：截图从截图根顶部绘制；请改用内部滚动容器或调整截图尺寸/内容位置');
        }
        if (canvasInfo.skipped && canvasInfo.skipped.length) {
          var reasonCounts = {};
          for (var qi = 0; qi < canvasInfo.skipped.length; qi++) {
            var rk = String(canvasInfo.skipped[qi].reason || 'error');
            reasonCounts[rk] = (reasonCounts[rk] || 0) + 1;
          }
          var reasonParts = [];
          for (var rkey in reasonCounts) {
            if (Object.prototype.hasOwnProperty.call(reasonCounts, rkey)) reasonParts.push(rkey + '×' + reasonCounts[rkey]);
          }
          allWarnings.push('canvasMode=convert：' + canvasInfo.found + ' 个 canvas 中转换 ' + canvasInfo.converted +
            ' 个，跳过 ' + canvasInfo.skipped.length + ' 个（' + reasonParts.join('、') + '），已保留原元素');
        }
        var scriptErrors = [];
        try {
          if (Array.isArray(window.__dtShotErrors)) scriptErrors = window.__dtShotErrors.slice(0, 20);
        } catch (_eScrErr) {}
        if (scriptErrors.length) {
          var errTexts = [];
          for (var ei = 0; ei < scriptErrors.length && ei < 3; ei++) {
            errTexts.push(String(scriptErrors[ei].message || '').slice(0, 160));
          }
          allWarnings.push('JS/scripts 执行错误 ' + scriptErrors.length + ' 个：' + errTexts.join('；') +
            '（ESM import/export 与 require/Node 不会被解析或加载；截图仍为当前帧）');
        }
        send({
          ok: true, dataUrl: dataUrl, width: canvas.width, height: canvas.height, attempts: attempts,
          animation: animInfo, timing: timing, warnings: allWarnings,
          canvas: canvasInfo, canvasMode: cfg.canvasMode || 'off',
          scrollRestored: scrollInfo.restored, documentScroll: scrollInfo.documentScroll,
          scriptErrors: scriptErrors
        });
      } catch (e) {
        fail('EShotFailed', e);
      }
    }
    run();
  }

  /* ================================================================== *
   * 捕获：新建 iframe → 等自上报 → 校验 → 清理
   * ================================================================== */

  var captureTail = Promise.resolve();
  var activeShot = null;

  function serialize(task) {
    var run = captureTail.then(task, task);
    captureTail = run.then(function () {}, function () {});
    return run;
  }

  function workspaceService() {
    if (typeof DT.workspace === 'object' && DT.workspace && typeof DT.workspace.read === 'function') return DT.workspace;
    return null;
  }

  /* 工作区根提示（Agent 会话绑定的 rootPath）；用于 path 输入与相对资源内联的根边界。 */
  function normalizeRootHint(input) {
    var s = (input === undefined || input === null) ? '/' : String(input).trim();
    if (!s) s = '/';
    if (s.charAt(0) !== '/') s = '/' + s;
    var parts = s.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!p || p === '.') continue;
      if (p === '..') {
        if (!out.length) throw mkErr(E.EROOT, '工作区根路径不能越出空间根: ' + s);
        out.pop();
      } else out.push(p);
    }
    return out.length ? '/' + out.join('/') : '/';
  }

  function normalizeInRoot(input, rootPath) {
    var root = normalizeRootHint(rootPath);
    var s = String(input == null ? '' : input).trim().replace(/\\/g, '/');
    if (!s) throw mkErr(E.EINVAL, 'path 必须是非空字符串', { field: 'path' });
    if (s.indexOf('\u0000') !== -1) throw mkErr(E.EINVAL, 'path 不能包含 NUL 字符', { field: 'path' });
    var raw = s.charAt(0) === '/' ? s : ((root === '/' ? '' : root) + '/' + s);
    var parts = raw.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!p || p === '.') continue;
      if (p === '..') {
        if (!out.length) throw mkErr(E.EROOT, 'path 越出工作区根: ' + input, { field: 'path', path: input });
        out.pop();
      } else out.push(p);
    }
    var abs = out.length ? '/' + out.join('/') : '/';
    if (root !== '/' && abs !== root && abs.indexOf(root + '/') !== 0) {
      throw mkErr(E.EROOT, 'path 越出当前会话工作区根（' + root + '）: ' + input, {
        field: 'path', path: input, rootPath: root, reason: 'workspace_root_escape'
      });
    }
    return abs;
  }

  var JS_EXT_RE = /\.(js|mjs|cjs)$/i;
  var HTML_EXT_RE = /\.html?$/i;

  function normalizeScriptsList(opts, rootPath) {
    if (opts.scripts === undefined || opts.scripts === null) return null;
    if (!Array.isArray(opts.scripts)) throw mkErr(E.EINVAL, 'scripts 必须是 classic JS 路径数组', { field: 'scripts' });
    if (opts.scripts.length > LIMITS.maxScripts) {
      throw mkErr(E.EINVAL, 'scripts 数量过多（上限 ' + LIMITS.maxScripts + '）', { field: 'scripts' });
    }
    var out = [];
    for (var i = 0; i < opts.scripts.length; i++) {
      var s = opts.scripts[i];
      if (typeof s !== 'string' || !s.trim()) {
        throw mkErr(E.EINVAL, 'scripts[' + i + '] 必须是非空字符串路径', { field: 'scripts' });
      }
      if (!JS_EXT_RE.test(s.trim())) {
        throw mkErr(E.EINVAL, 'scripts 只支持 classic JS 文件（.js/.mjs/.cjs）: ' + s, { field: 'scripts' });
      }
      out.push(normalizeInRoot(s, rootPath));
    }
    return out;
  }

  async function resolveSource(opts) {
    var hasHtml = opts.html !== undefined && opts.html !== null;
    var hasPath = opts.path !== undefined && opts.path !== null;
    var hasScripts = opts.scripts !== undefined && opts.scripts !== null &&
      !(Array.isArray(opts.scripts) && opts.scripts.length === 0);
    if (hasHtml && hasPath) throw mkErr(E.EINVAL, 'html 与 path 只能二选一');
    if (!hasHtml && !hasPath && !hasScripts) {
      throw mkErr(E.EINVAL, '需要 html（自包含 HTML 字符串）或 path（工作区 .html/.js 路径）或 scripts（classic JS 数组）');
    }
    if (hasHtml) {
      if (hasScripts) throw mkErr(E.EINVAL, 'scripts 只能用于 JS-only 入口（path=.js/.mjs/.cjs 或仅 scripts），不能与 html 同用');
      if (typeof opts.html !== 'string' || !opts.html.trim()) throw mkErr(E.EINVAL, 'html 必须是非空字符串');
      if (opts.html.length > LIMITS.maxSourceChars) {
        throw mkErr(E.ELIMIT, 'html 过大（' + opts.html.length + ' 字符 > 上限 ' + LIMITS.maxSourceChars + '）；请先写入工作区再用 path，或精简 HTML', {
          chars: opts.html.length, limit: LIMITS.maxSourceChars
        });
      }
      return { kind: 'html', html: opts.html, htmlBytes: opts.html.length };
    }
    var rootPath = normalizeRootHint(opts.rootPath);
    if (hasPath && (typeof opts.path !== 'string' || !opts.path.trim())) throw mkErr(E.EINVAL, 'path 必须是非空字符串');
    if (!hasPath && !hasScripts) throw mkErr(E.EINVAL, '需要 path（工作区 .html/.js 路径）或 scripts（classic JS 数组）');
    if (!hasPath && hasScripts) {
      if (!opts.scripts.length) throw mkErr(E.EINVAL, 'scripts 不能为空；请提供 .js 入口或 scripts 数组');
    }
    var rawPath = hasPath ? String(opts.path).trim() : '';
    var isHtmlPath = hasPath && HTML_EXT_RE.test(rawPath);
    var isJsPath = hasPath && JS_EXT_RE.test(rawPath);
    if (hasPath && !isHtmlPath && !isJsPath) {
      throw mkErr(E.EINVAL, 'path 只支持 .html/.htm 或 classic JS 入口（.js/.mjs/.cjs）；CSS/MD 等请先包成 HTML，或传 html', { path: opts.path });
    }
    if (isHtmlPath && hasScripts) {
      throw mkErr(E.EINVAL, 'scripts 只能用于 JS-only 入口；HTML 多文件请在 HTML 里用 <script src>（相对资源由 composeHtml 内联）', { field: 'scripts' });
    }
    var scriptPaths = normalizeScriptsList(opts, rootPath);
    var readPath = hasPath ? normalizeInRoot(opts.path, rootPath) : null;
    var wsService = workspaceService();
    if (!wsService) throw mkErr(E.EIO, '工作区服务不可用，无法读取文件');
    var ws = (typeof opts.ws === 'string' && opts.ws) ? opts.ws : 'default';

    if (isJsPath || (!hasPath && hasScripts)) {
      /* JS-only：scripts 按序作为 helper，入口 path（或 scripts 最后一个）最后执行；不解析 ESM/require。 */
      var helpers = [];
      var entryPath;
      if (hasPath) {
        entryPath = readPath;
        helpers = scriptPaths || [];
      } else {
        entryPath = scriptPaths[scriptPaths.length - 1];
        helpers = scriptPaths.slice(0, scriptPaths.length - 1);
      }
      /* 与 RenderTarget 对齐：入口只在最后执行；scripts 中的入口/重复路径去重。 */
      var helperSeen = {};
      var helperClean = [];
      for (var hci = 0; hci < helpers.length; hci++) {
        var hcp = helpers[hci];
        if (hcp === entryPath || helperSeen[hcp]) continue;
        helperSeen[hcp] = 1;
        helperClean.push(hcp);
      }
      helpers = helperClean;
      var sources = [];
      var loadedPaths = [];
      var loadErrors = [];
      for (var hi = 0; hi < helpers.length; hi++) {
        var hp = helpers[hi];
        try {
          var hr = await wsService.read(ws, hp);
          if (!hr || hr.encoding !== 'utf8' || typeof hr.content !== 'string') {
            loadErrors.push({ path: hp, code: E.EINVAL, message: '只能内联 UTF-8 文本 JS 文件' });
            continue;
          }
          if (hr.content.length > LIMITS.maxSourceChars) {
            loadErrors.push({ path: hp, code: E.ELIMIT, message: '脚本过大（' + hr.content.length + ' 字符 > 上限 ' + LIMITS.maxSourceChars + '）' });
            continue;
          }
          sources.push(hr.content);
          loadedPaths.push(hp);
        } catch (errH) {
          loadErrors.push({
            path: hp,
            code: (errH && errH.code) || E.EIO,
            message: String((errH && errH.message) || errH).slice(0, 300)
          });
        }
      }
      var entryRaw;
      try {
        entryRaw = await wsService.read(ws, entryPath);
      } catch (errE) {
        if (errE && errE.isDevError) throw errE;
        throw mkErr(E.EIO, '读取 JS 入口失败：' + ((errE && errE.message) || errE), { ws: ws, path: entryPath });
      }
      if (!entryRaw || entryRaw.encoding !== 'utf8' || typeof entryRaw.content !== 'string') {
        throw mkErr(E.EINVAL, '只能截图 UTF-8 文本 JS 入口：' + entryPath, { ws: ws, path: entryPath });
      }
      if (entryRaw.content.length > LIMITS.maxSourceChars) {
        throw mkErr(E.ELIMIT, 'JS 入口过大（' + entryRaw.content.length + ' 字符 > 上限 ' + LIMITS.maxSourceChars + '）', {
          chars: entryRaw.content.length, limit: LIMITS.maxSourceChars
        });
      }
      sources.push(entryRaw.content);
      loadedPaths.push(entryPath);
      var jsHtml = buildJsHarness(sources);
      return {
        kind: (helpers.length > 0 || !hasPath) ? 'scripts' : 'js',
        html: jsHtml, htmlBytes: jsHtml.length,
        ws: ws, path: entryPath, entry: entryPath, version: entryRaw.version,
        scripts: loadedPaths, scriptCount: loadedPaths.length, scriptErrors: loadErrors
      };
    }
    if (!isHtmlPath) throw mkErr(E.EINVAL, '需要 .html/.htm 或 .js/.mjs/.cjs 路径', { path: opts.path });
    var readPathHtml = readPath;
    var raw;
    try {
      raw = await wsService.read(ws, readPathHtml);
    } catch (err) {
      if (err && err.isDevError) throw err;
      throw mkErr(E.EIO, '读取 HTML 文件失败：' + ((err && err.message) || err), { ws: ws, path: readPathHtml });
    }
    if (!raw || raw.encoding !== 'utf8' || typeof raw.content !== 'string') {
      throw mkErr(E.EINVAL, '只能截图 UTF-8 文本 HTML 文件：' + readPathHtml, { ws: ws, path: readPathHtml });
    }
    if (raw.content.length > LIMITS.maxSourceChars) {
      throw mkErr(E.ELIMIT, 'HTML 文件过大（' + raw.content.length + ' 字符 > 上限 ' + LIMITS.maxSourceChars + '）', {
        chars: raw.content.length, limit: LIMITS.maxSourceChars
      });
    }
    var composed = raw.content;
    var composeWarnings = [];
    if (typeof DT.previewHeadless === 'object' && DT.previewHeadless && typeof DT.previewHeadless.composeHtml === 'function') {
      /* 复用预览的 CSS/JS/图片内联；noHook 避免注入预览 console/eval hook。 */
      composed = await DT.previewHeadless.composeHtml(ws, raw.path || readPathHtml, raw.content, { noHook: true, rootPath: rootPath, warnings: composeWarnings });
    }
    return {
      kind: 'path', html: composed, htmlBytes: composed.length,
      ws: ws, path: raw.path || readPathHtml, version: raw.version, warnings: composeWarnings
    };
  }

  async function captureInner(opts) {
    var startedAt = Date.now();
    var caps = capabilities();
    if (!caps.supported) {
      throw mkErr(E.EUNSUPPORTED, 'HTML 截图不可用：' + caps.reason, {
        reason: 'HTML_SCREENSHOT_UNSUPPORTED', required: 'Chrome 157+', api: caps.api
      });
    }
    var cfg = normalizeOptions(opts);
    var source = await resolveSource(opts || {});
    var resources = findResources(source.html);
    var id = 'shot_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
    cfg.id = id;
    cfg.collectScriptErrors = source.kind === 'js' || source.kind === 'scripts';
    var doc = buildShotDocument(source.html, cfg);
    if (typeof document === 'undefined' || !document || !document.body) {
      throw mkErr(E.EIO, '当前没有可用的页面 DOM，无法创建截图 iframe');
    }

    var frame = document.createElement('iframe');
    frame.id = 'dt-shot-frame-' + id;
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('allow', "camera 'none'; microphone 'none'");
    frame.setAttribute('title', 'devtool 截图沙箱（隐藏）');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.setAttribute('tabindex', '-1');
    frame.setAttribute('data-dt-screenshot', '1');
    /* 参与布局 + 在视口左上角 + opacity:0；iframe 视口 = 请求的 CSS 视口（vh/vw/媒体查询准确）。
     * 不能用 display:none / visibility:hidden / 移出视口（无 paint record）。 */
    frame.style.cssText = 'position:fixed;left:0;top:0;width:' + cfg.width + 'px;height:' + cfg.height +
      'px;border:0;margin:0;padding:0;opacity:0;pointer-events:none;z-index:-1;background:transparent;';

    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = null;
      function cleanup() {
        try { window.removeEventListener('message', onMessage); } catch (_e1) {}
        try { frame.srcdoc = ''; } catch (_e2) {}
        try { if (frame.parentNode) frame.parentNode.removeChild(frame); } catch (_e3) {}
        if (activeShot && activeShot.id === id) activeShot = null;
      }
      function finish(err, res) {
        if (settled) return;
        settled = true;
        try { if (timer) clearTimeout(timer); } catch (_eT) {}
        cleanup();
        if (err) reject(err); else resolve(res);
      }
      function onMessage(ev) {
        var d = ev && ev.data;
        if (!d || typeof d !== 'object' || d.__dtShot !== 1 || d.id !== id) return;
        if (!frame || ev.source !== frame.contentWindow) return;
        /* sandbox 无 allow-same-origin：origin 必须是 "null"（用户 157 实测 + 本机 159 实测一致）。 */
        if (ev.origin !== 'null') return;
        if (d.ok !== true) {
          var code = d.code === 'EUNSUPPORTED' ? E.EUNSUPPORTED : (d.code === 'ELIMIT' ? E.ELIMIT : E.EIO);
          finish(mkErr(code, 'HTML 截图失败：' + String(d.error || 'iframe 未返回原因'), {
            reason: d.code || 'EShotFailed',
            /* ESHotFailed 等捕获期失败可整次重试一次；EUNSUPPORTED/ELIMIT 是确定性错误。 */
            transient: code === E.EIO
          }));
          return;
        }
        var dataUrl = d.dataUrl;
        if (typeof dataUrl !== 'string') {
          finish(mkErr(E.EIO, 'HTML 截图失败：自上报缺少 PNG data URL', { reason: 'EShotReport', transient: true }));
          return;
        }
        if (dataUrl.length > LIMITS.maxDataUrlChars) {
          finish(mkErr(E.ELIMIT, '截图 PNG 过大（data URL ' + dataUrl.length + ' 字符 > 上限 ' + LIMITS.maxDataUrlChars + '）；请降低 dpr/宽高', {
            chars: dataUrl.length, limit: LIMITS.maxDataUrlChars
          }));
          return;
        }
        var png = parsePngDataUrl(dataUrl);
        if (!png) {
          finish(mkErr(E.EIO, 'HTML 截图失败：自上报结果不是有效 PNG', { reason: 'EShotPngInvalid', transient: true }));
          return;
        }
        if (png.rawSize > LIMITS.maxPngBytes) {
          finish(mkErr(E.ELIMIT, '截图 PNG 过大（' + png.rawSize + ' 字节 > 上限 ' + LIMITS.maxPngBytes + '）；请降低 dpr/宽高', {
            bytes: png.rawSize, limit: LIMITS.maxPngBytes
          }));
          return;
        }
        if (png.width !== cfg.canvasWidth || png.height !== cfg.canvasHeight) {
          finish(mkErr(E.EIO, 'HTML 截图尺寸不符：期望 ' + cfg.canvasWidth + '×' + cfg.canvasHeight +
            '，实际 ' + png.width + '×' + png.height, {
              expected: { width: cfg.canvasWidth, height: cfg.canvasHeight },
              actual: { width: png.width, height: png.height },
              reason: 'EShotDimensionMismatch', transient: true
            }));
          return;
        }
        var resultWarnings = cleanWarnings(d.warnings);
        if (Array.isArray(source.warnings)) {
          for (var swi = 0; swi < source.warnings.length; swi++) {
            var sw = String(source.warnings[swi] == null ? '' : source.warnings[swi]).slice(0, 500);
            if (sw && resultWarnings.length < 40) resultWarnings.push(sw);
          }
        }
        var loadScriptErrors = Array.isArray(source.scriptErrors) ? source.scriptErrors : [];
        var runtimeScriptErrors = (source.kind === 'js' || source.kind === 'scripts') ? cleanScriptErrors(d.scriptErrors) : [];
        if (loadScriptErrors.length) {
          var loadErrTexts = [];
          for (var li = 0; li < loadScriptErrors.length && li < 3; li++) {
            loadErrTexts.push(String(loadScriptErrors[li].path || '') + '：' + String(loadScriptErrors[li].message || '').slice(0, 120));
          }
          resultWarnings.push('scripts 读取失败 ' + loadScriptErrors.length + ' 个：' + loadErrTexts.join('；') + '（已跳过；截图继续）');
        }
        var sourceOut;
        if (source.kind === 'path') {
          sourceOut = { kind: 'path', ws: source.ws, path: source.path, version: source.version, htmlBytes: source.htmlBytes, warnings: Array.isArray(source.warnings) ? source.warnings.slice() : [] };
        } else if (source.kind === 'html') {
          sourceOut = { kind: 'html', htmlBytes: source.htmlBytes };
        } else {
          sourceOut = {
            kind: source.kind, ws: source.ws, path: source.path, entry: source.entry, version: source.version,
            htmlBytes: source.htmlBytes, scripts: source.scripts, scriptCount: source.scriptCount,
            scriptErrors: source.scriptErrors || []
          };
        }
        finish(null, {
          ok: true,
          dataUrl: dataUrl,
          mime: 'image/png',
          width: png.width,
          height: png.height,
          bytes: png.rawSize,
          dataUrlChars: dataUrl.length,
          cssWidth: cfg.width,
          cssHeight: cfg.height,
          dpr: cfg.dpr,
          source: sourceOut,
          htmlBytes: source.htmlBytes,
          resources: resources,
          waitMs: cfg.waitMs,
          atMs: cfg.atMs,
          canvasMode: cfg.canvasMode || 'off',
          canvas: cleanCanvas(d.canvas, cfg.canvasMode),
          scrollRestored: capInt(d.scrollRestored, 0, 1000000),
          documentScroll: 'unsupported',
          scriptCount: source.scriptCount || 0,
          scriptErrors: loadScriptErrors.concat(runtimeScriptErrors),
          animation: cleanAnimation(d.animation, cfg.atMs),
          timing: cleanTiming(d.timing),
          warnings: resultWarnings,
          attempts: (typeof d.attempts === 'number' && isFinite(d.attempts)) ? capInt(d.attempts, 0, 100) : null,
          elapsedMs: Date.now() - startedAt,
          capabilities: caps
        });
      }
      window.addEventListener('message', onMessage);
      activeShot = {
        id: id,
        abort: function (reason) { finish(mkErr(E.EABORT || 'EABORT', reason || '截图已取消')); }
      };
      timer = setTimeout(function () {
        finish(mkErr(E.ETIMEOUT || 'ETIMEOUT', 'HTML 截图超时（' + cfg.timeoutMs + 'ms）：页面脚本可能未结束、阻塞或过长；' +
          '请检查 HTML 是否死循环/无限等待，或降低复杂度后重试', { timeoutMs: cfg.timeoutMs }));
      }, cfg.timeoutMs);
      try {
        document.body.appendChild(frame);
        frame.srcdoc = doc;
      } catch (eAppend) {
        finish(mkErr(E.EIO, '无法创建截图 iframe：' + ((eAppend && eAppend.message) || eAppend), { reason: 'EShotIframe', transient: true }));
      }
    });
  }

  function capture(opts) {
    return serialize(function () { return captureInner(opts || {}); });
  }

  /* 瞬态失败分类：EShotFailed/捕获期 EIO 可整次重试一次；参数/超时/过大/不支持/覆盖冲突等确定性错误不重试。 */
  var DETERMINISTIC_CAPTURE_CODES = { EINVAL: 1, EROOT: 1, EEXIST: 1, ELIMIT: 1, EUNSUPPORTED: 1, ETIMEOUT: 1, EABORT: 1 };
  function isTransientCaptureError(err) {
    if (!err || typeof err !== 'object') return false;
    var code = err.code || '';
    if (DETERMINISTIC_CAPTURE_CODES[code] === 1) return false;
    if (err.transient === true) return true;
    if (code === (E.EIO || 'EIO')) {
      var r = err.reason;
      return r === 'EShotFailed' || r === 'EShotReport' || r === 'EShotPngInvalid' || r === 'EShotDimensionMismatch' || r === 'EShotIframe';
    }
    return false;
  }

  function firstErrorSummary(e) {
    return {
      code: (e && e.code) || null,
      message: (e && e.message) ? String(e.message).slice(0, 300) : String(e == null ? '' : e),
      reason: (e && e.reason) || null
    };
  }

  /* 整次 capture 失败后最多再执行一次 same-args capture；失败时保留第二次的错误信息/原因并标注已重试。 */
  async function runTransientRetry(once) {
    var firstErr = null;
    try {
      return await once();
    } catch (e1) {
      if (!isTransientCaptureError(e1)) throw e1;
      firstErr = e1;
    }
    try {
      var res = await once();
      if (res && typeof res === 'object') {
        res.captureAttempts = 2;
        res.retried = true;
        res.firstError = firstErrorSummary(firstErr);
      }
      return res;
    } catch (e2) {
      if (e2 && typeof e2 === 'object') {
        try {
          e2.retried = true;
          e2.captureAttempts = 2;
          if ((e2.code || 'EIO') === 'EIO' && e2.reason === undefined && firstErr && firstErr.reason !== undefined) e2.reason = firstErr.reason;
          if (e2.firstError === undefined) e2.firstError = firstErrorSummary(firstErr);
        } catch (_e3) {}
      }
      throw e2;
    }
  }

  /* 人工 devtool 工具用：整次 capture 瞬态失败自动重试一次；Agent 的 screenshot_html 用同一语义（走导出 helper）。 */
  function captureWithRetry(opts) {
    return runTransientRetry(function () { return capture(opts || {}); });
  }

  function dispose() {
    try {
      if (activeShot && typeof activeShot.abort === 'function') activeShot.abort('截图引擎已销毁');
    } catch (_e) {}
    activeShot = null;
    try {
      var frames = document.querySelectorAll('iframe[data-dt-screenshot="1"]');
      for (var i = 0; i < frames.length; i++) {
        try { if (frames[i].parentNode) frames[i].parentNode.removeChild(frames[i]); } catch (_e2) {}
      }
    } catch (_e3) {}
    return true;
  }

  /* ================================================================== *
   * devtool 工具：screenshot.capture（人工/命令台用；Agent 的 screenshot_html
   * 原生工具直接调引擎，写附件库 agent-files，见 devtool-agent）。
   * ================================================================== */

  function normPath(input) {
    var p = String(input == null ? '' : input).replace(/\\/g, '/');
    var parts = p.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (!out.length) throw mkErr(E.EROOT, '路径越出工作区根：' + input);
        out.pop();
        continue;
      }
      out.push(seg);
    }
    return '/' + out.join('/');
  }

  function shotOutputPath(args, ws, wsService) {
    var explicit = typeof args.outputPath === 'string' && args.outputPath.trim();
    var p = explicit ? normPath(args.outputPath) : ('/screenshots/shot-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7) + '.png');
    if (!/\.png$/i.test(p)) throw mkErr(E.EINVAL, '截图输出路径必须以 .png 结尾：' + p, { field: 'outputPath' });
    if (p === '/') throw mkErr(E.EINVAL, '截图输出路径不能是工作区根');
    return { path: p, explicit: !!explicit };
  }

  async function saveShotToWorkspace(wsService, ws, outPath, dataUrl, overwrite, explicit) {
    if (!wsService || typeof wsService.write !== 'function') throw mkErr(E.EIO, '工作区服务不可用，无法保存截图');
    var existing = null;
    try {
      existing = await wsService.stat(ws, outPath);
    } catch (e) {
      if (!e || e.code !== ENOTFOUND) throw e;
    }
    if (existing) {
      if (!overwrite || !explicit) {
        throw mkErr(E.EEXIST, '截图输出文件已存在：' + outPath + '；换路径或显式传 overwrite:true', { ws: ws, path: outPath });
      }
    }
    var expectedVersion = existing ? existing.version : 0;
    var entry;
    try {
      entry = await wsService.write(ws, outPath, dataUrl, {
        encoding: 'dataurl', mime: 'image/png', expectedVersion: expectedVersion
      });
    } catch (e2) {
      if (e2 && e2.code === 'STALE_VERSION') {
        throw mkErr(E.EEXIST, '截图输出文件已存在或并发变化：' + outPath + '；换路径或显式传 overwrite:true', { ws: ws, path: outPath });
      }
      throw e2;
    }
    return entry || { path: outPath, version: 1 };
  }

  function screenshotToolDef(options) {
    options = options || {};
    var wsService = options.workspace || null;
    function svc() {
      if (wsService) return wsService;
      if (typeof DT.workspace === 'object' && DT.workspace) return DT.workspace;
      return null;
    }
    function activeWs() {
      try {
        if (DT.UI && typeof DT.UI.getActiveWorkspace === 'function') {
          var w = DT.UI.getActiveWorkspace();
          if (w) return String(w);
        }
      } catch (_e) {}
      try {
        if (DT.appState && DT.appState.activeWorkspaceId) return String(DT.appState.activeWorkspaceId);
      } catch (_e2) {}
      return 'default';
    }
    return {
      id: 'screenshot.capture',
      title: 'HTML 截图',
      group: '工作区',
      risk: 'write',
      description: '把 HTML 字符串、工作区 .html 或 classic JS 入口（path=.js/.mjs/.cjs，可用 scripts 按序加载、入口最后；#app harness；不解析 ESM/require/Node）渲染成 PNG（HTML-in-Canvas；Chrome 157+；隐藏 sandbox iframe、每次新建只画一次、自上报校验；不打开/不改预览）。' +
        'F4：搬 DOM 前保存并恢复可滚动元素 scrollTop/Left（含 open Shadow DOM；document/window.scrollTo 不生效，documentScroll=unsupported 并 warning）；' +
        'F1：canvasMode=off|convert（默认 off 不改 DOM；convert 把 2D canvas 转 img 保留样式，WebGL/tainted 保留原元素并 warning；动画只取当前帧；页面持有 canvas 引用可能报错）；' +
        'waitMs=真实等待毫秒（0–5000，默认 0）；atMs=CSS/WAAPI 动画时间点毫秒（0–300000；暂停 document.getAnimations() 并设 currentTime=atMs；不推进 setTimeout/rAF/GSAP）；' +
        '瞬态 EShotFailed/EIO 自动整次重试一次。' +
        '外部网页/跨源资源不截；相对资源用 path 时内联（script src 仅 .js classic、link stylesheet 仅 .css、img/srcset 仅图片、CSS url 仅图片/字体、@import 仅 .css；不匹配保留原引用由 CSP 阻断并给 warning）。' +
        '网络：CSP 阻断 fetch/XHR/iframe/form/beacon，移除 RTCPeerConnection/webkitRTCPeerConnection/RTCDataChannel 并对嵌套 srcdoc 子帧重注守卫（Chrome 159 不执行 CSP webrtc 指令；不阻止自身导航/DNS；未覆盖的 DOM 注入路径为残余风险）；iframe 无 camera/microphone 权限。' +
        '结果保存为工作区 PNG 文件（默认 /screenshots/，不覆盖已有文件除非 overwrite:true）；' +
        'Agent 的 screenshot_html 走同一引擎并默认保存到 agent-files 附件库。',
      input: {
        html: { type: 'string' },
        path: { type: 'string' },
        ws: { type: 'string' },
        width: { type: 'integer' },
        height: { type: 'integer' },
        dpr: { type: 'number' },
        waitMs: { type: 'integer' },
        atMs: { type: 'integer' },
        scripts: { type: 'array' },
        canvasMode: { type: 'string' },
        outputPath: { type: 'string' },
        overwrite: { type: 'boolean' }
      },
      run: async function (args) {
        args = args || {};
        if (args.html != null && typeof args.html !== 'string') throw mkErr(E.EINVAL, 'html 必须是字符串');
        if (args.path != null && typeof args.path !== 'string') throw mkErr(E.EINVAL, 'path 必须是字符串');
        if (args.ws != null && typeof args.ws !== 'string') throw mkErr(E.EINVAL, 'ws 必须是字符串');
        if (args.outputPath != null && typeof args.outputPath !== 'string') throw mkErr(E.EINVAL, 'outputPath 必须是字符串');
        if (args.overwrite != null && typeof args.overwrite !== 'boolean') throw mkErr(E.EINVAL, 'overwrite 必须是布尔值');
        if (args.waitMs != null && typeof args.waitMs !== 'number') throw mkErr(E.EINVAL, 'waitMs 必须是数字');
        if (args.atMs != null && typeof args.atMs !== 'number') throw mkErr(E.EINVAL, 'atMs 必须是数字');
        if (args.scripts != null && !Array.isArray(args.scripts)) throw mkErr(E.EINVAL, 'scripts 必须是数组');
        if (args.canvasMode != null && typeof args.canvasMode !== 'string' && typeof args.canvasMode !== 'boolean') {
          throw mkErr(E.EINVAL, 'canvasMode 只支持 off/convert');
        }
        var ws = (typeof args.ws === 'string' && args.ws) ? args.ws : activeWs();
        var wsService = svc();
        if (!wsService || typeof wsService.write !== 'function') throw mkErr(E.EIO, '工作区服务不可用，无法保存截图');
        if (ws === 'agent-files' && typeof wsService.ensureWorkspace === 'function') {
          try { await wsService.ensureWorkspace('agent-files', '聊天附件（只读快照）'); } catch (_eEns) {}
        }
        var out = shotOutputPath(args, ws, wsService);
        var cap = await captureWithRetry({
          html: args.html, path: args.path, ws: ws,
          width: args.width, height: args.height, dpr: args.dpr,
          waitMs: args.waitMs, atMs: args.atMs,
          scripts: args.scripts, canvasMode: args.canvasMode,
          timeoutMs: args.timeoutMs
        });
        var entry = await saveShotToWorkspace(wsService, ws, out.path, cap.dataUrl, args.overwrite === true, out.explicit);
        var anim = (cap.animation && typeof cap.animation === 'object') ? cap.animation : null;
        var animNote = '';
        if (cap.atMs != null) {
          if (!anim) animNote = 'atMs=' + cap.atMs + ' 已设置，但未返回动画信息。';
          else {
            var parts = [];
            var warns = Array.isArray(anim.warnings) ? anim.warnings : (anim.warning ? [anim.warning] : []);
            if (warns.length) parts.push(warns.join('；'));
            if (anim.atMsApplied > 0) {
              parts.push('CSS/WAAPI/SMIL 动画已暂停并定位到 atMs=' + cap.atMs + 'ms（成功 ' + anim.atMsApplied + ' 个：CSS ' +
                (anim.cssSeeked || 0) + ' / WAAPI ' + (anim.waapiSeeked || 0) + ' / SMIL ' + (anim.smilSeeked || 0) + '）');
            }
            if (anim.pageSeek && anim.pageSeek.called && anim.pageSeek.ok) {
              parts.push('页面钩子 __screenshotSeek 已调用' + (anim.pageSeek.returnedPromise ? '并等待其 Promise' : '') +
                (anim.cssSkipped ? '，声明 takesCSS=true（已跳过引擎 CSS/WAAPI seek）' : ''));
            } else if (anim.pageSeek && anim.pageSeek.defined && !anim.pageSeek.ok) {
              parts.push('页面钩子 __screenshotSeek 调用失败/超时');
            }
            animNote = parts.length ? ('动画提示：' + parts.join('；') + '。') : '';
          }
        }
        var retryNote = cap.retried ? '首次截图瞬态失败，已自动重试 1 次成功。' : '';
        return {
          ok: true,
          tool: 'screenshot.capture',
          ws: ws,
          path: (entry && entry.path) || out.path,
          version: (entry && entry.version != null) ? entry.version : 1,
          mime: 'image/png',
          format: 'png',
          width: cap.width,
          height: cap.height,
          cssWidth: cap.cssWidth,
          cssHeight: cap.cssHeight,
          dpr: cap.dpr,
          waitMs: cap.waitMs,
          atMs: cap.atMs,
          canvasMode: cap.canvasMode,
          canvas: cap.canvas,
          scrollRestored: cap.scrollRestored,
          documentScroll: cap.documentScroll,
          scriptCount: cap.scriptCount,
          scriptErrors: cap.scriptErrors,
          animation: anim,
          timing: cap.timing || null,
          warnings: Array.isArray(cap.warnings) ? cap.warnings : [],
          captureAttempts: (cap.captureAttempts === 2 ? 2 : 1),
          retried: cap.retried === true,
          bytes: cap.bytes,
          storedSize: (entry && entry.size != null) ? entry.size : cap.dataUrlChars,
          source: cap.source,
          htmlBytes: cap.htmlBytes,
          resources: cap.resources,
          attempts: cap.attempts,
          elapsedMs: cap.elapsedMs,
          capabilities: cap.capabilities,
          note: '仅渲染 HTML/工作区内容；跨源 iframe/图片/字体不截，CSP 已阻断网络请求。图片已保存为工作区 PNG；写工作区文件属写入操作（已走审批/审计）。' +
            (retryNote ? ' ' + retryNote : '') + (animNote ? ' ' + animNote : '')
        };
      }
    };
  }

  function init(options) {
    options = options || {};
    var w = options.workspace || (typeof DT.workspace === 'object' ? DT.workspace : null);
    var out = { registered: false, toolId: 'screenshot.capture' };
    try {
      if (options.tools && typeof options.tools.register === 'function') {
        options.tools.register(screenshotToolDef({ workspace: w }));
        out.registered = true;
      }
    } catch (e) {
      out.error = (e && e.message) ? e.message : String(e);
      try { if (typeof console !== 'undefined' && console.warn) console.warn('[devtool] screenshot tool registration failed', e); } catch (_e) {}
    }
    return out;
  }

  DT.Screenshot = {
    capabilities: capabilities,
    normalizeOptions: normalizeOptions,
    findResources: findResources,
    buildShotDocument: buildShotDocument,
    buildJsHarness: buildJsHarness,
    resolveSource: resolveSource,
    parsePngDataUrl: parsePngDataUrl,
    capture: capture,
    captureWithRetry: captureWithRetry,
    isTransientCaptureError: isTransientCaptureError,
    runTransientRetry: runTransientRetry,
    dispose: dispose,
    init: init,
    registerTools: function (tools, services) { return init({ tools: tools, workspace: services && services.workspace }); },
    defaults: DEFAULTS,
    limits: LIMITS,
    csp: CSP,
    sanitize: { warnings: cleanWarnings, scriptErrors: cleanScriptErrors, canvas: cleanCanvas, timing: cleanTiming, animation: cleanAnimation }
  };
})(typeof DT !== 'undefined' ? DT : (globalThis.DT = globalThis.DT || {}));
