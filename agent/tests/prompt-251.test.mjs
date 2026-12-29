import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadAgent, ROOT } from './_load-agent.mjs';

test('prompt 2.5.1: 代码/命令/JSON 必须用带语言标记的围栏；复制是用户 UI', () => {
  const { AG } = loadAgent(['util.js', 'prompt.js']);
  const prompt = AG.buildSystemPrompt();
  for (const s of [
    '带语言标记的 ``` 围栏',
    '```js',
    '```html',
    '```powershell',
    '```json',
    '不要只用缩进/行内代码',
    '复制按钮是给用户的 UI',
    'AI 不需要也不能点击'
  ]) {
    assert.ok(prompt.includes(s), 'prompt 缺: ' + s);
  }
});

test('prompt 2.5.1: 预览交互 AI 不可见；preview_show → ask_user；ask_user 不是审批门', () => {
  const { AG } = loadAgent(['util.js', 'prompt.js']);
  const prompt = AG.buildSystemPrompt();
  assert.match(prompt, /预览页里的用户操作\/输入\/页面状态 AI 看不到/);
  assert.match(prompt, /不要假设能读取预览 DOM/);
  assert.match(prompt, /先 `preview_show`，再 `ask_user` 请用户回报或选择/);
  assert.match(prompt, /`ask_user` 是用户提问弹窗，不是审批门（审批走工具确认）/);
  assert.match(prompt, /render-playbook\.md/);
  assert.match(prompt, /当前工作区有才按需 workspace_read/);
  assert.match(prompt, /没有就用本节规则，不假设文件存在/);
  assert.match(prompt, /不是 skill\/协议/);
  // 只加规则，不改安全/开发者模式语义：关键既有边界仍在。
  assert.match(prompt, /子代理\/队友默认不继承/);
  assert.match(prompt, /不要尝试用 sandbox_run/);
  assert.match(prompt, /不要靠 import\/require\/fetch/);
});

test('render-playbook: 一页内覆盖 HTML+JS 混合、工具取舍与限制；不当成 skill', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs', 'render-playbook.md'), 'utf8');
  assert.ok(doc.length < 7000, 'playbook 过长: ' + doc.length);
  for (const s of [
    'index.html',
    'helper.js',
    'app.js',
    '<script src>',
    '#app',
    'classic scripts 按顺序加载，入口放最后',
    'ESM',
    'require',
    'Node',
    'fetch',
    'manifest',
    '自动发现',
    '入口不明',
    '问用户',
    '单文件 demo 才全部内联',
    'preview_show',
    'preview_run',
    'screenshot_html',
    'canvasMode:"convert"',
    'PDF',
    'video',
    '跨源 URL',
    'X-Frame-Options',
    '用户确认',
    '开发者模式',
    'base64',
    '不新增 manifest',
    '复制按钮是给用户的 UI',
    '```html',
    '```js'
  ]) {
    assert.ok(doc.includes(s), 'playbook 缺: ' + s);
  }
  assert.match(doc, /不是 skill、协议或 manifest/);
});
