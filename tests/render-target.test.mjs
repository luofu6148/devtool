/*
 * 统一内部渲染计划（core/render-target.js）与共享 JS harness（workspace buildJsHarness）。
 * 无 DOM：只测解析/守卫/顺序与生成的 HTML；真实 iframe 渲染由 lead 集成与浏览器验证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadFiles(files) {
  const sandbox = {
    console, TextEncoder, TextDecoder, atob: globalThis.atob, btoa: globalThis.btoa,
    setTimeout: () => 0, clearTimeout: () => {}, DT: {}
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of files) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sandbox, { filename: f });
  }
  return sandbox;
}

function loadPlan() {
  const sb = loadFiles(['src/app/core/util.js', 'src/app/core/render-target.js']);
  return sb.DT.RenderTarget;
}

function loadPreview() {
  const sb = loadFiles(['src/app/core/util.js', 'src/app/core/render-target.js', 'src/app/ui/workspace.js']);
  return sb.DT;
}

function expectThrow(fn, code) {
  let err;
  try { fn(); } catch (e) { err = e; }
  assert.ok(err, '期望抛出 ' + code);
  assert.equal(err.code, code);
  return err;
}

test('RenderTarget 分类表：html/js/preview-only/custom/native/unsupported 与 preview/screenshot 标志', () => {
  const RT = loadPlan();
  const p = (input) => RT.plan(input);

  let r = p({ path: 'index.html' });
  assert.equal(r.kind, 'html');
  assert.equal(r.entry, '/index.html');
  assert.deepEqual(Array.from(r.scripts), []);
  assert.equal(r.preview, true);
  assert.equal(r.screenshot, true);
  assert.ok(r.reason.includes('composeHtml'));

  r = p({ path: 'app.js' });
  assert.equal(r.kind, 'js');
  assert.deepEqual(Array.from(r.scripts), ['/app.js']);
  assert.equal(r.preview, true);
  assert.equal(r.screenshot, true);
  assert.ok(r.reason.includes('#app'));
  assert.ok(r.reason.includes('ESM'));

  for (const ext of ['mjs', 'cjs']) {
    r = p({ path: 'app.' + ext });
    assert.equal(r.kind, 'js');
    assert.equal(r.preview, true);
    assert.equal(r.screenshot, false, '.mjs/.cjs 只是 classic 预览试运行');
    assert.ok(r.reason.includes(ext) && r.reason.includes('截图不支持'));
  }

  for (const ext of ['css', 'md', 'markdown', 'svg', 'txt', 'json']) {
    r = p({ path: 'file.' + ext });
    assert.equal(r.kind, 'text', ext);
    assert.equal(r.preview, true, ext);
    assert.equal(r.screenshot, false, ext);
    assert.ok(r.reason.length > 0);
  }

  for (const ext of ['png', 'gif', 'jpg']) {
    r = p({ path: 'file.' + ext });
    assert.equal(r.kind, 'image', ext);
    assert.equal(r.preview, true, ext);
    assert.equal(r.screenshot, false, ext);
  }

  for (const ext of ['pdf', 'mp4', 'webm', 'mov']) {
    r = p({ path: 'file.' + ext });
    assert.equal(r.kind, 'native', ext);
    assert.equal(r.preview, true, ext);
    assert.equal(r.screenshot, false, ext);
    assert.ok(r.reason.includes('截图不支持'), ext);
  }

  for (const ext of ['ts', 'tsx', 'jsx', 'py', 'sh', 'node', 'wasm', 'php', 'unknown', '']) {
    const name = ext ? ('file.' + ext) : 'Makefile';
    r = p({ path: name });
    assert.equal(r.kind, 'unsupported', ext);
    assert.equal(r.preview, false, ext);
    assert.equal(r.screenshot, false, ext);
    assert.ok(r.reason.length > 0, ext);
  }
  assert.ok(p({ path: 'file.unknown' }).reason.includes('自定义 HTML/JS renderer'));
});

test('RenderTarget: classic scripts 按序、入口最后、去重；scripts 仅 .js', () => {
  const RT = loadPlan();
  let r = RT.plan({ path: '/app/app.js', scripts: ['/app/helper.js', '/app/util.js', '/app/app.js', '/app/helper.js'] });
  assert.equal(r.kind, 'js');
  assert.deepEqual(Array.from(r.scripts), ['/app/helper.js', '/app/util.js', '/app/app.js'], 'helpers 保持顺序、入口最后、去重');
  assert.ok(r.reason.includes('classic scripts 按顺序'));

  r = RT.plan({ path: '/app/app.js', scripts: ['helper.js', 'util.js'], rootPath: '/app' });
  assert.deepEqual(Array.from(r.scripts), ['/app/helper.js', '/app/util.js', '/app/app.js']);

  r = RT.plan({ path: '/app/app.js', scripts: [] });
  assert.deepEqual(Array.from(r.scripts), ['/app/app.js']);

  for (const input of [
    { path: '/app/app.js', scripts: '/app/helper.js' },
    { path: '/app/app.js', scripts: ['/app/helper.mjs'] },
    { path: '/app/app.js', scripts: ['/app/helper.cjs'] },
    { path: '/app/app.js', scripts: [123] },
    { path: '/app/app.js', scripts: [''] },
    { path: '/app/index.html', scripts: ['/app/helper.js'] }
  ]) {
    expectThrow(() => RT.plan(input), 'EINVAL');
  }
});

test('RenderTarget: path/scripts 受 rootPath 守卫，越根 EROOT；相对路径按 rootPath 解析', () => {
  const RT = loadPlan();
  let r = RT.plan({ path: 'app.js', rootPath: '/app' });
  assert.equal(r.entry, '/app/app.js');
  r = RT.plan({ path: '/app/index.html', rootPath: '/app' });
  assert.equal(r.entry, '/app/index.html');
  r = RT.plan({ path: '/index.html', rootPath: '/' });
  assert.equal(r.entry, '/index.html');

  for (const input of [
    { path: '/other/app.js', rootPath: '/app' },
    { path: '../app.js', rootPath: '/app' },
    { path: '/app/app.js', rootPath: '/app', scripts: ['/other/helper.js'] },
    { path: '/app/app.js', rootPath: '/app', scripts: ['../helper.js'] },
    { path: '/app/../outside.js', rootPath: '/app' }
  ]) {
    const e = expectThrow(() => RT.plan(input), 'EROOT');
    assert.equal(e.reason, 'workspace_root_escape');
  }
});

test('共享 JS harness：composeTarget(.js + scripts) 与旧 buildJsHarness 同语义，入口最后、noHook 可控', async () => {
  const DT = loadPreview();
  const fixtures = {
    '/app/helper.js': 'window.__h = function (v) { return "H:" + v; };',
    '/app/app.js': 'document.getElementById("app").textContent = window.__h("ok");',
    '/app/app.mjs': 'window.__mjs = 1;'
  };
  const reads = [];
  DT.workspace = {
    read: async (ws, p) => {
      reads.push(p);
      if (!fixtures[p]) throw Object.assign(new Error('missing ' + p), { code: 'ENOENT' });
      return { ws, path: p, encoding: 'utf8', content: fixtures[p], mime: 'text/javascript', version: 1 };
    }
  };
  const out = await DT.previewHeadless.composeTarget('default', '/app/app.js', ['/app/helper.js'], { noHook: true, rootPath: '/app' });
  assert.equal(out.kind, 'js');
  assert.equal(out.entry, '/app/app.js');
  assert.deepEqual(Array.from(out.scripts), ['/app/helper.js', '/app/app.js']);
  assert.ok(out.html.includes('<div id="app"></div>'));
  assert.ok(out.html.includes('window.__h = function'));
  assert.ok(out.html.includes('window.__h("ok")'));
  assert.ok(out.html.indexOf('window.__h = function') < out.html.indexOf('window.__h("ok")'), 'helper 在入口前');
  assert.equal((out.html.match(/<script>/g) || []).length, 3, '每个 classic 文件一个 script 标签 + 网络守卫');
  assert.ok(out.html.includes('dtPreviewNetGuard'), '预览文档注入网络守卫');
  assert.ok(!out.html.includes('function dtPreviewHook'), 'noHook 不注入预览 hook');
  assert.deepEqual(reads, ['/app/helper.js', '/app/app.js']);

  // 旧单文件 buildJsHarness 行为仍可用（带 hook）
  const single = DT.previewHeadless.buildJsDoc(['window.__x = 1;']);
  assert.ok(single.includes('window.__x = 1;'));
  assert.ok(single.includes('function dtPreviewHook'));

  // .mjs 仅 preview（screenshot=false），可 classic 试运行
  const mjs = await DT.previewHeadless.composeTarget('default', '/app/app.mjs', ['/app/helper.js'], { noHook: true, rootPath: '/app' });
  assert.equal(mjs.kind, 'js');
  assert.ok(mjs.html.indexOf('window.__h = function') < mjs.html.indexOf('window.__mjs = 1'));

  // 越根在读取前拒绝；unsupported 明确拒绝
  const before = reads.length;
  await assert.rejects(DT.previewHeadless.composeTarget('default', '/app/app.js', ['/other/helper.js'], { rootPath: '/app' }), (e) => e.code === 'EROOT');
  assert.equal(reads.length, before, '越根不得读取文件');
  await assert.rejects(DT.previewHeadless.composeTarget('default', '/app/tool.py', [], { rootPath: '/app' }), (e) => e.code === 'EUNSUPPORTED');
  await assert.rejects(DT.previewHeadless.composeTarget('default', '/other/app.js', [], { rootPath: '/app' }), (e) => e.code === 'EROOT');

  // 共享 resolve 返回同一 plan
  const plan = DT.previewHeadless.resolve({ ws: 'default', path: '/app/app.js', scripts: ['/app/helper.js'], rootPath: '/app' });
  assert.equal(plan.kind, 'js');
  assert.deepEqual(Array.from(plan.scripts), ['/app/helper.js', '/app/app.js']);
});

test('安全: 预览输出前置 CSP；AI/headless 在读取前拒绝 native PDF/视频', async () => {
  const DT = loadPreview();
  let reads = 0;
  DT.workspace = {
    read: async (ws, p) => {
      reads++;
      if (p !== '/app/index.html') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { ws, path: p, encoding: 'utf8', content: '<!doctype html><html><body><h1>hi</h1><script>fetch("/x")</script></body></html>', mime: 'text/html', version: 1 };
    }
  };
  const out = await DT.previewHeadless.composeTarget('default', '/app/index.html', [], { rootPath: '/app' });
  assert.match(out.html, /Content-Security-Policy/);
  assert.match(out.html, /connect-src 'none'/);
  assert.match(out.html, /frame-src 'none'/);
  assert.match(out.html, /object-src 'none'/);
  assert.match(out.html, /form-action 'none'/);
  assert.match(out.html, /worker-src 'none'/);
  assert.match(out.html, /script-src 'unsafe-inline' 'unsafe-eval'/);
  assert.ok(out.html.indexOf('Content-Security-Policy') < out.html.indexOf('<h1>'), 'CSP 必须先于用户内容');
  assert.equal(reads, 1);

  reads = 0;
  DT.workspace.read = async () => { reads++; return { encoding: 'utf8', content: '' }; };
  for (const p of ['/app/x.pdf', '/app/x.mp4']) {
    await assert.rejects(DT.previewHeadless.run(p, { ws: 'default' }), (e) => e.code === 'EUNSUPPORTED' && e.reason === 'native_preview_disabled_headless');
  }
  assert.equal(reads, 0, 'headless native 必须在读取前拒绝');
});

test('安全: 预览 hook eval 只接受 window.parent 且带本帧 token 的消息', () => {
  const sb = loadFiles(['src/app/core/util.js', 'src/app/core/render-target.js', 'src/app/ui/workspace.js']);
  const messages = [];
  const parentWin = { postMessage: (msg) => messages.push(msg) };
  const listeners = [];
  const win = {
    parent: parentWin,
    addEventListener(type, fn) { if (type === 'message') listeners.push(fn); }
  };
  sb.window = win;
  sb.parent = parentWin;
  sb.console = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
  sb.DT.previewHeadless._hook();
  const onMessage = listeners[listeners.length - 1];
  assert.equal(typeof onMessage, 'function');
  const evals = () => messages.filter((m) => m && m.type === 'eval');
  const sibling = {};

  onMessage({ source: sibling, data: { __dt: 'parent', type: 'eval', id: 1, code: '21*2', token: 'tok' } });
  assert.equal(evals().length, 0, '兄弟 frame 不能注入 eval');
  onMessage({ source: parentWin, data: { __dt: 'parent', type: 'eval', id: 2, code: '21*2' } });
  assert.equal(evals().length, 0, '未 init/无 token 不能 eval');
  onMessage({ source: parentWin, data: { __dt: 'parent', type: 'init', token: 'tok' } });
  onMessage({ source: sibling, data: { __dt: 'parent', type: 'eval', id: 3, code: '21*2', token: 'tok' } });
  assert.equal(evals().length, 0, '兄弟 frame 即使知道 token 也不行（source 校验）');
  onMessage({ source: parentWin, data: { __dt: 'parent', type: 'eval', id: 4, code: '21*2', token: 'tok' } });
  const got = evals();
  assert.equal(got.length, 1);
  assert.equal(got[0].id, 4);
  assert.equal(got[0].ok, true);
  assert.equal(got[0].value, '42');
});

test('安全: 页面内 iframe sandbox 只允许 allow-scripts，不含 allow-same-origin/forms/modals', () => {
  for (const f of ['src/app/ui/workspace.js', 'src/app/ui/testrunner.js', 'src/app/ui/screenshot.js']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.ok(src.includes("setAttribute('sandbox', 'allow-scripts')"), f + ' 应有 allow-scripts');
    assert.ok(!/setAttribute\('sandbox',\s*'[^']*(allow-same-origin|allow-forms|allow-modals)/.test(src), f + ' 不得含危险 sandbox flags');
  }
});

/* ------------------------- 2.6.0：headless 每 run 独立 iframe / console ------------------------- */

function loadPreviewWithDom() {
  const listeners = new Map();
  const frames = [];
  const win = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type);
      if (set) set.delete(fn);
    },
    dispatchMessage(data, source) {
      const set = listeners.get('message');
      if (!set) return;
      for (const fn of Array.from(set)) fn({ data, source });
    },
    listenerCount(type) {
      const set = listeners.get(type);
      return set ? set.size : 0;
    }
  };
  const body = {
    children: [],
    appendChild(n) { this.children.push(n); n.parentNode = this; return n; },
    removeChild(n) { const i = this.children.indexOf(n); if (i >= 0) this.children.splice(i, 1); n.parentNode = null; return n; }
  };
  const doc = {
    body,
    documentElement: body,
    createElement(tag) {
      if (tag !== 'iframe') throw new Error('unexpected createElement: ' + tag);
      const attrs = Object.create(null);
      const frame = {
        tagName: 'IFRAME', attrs, style: { cssText: '' }, tabIndex: 0,
        contentWindow: {}, parentNode: null, _srcdoc: '',
        setAttribute(n, v) { attrs[n] = String(v); },
        getAttribute(n) { return Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null; }
      };
      Object.defineProperty(frame, 'srcdoc', {
        enumerable: true, configurable: true,
        get() { return frame._srcdoc; },
        set(v) { frame._srcdoc = String(v); }
      });
      frames.push(frame);
      return frame;
    }
  };
  const sandbox = {
    console, TextEncoder, TextDecoder, atob: globalThis.atob, btoa: globalThis.btoa,
    setTimeout: (fn) => { Promise.resolve().then(fn); return 0; },
    clearTimeout: () => {}, DT: {}
  };
  sandbox.DT.tools = { register() {}, list() { return []; } };
  sandbox.window = win;
  sandbox.document = doc;
  sandbox.parent = win;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ['src/app/core/util.js', 'src/app/core/render-target.js', 'src/app/ui/workspace.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sandbox, { filename: f });
  }
  return { sandbox, win, doc, frames };
}

test('安全 2.6.0: headless 每次 run 新建独立 iframe/runId，console 按 run 隔离且来源不可伪造', async () => {
  const { sandbox, win, doc, frames } = loadPreviewWithDom();
  const DT = sandbox.DT;
  DT.workspace = {
    read: async (ws, p) => ({ ws, path: p, encoding: 'utf8', mime: 'text/html', content: '<!doctype html><html><body>run ' + p + '</body></html>', version: 1 })
  };
  const tokenOf = (f) => {
    const m = /"(rp_[A-Za-z0-9_.]+)"/.exec(f.srcdoc);
    assert.ok(m, 'srcdoc 中应有 report token');
    return m[1];
  };
  const r1 = await DT.previewHeadless.run('/a.html', { ws: 'default' });
  assert.match(r1.runId, /^pv_/);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].getAttribute('sandbox'), 'allow-scripts');
  assert.match(frames[0].getAttribute('allow'), /camera 'none'.*microphone 'none'/);
  assert.ok(frames[0].srcdoc.includes('dtPreviewNetGuard'), '预览文档含 RTC 守卫');
  assert.ok(frames[0].srcdoc.includes("webrtc 'block'"), 'CSP 含 webrtc 指令');
  const tok1 = tokenOf(frames[0]);

  // 页面直接 postMessage 伪造 source 或无 token：忽略。
  win.dispatchMessage({ __dt: 1, type: 'console', level: 'log', args: ['forged-no-token'], source: 'harness' }, frames[0].contentWindow);
  win.dispatchMessage({ __dt: 1, type: 'console', level: 'log', args: ['forged-bad-token'], source: 'harness', token: 'bad' }, frames[0].contentWindow);
  win.dispatchMessage({ __dt: 1, type: 'console', level: 'log', args: ['from-one'], source: 'harness', token: tok1 }, frames[0].contentWindow);
  win.dispatchMessage({ __dt: 1, type: 'resource', message: '资源加载失败: <img> x', token: tok1 }, frames[0].contentWindow);

  let cur = DT.previewHeadless.readConsole();
  assert.equal(cur.length, 3);
  const one = cur.find((l) => l.text === 'from-one');
  assert.ok(one, '带 token 的页面 console 被接收');
  assert.equal(one.source, 'page', '宿主忽略页面自报 source');
  const resLine = cur.find((l) => l.source === 'resource');
  assert.ok(resLine && resLine.text.includes('资源加载失败'));
  assert.ok(cur.some((l) => l.source === 'harness' && l.text.includes('[run ' + r1.runId + ']')));
  assert.ok(!cur.some((l) => l.text === 'forged-no-token' || l.text === 'forged-bad-token'), '无/错 token 不接收');

  // 新 run：新 iframe，不清空/不覆盖旧 run。
  const r2 = await DT.previewHeadless.run('/b.html', { ws: 'default' });
  assert.notEqual(r2.runId, r1.runId);
  assert.equal(frames.length, 2);
  assert.notEqual(frames[0], frames[1]);
  assert.notEqual(frames[0].getAttribute('data-dt-run'), frames[1].getAttribute('data-dt-run'));
  assert.equal(frames[0].parentNode, doc.body);
  assert.equal(frames[1].parentNode, doc.body);
  const tok2 = tokenOf(frames[1]);
  assert.notEqual(tok2, tok1);

  win.dispatchMessage({ __dt: 1, type: 'console', level: 'warn', args: ['from-two'], token: tok2 }, frames[1].contentWindow);
  // 旧 run 的迟到消息仍只进旧 run。
  win.dispatchMessage({ __dt: 1, type: 'console', level: 'log', args: ['late-one'], token: tok1 }, frames[0].contentWindow);

  const latest = DT.previewHeadless.readConsole();
  assert.ok(latest.some((l) => l.text === 'from-two'));
  assert.ok(!latest.some((l) => l.text === 'late-one'), '旧 run 日志不得串入新 run');
  const old = DT.previewHeadless.readConsole(r1.runId);
  assert.ok(old.some((l) => l.text === 'late-one'));
  assert.ok(!old.some((l) => l.text === 'from-two'), '新 run 日志不得串入旧 run');
  assert.equal(r1.console.every((l) => !l.text.includes('from-two')), true);
  assert.match(r2.runId, /^pv_/);
  assert.throws(() => DT.previewHeadless.readConsole('pv_missing'), (e) => e.code === 'EINVAL');

  // eval 默认/指定 run 的 token 隔离（用假消息模拟响应）。
  const evP = DT.previewHeadless.eval('1+1', 500, r1.runId);
  await Promise.resolve();
  await Promise.resolve();
  const evalMsg = [];
  // 从每个 frame 的 srcdoc 无法直接拿到 eval token；改由注入的 init/eval 消息捕获。
  // 用一个包装：对 frames[0].contentWindow.postMessage 记录消息并回包。
  frames[0].contentWindow.postMessage = function (msg) {
    evalMsg.push(msg);
    if (msg && msg.type === 'eval') win.dispatchMessage({ __dt: 1, type: 'eval', id: msg.id, ok: true, value: '2', token: tok1 }, frames[0].contentWindow);
  };
  const er = await evP;
  assert.equal(er.ok, true);
  assert.equal(er.value, '2');
  assert.ok(evalMsg.some((m) => m.type === 'eval' && typeof m.token === 'string' && m.token.length > 0), 'eval 请求带本 run 的 eval token');

  DT.previewHeadless.dispose();
  assert.equal(frames[0].parentNode, null);
  assert.equal(frames[1].parentNode, null);
  assert.equal(win.listenerCount('message'), 0);
});
