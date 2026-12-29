/*
 * screenshot_html（内部 id screenshot.html）Agent 侧测试：
 * catalog / prepare 路径与工作区绑定 / 附件库 agent-files 写入 / fallback 工作区 /
 * image block（模型支持图片）与文本降级（不支持）/ EUNSUPPORTED / 超时 / 过大 /
 * 输出路径穿越与覆盖策略 / 无幽灵文件。
 *
 * 真实引擎由 devtool 的 services.screenshot 提供；这里用 fake engine + 内存 workspace，
 * 真实 HTML-in-Canvas 捕获见浏览器 spike 与临时构建的 devtool 页面验证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { loadAgent } from './_load-agent.mjs';

const AGENT_CTX = { sessionId: 's1', agentId: 'root', depth: 0, actor: 'agent', origin: 'agent', spaceId: 'default', workspaceRoot: '/' };

/* ---------- 生成真实 PNG（让 AG.detectImageFormat/dataUrlByteLength/imageDimensions 走真实校验） ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}
function makePngDataUrl(width, height, rgb = [20, 40, 60]) {
  const row = Buffer.alloc(1 + width * 3, 0);
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = rgb[0]; row[2 + x * 3] = rgb[1]; row[3 + x * 3] = rgb[2];
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const buf = Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
  return 'data:image/png;base64,' + buf.toString('base64');
}

const PNG_200X100 = makePngDataUrl(200, 100);
const PNG_390X844 = makePngDataUrl(390, 844);

/* ---------- 内存 workspace（模拟 devtool Workspace 服务的 read/stat/write/ensureWorkspace） ---------- */
function makeWorkspace(opts = {}) {
  const entries = new Map();
  const calls = { write: [], read: [], stat: [], ensure: [] };
  function key(ws, p) { return ws + '|' + p; }
  function seed(ws, p, content, extra = {}) {
    entries.set(key(ws, p), {
      ws, path: p, type: 'file', content,
      encoding: extra.encoding || (String(content).startsWith('data:') ? 'dataurl' : 'utf8'),
      mime: extra.mime || 'application/octet-stream',
      version: extra.version || 1,
      size: String(content).length
    });
  }
  const api = {
    _seed: seed,
    _entries: entries,
    async ensureWorkspace(id, name) {
      calls.ensure.push({ id, name });
      if (opts.ensureFail && opts.ensureFail(id)) {
        throw Object.assign(new Error('ensureWorkspace 失败: ' + id), { code: opts.ensureFailCode || 'EIO', isDevError: true });
      }
    },
    async read(ws, p) {
      calls.read.push({ ws, p });
      if (opts.readFail && opts.readFail(ws, p)) throw Object.assign(new Error('read 失败: ' + p), { code: 'EIO' });
      const e = entries.get(key(ws, p));
      if (!e) throw Object.assign(new Error('不存在: ' + p), { code: 'ENOENT' });
      return { ws, path: p, version: e.version, encoding: e.encoding, mime: e.mime, content: e.content, size: e.size };
    },
    async stat(ws, p) {
      calls.stat.push({ ws, p });
      const e = entries.get(key(ws, p));
      if (!e) throw Object.assign(new Error('不存在: ' + p), { code: 'ENOENT' });
      return { ws, path: p, type: 'file', version: e.version, size: e.size, encoding: e.encoding, mime: e.mime };
    },
    async write(ws, p, content, o = {}) {
      const existing = entries.get(key(ws, p));
      calls.write.push({ ws, p, content, opts: { ...o } });
      if (opts.writeFail && opts.writeFail(ws, p, o)) {
        throw Object.assign(new Error(opts.writeFailMessage || ('write 失败: ' + ws + ':' + p)), {
          code: opts.writeFailCode || 'EIO', isDevError: true
        });
      }
      if (!String(content).startsWith('data:') && o.encoding === 'dataurl') {
        throw Object.assign(new Error('encoding=dataurl 需要 data: URL'), { code: 'EINVAL' });
      }
      const expected = (o.expectedVersion === undefined) ? undefined : o.expectedVersion;
      const actual = existing ? existing.version : 0;
      if (expected !== undefined && expected !== actual) {
        throw Object.assign(new Error('版本已变化'), { code: 'STALE_VERSION', expected, actual });
      }
      const e = {
        ws, path: p, type: 'file', content,
        encoding: o.encoding || 'utf8', mime: o.mime || 'application/octet-stream',
        version: existing ? existing.version + 1 : 1,
        size: String(content).length
      };
      entries.set(key(ws, p), e);
      return { ws, path: p, type: 'file', version: e.version, size: e.size, encoding: e.encoding, mime: e.mime };
    }
  };
  return { api, calls, entries, seed };
}

/* ---------- fake screenshot 引擎（模拟 devtool services.screenshot） ---------- */
function makeEngine(opts = {}) {
  const calls = [];
  const png = opts.dataUrl || PNG_200X100;
  return {
    calls,
    capabilities() {
      return opts.caps || { supported: true, reason: '', required: 'Chrome 157+', api: { drawElementImage: true, requestPaint: true } };
    },
    async capture(o) {
      calls.push(o);
      if (opts.captureError) throw opts.captureError;
      return {
        ok: true, dataUrl: png, mime: 'image/png',
        width: opts.width || 200, height: opts.height || 100, bytes: 1234, dataUrlChars: png.length,
        cssWidth: opts.cssWidth != null ? opts.cssWidth : (o.width != null ? o.width : 390),
        cssHeight: opts.cssHeight != null ? opts.cssHeight : (o.height != null ? o.height : 844),
        dpr: opts.dpr != null ? opts.dpr : (o.dpr != null ? o.dpr : 1),
        source: o.html != null ? { kind: 'html', htmlBytes: String(o.html).length } : { kind: 'path', ws: o.ws, path: o.path, version: 1, htmlBytes: 42 },
        htmlBytes: 42,
        resources: opts.resources || { external: [], relative: [], externalCount: 0, relativeCount: 0 },
        waitMs: (typeof o.waitMs === 'number' ? o.waitMs : 0),
        atMs: (o.atMs !== undefined && o.atMs !== null) ? o.atMs : null,
        animation: (opts.animation !== undefined) ? opts.animation : null,
        timing: opts.timing || {
          loadMs: 10, fontsMs: 1, settleMs: 160, settleElapsedMs: 160,
          waitMs: (typeof o.waitMs === 'number' ? o.waitMs : 0),
          waitElapsedMs: (typeof o.waitMs === 'number' ? o.waitMs : 0),
          pageSeekMs: 0, seekMs: 0, paintWaitMs: 60, drawMs: 5, totalMs: 400
        },
        warnings: (opts.animation && Array.isArray(opts.animation.warnings)) ? opts.animation.warnings : [],
        attempts: 1, elapsedMs: 7,
        capabilities: { supported: true, api: { drawElementImage: true, requestPaint: true } }
      };
    }
  };
}

/* ---------- 组装 Agent + native 工具 + registry（模拟 devtool Tools 调 native） ---------- */
function setup(overrides = {}) {
  const { AG } = loadAgent([
    'util.js',
    'tools/registry.js',
    'tools/catalog.js',
    'tools/native/workspace-image.js',
    'tools/native/screenshot.js'
  ]);
  const workspace = overrides.workspace || makeWorkspace(overrides.wsOpts);
  const wsApi = workspace.api || workspace;
  const engine = overrides.engine || makeEngine(overrides.engineOpts);
  const logs = [];
  const nativeDefs = [];
  const host = {
    activeWorkspaceId: () => 'default',
    getWorkspace: () => ({ activeWorkspaceId: 'default', workspaces: [{ id: 'default', name: '默认空间' }] }),
    getServices: () => overrides.services || ({ workspace: wsApi, screenshot: engine }),
    registerNativeTool: (def) => { nativeDefs.push(def); return { id: def.id }; },
    unregisterNativeTool: () => true,
    log: (kind, entry) => { logs.push({ kind, entry }); },
    recordDenied: () => {},
    callTool: async (id, args, ctx) => {
      const def = nativeDefs.find((d) => d.id === id);
      if (!def) throw AG.makeError(AG.ERR.ENOENT, '未注册 native 工具: ' + id);
      return def.run(args || {}, ctx || {});
    }
  };
  const supports = (overrides.supportsImages === undefined) ? true : overrides.supportsImages;
  const defs = (typeof AG.createScreenshotTools === 'function')
    ? AG.createScreenshotTools({ host, supportsImages: () => supports })
    : [];
  for (const d of defs) host.registerNativeTool(d);
  const registry = AG.createToolRegistry({
    host,
    defs: AG.AGENT_TOOL_DEFS.concat(AG.AGENT_EXTRA_TOOL_DEFS),
    resolveWorkspaceId: () => 'default'
  });
  return { AG, registry, host, workspace, wsApi, engine, nativeDefs, logs, supports };
}

const CTX = (extra = {}) => ({ ...AGENT_CTX, ...extra });

/* ================================================================== *
 * 1. catalog / schema
 * ================================================================== */

test('screenshot_html: catalog 定义/风险/描述/schema；模型名 screenshot_html', async () => {
  const { AG, registry } = setup();
  const entry = registry.resolve('screenshot_html');
  assert.ok(entry);
  assert.equal(entry.id, 'screenshot.html');
  assert.equal(entry.name, 'screenshot_html');
  assert.equal(entry.risk, 'write');
  assert.ok(entry.description.includes('agent-files'));
  assert.ok(entry.description.includes('Chrome/Chromium 157+'));
  assert.ok(entry.description.includes('EUNSUPPORTED'));
  assert.ok(entry.description.includes('EUNSUPPORTED'));
  assert.ok(entry.description.includes('不要假装看过'));
  assert.equal(AG.AGENT_FIRST_BATCH_IDS.length, 20, '第一批 20 个不变');
  assert.ok(!AG.AGENT_FIRST_BATCH_IDS.includes('screenshot.html'));
  assert.ok(AG.AGENT_EXTRA_TOOL_DEFS.some((d) => d.id === 'screenshot.html'));

  const model = registry.listModelTools().find((t) => t.function.name === 'screenshot_html');
  assert.ok(model);
  const props = model.function.parameters.properties;
  for (const k of ['html', 'path', 'width', 'height', 'dpr', 'name', 'storage', 'outputPath', 'overwrite']) assert.ok(props[k], 'schema 缺 ' + k);
  assert.deepEqual(Array.from(props.storage.enum), ['agent-files', 'workspace']);

  const r = await registry.call('screenshot_html', { html: '<div>x</div>', bogus: 1 }, CTX());
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EINVAL');
  assert.equal(registry.toolsHash ? true : true, true);
});

/* ================================================================== *
 * 2. 默认落点：附件库 agent-files + image block
 * ================================================================== */

test('screenshot_html: html 输入 → 默认保存 agent-files /screenshots/ 并返回 image block', async () => {
  const { registry, workspace, engine } = setup({ supportsImages: true });
  const r = await registry.call('screenshot_html', { html: '<div class="x">hello</div>' }, CTX());
  assert.equal(r.ok, true, JSON.stringify(r.error));
  const d = r.data;
  assert.equal(d.ok, true);
  assert.equal(d.storage, 'agent-files');
  assert.equal(d.ws, 'agent-files');
  assert.match(d.path, /^\/screenshots\/\d{4}-\d{2}-\d{2}\/html-[a-z0-9]+\.png$/);
  assert.equal(d.version, 1);
  assert.equal(d.mime, 'image/png');
  assert.equal(d.format, 'png');
  assert.equal(d.width, 200);
  assert.equal(d.height, 100);
  assert.equal(d.bytes, Buffer.from(PNG_200X100.split(',')[1], 'base64').length);
  assert.equal(d.modelSupportsImages, true);
  assert.equal(d.imageContentInjected, true);
  assert.equal(d.storage, 'agent-files');

  // 引擎调用：默认尺寸/DPR 不由 Agent 改写（交给引擎默认），html 原样传入
  assert.equal(engine.calls.length, 1);
  assert.equal(engine.calls[0].html, '<div class="x">hello</div>');
  assert.equal(engine.calls[0].path, undefined);
  assert.equal(engine.calls[0].width, undefined);
  assert.equal(engine.calls[0].height, undefined);
  assert.equal(engine.calls[0].dpr, undefined);

  // 写入：只写 agent-files，dataurl + expectedVersion=0（不覆盖）；项目工作区没被写
  assert.equal(workspace.calls.ensure.length, 1);
  assert.equal(workspace.calls.ensure[0].id, 'agent-files');
  assert.equal(workspace.calls.write.length, 1);
  const w = workspace.calls.write[0];
  assert.equal(w.ws, 'agent-files');
  assert.equal(w.p, d.path);
  assert.equal(w.opts.encoding, 'dataurl');
  assert.equal(w.opts.mime, 'image/png');
  assert.equal(w.opts.expectedVersion, 0);
  assert.ok(w.content.startsWith('data:image/png;base64,'));
  assert.equal(workspace.calls.write.filter((x) => x.ws !== 'agent-files').length, 0, '不得写项目工作区');
  assert.equal(workspace.entries.size, 1);
  const stored = workspace.entries.get('agent-files|' + d.path);
  assert.ok(stored && stored.content === w.content);

  // content：文本 envelope + 原生 image block（不含 base64）
  assert.equal(Array.isArray(r.content), true);
  assert.equal(r.content.length, 2);
  assert.equal(r.content[0].type, 'text');
  const text = r.content[0].text;
  assert.ok(text.includes('agent-files:' + d.path));
  assert.ok(text.includes('原生 image 内容块'));
  assert.ok(!/base64,[A-Za-z0-9+/=]{80}/.test(text), '文本不得塞 base64');
  assert.ok(!text.includes('hello'), '文本不应回灌整段 HTML');
  const block = r.content[1];
  assert.equal(block.type, 'image');
  assert.equal(block.image.ws, 'agent-files');
  assert.equal(block.image.path, d.path);
  assert.equal(block.image.version, 1);
  assert.equal(block.image.mime, 'image/png');
  assert.equal(block.image.format, 'png');
  assert.equal(block.image.width, 200);
  assert.equal(block.image.height, 100);
  assert.equal(block.image.rawSize, d.bytes);
  assert.equal(block.image.storedSize, stored.size);
  assert.equal(block.image.size, d.bytes);

  // image block 引用可被 workspace 服务按 ws=agent-files 重新读出（service.resolveImage 同路径）
  const readBack = await workspace.api.read('agent-files', d.path);
  assert.equal(readBack.encoding, 'dataurl');
  assert.ok(readBack.content.startsWith('data:image/png;base64,'));
  assert.equal(readBack.version, 1);
});

test('screenshot_html: path 输入来自当前工作区（相对路径归一）并内联；输出仍进 agent-files', async () => {
  const { registry, workspace, engine } = setup({
    wsOpts: {},
    engineOpts: { dataUrl: PNG_390X844, width: 390, height: 844 }
  });
  workspace.seed('default', '/site/index.html', '<!doctype html><html><body>hi</body></html>', { encoding: 'utf8', mime: 'text/html' });
  const r = await registry.call('screenshot_html', { path: 'site/index.html', width: 390, height: 844, dpr: 1 }, CTX());
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(engine.calls.length, 1);
  assert.equal(engine.calls[0].path, '/site/index.html');
  assert.equal(engine.calls[0].ws, 'default');
  assert.equal(engine.calls[0].rootPath, '/', '相对资源内联受会话工作区根约束');
  assert.equal(engine.calls[0].width, 390);
  assert.equal(engine.calls[0].height, 844);
  assert.equal(engine.calls[0].dpr, 1);
  assert.equal(workspace.calls.read.length, 0, 'Agent 侧只传 path，读取/内联由引擎完成');
  assert.equal(r.data.source.kind, 'path');
  assert.equal(r.data.source.path, '/site/index.html');
  assert.equal(r.data.ws, 'agent-files');
  assert.equal(r.data.width, 390);
  assert.equal(r.data.height, 844);
  assert.equal(r.data.imageContentInjected, true);
});

/* ================================================================== *
 * 3. 模型不支持图片：仍保存，文本说明，不假装看过
 * ================================================================== */

test('screenshot_html: 模型不支持图片 → 仍保存文件、无 image block、明确说明', async () => {
  const { registry, workspace } = setup({ supportsImages: false });
  const r = await registry.call('screenshot_html', { html: '<div>no vision</div>' }, CTX());
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.data.modelSupportsImages, false);
  assert.equal(r.data.imageContentInjected, false);
  assert.equal(r.content.length, 1);
  assert.equal(r.content[0].type, 'text');
  assert.ok(r.content[0].text.includes('未声明图片输入能力'));
  assert.ok(r.content[0].text.includes('不要假装看过'));
  assert.ok(r.content[0].text.includes(r.data.path));
  assert.equal(workspace.calls.write.length, 1, '文件仍保存');
  assert.equal(workspace.calls.write[0].ws, 'agent-files');
});

/* ================================================================== *
 * 4. 不支持/引擎缺失/捕获失败/超时/过大：明确错误且不写文件
 * ================================================================== */

test('screenshot_html: 浏览器不支持 → EUNSUPPORTED（含 Chrome 157+ 原因），不写文件', async () => {
  const caps = {
    supported: false,
    reason: '需要 Chrome/Chromium 157+ 的 HTML-in-Canvas API（CanvasRenderingContext2D.drawElementImage、HTMLCanvasElement.requestPaint、canvas content="drawable"）。',
    required: 'Chrome 157+',
    api: { drawElementImage: false, requestPaint: false }
  };
  const { registry, workspace, engine } = setup({ engineOpts: { caps } });
  const r = await registry.call('screenshot_html', { html: '<div>x</div>' }, CTX());
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EUNSUPPORTED');
  assert.equal(r.error.reason, 'HTML_SCREENSHOT_UNSUPPORTED');
  assert.match(r.error.message, /Chrome\/Chromium 157\+/);
  assert.equal(engine.calls.length, 0);
  assert.equal(workspace.calls.write.length, 0);
  assert.equal(workspace.calls.ensure.length, 0);
  assert.equal(workspace.entries.size, 0);
});

test('screenshot_html: devtool 未加载截图引擎 → EUNSUPPORTED，不写文件', async () => {
  const workspace = makeWorkspace();
  const { registry } = setup({
    workspace,
    services: { workspace: workspace.api, screenshot: null }
  });
  const r = await registry.call('screenshot_html', { html: '<div>x</div>' }, CTX());
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EUNSUPPORTED');
  assert.equal(r.error.reason, 'SCREENSHOT_ENGINE_UNAVAILABLE');
  assert.match(r.error.message, /Chrome\/Chromium 157\+|devtool/);
  assert.equal(workspace.calls.write.length, 0);
});

test('screenshot_html: 捕获错误/超时/过大/坏 PNG → 对应错误码，且不产生幽灵文件', async () => {
  const ctx = CTX();
  // 引擎 EUNSUPPORTED
  {
    const { AG, registry, workspace } = setup();
    const engine = makeEngine();
    engine.capture = async () => { throw AG.makeDevError(AG.ERR.EUNSUPPORTED, 'HTML 截图不可用：需要 Chrome 157+', { reason: 'HTML_SCREENSHOT_UNSUPPORTED' }); };
    const setup2 = setup({ engine });
    const r = await setup2.registry.call('screenshot_html', { html: '<div>x</div>' }, ctx);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'EUNSUPPORTED');
    assert.equal(setup2.workspace.calls.write.length, 0);
    assert.equal(setup2.workspace.entries.size, 0);
    void registry; void workspace;
  }
  // 超时
  {
    const { AG, registry, workspace } = setup();
    const engine = makeEngine();
    engine.capture = async () => { throw AG.makeDevError(AG.ERR.ETIMEOUT, 'HTML 截图超时（15000ms）', { timeoutMs: 15000 }); };
    const s2 = setup({ engine });
    const r = await s2.registry.call('screenshot_html', { html: '<div>x</div>' }, ctx);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'ETIMEOUT');
    assert.match(r.error.message, /超时/);
    assert.equal(s2.workspace.calls.write.length, 0);
    assert.equal(s2.workspace.entries.size, 0);
    void registry; void workspace;
  }
  // 过大（ELIMIT）
  {
    const { AG, registry, workspace } = setup();
    const engine = makeEngine();
    engine.capture = async () => { throw AG.makeDevError(AG.ERR.ELIMIT, '截图 PNG 过大（4000000 字节 > 上限 3000000）', { bytes: 4000000 }); };
    const s2 = setup({ engine });
    const r = await s2.registry.call('screenshot_html', { html: '<div>x</div>' }, ctx);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'ELIMIT');
    assert.equal(s2.workspace.calls.write.length, 0);
    void registry; void workspace;
  }
  // 坏 PNG（非 PNG data URL）
  {
    const engine = makeEngine({ dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==' });
    const s2 = setup({ engine });
    const r = await s2.registry.call('screenshot_html', { html: '<div>x</div>' }, ctx);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'EIO');
    assert.match(r.error.message, /PNG/);
    assert.equal(s2.workspace.calls.write.length, 0);
  }
  // 引擎返回缺 dataUrl
  {
    const engine = makeEngine();
    engine.capture = async () => ({ ok: true });
    const s2 = setup({ engine });
    const r = await s2.registry.call('screenshot_html', { html: '<div>x</div>' }, ctx);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'EIO');
    assert.equal(s2.workspace.calls.write.length, 0);
  }
});

/* ================================================================== *
 * 5. 失败 fallback 到当前工作区（明确标注）
 * ================================================================== */

test('screenshot_html: agent-files 写入失败 → 明确 fallback 到当前工作区 /screenshots/（image block 指向工作区）', async () => {
  const { registry, workspace } = setup({
    wsOpts: { writeFail: (ws) => ws === 'agent-files', writeFailMessage: 'IDB 配额不足' },
    supportsImages: true
  });
  const r = await registry.call('screenshot_html', { html: '<div>fallback</div>' }, CTX({ workspaceRoot: '/app' }));
  assert.equal(r.ok, true, JSON.stringify(r.error));
  const d = r.data;
  assert.equal(d.storage, 'workspace');
  assert.equal(d.ws, 'default');
  assert.equal(d.fallbackFrom, 'agent-files');
  assert.match(d.fallbackReason, /IDB 配额不足/);
  assert.match(d.path, /^\/app\/screenshots\/\d{4}-\d{2}-\d{2}\/html-[a-z0-9]+\.png$/);
  assert.equal(d.imageContentInjected, true);
  assert.equal(r.content[1].image.ws, 'default');
  assert.equal(r.content[1].image.path, d.path);
  const text = r.content[0].text;
  assert.ok(text.includes('回退保存到当前会话工作区'));
  assert.ok(text.includes('IDB 配额不足'));
  assert.equal(workspace.calls.write.length, 2);
  assert.equal(workspace.calls.write[0].ws, 'agent-files');
  assert.equal(workspace.calls.write[1].ws, 'default');
  assert.equal(workspace.calls.write[1].p, d.path);
  assert.ok(workspace.entries.has('default|' + d.path));
  assert.ok(!workspace.entries.has('agent-files|' + d.path), '失败写入不得留幽灵文件');
});

test('screenshot_html: ensureWorkspace 失败也会 fallback；fallback 也失败 → EIO 且无文件', async () => {
  {
    const { registry, workspace } = setup({ wsOpts: { ensureFail: (id) => id === 'agent-files', ensureFailCode: 'EIO' } });
    const r = await registry.call('screenshot_html', { html: '<div>fallback2</div>' }, CTX());
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(r.data.storage, 'workspace');
    assert.equal(r.data.fallbackFrom, 'agent-files');
    assert.ok(r.data.path.startsWith('/screenshots/'));
    assert.equal(workspace.calls.write.length, 1);
    assert.equal(workspace.calls.write[0].ws, 'default');
  }
  {
    const { registry, workspace } = setup({ wsOpts: { writeFail: () => true, writeFailMessage: '全部写入失败' } });
    const r = await registry.call('screenshot_html', { html: '<div>both fail</div>' }, CTX());
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'EIO');
    assert.match(r.error.message, /回退到当前工作区也失败/);
    assert.equal(workspace.calls.write.length, 2);
    assert.equal(workspace.entries.size, 0);
  }
});

/* ================================================================== *
 * 6. 覆盖/输出路径/前缀限制/路径穿越
 * ================================================================== */

test('screenshot_html: 已存在输出文件默认 EEXIST（不覆盖）；overwrite:true 才覆盖且带 expectedVersion', async () => {
  const { registry, workspace } = setup();
  workspace.seed('agent-files', '/screenshots/existing.png', 'data:image/png;base64,OLD', { version: 3, encoding: 'dataurl', mime: 'image/png' });

  const r1 = await registry.call('screenshot_html', { html: '<div>x</div>', outputPath: '/screenshots/existing.png' }, CTX());
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, 'EEXIST');
  assert.match(r1.error.message, /已存在/);
  assert.equal(workspace.calls.write.length, 0, '冲突时不得写文件');
  assert.equal(workspace.entries.get('agent-files|/screenshots/existing.png').version, 3, '原文件保持不动');

  const r2 = await registry.call('screenshot_html', { html: '<div>x</div>', outputPath: '/screenshots/existing.png', overwrite: true }, CTX());
  assert.equal(r2.ok, true, JSON.stringify(r2.error));
  assert.equal(r2.data.version, 4);
  assert.equal(workspace.calls.write.length, 1);
  assert.equal(workspace.calls.write[0].opts.expectedVersion, 3);
  assert.equal(workspace.entries.get('agent-files|/screenshots/existing.png').version, 4);
});

test('screenshot_html: agent-files 只允许 /screenshots/ 下的 .png；工作区输出只允许绑定根内；路径穿越拒绝', async () => {
  const ctx = CTX();
  // storage=agent-files 非 /screenshots/ 前缀
  {
    const { registry, workspace, engine } = setup();
    const r = await registry.call('screenshot_html', { html: '<div>x</div>', outputPath: '/uploads/x.png' }, ctx);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'EROOT');
    assert.match(r.error.message, /\/screenshots\//);
    assert.equal(engine.calls.length, 0);
    assert.equal(workspace.calls.write.length, 0);
  }
  // 穿越
  for (const bad of ['/screenshots/../evil.png', '/screenshots/../../evil.png', '../evil.png']) {
    const { registry, workspace } = setup();
    const r = await registry.call('screenshot_html', { html: '<div>x</div>', outputPath: bad }, ctx);
    assert.equal(r.ok, false, bad);
    assert.ok(r.error.code === 'EROOT' || r.error.code === 'EINVAL', bad + ' → ' + r.error.code);
    assert.equal(workspace.calls.write.length, 0, bad);
  }
  // 非 .png
  {
    const { registry } = setup();
    const r = await registry.call('screenshot_html', { html: '<div>x</div>', outputPath: '/screenshots/x.jpg' }, ctx);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'EINVAL');
  }
  // 相对路径在 agent-files 下解析到 /screenshots/
  {
    const { registry } = setup();
    const r = await registry.call('screenshot_html', { html: '<div>x</div>', outputPath: 'screenshots/demo.png', name: 'demo' }, ctx);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(r.data.path, '/screenshots/demo.png');
  }
  // 子目录工作区根 /app：输入 path 只能 /app 内；storage=workspace 输出只能在 /app 内
  {
    const { registry, workspace, engine } = setup();
    workspace.seed('default', '/app/page.html', '<div>in app</div>', { encoding: 'utf8', mime: 'text/html' });
    workspace.seed('default', '/other/page.html', '<div>out</div>', { encoding: 'utf8', mime: 'text/html' });
    const r1 = await registry.call('screenshot_html', { path: '/other/page.html' }, CTX({ workspaceRoot: '/app' }));
    assert.equal(r1.ok, false);
    assert.equal(r1.error.code, 'EROOT');
    assert.equal(engine.calls.length, 0);
    const r2 = await registry.call('screenshot_html', { path: '/app/page.html', storage: 'workspace' }, CTX({ workspaceRoot: '/app' }));
    assert.equal(r2.ok, true, JSON.stringify(r2.error));
    assert.equal(engine.calls[engine.calls.length - 1].rootPath, '/app', '子目录根传给引擎限制资源内联');
    assert.equal(r2.data.storage, 'workspace');
    assert.equal(r2.data.ws, 'default');
    assert.match(r2.data.path, /^\/app\/screenshots\//);
    assert.equal(workspace.calls.write[workspace.calls.write.length - 1].ws, 'default');
    const r3 = await registry.call('screenshot_html', { html: '<div>x</div>', storage: 'workspace', outputPath: '/other/x.png' }, CTX({ workspaceRoot: '/app' }));
    assert.equal(r3.ok, false);
    assert.equal(r3.error.code, 'EROOT');
    const r4 = await registry.call('screenshot_html', { html: '<div>x</div>', storage: 'workspace', outputPath: 'shots/ok.png' }, CTX({ workspaceRoot: '/app' }));
    assert.equal(r4.ok, true, JSON.stringify(r4.error));
    assert.equal(r4.data.path, '/app/shots/ok.png');
    assert.equal(r4.data.storage, 'workspace');
    assert.equal(workspace.calls.write[0].ws, 'default');
  }
});

test('screenshot_html: storage=workspace 显式输出不触碰 agent-files；结果 image block 指向当前工作区', async () => {
  const { registry, workspace } = setup({ supportsImages: true });
  const r = await registry.call('screenshot_html', { html: '<div>ws output</div>', storage: 'workspace', outputPath: '/screenshots/doc.png' }, CTX());
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.data.storage, 'workspace');
  assert.equal(r.data.ws, 'default');
  assert.equal(r.data.path, '/screenshots/doc.png');
  assert.equal(workspace.calls.ensure.length, 0, '显式存工作区不应创建/写 agent-files');
  assert.equal(workspace.calls.write.length, 1);
  assert.equal(workspace.calls.write[0].ws, 'default');
  assert.equal(r.content[1].image.ws, 'default');
  assert.equal(r.content[1].image.path, '/screenshots/doc.png');
});

/* ================================================================== *
 * 7. 参数校验（prepare）
 * ================================================================== */

test('screenshot_html: html/path 互斥、大小/类型/枚举校验、过大明确报错', async () => {
  const ctx = CTX();
  {
    const { registry, workspace, engine } = setup();
    const cases = [
      [{}, 'EINVAL'],
      [{ html: '<div>x</div>', path: '/a.html' }, 'EINVAL'],
      [{ html: '' }, 'EINVAL'],
      [{ html: '   ' }, 'EINVAL'],
      [{ path: '/a.mjs' }, 'EINVAL'],
      [{ path: '../a.html' }, 'EROOT'],
      [{ html: '<div>x</div>', storage: 'device' }, 'EINVAL'],
      [{ html: '<div>x</div>', storage: 1 }, 'EINVAL'],
      [{ html: '<div>x</div>', js: true }, 'EINVAL'],
      [{ html: '<div>x</div>', width: 5000 }, 'EINVAL'],
      [{ html: '<div>x</div>', height: 5001 }, 'EINVAL'],
      [{ html: '<div>x</div>', dpr: 4 }, 'EINVAL'],
      [{ html: '<div>x</div>', dpr: 0 }, 'EINVAL'],
      [{ html: '<div>x</div>', overwrite: 'yes' }, 'EINVAL'],
      [{ html: '<div>x</div>', name: 123 }, 'EINVAL'],
      [{ html: '<div>x</div>', outputPath: 123 }, 'EINVAL'],
      [{ html: '<div>x</div>', outputPath: '/screenshots/x.jpg' }, 'EINVAL'],
      [{ html: '<div>x</div>', outputPath: '/etc/passwd.png' }, 'EROOT'],
      [{ html: 'x'.repeat(400001) }, 'ELIMIT'],
      [{ html: 123 }, 'EINVAL']
    ];
    for (const [args, code] of cases) {
      const r = await registry.call('screenshot_html', args, ctx);
      assert.equal(r.ok, false, JSON.stringify(args).slice(0, 80));
      assert.equal(r.error.code, code, JSON.stringify(args).slice(0, 80) + ' → ' + r.error.code + ' ' + r.error.message);
    }
    assert.equal(engine.calls.length, 0, '参数校验失败不得启动截图');
    assert.equal(workspace.calls.write.length, 0);
  }
  // 自定义输出路径已存在 + 自动命名不覆盖
  {
    const { registry, workspace } = setup();
    workspace.seed('agent-files', '/screenshots/auto-name.png', 'data:image/png;base64,OLD', { version: 1, encoding: 'dataurl' });
    const r = await registry.call('screenshot_html', { html: '<div>x</div>', outputPath: '/screenshots/auto-name.png' }, ctx);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'EEXIST');
  }
});

test('screenshot_html: 直接调用 native 工具也做路径穿越防御（不经 catalog prepare）', async () => {
  const { AG, workspace, host } = setup();
  // 重建 native 工具并直接调用
  const defs = AG.createScreenshotTools({ host, supportsImages: () => true });
  const run = defs[0].run;
  const p = run({ html: '<div>x</div>', outputPath: '/screenshots/../evil.png', ws: 'default', rootPath: '/' }, {});
  await assert.rejects(p, (e) => e && e.code === 'EROOT');
  const p2 = run({ path: '../escape.html', ws: 'default', rootPath: '/' }, {});
  await assert.rejects(p2, (e) => e && e.code === 'EROOT');
  assert.equal(workspace.calls.write.length, 0);
});

/* ================================================================== *
 * 2.4.2：waitMs / atMs / 页面 seek 钩子 / 动画字段 / 4 图上限 / 重试
 * ================================================================== */

test('screenshot_html: waitMs/atMs 透传、动画信息/timing/warnings 提示、4 图上限文案', async () => {
  // 有 CSS/WAAPI 动画：分 cssSeeked/waapiSeeked/smilSeeked + timing + 4 图提示
  {
    const animation = {
      requestedAtMs: 500, getAnimationsSupported: true, found: 2, cssSeeked: 1, waapiSeeked: 1, smilSeeked: 0, failed: 0, addedOnSecondPass: 0,
      smilFound: 0, smilFailed: 0, cssSkipped: false,
      pageSeek: { defined: false, called: false, ok: false, timedOut: false, returnedPromise: false, takesCSS: false, error: null },
      atMsApplied: 2, warnings: [], warning: null, error: null
    };
    const timing = { loadMs: 12, fontsMs: 1, settleMs: 160, settleElapsedMs: 162, waitMs: 800, waitElapsedMs: 834, pageSeekMs: 0, seekMs: 21, paintWaitMs: 60, drawMs: 6, totalMs: 1100 };
    const { registry, engine } = setup({ engineOpts: { animation, timing } });
    const r = await registry.call('screenshot_html', { html: '<div>x</div>', waitMs: 800, atMs: 500, width: 200, height: 100, dpr: 1 }, CTX());
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(engine.calls[0].waitMs, 800);
    assert.equal(engine.calls[0].atMs, 500);
    assert.equal(r.data.waitMs, 800);
    assert.equal(r.data.atMs, 500);
    assert.equal(r.data.animation.atMsApplied, 2);
    assert.equal(r.data.animation.cssSeeked, 1);
    assert.equal(r.data.animation.waapiSeeked, 1);
    assert.equal(r.data.animation.smilSeeked, 0);
    assert.equal(r.data.timing.waitElapsedMs, 834);
    assert.deepEqual(Array.from(r.data.warnings), []);
    assert.equal(r.data.captureAttempts, 1);
    assert.equal(r.data.retried, false);
    const text = r.content[0].text;
    assert.ok(text.includes('waitMs=800ms（实测等待 834ms）'));
    assert.ok(text.includes('atMs=500ms'));
    assert.ok(text.includes('已暂停并定位到 atMs=500ms（成功 2 个：CSS 1 / WAAPI 1 / SMIL 0）'));
    assert.ok(text.includes('默认 8'));
    assert.ok(text.includes('1–32'));
    assert.ok(text.includes('截图调用次数不限'));
    assert.ok(text.includes('read_image'));
  }
  // 无动画：warnings/warning 透传、不报错、仍保存
  {
    const warning = '未找到可 seek 的 CSS/WAAPI/SMIL 动画；JS 动画（rAF/setTimeout/GSAP/Canvas）不会自动快进，请用 waitMs 或页面钩子 window.__screenshotSeek(ms)';
    const animation = {
      requestedAtMs: 500, getAnimationsSupported: true, found: 0, cssSeeked: 0, waapiSeeked: 0, smilSeeked: 0, failed: 0, addedOnSecondPass: 0,
      smilFound: 0, smilFailed: 0, cssSkipped: false,
      pageSeek: { defined: false, called: false, ok: false, timedOut: false, returnedPromise: false, takesCSS: false, error: null },
      atMsApplied: 0, warnings: [warning], warning, error: null
    };
    const { registry, workspace } = setup({ engineOpts: { animation } });
    const r = await registry.call('screenshot_html', { html: '<div>x</div>', atMs: 500 }, CTX());
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(r.data.animation.atMsApplied, 0);
    assert.equal(r.data.animation.warning, warning);
    assert.deepEqual(Array.from(r.data.warnings), [warning]);
    assert.ok(r.data.animationNote.includes('未找到可 seek 的 CSS/WAAPI/SMIL 动画'));
    assert.ok(r.content[0].text.includes('动画提示：未找到可 seek'));
    assert.equal(workspace.calls.write.length, 1, 'atMs 无匹配动画仍正常保存');
  }
  // 页面钩子成功（异步 Promise + 无 CSS 动画）：warning + 页面钩子提示
  {
    const warning = '未找到可 seek 的 CSS/WAAPI/SMIL 动画；已调用页面钩子 __screenshotSeek（JS/Canvas 动画由页面钩子负责；JS 动画不会自动快进，必要时用 waitMs）';
    const animation = {
      requestedAtMs: 600, getAnimationsSupported: true, found: 0, cssSeeked: 0, waapiSeeked: 0, smilSeeked: 0, failed: 0, addedOnSecondPass: 0,
      smilFound: 0, smilFailed: 0, cssSkipped: false,
      pageSeek: { defined: true, called: true, ok: true, timedOut: false, returnedPromise: true, takesCSS: false, error: null },
      atMsApplied: 0, warnings: [warning], warning, error: null
    };
    const { registry } = setup({ engineOpts: { animation } });
    const r = await registry.call('screenshot_html', { html: '<div>x</div>', atMs: 600 }, CTX());
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.ok(r.data.animationNote.includes('已调用页面钩子 __screenshotSeek'));
    assert.ok(r.data.animationNote.includes('页面钩子 __screenshotSeek 已调用并等待其 Promise'));
    assert.equal(r.data.animation.pageSeek.called, true);
    assert.equal(r.data.animation.pageSeek.returnedPromise, true);
  }
  // 页面钩子 takesCSS=true 且成功：跳过引擎 CSS/WAAPI seek，cssSkipped 报告
  {
    const animation = {
      requestedAtMs: 500, getAnimationsSupported: true, found: 1, cssSeeked: 0, waapiSeeked: 0, smilSeeked: 0, failed: 0, addedOnSecondPass: 0,
      smilFound: 0, smilFailed: 0, cssSkipped: true,
      pageSeek: { defined: true, called: true, ok: true, timedOut: false, returnedPromise: false, takesCSS: true, error: null },
      atMsApplied: 0, warnings: [], warning: null, error: null
    };
    const { registry } = setup({ engineOpts: { animation } });
    const r = await registry.call('screenshot_html', { html: '<div>x</div>', atMs: 500 }, CTX());
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(r.data.animation.cssSkipped, true);
    assert.equal(r.data.animation.pageSeek.takesCSS, true);
    assert.ok(r.data.animationNote.includes('声明 takesCSS=true（已跳过引擎 CSS/WAAPI seek）'));
  }
  // 默认不传 waitMs/atMs：引擎收到 undefined（走引擎默认），结果字段为 0/null，且不注入动画信息
  {
    const { registry, engine } = setup();
    const r = await registry.call('screenshot_html', { html: '<div>x</div>' }, CTX());
    assert.equal(r.ok, true);
    assert.equal(engine.calls[0].waitMs, undefined);
    assert.equal(engine.calls[0].atMs, undefined);
    assert.equal(r.data.waitMs, 0);
    assert.equal(r.data.atMs, null);
    assert.equal(r.data.animation, null);
    assert.equal(r.data.animationNote, null);
    assert.deepEqual(Array.from(r.data.warnings), []);
    assert.ok(r.data.timing && typeof r.data.timing.totalMs === 'number');
    assert.ok(!r.content[0].text.includes('渲染时序：'));
    assert.ok(!r.content[0].text.includes('动画提示：'));
  }
});

test('screenshot_html: 瞬态 capture 自动重试一次；确定性错误不重试；失败无幽灵文件', async () => {
  const transient = (msg, reason) => {
    const e = new Error(msg);
    e.name = 'DevError';
    e.isDevError = true;
    e.code = 'EIO';
    e.reason = reason || 'EShotFailed';
    e.transient = true;
    return e;
  };
  // 1) 第一次瞬态失败、第二次成功：整次 capture 重试一次；只写一次文件
  {
    const { registry, workspace, engine } = setup();
    const orig = engine.capture.bind(engine);
    let n = 0;
    engine.capture = async (o) => {
      n++;
      if (n === 1) throw transient('first EShotFailed');
      return orig(o);
    };
    const r = await registry.call('screenshot_html', { html: '<div>retry ok</div>' }, CTX());
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(n, 2);
    assert.equal(r.data.captureAttempts, 2);
    assert.equal(r.data.retried, true);
    assert.equal(r.data.firstError.reason, 'EShotFailed');
    assert.ok(r.content[0].text.includes('首次瞬态失败后已自动重试 1 次并成功'));
    assert.ok(r.content[0].text.includes('first EShotFailed'));
    assert.equal(r.content.length, 2);
    assert.equal(workspace.calls.write.length, 1);
    assert.equal(workspace.entries.size, 1);
  }
  // 2) 两次瞬态失败：只重试一次（共 2 次），保留第二次错误信息/原因，无写入
  {
    const { registry, workspace, engine } = setup();
    let n = 0;
    engine.capture = async () => { n++; throw transient('fail #' + n); };
    const r = await registry.call('screenshot_html', { html: '<div>retry fail</div>' }, CTX());
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'EIO');
    assert.equal(r.error.reason, 'EShotFailed');
    assert.match(r.error.message, /fail #2/);
    assert.match(r.error.message, /自动重试 1 次/);
    assert.equal(n, 2);
    assert.equal(workspace.calls.write.length, 0);
    assert.equal(workspace.entries.size, 0);
  }
  // 3) 确定性错误即使带 transient 标记也不重试
  for (const [code, reason] of [
    ['EINVAL', 'bad'], ['EEXIST', 'dup'], ['ELIMIT', 'size'],
    ['EUNSUPPORTED', 'HTML_SCREENSHOT_UNSUPPORTED'], ['ETIMEOUT', 'timeout'], ['EROOT', 'escape']
  ]) {
    const { registry, workspace, engine } = setup();
    let n = 0;
    engine.capture = async () => {
      n++;
      const e = new Error('deterministic ' + code);
      e.name = 'DevError'; e.isDevError = true; e.code = code; e.reason = reason; e.transient = true;
      throw e;
    };
    const r = await registry.call('screenshot_html', { html: '<div>x</div>' }, CTX());
    assert.equal(r.ok, false, code);
    assert.equal(r.error.code, code, code);
    assert.equal(r.error.reason, reason, code);
    assert.equal(n, 1, code + ' 不应重试');
    assert.equal(workspace.calls.write.length, 0, code);
    assert.ok(!/自动重试/.test(r.error.message), code + ' 错误不应带重试后缀');
  }
  // 4) 普通 EIO（无 transient/reason）不重试
  {
    const { registry, workspace, engine } = setup();
    let n = 0;
    engine.capture = async () => {
      n++;
      const e = new Error('plain io');
      e.name = 'DevError'; e.isDevError = true; e.code = 'EIO';
      throw e;
    };
    const r = await registry.call('screenshot_html', { html: '<div>x</div>' }, CTX());
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'EIO');
    assert.equal(n, 1);
    assert.equal(workspace.calls.write.length, 0);
  }
  // 5) 仅 EShotFailed reason、无 transient 标记 → 仍按瞬态重试
  {
    const { registry, engine } = setup();
    const orig = engine.capture.bind(engine);
    let n = 0;
    engine.capture = async (o) => {
      n++;
      if (n === 1) {
        const e = new Error('first reason only');
        e.name = 'DevError'; e.isDevError = true; e.code = 'EIO'; e.reason = 'EShotFailed';
        throw e;
      }
      return orig(o);
    };
    const r = await registry.call('screenshot_html', { html: '<div>x</div>' }, CTX());
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(n, 2);
    assert.equal(r.data.captureAttempts, 2);
  }
  // 6) 瞬态后遇到确定性错误：重试一次后返回第二次错误（不继承首次 reason）
  {
    const { registry, workspace, engine } = setup();
    let n = 0;
    engine.capture = async () => {
      n++;
      if (n === 1) throw transient('first transient');
      const e = new Error('second bad');
      e.name = 'DevError'; e.isDevError = true; e.code = 'EINVAL';
      throw e;
    };
    const r = await registry.call('screenshot_html', { html: '<div>x</div>' }, CTX());
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'EINVAL');
    assert.equal(r.error.reason, undefined);
    assert.equal(n, 2);
    assert.equal(workspace.calls.write.length, 0);
    assert.match(r.error.message, /自动重试 1 次/);
  }
});

test('screenshot_html: waitMs/atMs schema 范围、描述与 prompt 的图片上限配置同步', async () => {
  const { registry } = setup();
  const entry = registry.resolve('screenshot_html');
  for (const s of ['waitMs', 'atMs', 'window.__screenshotSeek', '默认 8', '1–32', '截图调用次数不限', 'read_image', '自动重试', 'EShotFailed', 'Chrome/Chromium 157+',
    'takesCSS', 'cssSeeked', 'waapiSeeked', 'smilSeeked', 'timing', 'warnings', 'Node/npm', '800ms', 'clamp 到 endTime-1',
    'classic', 'ESM', 'helper.js/app.js']) {
    assert.ok(entry.description.includes(s), 'description 缺: ' + s);
  }
  const model = registry.listModelTools().find((t) => t.function.name === 'screenshot_html');
  const props = model.function.parameters.properties;
  assert.equal(props.waitMs.minimum, 0);
  assert.equal(props.waitMs.maximum, 5000);
  assert.equal(props.atMs.minimum, 0);
  assert.equal(props.atMs.maximum, 300000);

  const badCases = [
    { html: '<div>x</div>', waitMs: -1 },
    { html: '<div>x</div>', waitMs: 5001 },
    { html: '<div>x</div>', waitMs: 1.5 },
    { html: '<div>x</div>', waitMs: '100' },
    { html: '<div>x</div>', atMs: -1 },
    { html: '<div>x</div>', atMs: 300001 },
    { html: '<div>x</div>', atMs: 1.5 },
    { html: '<div>x</div>', atMs: '100' }
  ];
  for (const args of badCases) {
    const r = await registry.call('screenshot_html', args, CTX());
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.equal(r.error.code, 'EINVAL', JSON.stringify(args) + ' → ' + r.error.code);
  }

  const { AG: AG2 } = loadAgent(['util.js', 'prompt.js']);
  const prompt = AG2.buildSystemPrompt();
  for (const s of ['waitMs', 'atMs', 'window.__screenshotSeek', '默认 8 张', '1–32', '截图调用次数本身不限', '自动重试 1 次', '不要以为 atMs 能快进任意 JS 动画', 'animationend',
    'takesCSS', '800ms', 'cssSeeked', 'waapiSeeked', 'smilSeeked', 'Node/npm', 'clamp 到 endTime-1', 'classic', 'ESM', 'helper/app']) {
    assert.ok(prompt.includes(s), 'prompt 缺: ' + s);
  }
});

/* ================================================================== *
 * 2.4.3：JS-only 入口 + scripts + canvasMode 透传
 * ================================================================== */

test('screenshot_html: path=.js + scripts 按序透传、入口最后、canvasMode 字符串；结果保留 kind/scripts/warnings', async () => {
  const engine = makeEngine();
  const base = engine.capture.bind(engine);
  engine.capture = async (o) => {
    const r = await base(o);
    r.kind = /\.js$/i.test(String(o.path || '')) ? 'js' : 'html';
    r.scripts = (Array.isArray(o.scripts) ? o.scripts : []).concat(o.path ? [o.path] : []);
    r.scriptCount = r.scripts.length;
    r.scriptErrors = [{ message: 'helper warning' }];
    r.canvasMode = o.canvasMode || 'off';
    r.warnings = ['scrollRestored: saved 2 scroll containers'];
    return r;
  };
  const { registry } = setup({ engine });
  const r = await registry.call('screenshot_html', {
    path: 'app.js',
    scripts: ['helper.js', 'app.js', 'helper.js'],
    canvasMode: 'convert',
    width: 200,
    height: 100,
    dpr: 1
  }, CTX({ workspaceRoot: '/app' }));
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(engine.calls.length, 1);
  assert.equal(engine.calls[0].path, '/app/app.js');
  assert.equal(engine.calls[0].rootPath, '/app');
  assert.deepEqual(Array.from(engine.calls[0].scripts), ['/app/helper.js'], '入口不重复进 scripts，重复 helper 去重');
  assert.equal(engine.calls[0].canvasMode, 'convert');
  assert.deepEqual(Array.from(r.data.scripts), ['/app/helper.js', '/app/app.js'], '引擎返回的实际执行顺序（入口最后）');
  assert.equal(r.data.scriptCount, 2);
  assert.equal(r.data.kind, 'js');
  assert.equal(r.data.canvasMode, 'convert');
  assert.deepEqual(Array.from(r.data.warnings), ['scrollRestored: saved 2 scroll containers']);
  assert.equal(r.data.scriptErrors[0].message, 'helper warning');
  const text = r.content[0].text;
  assert.ok(text.includes('/app/app.js'));
  assert.ok(text.includes('JS 多文件执行顺序：/app/helper.js → /app/app.js'));
  assert.ok(text.includes('canvasMode=convert'));
  assert.ok(text.includes('引擎警告：scrollRestored'));
});

test('screenshot_html: scripts/canvasMode 校验与根守卫；html+scripts 不允许；直接 native 也防御', async () => {
  const ctx = CTX({ workspaceRoot: '/app' });
  const cases = [
    [{ path: 'app/app.js', scripts: 'helper.js' }, 'EINVAL'],
    [{ path: 'app/app.js', scripts: [123] }, 'EINVAL'],
    [{ path: 'app/app.js', scripts: ['app/helper.mjs'] }, 'EINVAL'],
    [{ path: 'app/index.html', scripts: ['app/helper.js'] }, 'EINVAL'],
    [{ path: 'app/app.js', scripts: ['/other/helper.js'] }, 'EROOT'],
    [{ path: 'app/app.js', scripts: ['../outside.js'] }, 'EROOT'],
    [{ path: '/other/app.js' }, 'EROOT'],
    [{ path: 'app/app.js', canvasMode: 'fancy' }, 'EINVAL'],
    [{ path: 'app/app.js', canvasMode: 1 }, 'EINVAL'],
    [{ html: '<div>x</div>', scripts: ['app/helper.js'] }, 'EINVAL']
  ];
  for (const [args, code] of cases) {
    const { registry, engine } = setup();
    const r = await registry.call('screenshot_html', args, ctx);
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.equal(r.error.code, code, JSON.stringify(args) + ' → ' + r.error.code + ' ' + r.error.message);
    assert.equal(engine.calls.length, 0, '校验失败不得启动截图');
  }
  // 默认 canvasMode=off 并透传给引擎
  {
    const { registry, engine } = setup();
    const r = await registry.call('screenshot_html', { path: 'app.js' }, ctx);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(engine.calls[0].canvasMode, 'off');
    assert.equal(engine.calls[0].scripts, undefined);
    assert.equal(r.data.kind, 'js');
  }
  // 直接调用 native：路径/scripts/canvasMode 防御
  {
    const { AG, host, workspace } = setup();
    const defs = AG.createScreenshotTools({ host, supportsImages: () => true });
    const run = defs[0].run;
    const base = { path: '/app/app.js', ws: 'default', rootPath: '/app' };
    await assert.rejects(run({ ...base, scripts: ['../escape.js'] }, {}), (e) => e && e.code === 'EROOT');
    await assert.rejects(run({ ...base, scripts: ['x.mjs'] }, {}), (e) => e && e.code === 'EINVAL');
    await assert.rejects(run({ ...base, canvasMode: 'fancy' }, {}), (e) => e && e.code === 'EINVAL');
    await assert.rejects(run({ path: '/app/app.mjs', ws: 'default', rootPath: '/app' }, {}), (e) => e && e.code === 'EINVAL');
    assert.equal(workspace.calls.write.length, 0);
  }
});

test('screenshot_html: 新 schema/描述声明 JS-only、scripts、canvasMode、ESM/Node 边界', async () => {
  const { registry } = setup();
  const entry = registry.resolve('screenshot_html');
  for (const s of ['.js', '#app', 'scripts', 'classic', 'canvasMode', 'off', 'convert', 'rootPath', 'ESM', 'CommonJS', 'Node', 'mjs']) {
    assert.ok(entry.description.includes(s), 'description 缺: ' + s);
  }
  const model = registry.listModelTools().find((t) => t.function.name === 'screenshot_html');
  const props = model.function.parameters.properties;
  assert.equal(props.scripts.type, 'array');
  assert.equal(props.scripts.maxItems, 32);
  assert.deepEqual(Array.from(props.canvasMode.enum), ['off', 'convert']);
  assert.equal(props.canvasMode.default, 'off');
  assert.ok(props.path.description.includes('.js'));
});
