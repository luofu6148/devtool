/*
 * preview_show 回执字段：screenshotAvailable/screenshotVia/screenshotNote。
 * 用最小 fake DOM 调用真实 DT.previewShow.show；不启动浏览器、不实际截图。
 * 覆盖：工作区/agent-files 的 .html/.htm/.js 可截 -> true + screenshotVia:'screenshot_html'；
 *      外部 URL、文本、logs/_self、native 仍 false；说明是重新渲染截图而非当前预览像素。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function makeFakeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id: '', className: '', textContent: '', innerHTML: '', style: {},
    children: [], parentNode: null, attributes: {},
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === 'id') this.id = String(v);
    },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; },
    addEventListener() {}, removeEventListener() {},
    appendChild(c) {
      if (c && c.parentNode) c.parentNode.removeChild(c);
      if (c) c.parentNode = this;
      this.children.push(c);
      return c;
    },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      if (c) c.parentNode = null;
      return c;
    },
    closest() { return null; },
    attachShadow() {
      const shadow = makeFakeEl('#shadow-root');
      shadow._nodes = {};
      shadow.querySelector = function (sel) {
        if (!shadow._nodes[sel]) shadow._nodes[sel] = makeFakeEl('div');
        return shadow._nodes[sel];
      };
      return shadow;
    }
  };
  return el;
}

function makeFakeDocument() {
  const body = makeFakeEl('body');
  return {
    body,
    documentElement: body,
    createElement: (tag) => makeFakeEl(tag),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => []
  };
}

function loadPreviewShow(files) {
  const sandbox = {
    console, TextEncoder, TextDecoder, Buffer, atob: globalThis.atob, btoa: globalThis.btoa,
    setTimeout: () => 0, clearTimeout: () => {}, DT: {}
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const rel of ['src/app/core/util.js', 'src/app/core/render-target.js', 'src/app/ui/workspace.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox, { filename: rel });
  }
  const DT = sandbox.DT;
  const reads = [];
  const fixtures = {
    '/index.html': { encoding: 'utf8', mime: 'text/html', content: '<!doctype html><html><body><h1>hi</h1></body></html>' },
    '/a.html': { encoding: 'utf8', mime: 'text/html', content: '<!doctype html><html><body>agent files</body></html>' },
    '/x.htm': { encoding: 'utf8', mime: 'text/html', content: '<!doctype html><html><body>htm</body></html>' },
    '/app.js': { encoding: 'utf8', mime: 'text/javascript', content: 'document.body.textContent = "js";' },
    '/style.css': { encoding: 'utf8', mime: 'text/css', content: 'body { color: red; }' }
  };
  DT.workspace = {
    read: async (ws, p) => {
      reads.push({ ws, p });
      const f = fixtures[p];
      if (!f) throw Object.assign(new Error('missing ' + p), { code: 'ENOENT' });
      return Object.assign({ ws, path: p, version: 1 }, f);
    }
  };
  DT.UI = { modal: async () => true };
  sandbox.document = makeFakeDocument();
  sandbox.window = { open() {}, confirm() { return true; } };
  return { DT, reads };
}

test('preview_show: 工作区/agent-files 的 HTML/JS 入口返回 screenshotAvailable + screenshotVia', async () => {
  const { DT, reads } = loadPreviewShow();
  for (const [ws, p] of [['default', '/index.html'], ['agent-files', '/a.html'], ['default', '/x.htm'], ['default', '/app.js']]) {
    const r = await DT.previewShow.show({ ws, path: p });
    assert.equal(r.ok, true, ws + ':' + p + ' ' + JSON.stringify(r.error || r));
    assert.equal(r.shown, true);
    assert.equal(r.screenshotAvailable, true, ws + ':' + p + ' 应可截图');
    assert.equal(r.screenshotVia, 'screenshot_html');
    assert.match(r.screenshotNote, /重新渲染/);
    assert.match(r.screenshotNote, /不是当前预览窗口/);
  }
  assert.ok(reads.some((r) => r.ws === 'agent-files' && r.p === '/a.html'));
});

test('preview_show: 外链 URL、文本、logs/_self、native 仍 false（不实际截图）', async () => {
  const { DT } = loadPreviewShow();
  let r = await DT.previewShow.show({ ws: 'default', path: '/style.css' });
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'text');
  assert.equal(r.screenshotAvailable, false);
  assert.equal('screenshotVia' in r, false);

  r = await DT.previewShow.show({ ws: 'logs', path: '/index.html' });
  assert.equal(r.ok, true);
  assert.equal(r.screenshotAvailable, false);
  assert.equal('screenshotVia' in r, false);

  r = await DT.previewShow.show({ ws: '_self', path: '/index.html' });
  assert.equal(r.ok, true);
  assert.equal(r.screenshotAvailable, false);

  r = await DT.previewShow.show({ url: 'https://example.com/a' });
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'url');
  assert.equal(r.screenshotAvailable, false);
  assert.equal('screenshotVia' in r, false);

  r = await DT.previewShow.show({ ws: 'default', path: '/doc.pdf' });
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'native');
  assert.equal(r.reason, 'native_only');
  assert.equal(r.screenshotAvailable, false);
  assert.equal('screenshotVia' in r, false);
});

test('preview_show 描述同步：说明截图是重新渲染而非当前预览像素', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/app/ui/workspace.js'), 'utf8');
  assert.match(src, /screenshotVia:"screenshot_html"/);
  assert.match(src, /不是当前预览窗口像素/);
  const agentCatalog = fs.readFileSync(path.join(ROOT, 'agent/src/agent/tools/catalog.js'), 'utf8');
  assert.match(agentCatalog, /screenshotVia:"screenshot_html"/);
  assert.match(agentCatalog, /不是当前预览窗口像素/);
});
