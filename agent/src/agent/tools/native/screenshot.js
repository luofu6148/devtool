(function (AG) {
  'use strict';

  var ERR = AG.ERR;

  /*
   * screenshot_html 的 devtool 原生实现（模型侧工具名 screenshot_html，内部 id screenshot.html）。
   *
   * 分层：
   *  - 引擎在 devtool：services.screenshot.capture({html|path, width,height,dpr}) →
   *    {dataUrl, width, height, bytes, source, resources, capabilities, ...}；
   *    用隐藏 sandbox iframe + HTML-in-Canvas 自绘自报，不截外部网页、不用顶层执行。
   *  - 本工具：校验参数/能力 → 调引擎 → 校验 PNG → 保存到附件库 agent-files（默认）或
   *    当前工作区（fallback/可选 storage=workspace）→ 返回 image block（模型支持图片时）。
   *
   * 写 agent-files 是受控窄写路径（仅本工具，路径限定 /screenshots/ 下的 PNG），
   * 不放开 Agent 通用 workspace_write 对 agent-files 的写权限；也不写真实设备。
   * 保存失败/超时/HTML 过大/无 API 一律抛明确错误，按“截图完成后再写文件”的顺序避免幽灵文件。
   */

  var STORAGE_AGENT_FILES = 'agent-files';
  var STORAGE_WORKSPACE = 'workspace';
  var AGENT_FILES_SCREENSHOT_PREFIX = '/screenshots/';
  var MAX_PROVIDER_IMAGES = 4; // loop.js MAX_PROVIDER_IMAGES：单次模型请求最多注入的 image block 数（不改 loop 上限）

  function devErr(code, message, extra) {
    return AG.makeDevError(code, message, extra);
  }

  /* 瞬态失败分类（与 devtool screenshot 引擎一致）：EShotFailed/捕获期 EIO 整次 capture 重试一次；
   * EINVAL/EROOT/EEXIST/ELIMIT/EUNSUPPORTED/ETIMEOUT/EABORT 等确定性错误不重试。 */
  var DETERMINISTIC_CAPTURE_CODES = { EINVAL: 1, EROOT: 1, EEXIST: 1, ELIMIT: 1, EUNSUPPORTED: 1, ETIMEOUT: 1, EABORT: 1 };
  var TRANSIENT_EIO_REASONS = { EShotFailed: 1, EShotReport: 1, EShotPngInvalid: 1, EShotDimensionMismatch: 1, EShotIframe: 1 };

  function isTransientCaptureError(err) {
    if (!err || typeof err !== 'object') return false;
    var code = err.code || '';
    if (DETERMINISTIC_CAPTURE_CODES[code] === 1) return false;
    if (err.transient === true) return true;
    if (code === 'EIO' && err.reason && TRANSIENT_EIO_REASONS[err.reason] === 1) return true;
    return false;
  }

  function firstErrorSummary(e) {
    return {
      code: (e && e.code) || null,
      message: (e && e.message) ? String(e.message).slice(0, 300) : String(e == null ? '' : e),
      reason: (e && e.reason) || null
    };
  }

  /* 本地兜底（fake engine/旧 engine 没有 runTransientRetry 时）：整次 capture 瞬态失败最多重试一次。 */
  async function runTransientRetryLocal(once) {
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

  function normalizeRoot(input) {
    var s = (input === undefined || input === null) ? '/' : String(input).trim();
    if (!s) s = '/';
    if (s.charAt(0) !== '/') s = '/' + s;
    var parts = s.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!p || p === '.') continue;
      if (p === '..') {
        if (!out.length) throw devErr(ERR.EROOT, '工作区根路径不能越出空间根: ' + s);
        out.pop();
      } else out.push(p);
    }
    return out.length ? '/' + out.join('/') : '/';
  }

  /* 与 catalog.normalizeToolPath 同语义；native 侧再做一次防御（直接调用本工具时也要守卫）。 */
  function normalizeWithin(input, rootPath) {
    if (typeof input !== 'string' || !input) throw devErr(ERR.EINVAL, '路径必须是非空字符串');
    if (input.indexOf('\u0000') !== -1) throw devErr(ERR.EINVAL, '路径不能包含 NUL 字符');
    var root = normalizeRoot(rootPath);
    var raw = input.charAt(0) === '/' ? input : ((root === '/' ? '' : root) + '/' + input);
    var parts = raw.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!p || p === '.') continue;
      if (p === '..') {
        if (!out.length) throw devErr(ERR.EROOT, '路径越出空间根: ' + input, { path: input });
        out.pop();
      } else out.push(p);
    }
    var norm = out.length ? '/' + out.join('/') : '/';
    if (root !== '/' && norm !== root && norm.indexOf(root + '/') !== 0) {
      throw devErr(ERR.EROOT, '路径越出当前会话工作区根（' + root + '）: ' + input, { path: input, rootPath: root, reason: 'workspace_root_escape' });
    }
    return norm;
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function localDateKey(d) {
    d = d || new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function slugFor(args) {
    var raw = '';
    if (args && typeof args.name === 'string' && args.name.trim()) raw = args.name.trim();
    if (!raw && args && typeof args.path === 'string' && args.path) {
      var base = args.path.slice(args.path.lastIndexOf('/') + 1);
      raw = base.replace(/\.(?:html?|js)$/i, '');
    }
    raw = String(raw || 'html').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
    if (!raw) raw = 'html';
    return raw.slice(0, 48);
  }

  function defaultOutputPath(args, storage, rootPath) {
    var base = AGENT_FILES_SCREENSHOT_PREFIX + localDateKey(new Date()) + '/' + slugFor(args) + '-' +
      Date.now().toString(36).slice(-5) + Math.random().toString(36).slice(2, 6) + '.png';
    if (storage === STORAGE_WORKSPACE) {
      var root = normalizeRoot(rootPath);
      return (root === '/' ? '' : root) + base;
    }
    return base;
  }

  /* 附件库输出路径校验：只允许 /screenshots/ 下的 .png（受控窄写）。 */
  function normalizeAgentFilesOutput(input) {
    var p = normalizeWithin(input, '/');
    if (!/\.png$/i.test(p)) throw devErr(ERR.EINVAL, '截图输出路径必须以 .png 结尾: ' + p, { field: 'outputPath' });
    if (p === AGENT_FILES_SCREENSHOT_PREFIX || p.indexOf(AGENT_FILES_SCREENSHOT_PREFIX) !== 0) {
      throw devErr(ERR.EROOT, 'agent-files 截图只允许写入 /screenshots/ 下的 PNG（受控窄写）: ' + input, {
        field: 'outputPath', reason: 'screenshot_output_prefix', outputPath: input
      });
    }
    return p;
  }

  function normalizeWorkspaceOutput(input, rootPath) {
    var p = normalizeWithin(input, rootPath);
    if (!/\.png$/i.test(p)) throw devErr(ERR.EINVAL, '截图输出路径必须以 .png 结尾: ' + p, { field: 'outputPath' });
    var root = normalizeRoot(rootPath);
    if (p === root || p === '/') throw devErr(ERR.EINVAL, '截图输出路径不能是工作区根', { field: 'outputPath' });
    return p;
  }

  function createScreenshotTools(options) {
    options = options || {};
    var host = options.host;
    if (!host || typeof host.getServices !== 'function') {
      throw AG.makeError(ERR.EINVAL, 'createScreenshotTools 需要 host');
    }

    function supportsImagesNow() {
      try {
        if (typeof options.supportsImages === 'function') return options.supportsImages() === true;
        return options.supportsImages === true;
      } catch (_e) { return false; }
    }

    async function statOrNull(wsService, ws, p) {
      try {
        return await wsService.stat(ws, p);
      } catch (e) {
        if (e && e.code === 'ENOENT') return null;
        throw e;
      }
    }

    async function writePng(wsService, ws, p, dataUrl, overwrite, explicit) {
      var existing = await statOrNull(wsService, ws, p);
      if (existing) {
        if (!overwrite || !explicit) {
          throw devErr(ERR.EEXIST, '截图输出文件已存在：' + ws + ':' + p + '；换路径或显式传 overwrite:true', {
            ws: ws, path: p
          });
        }
      }
      var expected = existing ? existing.version : 0;
      try {
        return await wsService.write(ws, p, dataUrl, {
          encoding: 'dataurl', mime: 'image/png', expectedVersion: expected
        });
      } catch (e2) {
        if (e2 && e2.code === 'STALE_VERSION') {
          throw devErr(ERR.EEXIST, '截图输出文件已存在或并发变化：' + ws + ':' + p + '；换路径或显式传 overwrite:true', {
            ws: ws, path: p
          });
        }
        throw e2;
      }
    }

    return [
      {
        id: 'screenshot.html',
        title: '截图 HTML',
        group: '截图',
        risk: 'write',
        description: '把 HTML（自包含字符串或当前工作区 .html）或 classic JS（.js 入口 + 可选 scripts，用 #app harness）渲染为 PNG 并保存到附件库 agent-files 的 /screenshots/（默认；不污染项目工作区），模型支持图片时返回原生 image block。不解析 ESM/require/Node；canvasMode 默认 off。',
        input: {
          html: { type: 'string' },
          path: { type: 'string' },
          scripts: { type: 'array' },
          canvasMode: { type: 'string' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          dpr: { type: 'number' },
          waitMs: { type: 'integer' },
          atMs: { type: 'integer' },
          name: { type: 'string' },
          storage: { type: 'string' },
          outputPath: { type: 'string' },
          overwrite: { type: 'boolean' }
        },
        run: async function (args, ctx) {
          args = args || {};
          if (args.html != null && typeof args.html !== 'string') throw devErr(ERR.EINVAL, 'html 必须是字符串');
          if (args.path != null && typeof args.path !== 'string') throw devErr(ERR.EINVAL, 'path 必须是字符串');
          if (args.name != null && typeof args.name !== 'string') throw devErr(ERR.EINVAL, 'name 必须是字符串');
          if (args.storage != null && typeof args.storage !== 'string') throw devErr(ERR.EINVAL, 'storage 必须是字符串');
          if (args.outputPath != null && typeof args.outputPath !== 'string') throw devErr(ERR.EINVAL, 'outputPath 必须是字符串');
          if (args.overwrite != null && typeof args.overwrite !== 'boolean') throw devErr(ERR.EINVAL, 'overwrite 必须是布尔值');
          if (args.width != null && (typeof args.width !== 'number' || !isFinite(args.width))) throw devErr(ERR.EINVAL, 'width 必须是数字');
          if (args.height != null && (typeof args.height !== 'number' || !isFinite(args.height))) throw devErr(ERR.EINVAL, 'height 必须是数字');
          if (args.dpr != null && (typeof args.dpr !== 'number' || !isFinite(args.dpr))) throw devErr(ERR.EINVAL, 'dpr 必须是数字');
          if (args.waitMs != null && (typeof args.waitMs !== 'number' || !isFinite(args.waitMs))) throw devErr(ERR.EINVAL, 'waitMs 必须是数字');
          if (args.atMs != null && (typeof args.atMs !== 'number' || !isFinite(args.atMs))) throw devErr(ERR.EINVAL, 'atMs 必须是数字');
          if (args.scripts != null && !Array.isArray(args.scripts)) throw devErr(ERR.EINVAL, 'scripts 必须是字符串数组');
          if (Array.isArray(args.scripts)) {
            for (var si = 0; si < args.scripts.length; si++) {
              if (typeof args.scripts[si] !== 'string' || !args.scripts[si].trim()) throw devErr(ERR.EINVAL, 'scripts[' + si + '] 必须是非空字符串');
            }
          }
          var canvasMode = 'off';
          if (args.canvasMode === true || args.canvasMode === 'convert') canvasMode = 'convert';
          else if (args.canvasMode === false || args.canvasMode === 'off' || args.canvasMode == null) canvasMode = 'off';
          else throw devErr(ERR.EINVAL, "canvasMode 只能是 'off' 或 'convert'");

          var services = host.getServices() || {};
          var wsService = services.workspace;
          if (!wsService || typeof wsService.write !== 'function' || typeof wsService.read !== 'function') {
            throw devErr(ERR.EIO, 'devtool 工作区服务不可用，无法保存截图');
          }
          var engine = services.screenshot;
          if (!engine || typeof engine.capture !== 'function') {
            throw devErr(ERR.EUNSUPPORTED,
              'HTML 截图引擎未加载：需要配套的 devtool 0.3.5+（含 screenshot 模块）与 Chrome/Chromium 157+；当前不可用。不要用 runtime_topEval/克隆 DOM 绕过。',
              { reason: 'SCREENSHOT_ENGINE_UNAVAILABLE', required: 'Chrome 157+' });
          }

          /* 最小能力探测：只查 drawElementImage/requestPaint；不支持直接 EUNSUPPORTED。 */
          var caps = null;
          if (typeof engine.capabilities === 'function') {
            try { caps = engine.capabilities(); } catch (_eCaps) { caps = null; }
          }
          if (caps && caps.supported !== true) {
            throw devErr(ERR.EUNSUPPORTED,
              'HTML 截图不可用：' + String(caps.reason || '需要 Chrome 157+ 的 HTML-in-Canvas API'),
              { reason: 'HTML_SCREENSHOT_UNSUPPORTED', required: 'Chrome 157+', api: caps.api || null });
          }

          var storage = (args.storage === STORAGE_WORKSPACE) ? STORAGE_WORKSPACE : STORAGE_AGENT_FILES;
          var rootPath = normalizeRoot(args.rootPath || '/');
          var inputWs = (typeof args.ws === 'string' && args.ws) ? args.ws : host.activeWorkspaceId();
          if (!inputWs) inputWs = 'default';
          var inputPath = null;
          if (args.path != null) {
            inputPath = normalizeWithin(args.path, rootPath);
            if (!/\.(html?|js)$/i.test(inputPath)) {
              throw devErr(ERR.EINVAL, 'screenshot_html 的 path 只支持 .html/.htm/.js（.mjs/.cjs 仅 preview_run classic 试运行）: ' + inputPath, { field: 'path' });
            }
          }
          var scriptsUsed = null;
          if (args.scripts != null) {
            scriptsUsed = [];
            for (var sj = 0; sj < args.scripts.length; sj++) {
              var sp = normalizeWithin(args.scripts[sj], rootPath);
              if (!/\.js$/i.test(sp)) throw devErr(ERR.EINVAL, 'scripts 只支持 classic .js 文件（不解析 ESM/CommonJS）: ' + args.scripts[sj], { field: 'scripts' });
              if (inputPath && sp === inputPath) continue;
              if (scriptsUsed.indexOf(sp) < 0) scriptsUsed.push(sp);
            }
            if (args.html != null && scriptsUsed.length) throw devErr(ERR.EINVAL, 'html 字符串不支持 scripts：请内联，或用 path 指向 .js 入口', { field: 'scripts' });
            if (inputPath && scriptsUsed.length && !/\.js$/i.test(inputPath)) throw devErr(ERR.EINVAL, 'scripts 只能配合 .js 入口使用；HTML 请用相对 <script src>', { field: 'scripts' });
          }
          var explicitOutput = args._explicitOutput === true || (typeof args.outputPath === 'string' && args.outputPath.trim() !== '');
          var outputPath;
          if (typeof args.outputPath === 'string' && args.outputPath.trim()) {
            outputPath = storage === STORAGE_AGENT_FILES
              ? normalizeAgentFilesOutput(args.outputPath)
              : normalizeWorkspaceOutput(args.outputPath, rootPath);
          } else {
            outputPath = defaultOutputPath(args, storage, rootPath);
            if (storage === STORAGE_AGENT_FILES) outputPath = normalizeAgentFilesOutput(outputPath);
            else outputPath = normalizeWorkspaceOutput(outputPath, rootPath);
          }

          /* 1) 截图（引擎内部校验/超时/清理；失败时还没有任何文件写入）。 */
          var capOpts = {
            width: args.width, height: args.height, dpr: args.dpr, timeoutMs: args.timeoutMs,
            waitMs: args.waitMs, atMs: args.atMs,
            canvasMode: canvasMode,
            /* 当前会话工作区根：path 输入与相对资源内联都不得越出该根。 */
            rootPath: rootPath
          };
          if (args.html != null) capOpts.html = args.html;
          if (inputPath) { capOpts.path = inputPath; capOpts.ws = inputWs; }
          if (scriptsUsed && scriptsUsed.length) capOpts.scripts = scriptsUsed;
          var cap;
          var captureOnce = function () { return engine.capture(capOpts); };
          var retryRunner = (typeof engine.runTransientRetry === 'function') ? engine.runTransientRetry : runTransientRetryLocal;
          try {
            cap = await retryRunner.call(engine, captureOnce);
          } catch (eCap) {
            if (eCap && eCap.isDevError) {
              if (eCap.retried && !/自动重试/.test(String(eCap.message || ''))) {
                try { eCap.message = String(eCap.message || '') + '（瞬态失败，已自动重试 1 次仍失败）'; } catch (_eM) {}
              }
              throw eCap;
            }
            var codeCap = (eCap && eCap.code) || ERR.EIO;
            var msgCap = '截图失败：' + ((eCap && eCap.message) || String(eCap));
            if (eCap && eCap.retried && !/自动重试/.test(msgCap)) msgCap += '（瞬态失败，已自动重试 1 次仍失败）';
            throw devErr(codeCap, msgCap, {
              reason: (eCap && eCap.reason) || undefined,
              retried: !!(eCap && eCap.retried),
              captureAttempts: (eCap && eCap.captureAttempts) || 1
            });
          }
          if (!cap || typeof cap.dataUrl !== 'string' || !/^data:image\/png;base64,/.test(cap.dataUrl)) {
            throw devErr(ERR.EIO, '截图引擎未返回有效 PNG data URL');
          }
          var fmt = (typeof AG.detectImageFormat === 'function')
            ? AG.detectImageFormat({ dataUrl: cap.dataUrl, mime: 'image/png' })
            : null;
          if (!fmt || fmt.format !== 'png') throw devErr(ERR.EIO, '截图结果不是有效 PNG（魔数校验失败）');
          var rawSize = (typeof AG.dataUrlByteLength === 'function') ? AG.dataUrlByteLength(cap.dataUrl) : null;
          if (rawSize == null) rawSize = (typeof cap.bytes === 'number' ? cap.bytes : cap.dataUrl.length);
          var dims = (typeof AG.imageDimensions === 'function') ? AG.imageDimensions('png', cap.dataUrl) : null;
          if (!dims) throw devErr(ERR.EIO, '无法从截图 PNG 解析宽高');
          var width = dims.width;
          var height = dims.height;

          /* 2) 保存。默认附件库 agent-files /screenshots/；附件库不可用则明确 fallback 到当前工作区。 */
          var storageUsed = storage;
          var wsUsed = storage === STORAGE_AGENT_FILES ? STORAGE_AGENT_FILES : inputWs;
          var finalPath = outputPath;
          var entry = null;
          var fallbackReason = null;
          if (storage === STORAGE_AGENT_FILES) {
            try {
              if (typeof wsService.ensureWorkspace === 'function') {
                await wsService.ensureWorkspace(STORAGE_AGENT_FILES, '聊天附件（只读快照）');
              }
              entry = await writePng(wsService, STORAGE_AGENT_FILES, outputPath, cap.dataUrl, args.overwrite === true, explicitOutput);
            } catch (eAgent) {
              var codeAgent = eAgent && eAgent.code;
              if (codeAgent === ERR.EEXIST || codeAgent === ERR.EROOT || codeAgent === ERR.EINVAL || codeAgent === ERR.ELIMIT || codeAgent === ERR.EABORT) {
                throw eAgent;
              }
              fallbackReason = (eAgent && eAgent.message) ? String(eAgent.message).slice(0, 300) : String(eAgent);
              /* agent-files 输出路径形如 /screenshots/...；回退时挂到当前工作区根下（子目录根也能落）。 */
              var fbRaw = (rootPath === '/' ? '' : rootPath) + outputPath;
              var fbPath = normalizeWorkspaceOutput(fbRaw, rootPath);
              try {
                entry = await writePng(wsService, inputWs, fbPath, cap.dataUrl, args.overwrite === true, explicitOutput);
                storageUsed = STORAGE_WORKSPACE;
                wsUsed = inputWs;
                finalPath = fbPath;
              } catch (eFallback) {
                throw devErr(ERR.EIO,
                  '截图保存失败：附件库 agent-files 写入失败（' + fallbackReason + '）；回退到当前工作区也失败（' +
                  ((eFallback && eFallback.message) || String(eFallback)) + '）',
                  { reason: 'screenshot_save_failed', storage: storage, outputPath: outputPath });
              }
            }
          } else {
            entry = await writePng(wsService, inputWs, outputPath, cap.dataUrl, args.overwrite === true, explicitOutput);
          }
          if (entry && typeof entry.path === 'string' && entry.path) finalPath = entry.path;
          var version = (entry && entry.version != null) ? entry.version : 1;
          var storedSize = (entry && typeof entry.size === 'number') ? entry.size : cap.dataUrl.length;

          /* 3) 结果元数据 + 文本 envelope + （模型支持图片时）原生 image block。 */
          var waitMsUsed = (typeof cap.waitMs === 'number') ? cap.waitMs : (typeof args.waitMs === 'number' ? args.waitMs : 0);
          var atMsUsed = (cap.atMs !== undefined && cap.atMs !== null) ? cap.atMs : ((args.atMs !== undefined && args.atMs !== null) ? args.atMs : null);
          var anim = (cap.animation && typeof cap.animation === 'object') ? cap.animation : null;
          var animWarnings = (anim && Array.isArray(anim.warnings)) ? anim.warnings.slice() : ((anim && anim.warning) ? [String(anim.warning)] : []);
          var engineWarnings = Array.isArray(cap.warnings) ? cap.warnings.map(function (w) { return String(w); }).filter(function (w) { return !!w; }) : [];
          var allWarnings = engineWarnings.slice();
          animWarnings.forEach(function (w) { if (allWarnings.indexOf(w) < 0) allWarnings.push(w); });
          var animNote = '';
          if (atMsUsed !== null) {
            if (!anim) animNote = '动画提示：atMs=' + atMsUsed + ' 已设置，但引擎未返回动画信息。';
            else {
              var aprts = [];
              if (animWarnings.length) aprts.push(animWarnings.join('；'));
              if (anim.atMsApplied > 0) {
                aprts.push('CSS/WAAPI/SMIL 动画已暂停并定位到 atMs=' + atMsUsed + 'ms（成功 ' + anim.atMsApplied + ' 个：CSS ' +
                  (anim.cssSeeked || 0) + ' / WAAPI ' + (anim.waapiSeeked || 0) + ' / SMIL ' + (anim.smilSeeked || 0) + '）');
              }
              if (anim.pageSeek && anim.pageSeek.called && anim.pageSeek.ok) {
                aprts.push('页面钩子 __screenshotSeek 已调用' + (anim.pageSeek.returnedPromise ? '并等待其 Promise' : '') +
                  (anim.cssSkipped ? '，声明 takesCSS=true（已跳过引擎 CSS/WAAPI seek）' : ''));
              } else if (anim.pageSeek && anim.pageSeek.defined && !anim.pageSeek.ok) {
                aprts.push('页面钩子 __screenshotSeek 调用失败/超时');
              }
              animNote = aprts.length ? ('动画提示：' + aprts.join('；') + '。') : '';
            }
          }
          var captureAttempts = (cap.captureAttempts === 2 ? 2 : 1);
          var retried = cap.retried === true;
          var firstError = (retried && cap.firstError && typeof cap.firstError === 'object') ? cap.firstError : null;
          var supportsImages = supportsImagesNow();
          var resources = (cap.resources && typeof cap.resources === 'object') ? cap.resources : { external: [], relative: [], externalCount: 0, relativeCount: 0 };
          var capSourceKind = cap.source && typeof cap.source.kind === 'string' ? cap.source.kind : '';
          var kindUsed = (typeof cap.kind === 'string' && cap.kind)
            ? cap.kind
            : ((capSourceKind === 'js' || capSourceKind === 'scripts') ? 'js'
              : ((inputPath && /\.js$/i.test(inputPath)) ? 'js' : 'html'));
          var scriptsFinal = Array.isArray(cap.scripts)
            ? cap.scripts.slice()
            : ((cap.source && Array.isArray(cap.source.scripts))
              ? cap.source.scripts.slice()
              : (Array.isArray(scriptsUsed) ? scriptsUsed.slice() : []));
          var scriptCountUsed = (typeof cap.scriptCount === 'number') ? cap.scriptCount : scriptsFinal.length;
          var scriptErrors = Array.isArray(cap.scriptErrors) ? cap.scriptErrors : [];
          var data = {
            ok: true,
            storage: storageUsed,
            ws: wsUsed,
            path: finalPath,
            version: version,
            mime: 'image/png',
            format: 'png',
            width: width,
            height: height,
            cssWidth: (typeof cap.cssWidth === 'number') ? cap.cssWidth : null,
            cssHeight: (typeof cap.cssHeight === 'number') ? cap.cssHeight : null,
            dpr: (typeof cap.dpr === 'number') ? cap.dpr : null,
            bytes: rawSize,
            storedSize: storedSize,
            modelSupportsImages: supportsImages,
            imageContentInjected: supportsImages,
            source: cap.source || null,
            kind: kindUsed,
            scripts: scriptsFinal,
            scriptCount: scriptCountUsed,
            scriptErrors: scriptErrors,
            canvasMode: (typeof cap.canvasMode === 'string' && cap.canvasMode) ? cap.canvasMode : canvasMode,
            canvas: (cap.canvas && typeof cap.canvas === 'object') ? cap.canvas : null,
            scrollRestored: (typeof cap.scrollRestored === 'number') ? cap.scrollRestored : null,
            documentScroll: (typeof cap.documentScroll === 'string') ? cap.documentScroll : null,
            htmlBytes: (typeof cap.htmlBytes === 'number') ? cap.htmlBytes : null,
            resources: resources,
            waitMs: waitMsUsed,
            atMs: atMsUsed,
            animation: anim,
            animationNote: animNote || null,
            timing: (cap.timing && typeof cap.timing === 'object') ? cap.timing : null,
            warnings: allWarnings,
            captureAttempts: captureAttempts,
            retried: retried,
            firstError: firstError,
            attempts: (typeof cap.attempts === 'number') ? cap.attempts : null,
            elapsedMs: (typeof cap.elapsedMs === 'number') ? cap.elapsedMs : null,
            capabilities: cap.capabilities || caps || null,
            fallbackFrom: (storage === STORAGE_AGENT_FILES && storageUsed === STORAGE_WORKSPACE) ? STORAGE_AGENT_FILES : undefined,
            fallbackReason: fallbackReason || undefined
          };

          var lines = [];
          lines.push('<path>' + wsUsed + ':' + finalPath + '</path>');
          lines.push('<type>image</type>');
          lines.push('<content>');
          lines.push('image/png, ' + width + 'x' + height + ' px, ' + rawSize + ' bytes (raw), stored ' + storedSize + ' bytes as data URL');
          lines.push('</content>');
          var srcKind = cap.source && typeof cap.source.kind === 'string' ? cap.source.kind : '';
          var srcText = 'html 字符串';
          if (srcKind === 'js' || srcKind === 'scripts') {
            srcText = '工作区 JS 入口 ' + ((cap.source && (cap.source.entry || cap.source.path)) || inputPath || '?') +
              (scriptsFinal.length > 1 ? '（classic scripts: ' + scriptsFinal.join(' → ') + '；入口最后）' : '（#app harness）');
          } else if (srcKind === 'path') {
            srcText = '工作区 HTML ' + ((cap.source && cap.source.path) || inputPath || '?') + '（相对 CSS/JS/图片已尽量内联）';
          }
          lines.push('来源：' + srcText +
            '；请求视口 ' + (cap.cssWidth != null ? cap.cssWidth : '?') + '×' + (cap.cssHeight != null ? cap.cssHeight : '?') +
            ' CSS px @' + (cap.dpr != null ? cap.dpr : '?') + 'x' +
            (storageUsed === STORAGE_AGENT_FILES
              ? '；已保存到附件库 agent-files（用户可在工作区面板的 agent-files 空间查看/下载；再次读取用 read_image 传 ws=agent-files）'
              : '；已保存到当前会话工作区') + '。');
          if (retried) {
            var feText = firstError
              ? ('；首次错误：' + (firstError.code || '?') + (firstError.reason ? '/' + firstError.reason : '') +
                 ' ' + String(firstError.message || '').slice(0, 120))
              : '';
            lines.push('截图在首次瞬态失败后已自动重试 1 次并成功' + feText + '。');
          }
          if (waitMsUsed > 0 || atMsUsed !== null) {
            var waitElapsedNote = (cap.timing && typeof cap.timing.waitElapsedMs === 'number')
              ? ('（实测等待 ' + cap.timing.waitElapsedMs + 'ms）') : '';
            lines.push('渲染时序：waitMs=' + waitMsUsed + 'ms' + waitElapsedNote + '（真实等待，先推进 JS/定时器）' + (atMsUsed !== null
              ? ('；atMs=' + atMsUsed + 'ms（之后暂停/定位 CSS/WAAPI/SVG 动画' +
                 ((anim && anim.pageSeek && anim.pageSeek.called) ? '，并调用页面钩子 __screenshotSeek' : '') + '）')
              : '；未设置 atMs（截当前帧）') + '。');
          }
          if (animNote) lines.push(animNote);
          if (scriptsFinal.length > 1) {
            lines.push('JS 多文件执行顺序：' + scriptsFinal.join(' → ') + '（入口最后；classic 脚本，不解析 ESM/require/Node）。');
          }
          if (scriptErrors.length) {
            lines.push('脚本错误/警告（' + scriptErrors.length + ' 条）：' + scriptErrors.slice(0, 3).map(function (e) {
              return typeof e === 'string' ? e : String((e && (e.message || e.error)) || JSON.stringify(e));
            }).join('；') + (scriptErrors.length > 3 ? '…' : ''));
          }
          var extraWarnings = allWarnings.filter(function (w) { return animWarnings.indexOf(w) < 0; });
          if (extraWarnings.length) lines.push('引擎警告：' + extraWarnings.join('；'));
          if (canvasMode === 'convert') {
            lines.push('canvasMode=convert：可 toDataURL 的 2D canvas 已转 img；WebGL/tainted 失败会保留原元素并 warning。');
          } else if (canvasMode === 'off') {
            lines.push('canvasMode=off：未转换 canvas（默认）；F1 下 canvas 位图可能不完整。');
          }
          if (fallbackReason) {
            lines.push('注意：附件库 agent-files 写入失败（' + fallbackReason + '），已回退保存到当前会话工作区；路径见上。');
          }
          if (resources.externalCount || resources.relativeCount) {
            lines.push('资源提示：检测到外部资源 ' + resources.externalCount + ' 个、相对资源 ' + resources.relativeCount +
              ' 个未加载（CSP 阻断或未内联）；跨源 iframe/图片/字体会被剔除，不会出现在截图中。');
          }
          lines.push('限制：只渲染 HTML/工作区内容（前端 HTML/CSS/JS 的静态帧），不截外部网页，不运行 Node/npm/后端服务，不用开发者模式/顶层执行；' +
            'path=.js 用 #app classic harness，可配 scripts（按序执行，入口最后；.js 仅扩展名，不解析 ESM/CommonJS，不支持 require/Node）；' +
            'path=.html/.htm 只内联 classic script src（仅 .js）、link rel=stylesheet（仅 .css）、img/srcset（仅图片）、CSS url()（仅图片/字体）与 @import（仅 .css）（多文件 classic helper.js/app.js 会按顺序内联执行；不匹配保留原引用由 CSP 阻断并给 warning）；ESM 相对 import/type=module 依赖、Node/npm/后端、fetch 网络请求不覆盖（CSP 阻断 fetch/子资源；移除 RTCPeerConnection/webkitRTCPeerConnection/RTCDataChannel 并对嵌套 srcdoc 子帧重注守卫；Chrome 159 不执行 CSP webrtc 指令；自身导航/DNS/未覆盖的 DOM 注入路径为残余风险）；' +
            '完整文档的 body 背景/布局/继承文本样式会映射到截图根容器，但 body::before/after、body 直接子选择器、外部字体不保证；默认截当前帧。' +
            'waitMs 用真实时钟+rAF 判定（隐藏 iframe 的 setTimeout 可能被节流；实测等待见 timing.waitElapsedMs），推进 setTimeout/JS/rAF/GSAP 等；' +
            'atMs 只定位可 seek 的 CSS Animations/Transitions、element.animate/WAAPI 与 SVG SMIL（SVG 用 pauseAnimations+setCurrentTime(atMs/1000)）；' +
            '不推进/不暂停 JS、rAF、setTimeout、GSAP、Canvas；JS/Canvas 动画用 waitMs 或页面钩子 window.__screenshotSeek(ms)。' +
            '页面钩子每次 capture 只调用一次；可返回原生 Promise（await，超时约 800ms；抛错/超时/非 Promise thenable 记 warning 后继续，副作用不回滚）；' +
            '钩子设 window.__screenshotSeek.takesCSS=true 且成功时引擎跳过自己的 CSS/WAAPI seek（cssSkipped=true）；钩子应幂等、不要并发、不要 play()。' +
            'atMs 是动画本地时间（含 delay）；fill:none 动画在 atMs>=endTime 时 clamp 到 endTime-1 以保留结束帧；' +
            'atMs 会尽早收集并暂停可 seek 动画（可能影响依赖 animationend/transitionend 的 JS）；动画在 waitMs 之后才创建、或极短（<1 帧）fill:none 动画可能漏采。' +
            'CSS 结束帧建议 animation-fill-mode: forwards/both（fill:none 由 clamp 处理）。' +
            'HTML 里的 JS 若未结束/无限等待会超时失败，同步死循环可能阻塞页面（超时无法抢占，请避免）。');
          var content;
          if (supportsImages) {
            lines.push('图片已作为原生 image 内容块注入（持久化引用，不含 base64）：请直接查看截图，不要声称看到没看到的内容。');
            lines.push('注意：单次模型请求最多注入 ' + MAX_PROVIDER_IMAGES + ' 个 image block（loop MAX_PROVIDER_IMAGES=' + MAX_PROVIDER_IMAGES +
              '，含 screenshot_html 与 read_image）；同一轮里更多图片不会自动发给模型，需要逐张用 read_image 回读或分轮查看。');
            content = [
              { type: 'text', text: lines.join('\n') },
              {
                type: 'image',
                image: {
                  ws: wsUsed,
                  path: finalPath,
                  version: version,
                  mime: 'image/png',
                  format: 'png',
                  rawSize: rawSize,
                  storedSize: storedSize,
                  width: width,
                  height: height,
                  size: rawSize
                }
              }
            ];
          } else {
            lines.push('当前模型未声明图片输入能力：截图已保存但未注入图片；不要假装看过截图。可把路径告诉用户，或换支持图片的模型；' +
              '用户可在 agent-files 空间查看/下载。');
            content = [{ type: 'text', text: lines.join('\n') }];
          }
          return { ok: true, data: data, content: content };
        }
      }
    ];
  }

  AG.createScreenshotTools = createScreenshotTools;
  AG.screenshotDefaults = { storage: STORAGE_AGENT_FILES, prefix: AGENT_FILES_SCREENSHOT_PREFIX };
  AG.normalizeScreenshotOutput = {
    agentFiles: normalizeAgentFilesOutput,
    workspace: normalizeWorkspaceOutput,
    defaultPath: defaultOutputPath
  };
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
