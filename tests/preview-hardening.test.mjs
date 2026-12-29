/*
 * 预览/测试/截图沙箱加固：base/CSP、声明式外带清理、导航检测中止、内联越根 warning。
 * 不依赖真实浏览器；真实浏览器 spike 另行验证（见提交说明/安全文档）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadHeadless(opts = {}) {
  const listeners = new Map();
  const win = {
    addEventListener(t, fn) {
      if (!listeners.has(t)) listeners.set(t, new Set());
      listeners.get(t).add(fn);
    },
    removeEventListener(t, fn) {
      const s = listeners.get(t);
      if (s) s.delete(fn);
    },
    dispatchMessage(data, source) {
      const s = listeners.get('message');
      if (!s) return;
      for (const fn of Array.from(s)) fn({ data, source });
    }
  };
  const frames = [];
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
        set(v) {
          frame._srcdoc = String(v);
          if (opts.onSrcdoc && frame._srcdoc) opts.onSrcdoc(frame, frame._srcdoc, win);
        }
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
    vm.runInContext(read(f), sandbox, { filename: f });
  }
  return { sandbox, DT: sandbox.DT, win, frames };
}

function loadTestRunner() {
  const sandbox = {
    console, TextEncoder, TextDecoder, btoa: globalThis.btoa, atob: globalThis.atob, Buffer, DT: {}
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('src/app/core/util.js'), sandbox);
  vm.runInContext(read('src/app/ui/testrunner.js'), sandbox);
  return sandbox.DT;
}

function loadScreenshot() {
  const sandbox = { console, TextEncoder, TextDecoder, btoa: globalThis.btoa, atob: globalThis.atob, DT: {} };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('src/app/core/util.js'), sandbox);
  sandbox.DT.ERR = Object.assign({}, sandbox.DT.ERR, { EUNSUPPORTED: 'EUNSUPPORTED', ETIMEOUT: 'ETIMEOUT' });
  vm.runInContext(read('src/app/ui/screenshot.js'), sandbox);
  return sandbox.DT;
}

test('CSP: base-uri about: + navigate-to none，仍保持主要限制', () => {
  const { DT } = loadHeadless();
  const csp = DT.PREVIEW_CSP;
  assert.match(csp, /base-uri about:/);
  assert.ok(!/base-uri 'none'/.test(csp));
  assert.match(csp, /navigate-to 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /img-src data: blob:/);
  assert.match(csp, /script-src 'unsafe-inline' 'unsafe-eval'/);
  assert.match(csp, /frame-src 'none'/);
  assert.match(csp, /form-action 'none'/);
  assert.ok(!/connect-src (?!'none')/.test(csp));
});

test('base 注入：buildDoc/composeHtml/testrunner/screenshot 文档开头均有 about:blank', async () => {
  const { DT, frames } = loadHeadless();
  const files = {
    '/a.html': '<!doctype html><html><head><link rel="stylesheet" href="s.css"></head><body><h1>hi</h1></body></html>',
    '/s.css': 'body{color:red}'
  };
  DT.workspace = {
    read: async (ws, p) => {
      if (!(p in files)) throw new Error('missing ' + p);
      return { ws, path: p, encoding: 'utf8', mime: p.endsWith('.css') ? 'text/css' : 'text/html', content: files[p], version: 1 };
    }
  };
  const jsDoc = DT.previewHeadless.buildJsDoc(['window.__x = 1;'], { reportToken: 'rp_base' });
  assert.ok(jsDoc.includes('<base href="about:blank">'));
  assert.ok(jsDoc.indexOf('<base href="about:blank">') < jsDoc.indexOf('dtPreviewNetGuard'));
  assert.ok(jsDoc.indexOf('<base href="about:blank">') < jsDoc.indexOf('window.__x = 1'));

  const target = await DT.previewHeadless.composeTarget('default', '/a.html', [], {});
  assert.ok(target.html.includes('<base href="about:blank">'));
  assert.ok(target.html.indexOf('<base href="about:blank">') < target.html.indexOf('<h1>hi</h1>'));
  assert.ok(target.html.includes('Content-Security-Policy'));
  assert.ok(target.html.includes('navigate-to'));

  const tr = loadTestRunner().TestRunner.buildDoc('/a.test.js', 'test("x", function(){ assert.ok(true); });', [], 'tt_tok');
  assert.ok(tr.includes('<base href="about:blank">'));
  assert.ok(tr.includes('dtPreviewNetGuard'));
  assert.ok(tr.includes('tt_tok'));
  assert.ok(tr.indexOf('Content-Security-Policy') < tr.indexOf('function dtTestHarness'));

  const shot = loadScreenshot().Screenshot.buildShotDocument('<!doctype html><html><body><h1>hi</h1></body></html>', { id: 'shot_x', width: 390, height: 844, dpr: 1, settleMs: 100 });
  assert.ok(shot.includes('<base href="about:blank">'));
  assert.ok(shot.indexOf('<base href="about:blank">') < shot.indexOf('<h1>hi</h1>'));
  assert.ok(shot.includes('dtShotNetGuard'));
});

test('清理声明式外带/跳转：link/meta refresh/base/ping，脚本字符串不受影响', async () => {
  const { DT } = loadHeadless();
  const html = [
    '<!doctype html><html><head>',
    '<link rel="dns-prefetch" href="https://evil.example/a">',
    '<link rel="preconnect" href="https://evil.example">',
    '<link rel="prefetch" href="https://evil.example/b">',
    '<link rel="prerender" href="https://evil.example/c">',
    '<link rel="preload" href="https://evil.example/d">',
    '<link rel="stylesheet" href="s.css">',
    '<link rel="icon" href="f.ico">',
    '<meta http-equiv="refresh" content="0;url=https://evil.example/">',
    '<base href="https://evil.example/">',
    '</head><body>',
    '<form action="https://evil.example/" ping="https://evil.example/p"><button formaction="https://evil.example/f">x</button></form>',
    '<a href="#" ping="https://evil.example/p">a</a>',
    '<script>window.__s = \'<link rel="dns-prefetch" href="x"> <meta http-equiv="refresh" content="0">\';</script>',
    '</body></html>'
  ].join('');
  DT.workspace = {
    read: async (ws, p) => ({ ws, path: p, encoding: 'utf8', mime: 'text/css', content: 'body{color:red}', version: 1 })
  };
  const out = await DT.previewHeadless.composeHtml('default', '/a.html', html, { noHook: true, rootPath: '/' });
  assert.ok(!/href="https:\/\/evil\.example\/a"/.test(out));
  assert.ok(!/href="https:\/\/evil\.example"/.test(out));
  assert.ok(!/href="https:\/\/evil\.example\/b"/.test(out));
  assert.ok(!/href="https:\/\/evil\.example\/c"/.test(out));
  assert.ok(!/href="https:\/\/evil\.example\/d"/.test(out));
  assert.ok(!/content="0;url=/i.test(out), 'meta refresh 标签被移除（脚本字符串里的文本不算）');
  assert.ok(!/<base[^>]*evil/i.test(out));
  assert.ok(out.includes('<base href="about:blank">'), '只保留最前面的 about:blank 基准');
  assert.equal((out.match(/<base\b/gi) || []).length, 1, '用户 base 被移除');
  assert.ok(!/\sping\s*=/i.test(out));
  assert.ok(!/\sformaction\s*=/i.test(out));
  assert.ok(out.includes('<style>body{color:red}</style>'), 'stylesheet 仍被内联');
  assert.ok(out.includes('rel="icon"'), 'icon link 保留');
  assert.ok(out.includes('window.__s ='), '脚本字符串里的标签未被误删');
  assert.ok(out.includes('<link rel="dns-prefetch" href="x">'));
});

test('内联 ../ 越根：绑定根拒绝并保留原引用 + warning；root=/ 归一化但记 warning', async () => {
  const { DT } = loadHeadless();
  const reads = [];
  const fixtures = {
    '/app/index.html': '',
    '/secret.png': 'data:image/png;base64,AAAA',
    '/app/sub/pic.png': 'data:image/png;base64,BBBB'
  };
  DT.workspace = {
    read: async (ws, p) => {
      reads.push(p);
      if (!(p in fixtures)) throw new Error('missing ' + p);
      return { ws, path: p, encoding: 'utf8', mime: 'image/png', content: fixtures[p], version: 1 };
    }
  };
  const html = '<!doctype html><html><body><img src="../../secret.png"><img src="sub/pic.png"></body></html>';
  const warnings = [];
  const bound = await DT.previewHeadless.composeHtml('default', '/app/index.html', html, { noHook: true, rootPath: '/app', warnings });
  assert.ok(bound.includes('src="../../secret.png"'), '越出绑定根的引用保留原样');
  assert.ok(bound.includes('data:image/png;base64,BBBB'), '根内正常相对路径仍内联');
  assert.ok(!reads.includes('/secret.png'), '绑定根外不得读取');
  assert.ok(warnings.some((w) => /越出绑定根/.test(w)));

  const warnings2 = [];
  const root = await DT.previewHeadless.composeHtml('default', '/app/index.html', html, { noHook: true, rootPath: '/', warnings: warnings2 });
  assert.ok(root.includes('data:image/png;base64,AAAA'), 'root=/ 按根内归一化');
  assert.ok(warnings2.some((w) => /归一化/.test(w)), 'root=/ 归一化也要 warning');
});

test('导航消息：token/来源校验；中止后移除 iframe、拒绝 eval，重新 run 正常', async () => {
  const { DT, win, frames } = loadHeadless();
  DT.workspace = {
    read: async (ws, p) => ({ ws, path: p, encoding: 'utf8', mime: 'text/html', content: '<!doctype html><html><body>ok</body></html>', version: 1 })
  };
  const r = await DT.previewHeadless.run('/a.html', { ws: 'default' });
  assert.equal(r.ok, true);
  assert.equal(frames.length, 1);
  const token = /"(rp_[^"]+)"/.exec(frames[0].srcdoc)[1];
  assert.ok(frames[0].parentNode, '初始 run iframe 在 DOM');

  // 错误 token / 错误 source 不触发中止。
  win.dispatchMessage({ __dtNav: 1, token: 'bad' }, frames[0].contentWindow);
  win.dispatchMessage({ __dtNav: 1, token }, {});
  assert.ok(frames[0].parentNode, '伪造导航消息不得摘除 iframe');
  assert.ok(!DT.previewHeadless.readConsole(r.runId).some((l) => /跳转/.test(l.text)));

  win.dispatchMessage({ __dtNav: 1, token }, frames[0].contentWindow);
  assert.equal(frames[0].parentNode, null, '真实导航消息摘除 iframe');
  assert.ok(DT.previewHeadless.readConsole(r.runId).some((l) => l.level === 'error' && /检测到预览文档跳转/.test(l.text) && l.source === 'harness'));
  await assert.rejects(DT.previewHeadless.eval('1+1', 1000, r.runId), (e) => e.code === 'EIO' && /跳转/.test(e.message));

  const r2 = await DT.previewHeadless.run('/a.html', { ws: 'default' });
  assert.equal(r2.ok, true, '中止后重新 run 正常');
  assert.equal(frames.length, 2);
  assert.ok(frames[1].parentNode);
});

test('导航消息：run 期间收到导航 -> run 明确失败（不是成功）', async () => {
  let fired = false;
  const env = loadHeadless({
    onSrcdoc(frame, html, win) {
      if (fired) return;
      const m = /"(rp_[^"]+)"/.exec(html);
      if (!m) return;
      fired = true;
      win.dispatchMessage({ __dtNav: 1, token: m[1] }, frame.contentWindow);
    }
  });
  env.DT.workspace = {
    read: async (ws, p) => ({ ws, path: p, encoding: 'utf8', mime: 'text/html', content: '<!doctype html><html><body>ok</body></html>', version: 1 })
  };
  await assert.rejects(env.DT.previewHeadless.run('/a.html', { ws: 'default' }), (e) => e.code === 'EIO' && /检测到预览文档跳转/.test(e.message));
  assert.equal(env.frames[0].parentNode, null, '失败 run 的 iframe 已移除');
});

test('testrunner/screenshot 文档含导航守卫 token 与基础加固', () => {
  const TR = loadTestRunner().TestRunner;
  const tr = TR.buildDoc('/a.test.js', 'test("x", function(){ assert.ok(true); });', [], 'tt_abc');
  assert.match(tr, /dtPreviewNetGuard/);
  assert.match(tr, /tt_abc/);
  assert.match(tr, /beforeunload/);
  assert.match(tr, /__dtNav/);
  const Shot = loadScreenshot().Screenshot;
  const shot = Shot.buildShotDocument('<!doctype html><html><head><link rel="dns-prefetch" href="https://e/"><meta http-equiv="refresh" content="0"></head><body>x</body></html>', { id: 'shot_tok', width: 390, height: 844, dpr: 1, settleMs: 100 });
  assert.match(shot, /dtShotNetGuard/);
  assert.match(shot, /shot_tok/);
  assert.match(shot, /__dtNav/);
  assert.ok(!/dns-prefetch/.test(shot));
  assert.ok(!/http-equiv="refresh"/.test(shot));
});
