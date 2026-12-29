/*
 * devtool HTML 截图引擎（src/app/ui/screenshot.js）Node 单测。
 * 无 DOM、无真实 iframe：覆盖能力探测、参数/尺寸限制、资源扫描、PNG 校验、
 * 截图文档包装（CSP/doctype/bootstrap）、工具注册、审计脱敏。
 * 真实 iframe/HTML-in-Canvas 捕获由浏览器 spike（shot-spike.html）与临时构建的
 * devtool 页面验证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SCREENSHOT_JS = path.join(ROOT, 'src', 'app', 'ui', 'screenshot.js');

const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

function makeErr(code, message, extra) {
  const e = new Error(message || code);
  e.name = 'DevError';
  e.code = code;
  e.isDevError = true;
  if (extra) Object.keys(extra).forEach((k) => { e[k] = extra[k]; });
  return e;
}

function loadScreenshot(extra = {}) {
  const sandbox = {
    console,
    atob: globalThis.atob,
    ...extra
  };
  sandbox.globalThis = sandbox;
  sandbox.DT = {
    ERR: {
      EINVAL: 'EINVAL', EROOT: 'EROOT', EIO: 'EIO', ELIMIT: 'ELIMIT',
      ETIMEOUT: 'ETIMEOUT', EEXIST: 'EEXIST', EUNSUPPORTED: 'EUNSUPPORTED',
      ENOENT: 'ENOENT', EABORT: 'EABORT'
    },
    makeError: makeErr,
    ...(extra.DT || {})
  };
  vm.createContext(sandbox);
  const baseErr = sandbox.DT.ERR;
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/app/core/util.js'), 'utf8'), sandbox, { filename: 'core/util.js' });
  sandbox.DT.ERR = Object.assign({}, sandbox.DT.ERR, baseErr);
  vm.runInContext(fs.readFileSync(SCREENSHOT_JS, 'utf8'), sandbox, { filename: 'ui/screenshot.js' });
  return { DT: sandbox.DT, sandbox };
}

async function expectCode(promise, code) {
  let err;
  let rejected = false;
  try { await promise; } catch (e) { rejected = true; err = e; }
  assert.equal(rejected, true, `期望以 ${code} 拒绝，实际成功`);
  assert.equal(err && err.code, code, `期望 ${code}，实际 ${err && err.code}（${err && err.message}）`);
  return err;
}

function expectThrow(fn, code) {
  let err;
  let thrown = false;
  try { fn(); } catch (e) { thrown = true; err = e; }
  assert.equal(thrown, true, `期望同步抛出 ${code}，实际未抛出`);
  assert.equal(err && err.code, code, `期望 ${code}，实际 ${err && err.code}（${err && err.message}）`);
  return err;
}

test('screenshot: 能力探测只依赖 drawElementImage/requestPaint；无 DOM 时明确不支持', () => {
  const { DT } = loadScreenshot();
  const caps = DT.Screenshot.capabilities();
  assert.equal(caps.supported, false);
  assert.match(caps.reason, /Chrome\/Chromium 157\+/);
  assert.match(caps.required, /Chrome 157\+/);
  assert.equal(caps.api.drawElementImage, false);
  assert.equal(caps.api.requestPaint, false);

  // 只实现 drawElementImage、缺 requestPaint → 不支持（不能假装可用）
  const onlyDraw = loadScreenshot({ CanvasRenderingContext2D: { prototype: { drawElementImage() {} } }, HTMLCanvasElement: { prototype: {} } });
  const c1 = onlyDraw.DT.Screenshot.capabilities();
  assert.equal(c1.supported, false);
  assert.equal(c1.api.drawElementImage, true);
  assert.equal(c1.api.requestPaint, false);
  assert.match(c1.reason, /requestPaint|HTML-in-Canvas/);

  // 两个都在 → 支持；content 属性只做信息记录，不作为唯一门槛
  const both = loadScreenshot({
    CanvasRenderingContext2D: { prototype: { drawElementImage() {} } },
    HTMLCanvasElement: { prototype: { requestPaint() {}, captureElementImage() {} } }
  });
  const c2 = both.DT.Screenshot.capabilities();
  assert.equal(c2.supported, true);
  assert.equal(c2.reason, '');
  assert.equal(c2.api.canvasContent, false);
  assert.equal(c2.api.captureElementImage, true);
});

test('screenshot: 默认尺寸/dpr 与上限', () => {
  const { DT, sandbox } = loadScreenshot();
  const d = DT.Screenshot.normalizeOptions({});
  assert.equal(d.width, 390);
  assert.equal(d.height, 844);
  assert.equal(d.dpr, 1);
  assert.equal(d.canvasWidth, 390);
  assert.equal(d.canvasHeight, 844);
  assert.equal(d.timeoutMs, 15000);

  const d2 = DT.Screenshot.normalizeOptions({ width: 360, height: 1200, dpr: 2 });
  assert.equal(d2.canvasWidth, 720);
  assert.equal(d2.canvasHeight, 2400);

  // 默认 dpr = min(devicePixelRatio, 2)
  sandbox.devicePixelRatio = 3.5;
  assert.equal(DT.Screenshot.normalizeOptions({}).dpr, 2);
  sandbox.devicePixelRatio = 1.25;
  assert.equal(DT.Screenshot.normalizeOptions({}).dpr, 1.25);
  delete sandbox.devicePixelRatio;

  expectThrow(() => DT.Screenshot.normalizeOptions({ width: 0 }), 'EINVAL');
  expectThrow(() => DT.Screenshot.normalizeOptions({ width: 5000 }), 'EINVAL');
  expectThrow(() => DT.Screenshot.normalizeOptions({ height: 1.5 }), 'EINVAL');
  expectThrow(() => DT.Screenshot.normalizeOptions({ dpr: 0 }), 'EINVAL');
  expectThrow(() => DT.Screenshot.normalizeOptions({ dpr: 4 }), 'EINVAL');
  expectThrow(() => DT.Screenshot.normalizeOptions({ dpr: '2' }), 'EINVAL');
  expectThrow(() => DT.Screenshot.normalizeOptions({ width: 2000, height: 2000, dpr: 3 }), 'ELIMIT');
  expectThrow(() => DT.Screenshot.normalizeOptions({ width: 2000, height: 100, dpr: 3 }), 'ELIMIT');
  expectThrow(() => DT.Screenshot.normalizeOptions({ timeoutMs: 100 }), 'EINVAL');
  expectThrow(() => DT.Screenshot.normalizeOptions({ timeoutMs: 60000 }), 'EINVAL');
});

test('screenshot: 资源扫描区分外部/相对/data，去重并限量', () => {
  const { DT } = loadScreenshot();
  const html = [
    '<link rel="stylesheet" href="https://cdn.example.com/a.css">',
    '<script src="//cdn.example.com/b.js"></script>',
    "<img src='http://example.com/p.png'>",
    '<img src="./local.png">',
    '<img src="data:image/png;base64,AAAA">',
    '<style>.a{background:url(https://cdn.example.com/bg.png)} .b{background:url(local-bg.png)} @import url(https://cdn.example.com/c.css);</style>',
    '<a href="https://example.com/page">link</a>'
  ].join('\n');
  const r = DT.Screenshot.findResources(html);
  assert.deepEqual(Array.from(r.external).sort(), [
    '//cdn.example.com/b.js',
    'http://example.com/p.png',
    'https://cdn.example.com/a.css',
    'https://cdn.example.com/bg.png',
    'https://cdn.example.com/c.css'
  ].sort());
  assert.ok(r.relative.includes('./local.png'));
  assert.ok(r.relative.includes('local-bg.png'));
  assert.ok(!r.external.includes('https://example.com/page'), 'a href 不加载资源，不算外部资源');
  assert.equal(r.externalCount, r.external.length);

  // 去重 + 上限 20
  let many = '';
  for (let i = 0; i < 30; i++) many += '<img src="https://e.com/' + (i % 25) + '.png">';
  const r2 = DT.Screenshot.findResources(many);
  assert.equal(r2.external.length, 20);
  assert.equal(new Set(r2.external).size, 20);
});

test('screenshot: PNG dataURL 校验（魔数/IHDR/字节数）', () => {
  const { DT } = loadScreenshot();
  const ok = DT.Screenshot.parsePngDataUrl(PNG_1X1);
  assert.equal(ok.width, 1);
  assert.equal(ok.height, 1);
  assert.equal(ok.rawSize, 68);
  assert.equal(ok.dataUrlChars, PNG_1X1.length);

  assert.equal(DT.Screenshot.parsePngDataUrl('data:image/jpeg;base64,/9j/4AAQ'), null);
  assert.equal(DT.Screenshot.parsePngDataUrl('not-a-data-url'), null);
  assert.equal(DT.Screenshot.parsePngDataUrl(null), null);
  assert.equal(DT.Screenshot.parsePngDataUrl('data:image/png;base64,AAAA'), null);
  // 合法 base64 但 PNG 签名不对
  const badMagic = 'data:image/png;base64,' + Buffer.from('not a real png file at all!!').toString('base64');
  assert.equal(DT.Screenshot.parsePngDataUrl(badMagic), null);
});

test('screenshot: 文档包装前置 doctype/charset/CSP，并追加 bootstrap', () => {
  const { DT } = loadScreenshot();
  const csp = DT.Screenshot.csp;
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /frame-src 'none'/);
  assert.match(csp, /script-src 'unsafe-inline'/);
  assert.match(csp, /img-src data: blob:/);

  const full = '<!DOCTYPE html><html><head><title>x</title></head><body><h1>hi</h1></body></html>';
  const doc = DT.Screenshot.buildShotDocument(full, { id: 'shot_x', width: 390, height: 844, dpr: 2, settleMs: 160 });
  assert.match(doc, /^<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"/);
  assert.ok(doc.includes(full.slice('<!DOCTYPE html>'.length)), '完整文档主体保留');
  assert.ok(doc.indexOf('Content-Security-Policy') < doc.indexOf('<h1>hi</h1>'), 'CSP 必须前置于用户内容');
  assert.ok(doc.includes('dtShotBootstrap'), 'bootstrap 函数被内联');
  assert.ok(doc.includes('"id":"shot_x"'));
  assert.ok(doc.includes('"width":390'));
  assert.ok(doc.includes('"dpr":2'));
  assert.ok(doc.trimEnd().endsWith('</script>'), 'bootstrap 追加在文档末尾');

  const frag = '<div style="color:red">fragment</div>';
  const doc2 = DT.Screenshot.buildShotDocument(frag, { id: 'shot_y', width: 100, height: 100, dpr: 1, settleMs: 0 });
  assert.match(doc2, /^<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"/);
  assert.ok(doc2.includes(frag));
  assert.ok(doc2.indexOf('Content-Security-Policy') < doc2.indexOf(frag));

  expectThrow(() => DT.Screenshot.buildShotDocument('', { id: 's', width: 1, height: 1, dpr: 1 }), 'EINVAL');
  expectThrow(() => DT.Screenshot.buildShotDocument('x'.repeat(DT.Screenshot.limits.maxDocChars + 1), { id: 's', width: 1, height: 1, dpr: 1 }), 'ELIMIT');
});

test('screenshot: 无能力/无 DOM 时 capture 明确失败，不假装成功', async () => {
  const { DT } = loadScreenshot();
  const e1 = await expectCode(DT.Screenshot.capture({ html: '<div>x</div>' }), 'EUNSUPPORTED');
  assert.match(e1.message, /Chrome\/Chromium 157\+/);
  assert.equal(e1.reason, 'HTML_SCREENSHOT_UNSUPPORTED');

  // 伪造能力存在但没有 document：不得创建幽灵结果
  const fake = loadScreenshot({
    CanvasRenderingContext2D: { prototype: { drawElementImage() {} } },
    HTMLCanvasElement: { prototype: { requestPaint() {} } }
  });
  const e2 = await expectCode(fake.DT.Screenshot.capture({ html: '<div>x</div>' }), 'EIO');
  assert.match(e2.message, /没有可用的页面 DOM/);

  // 输入校验先于 DOM：缺 html/path、两者都给、空 html
  await expectCode(fake.DT.Screenshot.capture({}), 'EINVAL');
  await expectCode(fake.DT.Screenshot.capture({ html: 'x', path: '/a.html' }), 'EINVAL');
  await expectCode(fake.DT.Screenshot.capture({ html: '   ' }), 'EINVAL');
  await expectCode(fake.DT.Screenshot.capture({ path: '/a.css' }), 'EINVAL');
  await expectCode(fake.DT.Screenshot.capture({ html: 'x'.repeat(fake.DT.Screenshot.limits.maxSourceChars + 1) }), 'ELIMIT');
  await expectCode(fake.DT.Screenshot.capture({ html: '<div>x</div>', width: 5000 }), 'EINVAL');
});

test('screenshot: devtool 工具 screenshot.capture 注册（risk=write）与 dispose 容错', () => {
  const { DT } = loadScreenshot();
  const registered = [];
  const tools = { register(def) { registered.push(def); } };
  const r = DT.Screenshot.registerTools(tools, { workspace: { write() {}, stat() {}, read() {} } });
  assert.equal(r.registered, true);
  assert.equal(registered.length, 1);
  const def = registered[0];
  assert.equal(def.id, 'screenshot.capture');
  assert.equal(def.risk, 'write');
  assert.equal(typeof def.run, 'function');
  assert.ok(def.input && def.input.html && def.input.path && def.input.outputPath);
  assert.ok(def.input.scripts && def.input.canvasMode);
  assert.match(def.description, /Chrome 157\+/);
  assert.equal(DT.Screenshot.dispose(), true);
});

test('audit: html 参数脱敏、outputPath 进入目标定位；screenshot 不把 HTML 写进审计摘要', async () => {
  // 复用 devtool core 的 tools.js 审计辅助（不启动完整 app）
  const sandbox = { console, TextEncoder, TextDecoder, Buffer, setTimeout, clearTimeout, DT: {} };
  sandbox.globalThis = sandbox;
  sandbox.DT = {};
  vm.createContext(sandbox);
  for (const f of ['util.js', 'tools.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', 'app', 'core', f), 'utf8'), sandbox, { filename: 'core/' + f });
  }
  const meta = sandbox.DT.auditMeta;
  const summary = meta.summarizeArgs({ html: 'SECRET_HTML_BODY', path: '/x.html', outputPath: '/screenshots/x.png', width: 390 });
  assert.ok(!summary.includes('SECRET_HTML_BODY'), '审计摘要不得包含 html 正文');
  assert.ok(summary.includes('已省略'));
  assert.ok(summary.includes('/screenshots/x.png'));
  const target = meta.extractTarget({ ws: 'default', path: '/x.html', outputPath: '/screenshots/x.png', content: 'SECRET' });
  assert.deepEqual(JSON.parse(JSON.stringify(target)), { ws: 'default', path: '/x.html', outputPath: '/screenshots/x.png' });
});

/* ================================================================== *
 * 工作区绑定的资源内联根守卫（composeHtml opts.rootPath / 引擎 path 根守卫）
 * ================================================================== */

function loadWorkspaceCompose() {
  // workspace.js 加载时会 setTimeout(ensurePreviewTools) 重试；这里用 no-op 定时器避免测试空转 12s。
  const sandbox = { console, TextEncoder, TextDecoder, setTimeout: () => 0, clearTimeout: () => {}, atob: globalThis.atob, btoa: globalThis.btoa, DT: {} };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ['src/app/core/util.js', 'src/app/ui/workspace.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sandbox, { filename: f });
  }
  return sandbox;
}

test('composeHtml: 双 classic JS 文件内联 + rootPath 限定相对资源不越出会话工作区根；默认 / 保持预览行为', async () => {
  const sandbox = loadWorkspaceCompose();
  const reads = [];
  const fixtures = {
    '/app/helper.js': { encoding: 'utf8', content: 'window.__helper=function(v){return "H:"+v;};', mime: 'text/javascript', version: 1 },
    '/app/app.js': { encoding: 'utf8', content: 'document.getElementById("x").textContent=window.__helper("ok");', mime: 'text/javascript', version: 1 },
    '/app/pic.png': { encoding: 'dataurl', content: PNG_1X1, mime: 'image/png', version: 1 },
    '/app/in.png': { encoding: 'dataurl', content: PNG_1X1, mime: 'image/png', version: 1 },
    '/app/logo.svg': { encoding: 'utf8', content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#0af"/></svg>', mime: 'image/svg+xml', version: 1 },
    '/app/bg.svg': { encoding: 'utf8', content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4" fill="#fa0"/></svg>', mime: 'image/svg+xml', version: 1 },
    '/app/stripe.png': { encoding: 'dataurl', content: PNG_1X1, mime: 'image/png', version: 1 },
    '/app/a.css': { encoding: 'utf8', content: '@import "./b.css"; @import "./layer.css" layer(demo) supports(display:block); .imp{background:url(./in.png)}', mime: 'text/css', version: 1 },
    '/app/layer.css': { encoding: 'utf8', content: '.lay{background:url(./pic.png)}', mime: 'text/css', version: 1 },
    '/app/b.css': { encoding: 'utf8', content: '.b{background:url(./pic.png)} @font-face{font-family:X;src:url(./font.woff2)}', mime: 'text/css', version: 1 },
    '/app/font.woff2': { encoding: 'dataurl', content: 'data:font/woff2;base64,QUJD', mime: 'font/woff2', version: 1 },
    '/outside.css': { encoding: 'utf8', content: 'body{color:red}', mime: 'text/css', version: 1 },
    '/outside.png': { encoding: 'dataurl', content: PNG_1X1, mime: 'image/png', version: 1 }
  };
  sandbox.DT.workspace = {
    read: async (ws, p) => {
      reads.push({ ws, p });
      if (!fixtures[p]) throw Object.assign(new Error('not found: ' + p), { code: 'ENOENT' });
      return Object.assign({ ws, path: p }, fixtures[p]);
    }
  };
  const html = '<!doctype html><html><head>' +
    '<link rel="stylesheet" href="../outside.css">' +
    '<link rel="stylesheet" href="./style.css">' +
    '<link rel="stylesheet" href="./a.css">' +
    '</head><body>' +
    '<script src="./helper.js"></script>' +
    '<script src="./app.js"></script>' +
    '<img src="./pic.png">' +
    '<img src="../outside.png">' +
    '<img src="./logo.svg" srcset="./pic.png 1x, ./logo.svg 2x">' +
    '<picture><source srcset="./logo.svg 1x, ./pic.png 2x"><img src="./pic.png"></picture>' +
    '<div style="background-image:url(./stripe.png)"></div>' +
    '<style>body{background:url(../outside.png)} .x{background:url(./in.png)} .svg{background:url(./bg.svg)}</style>' +
    '</body></html>';
  const out = await sandbox.DT.previewHeadless.composeHtml('default', '/app/index.html', html, { noHook: true, rootPath: '/app' });
  const readPaths = reads.map((r) => r.p);
  assert.ok(readPaths.includes('/app/helper.js'));
  assert.ok(readPaths.includes('/app/app.js'));
  assert.ok(readPaths.indexOf('/app/helper.js') < readPaths.indexOf('/app/app.js'), '脚本按文档顺序读取/内联');
  assert.ok(readPaths.includes('/app/pic.png'));
  assert.ok(readPaths.includes('/app/in.png'));
  assert.ok(!readPaths.includes('/outside.css'), '不得读取根外 CSS');
  assert.ok(!readPaths.includes('/outside.png'), '不得读取根外图片');
  assert.ok(!readPaths.some((p) => p.indexOf('/outside') === 0));
  assert.ok(out.includes('window.__helper=function(v){return "H:"+v;};'), 'helper.js 内联');
  assert.ok(out.includes('window.__helper("ok")'), 'app.js 内联');
  assert.ok(out.indexOf('window.__helper=function') < out.indexOf('window.__helper("ok")'), '双 classic 脚本按顺序内联');
  assert.ok(!out.includes('src="./helper.js"') && !out.includes('src="./app.js"'), 'script src 已替换为内联脚本');
  assert.ok(out.includes('data:image/png;base64,'), '根内图片内联');
  assert.ok(out.includes('data:image/svg+xml;base64,'), '根内 SVG 图片必须内联');
  assert.ok(out.includes('src="data:image/svg+xml;base64,'), 'img/logo.svg 用 data URL 内联');
  assert.ok(out.includes('url(\"data:image/svg+xml;base64,'), 'CSS url() 的 SVG 也用 data URL 内联');
  assert.ok(out.includes('style="background-image:url(&quot;data:image/png;base64,'), 'style 属性里的相对 url() 必须内联');
  assert.ok(out.includes('srcset="data:image/png;base64,') && out.includes('data:image/svg+xml;base64,'), 'img/source srcset 候选必须内联');
  assert.ok(out.includes('.b{background:url("data:image/png;base64,') && out.includes('.imp{background:url("data:image/png;base64,'), '@import 的 CSS 与内部 url() 必须内联');
  assert.ok(out.includes('@font-face') && out.includes('data:font/woff2;base64,'), '字体 url() 必须内联');
  assert.ok(out.includes('@layer demo {') && out.includes('@supports (display:block) {') && out.includes('.lay{background:url("data:image/png;base64,'), '@import layer/supports 修饰符不能当媒体查询');
  const svgB64 = (out.match(/src="data:image\/svg\+xml;base64,([^\"]+)"/) || [])[1] || '';
  assert.ok(svgB64 && Buffer.from(svgB64, 'base64').toString('utf8').includes('<svg'), 'SVG 文本按 UTF-8 编码后可还原');
  assert.ok(!out.includes('body{color:red}'), '根外 CSS 未内联');
  assert.ok(out.includes('../outside.css'), '根外引用保留（CSP 阻断，不会被加载）');

  // 默认 rootPath=/（预览既有行为）：根外资源仍按原行为内联
  reads.length = 0;
  const out2 = await sandbox.DT.previewHeadless.composeHtml('default', '/app/index.html', '<!doctype html><html><head><link rel="stylesheet" href="../outside.css"></head><body></body></html>', { noHook: true });
  assert.ok(reads.some((r) => r.p === '/outside.css'));
  assert.ok(out2.includes('body{color:red}'));
});

test('screenshot capture: path 输入与相对资源受 rootPath 约束（越根直接 EROOT，不读文件）', async () => {
  const sandbox = loadScreenshot({
    CanvasRenderingContext2D: { prototype: { drawElementImage() {} } },
    HTMLCanvasElement: { prototype: { requestPaint() {} } }
  });
  const reads = [];
  sandbox.DT.workspace = {
    read: async (ws, p) => { reads.push(p); return { encoding: 'utf8', content: '<div>x</div>', mime: 'text/html', version: 1, path: p }; }
  };
  await expectCode(sandbox.DT.Screenshot.capture({ path: '/other/x.html', ws: 'default', rootPath: '/app' }), 'EROOT');
  await expectCode(sandbox.DT.Screenshot.capture({ path: '../x.html', ws: 'default', rootPath: '/app' }), 'EROOT');
  assert.equal(reads.length, 0, '越根 path 不得触发工作区读取');
  // 根内 path 通过路径校验后进入 DOM 阶段（Node 无 DOM → EIO）；读取发生在根内
  await expectCode(sandbox.DT.Screenshot.capture({ path: 'page.html', ws: 'default', rootPath: '/app' }), 'EIO');
  assert.deepEqual(reads, ['/app/page.html']);
});

/* ================================================================== *
 * 2.4.2：waitMs / atMs / 瞬态重试
 * ================================================================== */

test('screenshot: waitMs/atMs 默认与范围；atMs 才注入早期动画收集器', () => {
  const { DT } = loadScreenshot();
  const d = DT.Screenshot.normalizeOptions({});
  assert.equal(d.waitMs, 0);
  assert.equal(d.atMs, null);
  assert.equal(d.settleMs, 160);
  const d2 = DT.Screenshot.normalizeOptions({ waitMs: 700, atMs: 0 });
  assert.equal(d2.waitMs, 700);
  assert.equal(d2.atMs, 0, 'atMs=0 是显式时间点，不能当成未设置');
  const d3 = DT.Screenshot.normalizeOptions({ waitMs: 0, atMs: 300000 });
  assert.equal(d3.atMs, 300000);
  const d4 = DT.Screenshot.normalizeOptions({ waitMs: 5000, atMs: 300000 });
  assert.equal(d4.waitMs, 5000);

  expectThrow(() => DT.Screenshot.normalizeOptions({ waitMs: -1 }), 'EINVAL');
  expectThrow(() => DT.Screenshot.normalizeOptions({ waitMs: 5001 }), 'EINVAL');
  expectThrow(() => DT.Screenshot.normalizeOptions({ waitMs: 1.5 }), 'EINVAL');
  expectThrow(() => DT.Screenshot.normalizeOptions({ atMs: -1 }), 'EINVAL');
  expectThrow(() => DT.Screenshot.normalizeOptions({ atMs: 300001 }), 'EINVAL');
  expectThrow(() => DT.Screenshot.normalizeOptions({ atMs: 1.5 }), 'EINVAL');

  const cfgBase = { id: 's', width: 100, height: 100, dpr: 1, settleMs: 160 };
  const withAt = DT.Screenshot.buildShotDocument('<div>x</div>', { ...cfgBase, waitMs: 1200, atMs: 500 });
  assert.ok(withAt.includes('"waitMs":1200'));
  assert.ok(withAt.includes('"atMs":500'));
  assert.ok(withAt.includes('dtShotEarlyCollector'), 'atMs 时注入早期动画收集器');
  assert.ok(withAt.indexOf('dtShotEarlyCollector') < withAt.indexOf('<div>x</div>'), '收集器必须在用户内容之前');
  const withoutAt = DT.Screenshot.buildShotDocument('<div>x</div>', { ...cfgBase, waitMs: 0, atMs: null });
  assert.ok(!withoutAt.includes('dtShotEarlyCollector'), '不传 atMs 不改变默认截图路径');
  assert.ok(withoutAt.includes('"atMs":null'));
  assert.ok(withoutAt.includes('"waitMs":0'));
  const zeroAt = DT.Screenshot.buildShotDocument('<div>x</div>', { ...cfgBase, waitMs: 0, atMs: 0 });
  assert.ok(zeroAt.includes('dtShotEarlyCollector'), 'atMs=0 也要注入收集器');
  assert.ok(zeroAt.includes('"atMs":0'));
});

test('screenshot: 瞬态错误分类与一次性重试（EShotFailed/瞬时 EIO）', async () => {
  const { DT } = loadScreenshot();
  const E = (code, message, extra) => makeErr(code, message || code, extra);
  assert.equal(DT.Screenshot.isTransientCaptureError(E('EIO', 'x', { reason: 'EShotFailed', transient: true })), true);
  assert.equal(DT.Screenshot.isTransientCaptureError(E('EIO', 'x', { reason: 'EShotFailed' })), true);
  assert.equal(DT.Screenshot.isTransientCaptureError(E('EIO', 'x', { transient: true })), true);
  assert.equal(DT.Screenshot.isTransientCaptureError(E('EIO', 'x', { reason: 'EShotPngInvalid' })), true);
  for (const code of ['EINVAL', 'EROOT', 'EEXIST', 'ELIMIT', 'EUNSUPPORTED', 'ETIMEOUT', 'EABORT']) {
    assert.equal(DT.Screenshot.isTransientCaptureError(E(code, 'x', { transient: true })), false, code + ' 不应重试');
  }
  assert.equal(DT.Screenshot.isTransientCaptureError(E('EIO', 'plain')), false, '无瞬时标记的 EIO 不重试');
  assert.equal(DT.Screenshot.isTransientCaptureError(null), false);

  // 第一次瞬态失败、第二次成功：只重试一次，标注 captureAttempts/retried/firstError
  let calls = 0;
  let r = await DT.Screenshot.runTransientRetry(async () => {
    calls++;
    if (calls === 1) throw E('EIO', 'first transient', { reason: 'EShotFailed', transient: true });
    return { ok: true };
  });
  assert.equal(calls, 2);
  assert.equal(r.ok, true);
  assert.equal(r.captureAttempts, 2);
  assert.equal(r.retried, true);
  assert.equal(r.firstError.reason, 'EShotFailed');

  // 两次都瞬态失败：只重试一次（共 2 次），保留第二次错误信息/原因并标注
  calls = 0;
  let err = null;
  try {
    await DT.Screenshot.runTransientRetry(async () => {
      calls++;
      if (calls === 1) throw E('EIO', 'first transient', { reason: 'EShotFailed', transient: true });
      throw E('EIO', 'second transient', { reason: 'EShotFailed', transient: true });
    });
  } catch (e) { err = e; }
  assert.equal(calls, 2);
  assert.equal(err.message, 'second transient');
  assert.equal(err.reason, 'EShotFailed');
  assert.equal(err.retried, true);
  assert.equal(err.captureAttempts, 2);
  assert.equal(err.firstError.message, 'first transient');

  // 确定性错误不重试
  calls = 0;
  err = null;
  try {
    await DT.Screenshot.runTransientRetry(async () => { calls++; throw E('EINVAL', 'bad args'); });
  } catch (e) { err = e; }
  assert.equal(calls, 1);
  assert.equal(err.code, 'EINVAL');
  assert.equal(err.retried, undefined);
  assert.equal(err.captureAttempts, undefined);

  // 瞬态后遇到确定性错误：重试一次后保留第二次错误码/原因
  calls = 0;
  err = null;
  try {
    await DT.Screenshot.runTransientRetry(async () => {
      calls++;
      if (calls === 1) throw E('EIO', 'transient', { reason: 'EShotFailed', transient: true });
      throw E('ELIMIT', 'too big', { reason: 'size' });
    });
  } catch (e) { err = e; }
  assert.equal(calls, 2);
  assert.equal(err.code, 'ELIMIT');
  assert.equal(err.reason, 'size');
  assert.equal(err.retried, true);
});

/* ================================================================== *
 * 2.4.3：F1 canvasMode / JS-only harness / 注入与纯函数
 * ================================================================== */

test('screenshot: canvasMode 默认 off，支持 off/convert（兼容 true/false），非法值 EINVAL', () => {
  const { DT } = loadScreenshot();
  assert.equal(DT.Screenshot.normalizeOptions({}).canvasMode, 'off');
  assert.equal(DT.Screenshot.normalizeOptions({ canvasMode: 'off' }).canvasMode, 'off');
  assert.equal(DT.Screenshot.normalizeOptions({ canvasMode: 'convert' }).canvasMode, 'convert');
  assert.equal(DT.Screenshot.normalizeOptions({ canvasMode: ' CONVERT ' }).canvasMode, 'convert');
  assert.equal(DT.Screenshot.normalizeOptions({ canvasMode: true }).canvasMode, 'convert');
  assert.equal(DT.Screenshot.normalizeOptions({ canvasMode: false }).canvasMode, 'off');
  expectThrow(() => DT.Screenshot.normalizeOptions({ canvasMode: 'on' }), 'EINVAL');
  expectThrow(() => DT.Screenshot.normalizeOptions({ canvasMode: 1 }), 'EINVAL');
  expectThrow(() => DT.Screenshot.normalizeOptions({ canvasMode: {} }), 'EINVAL');
});

test('screenshot: buildShotDocument 传递 canvasMode/collectScriptErrors；仅 JS-only 注入错误收集器', () => {
  const { DT } = loadScreenshot();
  const base = { id: 's', width: 100, height: 100, dpr: 1, settleMs: 0 };
  const plain = DT.Screenshot.buildShotDocument('<div>x</div>', { ...base, canvasMode: 'off' });
  assert.ok(plain.includes('"canvasMode":"off"'));
  assert.ok(plain.includes('"collectScriptErrors":false'));
  assert.ok(!plain.includes('dtShotErrorCollector'), 'HTML 默认不注入错误收集器');

  const js = DT.Screenshot.buildShotDocument('<div>x</div>', { ...base, canvasMode: 'convert', collectScriptErrors: true });
  assert.ok(js.includes('"canvasMode":"convert"'));
  assert.ok(js.includes('"collectScriptErrors":true'));
  assert.ok(js.includes('dtShotErrorCollector'), 'JS-only 注入错误收集器');
  assert.ok(js.indexOf('dtShotErrorCollector') < js.indexOf('<div>x</div>'), '收集器在用户内容之前');
  assert.ok(js.includes('dtShotBootstrap'));
});

test('screenshot: JS-only harness 最小 #app、classic 脚本按序、不生成 module、转义 </script>', () => {
  const { DT } = loadScreenshot();
  const html = DT.Screenshot.buildJsHarness(['window.a=1;', 'window.a+=2;']);
  assert.match(html, /^<!DOCTYPE html>/);
  assert.ok(html.includes('<div id="app"></div>'));
  assert.ok(html.includes('<script>window.a=1;</script><script>window.a+=2;</script>'));
  assert.ok(html.indexOf('window.a=1;') < html.indexOf('window.a+=2;'));
  assert.ok(html.includes('background:#0f1424'), '与编辑器 buildJsHarness 的 headStyle 对齐');
  assert.ok(!/type\s*=\s*["']module["']/i.test(html), '不生成 type=module');

  const escaped = DT.Screenshot.buildJsHarness(['var s="</script><img src=x>";']);
  assert.ok(escaped.includes('<script>var s="<\\/script><img src=x>";</script>'));
  assert.ok(!escaped.includes('</script><img'), '脚本内容里的 </script> 不得逃逸');
});

test('screenshot: resolveSource JS-only 单文件/多 scripts/入口最后/load 错误/rootPath 守卫', async () => {
  const { DT } = loadScreenshot();
  const reads = [];
  const fixtures = {
    '/site/helper.js': 'window.__h="H";',
    '/site/helper2.js': 'window.__h+="2";',
    '/site/main.js': 'document.getElementById("app").textContent=window.__h+"M";',
    '/site/mod.mjs': 'export const x=1;',
    '/site/esm.mjs': 'import { x } from "./mod.mjs"; window.x=x;'
  };
  DT.workspace = {
    read: async (ws, p) => {
      reads.push(p);
      if (!fixtures[p]) {
        const e = new Error('not found: ' + p);
        e.code = 'ENOENT';
        throw e;
      }
      return { ws, path: p, encoding: 'utf8', mime: 'text/javascript', version: 1, content: fixtures[p] };
    }
  };
  const R = DT.Screenshot;

  let src = await R.resolveSource({ path: '/site/main.js', ws: 'default', rootPath: '/site' });
  assert.equal(src.kind, 'js');
  assert.equal(src.entry, '/site/main.js');
  assert.equal(src.path, '/site/main.js');
  assert.deepEqual(Array.from(src.scripts), ['/site/main.js']);
  assert.equal(src.scriptCount, 1);
  assert.equal(src.scriptErrors.length, 0);
  assert.ok(src.html.includes('<div id="app"></div>'));
  assert.ok(src.html.includes(fixtures['/site/main.js']));

  // 多 scripts：helper 按序，入口最后执行/最后内联
  reads.length = 0;
  src = await R.resolveSource({
    path: '/site/main.js', ws: 'default', rootPath: '/site',
    scripts: ['/site/helper.js', '/site/helper2.js']
  });
  assert.equal(src.kind, 'scripts');
  assert.deepEqual(Array.from(src.scripts), ['/site/helper.js', '/site/helper2.js', '/site/main.js']);
  assert.equal(src.scriptCount, 3);
  assert.deepEqual(reads, ['/site/helper.js', '/site/helper2.js', '/site/main.js']);
  const i1 = src.html.indexOf(fixtures['/site/helper.js']);
  const i2 = src.html.indexOf(fixtures['/site/helper2.js']);
  const i3 = src.html.indexOf(fixtures['/site/main.js']);
  assert.ok(i1 >= 0 && i1 < i2 && i2 < i3, '内联顺序 = 执行顺序 = scripts 后入口');

  // 与 RenderTarget 对齐：入口/重复 helper 去重，入口只最后执行一次
  reads.length = 0;
  src = await R.resolveSource({
    path: '/site/main.js', ws: 'default', rootPath: '/site',
    scripts: ['/site/main.js', '/site/helper.js', '/site/helper.js']
  });
  assert.equal(src.kind, 'scripts');
  assert.deepEqual(Array.from(src.scripts), ['/site/helper.js', '/site/main.js']);
  assert.equal(src.scriptCount, 2);
  assert.deepEqual(reads, ['/site/helper.js', '/site/main.js']);

  // 仅 scripts（无 path）：最后一个作为入口
  reads.length = 0;
  src = await R.resolveSource({ scripts: ['/site/helper.js', '/site/main.js'], ws: 'default', rootPath: '/site' });
  assert.equal(src.kind, 'scripts');
  assert.equal(src.entry, '/site/main.js');
  assert.equal(src.scriptCount, 2);
  assert.deepEqual(reads, ['/site/helper.js', '/site/main.js']);

  // helper 读取失败：记录 scriptErrors 并跳过，入口仍执行；入口失败仍 EIO
  reads.length = 0;
  src = await R.resolveSource({
    path: '/site/main.js', ws: 'default', rootPath: '/site',
    scripts: ['/site/missing.js', '/site/helper.js']
  });
  assert.equal(src.scriptCount, 2);
  assert.equal(src.scriptErrors.length, 1);
  assert.equal(src.scriptErrors[0].path, '/site/missing.js');
  assert.match(src.scriptErrors[0].message, /not found/);
  assert.ok(src.html.includes(fixtures['/site/helper.js']));
  assert.ok(src.html.includes(fixtures['/site/main.js']));
  assert.ok(!src.html.includes('missing.js'));
  await expectCode(R.resolveSource({ path: '/site/nope.js', ws: 'default', rootPath: '/site' }), 'EIO');

  // rootPath 守卫：path 与 scripts 越界都在读取前 EROOT
  reads.length = 0;
  await expectCode(R.resolveSource({ path: '/other/main.js', rootPath: '/site' }), 'EROOT');
  await expectCode(R.resolveSource({ path: '/site/main.js', scripts: ['/site/../outside.js'], rootPath: '/site' }), 'EROOT');
  await expectCode(R.resolveSource({ path: '/site/main.js', scripts: ['../outside.js'], rootPath: '/site' }), 'EROOT');
  await expectCode(R.resolveSource({ scripts: ['/site/helper.js', '/other/main.js'], rootPath: '/site' }), 'EROOT');
  assert.equal(reads.length, 0, '越界脚本不得触发任何读取');

  // 扩展名/参数校验
  await expectCode(R.resolveSource({ path: '/site/style.css' }), 'EINVAL');
  await expectCode(R.resolveSource({ scripts: ['/site/main.css'] }), 'EINVAL');
  await expectCode(R.resolveSource({ scripts: '/site/main.js' }), 'EINVAL');
  await expectCode(R.resolveSource({ html: '<div>x</div>', scripts: ['/site/helper.js'] }), 'EINVAL');
  await expectCode(R.resolveSource({ path: '/site/index.html', scripts: ['/site/helper.js'] }), 'EINVAL');
  await expectCode(R.resolveSource({ raw: 'none' }), 'EINVAL');

  // .mjs 只是 classic harness，不解析 ESM/require；html 里保留原样供浏览器报语法错误
  reads.length = 0;
  src = await R.resolveSource({ path: '/site/esm.mjs', ws: 'default', rootPath: '/site' });
  assert.equal(src.kind, 'js');
  assert.ok(src.html.includes('import { x } from "./mod.mjs"'));
  assert.ok(!/type\s*=\s*["']module["']/i.test(src.html));
  assert.ok(!reads.includes('/site/mod.mjs'), '不解析/不读取 ESM import 依赖');
});

test('安全: 截图自报 warnings/scriptErrors/canvas/timing/animation 白名单+限长限数量', () => {
  const { DT } = loadScreenshot();
  const S = DT.Screenshot.sanitize;
  const warns = S.warnings(['a'.repeat(800), 7, {}, null].concat(Array(30).fill('w')));
  assert.equal(warns.length, 20);
  assert.equal(warns[0].length, 500);
  assert.ok(warns.includes('7'));

  const errs = S.scriptErrors(Array.from({ length: 30 }, () => ({ kind: 'k'.repeat(99), message: 'm'.repeat(999), path: '/x', secret: 's' })));
  assert.equal(errs.length, 20);
  assert.equal(errs[0].kind.length, 40);
  assert.equal(errs[0].message.length, 500);
  assert.equal(errs[0].path, undefined);
  assert.equal(errs[0].secret, undefined);

  const c = S.canvas({ found: 1e99, converted: -2, skipped: Array.from({ length: 60 }, () => ({ reason: 'r'.repeat(99), id: 'i'.repeat(99), detail: 'd'.repeat(999), evil: 1 })) }, 'convert');
  assert.equal(c.found, 1000000);
  assert.equal(c.converted, 0);
  assert.equal(c.skipped.length, 50);
  assert.equal(c.skipped[0].reason.length, 40);
  assert.equal(c.skipped[0].id.length, 80);
  assert.equal(c.skipped[0].detail.length, 160);
  assert.equal(c.skipped[0].evil, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(S.canvas({ found: 99 }, 'off'))), { found: 0, converted: 0, skipped: [] });

  const t = S.timing({ waitElapsedMs: Infinity, totalMs: 5, drawMs: -3, evil: { x: 1 } });
  assert.equal(t.waitElapsedMs, undefined);
  assert.equal(t.totalMs, 5);
  assert.equal(t.drawMs, 0);
  assert.equal(t.evil, undefined);

  const a = S.animation({ found: 1e9, warnings: ['w'.repeat(999)], warning: 'w'.repeat(999), pageSeek: { ok: true, evil: 1 }, evil: 1, requestedAtMs: 5 }, 100);
  assert.equal(a.found, 1000000);
  assert.equal(a.warnings[0].length, 500);
  assert.equal(a.warning.length, 500);
  assert.equal(a.pageSeek.ok, true);
  assert.equal(a.pageSeek.evil, undefined);
  assert.equal(a.evil, undefined);
  assert.equal(S.animation({ found: 1 }, null), null);
});

test('2.6.0 内联 MIME 白名单：script 仅 .js classic、link 仅 .css、img/CSS url 仅图片/字体、@import 仅 CSS', async () => {
  const sandbox = loadWorkspaceCompose();
  const fixtures = {
    '/app/evil.html': { encoding: 'utf8', content: '<b>EVIL_HTML</b>', mime: 'text/html', version: 1 },
    '/app/evil.css': { encoding: 'utf8', content: '.evil{color:red}', mime: 'text/css', version: 1 },
    '/app/good.js': { encoding: 'utf8', content: 'window.__good=1;', mime: 'text/javascript', version: 1 },
    '/app/good.css': { encoding: 'utf8', content: '.good{background:url(./pic.png)}', mime: 'text/css', version: 1 },
    '/app/evil.txt': { encoding: 'utf8', content: 'text-not-image', mime: 'text/plain', version: 1 },
    '/app/badurl.txt': { encoding: 'dataurl', content: 'data:text/plain;base64,AAAA', mime: 'text/plain', version: 1 },
    '/app/pic.png': { encoding: 'dataurl', content: PNG_1X1, mime: 'image/png', version: 1 },
    '/app/logo.svg': { encoding: 'utf8', content: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>', mime: 'image/svg+xml', version: 1 },
    '/app/font.woff2': { encoding: 'dataurl', content: 'data:font/woff2;base64,QUJD', mime: 'font/woff2', version: 1 }
  };
  sandbox.DT.workspace = {
    read: async (ws, p) => {
      if (!fixtures[p]) throw Object.assign(new Error('missing ' + p), { code: 'ENOENT' });
      return Object.assign({ ws, path: p }, fixtures[p]);
    }
  };
  const html = '<!doctype html><html><head>' +
    '<link rel="stylesheet" href="./evil.html">' +
    '<link rel="stylesheet" href="./evil.css">' +
    '<link rel="stylesheet" href="./good.css">' +
    '</head><body>' +
    '<script src="./evil.html"></script>' +
    '<script src="./good.js" type="module"></script>' +
    '<script src="./good.js"></script>' +
    '<img src="./evil.txt">' +
    '<img src="./pic.png">' +
    '<img srcset="./evil.txt 1x, ./logo.svg 2x">' +
    '<div style="background:url(./evil.txt)"></div>' +
    '<style>@import "./evil.txt"; .bad{background:url(./badurl.txt)} .font{src:url(./font.woff2)}</style>' +
    '</body></html>';
  const warnings = [];
  const out = await sandbox.DT.previewHeadless.composeHtml('default', '/app/index.html', html, { noHook: true, rootPath: '/app', warnings });

  // 允许的仍内联
  assert.ok(out.includes('window.__good=1;'), 'classic .js 内联');
  assert.ok(out.includes('.good{background:url("data:image/png;base64,'), '.css 与外链 CSS 内联');
  assert.ok(out.includes('src="data:image/png;base64,'), '图片内联');
  assert.ok(out.includes('data:image/svg+xml;base64,'), 'srcset 中 SVG 图片内联');
  assert.ok(out.includes('data:font/woff2;base64,'), '字体内联');
  assert.ok(out.includes('.evil{color:red}'), 'evil.css 本身是 .css（内容名不参与判断）');
  // 拒绝的内容不能进入内联结果；原引用保留（CSP 阻断）
  assert.ok(!out.includes('EVIL_HTML'), 'HTML 不能内联进 script/link/img/CSS');
  assert.ok(!out.includes('text-not-image'), '非图片文本不能内联');
  assert.ok(!out.includes('data:text/plain'), '非图片/字体的 data URL 不能内联');
  assert.ok(out.includes('src="./evil.html"'), '不匹配的 script 保留原引用');
  assert.ok(out.includes('href="./evil.html"'), '不匹配的 link 保留原引用');
  assert.ok(out.includes('src="./evil.txt"'), '不匹配的 img 保留原引用');
  assert.ok(out.includes('type="module"'), 'module script 不内联，保留原属性');
  // 明确 warning
  const all = warnings.join('\n');
  assert.match(all, /script src 只接受 \.js classic/);
  assert.match(all, /script src 只接受 classic \.js（type=module）/);
  assert.match(all, /link rel=stylesheet 只接受 \.css/);
  assert.match(all, /img\/srcset 只接受图片/);
  assert.match(all, /CSS url\(\) 只接受图片\/字体/);
  assert.match(all, /@import 只接受 CSS/);
});


test('2.6.0 截图文档：CSP webrtc 指令 + WebRTC/嵌套 srcdoc 守卫在用户内容前，iframe 无相机/麦克风权限', () => {
  const { DT } = loadScreenshot();
  assert.match(DT.Screenshot.csp, /webrtc 'block'/);
  const full = '<!DOCTYPE html><html><head></head><body><h1>hi</h1><script>window.__x=1</script></body></html>';
  const doc = DT.Screenshot.buildShotDocument(full, { id: 'shot_sec', width: 390, height: 844, dpr: 1, settleMs: 160 });
  assert.ok(doc.includes('dtShotNetGuard'), '注入网络守卫');
  assert.ok(doc.includes('RTCPeerConnection'), '移除 WebRTC 构造器');
  assert.ok(doc.includes('RTCDataChannel'));
  assert.ok(doc.indexOf('dtShotNetGuard') < doc.indexOf('<h1>hi</h1>'), '守卫在用户内容前');
  assert.ok(doc.indexOf('dtShotNetGuard') < doc.indexOf('window.__x=1'), '守卫在用户脚本前');
  const src = fs.readFileSync(SCREENSHOT_JS, 'utf8');
  assert.ok(src.includes("frame.setAttribute('allow', \"camera 'none'; microphone 'none'\")"), '截图 iframe allow 不含相机/麦克风');
});
