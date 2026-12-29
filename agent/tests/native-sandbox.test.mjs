import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

function load() {
  return loadAgent(['util.js', 'tools/native/sandbox.js']).AG;
}

/* ---------------------------- 测试用的假 DOM / 计时器 ---------------------------- */

function createFakeWindow() {
  const listeners = new Map();
  return {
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
}

function createFakeDom() {
  const win = createFakeWindow();
  const frames = [];
  const body = {
    children: [],
    appendChild(node) {
      this.children.push(node);
      node.parentNode = this;
      return node;
    },
    removeChild(node) {
      const i = this.children.indexOf(node);
      if (i >= 0) this.children.splice(i, 1);
      node.parentNode = null;
      return node;
    }
  };
  const doc = {
    body,
    documentElement: body,
    createElement(tag) {
      if (tag !== 'iframe') throw new Error('unexpected createElement: ' + tag);
      const attrs = Object.create(null);
      const frame = {
        tagName: 'IFRAME',
        attrs,
        style: { cssText: '' },
        tabIndex: 0,
        contentWindow: {},
        parentNode: null,
        assignedSrcdoc: '',
        _srcdoc: '',
        setAttribute(name, value) {
          attrs[name] = String(value);
        },
        getAttribute(name) {
          return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
        }
      };
      Object.defineProperty(frame, 'srcdoc', {
        enumerable: true,
        configurable: true,
        get() { return frame._srcdoc; },
        set(value) {
          frame._srcdoc = String(value);
          if (frame._srcdoc) frame.assignedSrcdoc = frame._srcdoc;
        }
      });
      frames.push(frame);
      return frame;
    }
  };
  return { win, doc, frames, body };
}

function createFakeTimers() {
  let seq = 0;
  const pending = new Map();
  return {
    setTimeout(fn, ms) {
      const id = ++seq;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    pendingCount() {
      return pending.size;
    },
    pendingDelays() {
      return Array.from(pending.values()).map((p) => p.ms);
    },
    runAll() {
      const items = Array.from(pending.values());
      pending.clear();
      for (const item of items) item.fn();
    }
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function escapedLiteral(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function envFor(AG, extra = {}) {
  const fake = createFakeDom();
  const timers = createFakeTimers();
  const tools = AG.createSandboxTools({
    document: fake.doc,
    window: fake.win,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    ...extra
  });
  return { fake, timers, def: tools[0] };
}

/* ------------------------------------ 测试 ------------------------------------ */

test('sandbox.run: 工具定义、risk/group/title、input schema 明确且严格', () => {
  const { AG, sandbox } = loadAgent(['util.js', 'tools/native/sandbox.js']);
  assert.equal(sandbox.document, undefined);
  assert.equal(sandbox.window, undefined);
  const tools = AG.createSandboxTools();
  assert.ok(Array.isArray(tools));
  assert.equal(tools.length, 1);
  const def = tools[0];
  assert.equal(def.id, 'sandbox.run');
  assert.equal(def.risk, 'advanced');
  assert.equal(def.group, '沙箱');
  assert.equal(def.title, '运行 JS 片段');
  assert.match(def.description, /隐藏 sandbox iframe/);
  assert.match(def.description, /无 same-origin\/顶层\/Node\/npm\/宿主存储；CSP 阻断 fetch\/XHR\/iframe\/form\/beacon，移除 RTCPeerConnection/);
  assert.match(def.description, /Chrome 159 不执行 CSP webrtc 指令/);
  assert.match(def.description, /未覆盖的 DOM 注入路径为残余风险/);
  assert.match(def.description, /不是安全沙箱/);
  assert.deepEqual(plain(def.input), {
    type: 'object',
    properties: {
      code: { type: 'string', minLength: 1 },
      timeoutMs: { type: 'integer', minimum: 100, maximum: 60000 }
    },
    required: ['code'],
    additionalProperties: false
  });
});

test('sandboxNormalizeArgs: 非空 code、timeoutMs 默认 10000 并钳制 100..60000、非法类型 EINVAL', () => {
  const AG = load();
  const normalize = AG.sandboxNormalizeArgs;

  assert.deepEqual(plain(normalize({ code: 'return 1' })), { code: 'return 1', timeoutMs: 10000 });
  assert.equal(normalize({ code: 'x', timeoutMs: 1 }).timeoutMs, 100);
  assert.equal(normalize({ code: 'x', timeoutMs: 999999 }).timeoutMs, 60000);
  assert.equal(normalize({ code: 'x', timeoutMs: 1234 }).timeoutMs, 1234);

  for (const bad of [null, undefined, [], 'x', 1]) {
    assert.throws(() => normalize(bad), (e) => e.code === 'EINVAL');
  }
  for (const badCode of [undefined, null, '', '   ', 1, {}, true]) {
    assert.throws(() => normalize({ code: badCode }), (e) => e.code === 'EINVAL');
  }
  for (const badTimeout of ['100', 1.5, NaN, Infinity, -Infinity, null, true, {}]) {
    assert.throws(() => normalize({ code: 'x', timeoutMs: badTimeout }), (e) => e.code === 'EINVAL');
  }
  assert.throws(() => normalize({ code: 'x', extra: 1 }), (e) => e.code === 'EINVAL');
});

test('sandboxSrcdoc: 用户代码/ token 不能闭合脚本；包含 token、limits 与 AsyncFunction', () => {
  const AG = load();
  const code = "const s = '</script><script>globalThis.PWNED = 1</script>';\nreturn '<img src=x onerror=1>' + s;";
  const token = 'tok"</script><b>&';
  const html = AG.sandboxSrcdoc(code, token, { timeoutMs: 1 });

  assert.equal(typeof html, 'string');
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /<script>/);
  assert.equal((html.match(/<\/script>/g) || []).length, 1, '只能有引导脚本自己的结束标签');
  assert.ok(!html.includes('</script><script>globalThis.PWNED'), '用户代码不能逃出脚本');
  assert.ok(!html.includes('<img src=x'), '用户代码里的 HTML 不应原样出现');
  assert.ok(html.includes(escapedLiteral(code)), '用户代码应以安全字符串字面量嵌入');
  assert.ok(html.includes(escapedLiteral(token)), 'token 应以安全字符串字面量嵌入');
  assert.ok(!html.includes(code), '原始代码不应原样出现');
  assert.ok(html.includes('AsyncFunction'));
  assert.ok(html.includes('Content-Security-Policy'));
  assert.match(html, /webrtc 'block'/);
  assert.ok(html.includes('sandboxNetGuard'), 'srcdoc 注入 WebRTC/嵌套守卫');
  assert.ok(html.indexOf('sandboxNetGuard') < html.indexOf('AsyncFunction'), '守卫先于用户代码');
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /frame-src 'none'/);
  assert.match(html, /webrtc 'block'/);
  assert.ok(html.includes('sandboxNetGuard'));
  assert.match(html, /object-src 'none'/);
  assert.match(html, /form-action 'none'/);
  assert.match(html, /worker-src 'none'/);
  assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<script>'), 'CSP 必须前置于脚本');
  assert.ok(html.includes('"timeoutMs":100'), 'srcdoc 中的 timeoutMs 也应被钳制');
  assert.ok(html.includes('"maxConsoleEntries":200'));
  assert.ok(html.includes('"maxConsoleChars":1000'));
  assert.ok(html.includes('"maxResultChars":40000'));

  const withSeparators = AG.sandboxSrcdoc('const a = "x\u2028y\u2029z";', 'tok', {});
  assert.ok(!withSeparators.includes('\u2028'));
  assert.ok(!withSeparators.includes('\u2029'));
  assert.ok(withSeparators.includes('x\\u2028y\\u2029z'));
});

test('sandbox.run: 无 DOM 抛 EIO；参数非法先抛 EINVAL', () => {
  const AG = load();
  const def = AG.createSandboxTools()[0];
  assert.equal(typeof def.run, 'function');
  assert.throws(
    () => def.run({ code: 'return 1' }, {}),
    (e) => e.code === 'EIO' && e.isDevError === true
  );
  assert.throws(() => def.run({}, {}), (e) => e.code === 'EINVAL');
  assert.throws(() => def.run({ code: 'return 1', timeoutMs: '100' }, {}), (e) => e.code === 'EINVAL');
});

test('sandboxAcceptMessage: 只接受同一 source 且 token 匹配的消息', () => {
  const AG = load();
  const win = {};
  const base = { source: win, data: { __dt_sandbox: 1, token: 'tok', type: 'done' } };
  assert.equal(AG.sandboxAcceptMessage(base, win, 'tok'), true);
  assert.equal(AG.sandboxAcceptMessage({ ...base, source: {} }, win, 'tok'), false);
  assert.equal(AG.sandboxAcceptMessage({ ...base, data: { ...base.data, token: 'bad' } }, win, 'tok'), false);
  assert.equal(AG.sandboxAcceptMessage({ ...base, data: { ...base.data, __dt_sandbox: 2 } }, win, 'tok'), false);
  assert.equal(AG.sandboxAcceptMessage({ ...base, data: 'x' }, win, 'tok'), false);
  assert.equal(AG.sandboxAcceptMessage({ ...base, data: null }, win, 'tok'), false);
  assert.equal(AG.sandboxAcceptMessage(base, null, 'tok'), false);
  assert.equal(AG.sandboxAcceptMessage(base, win, ''), false);
  assert.equal(AG.sandboxAcceptMessage(null, win, 'tok'), false);
});

test('sandbox.run: 隐藏 iframe 属性、成功返回结构、console、伪造消息被忽略、结束后清理', async () => {
  const AG = load();
  const fake = createFakeDom();
  const timers = createFakeTimers();
  let clock = 1000;
  const def = AG.createSandboxTools({
    document: fake.doc,
    window: fake.win,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    makeToken: () => 'token-1',
    now: () => clock
  })[0];

  const p = def.run({ code: 'return 1+1', timeoutMs: 500 }, {});
  assert.equal(fake.frames.length, 1);
  assert.equal(typeof p.then, 'function');
  const frame = fake.frames[0];

  assert.equal(frame.attrs.sandbox, 'allow-scripts');
  assert.equal(frame.getAttribute('allow'), "camera 'none'; microphone 'none'");
  assert.equal(frame.getAttribute('aria-hidden'), 'true');
  assert.equal(frame.getAttribute('tabindex'), null);
  assert.equal(frame.tabIndex, -1);
  assert.match(frame.style.cssText, /display:none/);
  assert.equal(frame.parentNode, fake.body);
  assert.ok(frame.assignedSrcdoc.includes('token-1'));
  assert.ok(frame.assignedSrcdoc.includes('"timeoutMs":500'));
  assert.equal(timers.pendingCount(), 1);
  assert.equal(timers.pendingDelays()[0], 500);
  assert.equal(fake.win.listenerCount('message'), 1);

  // 伪造消息：错误 source、错误 token、错误标记都必须被忽略。
  fake.win.dispatchMessage(
    { __dt_sandbox: 1, token: 'token-1', type: 'done', ok: true, valueJson: '999' },
    {}
  );
  fake.win.dispatchMessage(
    { __dt_sandbox: 1, token: 'wrong', type: 'done', ok: true, valueJson: '999' },
    frame.contentWindow
  );
  fake.win.dispatchMessage(
    { __dt_sandbox: 2, token: 'token-1', type: 'done', ok: true, valueJson: '999' },
    frame.contentWindow
  );
  assert.equal(frame.parentNode, fake.body, '伪造消息不应结束运行');
  assert.equal(timers.pendingCount(), 1);

  // 正确的 console 与 done 消息。
  fake.win.dispatchMessage(
    { __dt_sandbox: 1, token: 'token-1', type: 'console', level: 'warn', text: 'hello' },
    frame.contentWindow
  );
  clock = 1125;
  fake.win.dispatchMessage(
    { __dt_sandbox: 1, token: 'token-1', type: 'done', ok: true, valueJson: '2', truncated: false },
    frame.contentWindow
  );

  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(res.value, 2);
  assert.equal(res.error, null);
  assert.deepEqual(plain(res.console), [{ level: 'warn', text: 'hello', source: 'page' }]);
  assert.equal(res.durationMs, 125);
  assert.equal(res.sandbox, 'iframe');
  assert.deepEqual(plain(res.limits), { timeoutMs: 500 });
  assert.equal(res.truncated, false);
  assert.equal(typeof res.note, 'string');
  assert.match(res.note, /不是安全沙箱/);

  // 清理：iframe 移除、timer 清空、message listener 移除。
  assert.equal(frame.parentNode, null);
  assert.equal(frame.srcdoc, '');
  assert.equal(timers.pendingCount(), 0);
  assert.equal(fake.win.listenerCount('message'), 0);

  // 迟到消息无效。
  fake.win.dispatchMessage(
    { __dt_sandbox: 1, token: 'token-1', type: 'done', ok: true, valueJson: '999' },
    frame.contentWindow
  );
  assert.equal(res.value, 2);
});

test('sandbox.run: 用户代码异常返回 ok:false,error；不抛工具错误', async () => {
  const AG = load();
  const { fake, def } = envFor(AG, { makeToken: () => 'token-2' });
  const p = def.run({ code: 'throw new TypeError("boom")' }, {});
  const frame = fake.frames[0];
  fake.win.dispatchMessage(
    { __dt_sandbox: 1, token: 'token-2', type: 'done', ok: false, error: { name: 'TypeError', message: 'boom', stack: 'at user.js:1' } },
    frame.contentWindow
  );
  const res = await p;
  assert.equal(res.ok, false);
  assert.equal(res.value, null);
  assert.deepEqual(plain(res.error), { name: 'TypeError', message: 'boom', stack: 'at user.js:1' });
  assert.deepEqual(plain(res.console), []);
  assert.equal(res.limits.timeoutMs, 10000);
  assert.equal(frame.parentNode, null);
});

test('sandbox.run: 超时返回 TimeoutError，保留已收集 console 并清理', async () => {
  const AG = load();
  const { fake, timers, def } = envFor(AG, { makeToken: () => 'token-3' });
  const p = def.run({ code: 'while (true) {}', timeoutMs: 250 }, {});
  const frame = fake.frames[0];
  fake.win.dispatchMessage(
    { __dt_sandbox: 1, token: 'token-3', type: 'console', level: 'log', text: 'before' },
    frame.contentWindow
  );
  timers.runAll();
  const res = await p;
  assert.equal(res.ok, false);
  assert.equal(res.error.name, 'TimeoutError');
  assert.match(res.error.message, /250ms/);
  assert.equal(res.value, null);
  assert.deepEqual(plain(res.console), [{ level: 'log', text: 'before', source: 'page' }]);
  assert.equal(frame.parentNode, null);
  assert.equal(timers.pendingCount(), 0);
  assert.equal(fake.win.listenerCount('message'), 0);
  fake.win.dispatchMessage(
    { __dt_sandbox: 1, token: 'token-3', type: 'done', ok: true, valueJson: '1' },
    frame.contentWindow
  );
  assert.equal(res.ok, false);
});

test('sandbox.run: ctx.signal abort 清理并抛 EABORT；已中止不创建 iframe', async () => {
  const AG = load();
  const { fake, timers, def } = envFor(AG, { makeToken: () => 'token-4' });
  const ac = new AbortController();
  const p = def.run({ code: 'return 1' }, { signal: ac.signal });
  assert.equal(fake.frames.length, 1);
  const frame = fake.frames[0];
  assert.equal(timers.pendingCount(), 1);
  ac.abort();
  await assert.rejects(p, (err) => err.code === 'EABORT' && err.isDevError === true);
  assert.equal(frame.parentNode, null);
  assert.equal(timers.pendingCount(), 0);
  assert.equal(fake.win.listenerCount('message'), 0);

  const ac2 = new AbortController();
  ac2.abort();
  assert.throws(
    () => def.run({ code: 'return 1' }, { signal: ac2.signal }),
    (err) => err.code === 'EABORT'
  );
  assert.equal(fake.frames.length, 1, '已中止时不应创建 iframe');
});

test('sandbox.run: 父页面 console 最多 200 条，每条最多 1000 字', async () => {
  const AG = load();
  const { fake, def } = envFor(AG, { makeToken: () => 'token-5' });
  const p = def.run({ code: 'return 1' }, {});
  const frame = fake.frames[0];
  const longText = 'x'.repeat(1200);
  for (let i = 0; i < 205; i++) {
    fake.win.dispatchMessage(
      { __dt_sandbox: 1, token: 'token-5', type: 'console', level: 'log', text: i === 0 ? longText : 'm' + i },
      frame.contentWindow
    );
  }
  fake.win.dispatchMessage(
    { __dt_sandbox: 1, token: 'token-5', type: 'done', ok: true, valueJson: '1' },
    frame.contentWindow
  );
  const res = await p;
  assert.equal(res.console.length, 200);
  assert.ok(res.console.every((entry) => entry.text.length <= 1000 && entry.source === 'page'));
  assert.equal(res.console[0].text.length, 1000);
  assert.match(res.console[0].text, /…$/);
});

test('sandbox.run: 每次调用使用独立 iframe，消息按 source+token 隔离', async () => {
  const AG = load();
  const fake = createFakeDom();
  const timers = createFakeTimers();
  let tokenSeq = 0;
  const def = AG.createSandboxTools({
    document: fake.doc,
    window: fake.win,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    makeToken: () => 'multi-' + (++tokenSeq)
  })[0];

  const p1 = def.run({ code: 'return 1' }, {});
  const p2 = def.run({ code: 'return 2' }, {});
  assert.equal(fake.frames.length, 2);
  assert.notEqual(fake.frames[0], fake.frames[1]);
  assert.ok(fake.frames[0].assignedSrcdoc.includes('multi-1'));
  assert.ok(fake.frames[1].assignedSrcdoc.includes('multi-2'));
  assert.equal(fake.win.listenerCount('message'), 2);

  // 用 frame2 的 source 发 token2 之外的消息，不能完成 frame1 或 frame2。
  fake.win.dispatchMessage(
    { __dt_sandbox: 1, token: 'multi-1', type: 'done', ok: true, valueJson: '111' },
    fake.frames[1].contentWindow
  );
  assert.equal(fake.frames[0].parentNode, fake.body);
  assert.equal(fake.frames[1].parentNode, fake.body);

  fake.win.dispatchMessage(
    { __dt_sandbox: 1, token: 'multi-1', type: 'done', ok: true, valueJson: '11' },
    fake.frames[0].contentWindow
  );
  fake.win.dispatchMessage(
    { __dt_sandbox: 1, token: 'multi-2', type: 'done', ok: true, valueJson: '22' },
    fake.frames[1].contentWindow
  );
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.value, 11);
  assert.equal(r2.value, 22);
  assert.equal(fake.frames[0].parentNode, null);
  assert.equal(fake.frames[1].parentNode, null);
  assert.equal(fake.win.listenerCount('message'), 0);
  assert.equal(timers.pendingCount(), 0);
});
