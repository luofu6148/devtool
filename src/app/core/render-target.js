/* devtool core · 统一渲染计划（RenderTarget）。
 * 只是内部解析：编辑器预览 / preview_run / screenshot / preview_show 共用；
 * 不新增 render.json、启动器或用户协议。
 *
 * 多文件的唯一定义：一个入口文件 + 可选 classic scripts 列表（入口最后）+ HTML 静态相对资源。
 * 不自动发现模块图，不解析 ESM/require/Node API。
 */
(function (DT) {
  'use strict';

  if (!DT) throw new Error('devtool core/render-target.js requires DT');

  function makeErr(code, msg, extra) {
    if (typeof DT.makeError === 'function') return DT.makeError(code, msg, extra);
    var e = new Error(msg || code);
    e.name = 'DevError';
    e.code = code;
    e.isDevError = true;
    if (extra) Object.keys(extra).forEach(function (k) { e[k] = extra[k]; });
    return e;
  }

  function norm(input) {
    var p = String(input == null ? '' : input).replace(/\\/g, '/').trim();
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

  function extOf(path) {
    var p = String(path == null ? '' : path);
    var base = p.slice(p.lastIndexOf('/') + 1);
    var i = base.lastIndexOf('.');
    return i <= 0 ? '' : base.slice(i + 1).toLowerCase();
  }

  function inRoot(p, root) {
    return root === '/' || p === root || p.indexOf(root + '/') === 0;
  }

  function guardPath(input, root, field) {
    if (typeof input !== 'string' || !input.trim()) {
      throw makeErr('EINVAL', field + ' 必须是非空字符串', { field: field });
    }
    if (input.indexOf('\u0000') !== -1) throw makeErr('EINVAL', field + ' 不能包含 NUL 字符', { field: field });
    var raw = input.trim().replace(/\\/g, '/');
    var abs = raw.charAt(0) === '/' ? norm(raw) : norm((root === '/' ? '' : root) + '/' + raw);
    if (!inRoot(abs, root)) {
      throw makeErr('EROOT', '路径越出当前会话工作区根（' + root + '）: ' + input, {
        field: field, path: input, rootPath: root, reason: 'workspace_root_escape'
      });
    }
    return abs;
  }

  /* 外部 URL 只接受 http/https；不带凭据；不判断站点是否允许嵌入（运行时才知道）。 */
  function normalizeExternalUrl(raw) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw makeErr('EINVAL', 'url 必须是非空 http/https 字符串', { field: 'url' });
    }
    if (raw.indexOf('\u0000') !== -1 || /[\u0000-\u001f\u007f]/.test(raw)) {
      throw makeErr('EINVAL', 'url 不能包含控制字符或换行', { field: 'url' });
    }
    var s = raw.trim();
    if (s.length > 4096) throw makeErr('ELIMIT', 'url 过长（最多 4096 字符）', { field: 'url' });
    if (!/^https?:\/\//i.test(s)) {
      throw makeErr('EINVAL', '只支持 http/https 外部网页 URL（不支持 javascript:/data:/file:/blob: 等）', { field: 'url' });
    }
    if (typeof URL === 'function') {
      var u;
      try { u = new URL(s); } catch (e) {
        throw makeErr('EINVAL', '外部 URL 格式不合法: ' + s, { field: 'url' });
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw makeErr('EINVAL', '只支持 http/https 外部网页 URL', { field: 'url' });
      }
      if (!u.hostname) throw makeErr('EINVAL', '外部 URL 缺少主机名: ' + s, { field: 'url' });
      if (u.username || u.password) {
        throw makeErr('EINVAL', '外部 URL 不允许携带用户名/密码（凭据不应进预览）', { field: 'url' });
      }
      return u.href;
    }
    // 无 URL 构造器的环境（部分测试/旧运行时的后备校验）
    var m = /^(https?):\/\/([^/?#\s]+)/i.exec(s);
    if (!m || !m[2] || m[2].indexOf('@') >= 0) {
      throw makeErr('EINVAL', '外部 URL 格式不合法: ' + s, { field: 'url' });
    }
    return s;
  }

  function urlOrigin(url) {
    if (typeof URL === 'function') {
      try { return new URL(url).origin; } catch (e) {}
    }
    var m = /^(https?:\/\/[^/?#]+)/i.exec(String(url || ''));
    return m ? m[1] : '';
  }

  var HTML = { html: 1, htm: 1 };
  var JS = { js: 1 };
  var JS_PREVIEW_ONLY = { mjs: 1, cjs: 1 };
  var TEXT = {
    css: 'css', md: 'md', markdown: 'md', svg: 'svg', txt: 'text', text: 'text', json: 'json'
  };
  var IMAGE = { png: 1, jpg: 1, jpeg: 1, gif: 1, webp: 1, bmp: 1, avif: 1, ico: 1 };
  var VIDEO = { mp4: 1, webm: 1, ogv: 1, ogg: 1, mov: 1 };
  var NEEDS_COMPILE = { ts: 1, tsx: 1, jsx: 1 };

  function plan(input) {
    input = input || {};
    var root = norm(input.rootPath == null || input.rootPath === '' ? '/' : input.rootPath);
    if (input.url !== undefined && input.url !== null) {
      if ((input.path !== undefined && input.path !== null && input.path !== '') ||
          (input.entry !== undefined && input.entry !== null && input.entry !== '')) {
        throw makeErr('EINVAL', 'url 与 path/entry 只能二选一', { field: 'url' });
      }
      if (input.scripts !== undefined && input.scripts !== null && (!Array.isArray(input.scripts) || input.scripts.length)) {
        throw makeErr('EINVAL', '外部 URL 不支持 scripts', { field: 'scripts' });
      }
      var externalUrl = normalizeExternalUrl(input.url);
      return {
        kind: 'url', entry: null, url: externalUrl, scripts: [],
        preview: true, screenshot: false, aiShow: true, headless: false,
        external: true, requiresUserConfirm: true, origin: urlOrigin(externalUrl),
        reason: '外部 URL（用户显式确认后展示）：只在 opaque sandbox iframe 中只读嵌入；受 X-Frame-Options/CSP frame-ancestors 限制，可能空白；AI 不能读取/截图外部页面，不保证登录态/存储',
        warnings: [
          '很多站点通过 X-Frame-Options 或 CSP frame-ancestors 拒绝嵌入；若空白请用“新标签打开”。',
          '外部页面联网/追踪/登录由该站点与用户浏览器决定；sandbox 无 allow-same-origin，不共享宿主 IDB/localStorage/cookie。'
        ]
      };
    }
    var hasPath = input.path !== undefined && input.path !== null && input.path !== '';
    var hasEntry = input.entry !== undefined && input.entry !== null && input.entry !== '';
    if (!hasPath && !hasEntry) {
      throw makeErr('EINVAL', '需要 path（或 entry）或 url', { field: 'path' });
    }
    var entry = guardPath(hasPath ? input.path : input.entry, root, hasPath ? 'path' : 'entry');
    if (hasPath && hasEntry) {
      var viaEntry = guardPath(input.entry, root, 'entry');
      if (viaEntry !== entry) {
        throw makeErr('EINVAL', 'path 与 entry 指向不同文件，只能传其一', { field: 'entry', path: entry, entry: viaEntry });
      }
    }
    var scripts = [];
    var rawScripts = input.scripts;
    if (rawScripts !== undefined && rawScripts !== null) {
      if (!Array.isArray(rawScripts)) {
        throw makeErr('EINVAL', 'scripts 必须是 classic JS 路径数组', { field: 'scripts' });
      }
      for (var i = 0; i < rawScripts.length; i++) {
        var sp = guardPath(rawScripts[i], root, 'scripts[' + i + ']');
        if (extOf(sp) !== 'js') {
          throw makeErr('EINVAL', 'scripts 只支持 classic .js 文件（不解析 ESM/CommonJS）: ' + rawScripts[i], {
            field: 'scripts', path: rawScripts[i]
          });
        }
        if (sp !== entry && scripts.indexOf(sp) < 0) scripts.push(sp);
      }
    }
    var ext = extOf(entry);
    var allowScripts = !!JS[ext] || !!JS_PREVIEW_ONLY[ext];
    if (scripts.length && !allowScripts) {
      throw makeErr('EINVAL', 'scripts 只用于 .js 入口；HTML 请用相对 <script src>，其他类型不支持额外脚本', {
        field: 'scripts', path: entry
      });
    }
    // 自定义 renderer = 用户写的 HTML/JS 入口（数据内联/静态）；不新增 manifest，仅显式标记时返回 kind:'custom'。
    var asCustom = input.custom === true || input.renderer === 'custom';
    if (HTML[ext]) {
      var h = {
        kind: 'html', entry: entry, scripts: [], preview: true, screenshot: true,
        aiShow: true, headless: true,
        reason: 'HTML 入口；相对 classic script/CSS/图片由 composeHtml 内联；也可作为自定义 renderer（数据内联/静态）'
      };
      if (asCustom) {
        h.kind = 'custom'; h.baseKind = 'html'; h.customRenderer = true;
        h.reason = '自定义 HTML renderer（数据内联/静态；不 fetch/Node/ESM）；' + h.reason;
      }
      return h;
    }
    if (JS[ext]) {
      scripts.push(entry);
      var j = {
        kind: 'js', entry: entry, scripts: scripts, preview: true, screenshot: true,
        aiShow: true, headless: true,
        reason: scripts.length > 1
          ? 'JS #app harness；classic scripts 按顺序加载，入口最后；不解析 ESM/require/Node API；也可作为自定义 renderer（数据内联/静态）'
          : 'JS #app harness；不解析 ESM/require/Node API；也可作为自定义 renderer（数据内联/静态）'
      };
      if (asCustom) {
        j.kind = 'custom'; j.baseKind = 'js'; j.customRenderer = true;
        j.reason = '自定义 JS renderer（数据内联/静态；不 fetch/Node/ESM）；' + j.reason;
      }
      return j;
    }
    if (JS_PREVIEW_ONLY[ext]) {
      scripts.push(entry);
      return {
        kind: 'js', entry: entry, scripts: scripts, preview: true, screenshot: false,
        aiShow: true, headless: true,
        reason: '.' + ext + ' 仅按 classic 预览 harness 试运行（不解析 ESM/CommonJS）；截图不支持'
      };
    }
    if (TEXT[ext]) {
      var view = TEXT[ext];
      return {
        kind: 'text', entry: entry, scripts: [], preview: true, screenshot: false,
        aiShow: true, headless: true, view: view,
        reason: (view === 'css' ? '编辑器 CSS 示例视图；不保证完整页面'
          : view === 'md' ? '编辑器按原文 pre 显示 Markdown（不渲染 MD）'
            : view === 'svg' ? 'SVG 由浏览器文档视图显示'
              : view === 'json' ? 'JSON 按文本 pre 显示'
                : '纯文本按 pre 显示') + '；截图只支持 HTML/JS 入口'
      };
    }
    if (IMAGE[ext]) {
      return {
        kind: 'image', entry: entry, scripts: [], preview: true, screenshot: false,
        aiShow: true, headless: true,
        reason: '图片/GIF 由 <img> 显示（GIF 可动）；截图工具只支持 HTML/JS 入口'
      };
    }
    if (ext === 'pdf') {
      return {
        kind: 'native', entry: entry, scripts: [], preview: true, screenshot: false,
        aiShow: false, headless: false,
        reason: 'PDF 由浏览器原生查看器显示（仅编辑器可见预览；是否可用以浏览器为准）；AI preview_run/preview_show 禁用 native PDF；截图不支持'
      };
    }
    if (VIDEO[ext]) {
      return {
        kind: 'native', entry: entry, scripts: [], preview: true, screenshot: false,
        aiShow: false, headless: false,
        reason: '视频由浏览器原生播放器显示（仅编辑器可见预览；是否可用以浏览器/编码为准）；AI preview_run/preview_show 禁用 native 视频；截图不支持'
      };
    }
    if (NEEDS_COMPILE[ext]) {
      return {
        kind: 'unsupported', entry: entry, scripts: [], preview: false, screenshot: false,
        aiShow: false, headless: false,
        reason: '.' + ext + ' 需要编译/转译；浏览器不解析 TS/JSX，请先用 classic .js 或 HTML'
      };
    }
    if (ext === 'node' || ext === 'wasm' || ext === 'py' || ext === 'sh' || ext === 'bash' || ext === 'rb' ||
        ext === 'go' || ext === 'rs' || ext === 'java' || ext === 'c' || ext === 'cc' || ext === 'cpp' ||
        ext === 'cs' || ext === 'php' || ext === 'lua') {
      return {
        kind: 'unsupported', entry: entry, scripts: [], preview: false, screenshot: false,
        aiShow: false, headless: false,
        reason: 'Node/后端/本机脚本语言不能在浏览器 iframe 运行；可改成 HTML/classic JS，或写自定义 HTML/JS renderer 并把数据内联或作为静态资源'
      };
    }
    return {
      kind: 'unsupported', entry: entry, scripts: [], preview: false, screenshot: false,
      aiShow: false, headless: false, customRendererSuggested: true,
      reason: '未知或不可自动渲染的类型（' + (ext ? '.' + ext : '无扩展名') + '）；可写自定义 HTML/JS renderer 并把数据内联或作为 HTML 静态相对资源；不自动发现 renderer/manifest'
    };
  }

  DT.RenderTarget = {
    plan: plan,
    normalizePath: function (input, rootPath) {
      return guardPath(input, norm(rootPath == null || rootPath === '' ? '/' : rootPath), 'path');
    },
    normalizeUrl: normalizeExternalUrl,
    urlOrigin: urlOrigin,
    extOf: extOf
  };
})(DT);
