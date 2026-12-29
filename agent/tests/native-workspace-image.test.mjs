import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

function dataUrl(mime, bytes) {
  return 'data:' + mime + ';base64,' + Buffer.from(bytes).toString('base64');
}

function setup(readImpl, options = {}) {
  const { AG } = loadAgent(['util.js', 'tools/native/workspace-image.js']);
  const host = {
    activeWorkspaceId: () => 'default',
    getWorkspace: () => ({
      activeWorkspaceId: 'default',
      workspaces: [
        { id: 'default', name: '默认空间' },
        { id: 'agent-files', name: '聊天附件' },
        { id: 'logs', name: '运行日志' },
        { id: '_self', name: '开发工具（内核源码）' }
      ]
    }),
    getServices: () => ({
      workspace: {
        read: async (ws, path) => readImpl ? readImpl(ws, path) : ({
          ws, path, version: 3, mime: 'image/png', size: 123, encoding: 'dataurl', content: PNG_DATA_URL
        })
      }
    })
  };
  const defs = AG.createWorkspaceImageTools({ host, supportsImages: options.supportsImages });
  return { AG, host, defs, byId: Object.fromEntries(defs.map((d) => [d.id, d])) };
}

test('workspace.spaces: 返回当前/只读/受保护标记，不暴露 IDB key', async () => {
  const { byId } = setup();
  const r = await byId['workspace.spaces'].run({}, {});
  assert.equal(r.ok, true);
  assert.equal(r.activeWorkspaceId, 'default');
  const by = Object.fromEntries(r.workspaces.map((w) => [w.id, w]));
  assert.equal(by.default.active, true);
  assert.equal(by['agent-files'].readOnly, true);
  assert.equal(by.logs.readOnly, true);
  assert.equal(by._self.protected, true);
  assert.equal(by._self.readOnly, true);
  assert.equal(r.workspaces.some((w) => 'key' in w), false);
});

test('workspace.spaces: 实时读取工作区列表，包含上传后新建的 agent-files', async () => {
  const { AG } = loadAgent(['util.js', 'tools/native/workspace-image.js']);
  const host = {
    activeWorkspaceId: () => 'agent-files',
    getWorkspace: () => ({
      activeWorkspaceId: 'agent-files',
      workspaces: [{ id: 'default', name: '默认空间' }]
    }),
    getServices: () => ({
      workspace: {
        listWorkspaces: async () => [
          { id: 'default', name: '默认空间' },
          { id: 'logs', name: '运行日志' },
          { id: 'agent-files', name: '聊天附件（只读快照）' },
          { id: '_self', name: '内核源码' }
        ]
      }
    })
  };
  const defs = AG.createWorkspaceImageTools({ host });
  const spaces = defs.find((d) => d.id === 'workspace.spaces');
  const r = await spaces.run({}, {});
  assert.equal(r.activeWorkspaceId, 'agent-files');
  const ids = r.workspaces.map((w) => w.id);
  assert.ok(ids.includes('agent-files'));
  assert.ok(ids.includes('default'));
  const agentFiles = r.workspaces.find((w) => w.id === 'agent-files');
  assert.equal(agentFiles.active, true);
  assert.equal(agentFiles.readOnly, true);
});

test('detectImageFormat: PNG/JPEG/GIF/WebP 魔数与扩展名', () => {
  const { AG } = setup();
  const png = AG.detectImageFormat({ dataUrl: PNG_DATA_URL, path: '/a.png', mime: 'image/png' });
  assert.equal(png.format, 'png');
  assert.equal(png.extensionMatch, true);
  assert.equal(AG.detectImageFormat({ dataUrl: 'data:text/plain;base64,aGVsbG8=', path: '/a.txt' }), null);
  // base64 开头：GIF89a + 伪造的扩展名
  const gif = 'data:image/gif;base64,' + Buffer.from('GIF89a' + '\x00\x01\x00\x01').toString('base64');
  const g = AG.detectImageFormat({ dataUrl: gif, path: '/a.jpg', mime: 'image/gif' });
  assert.equal(g.format, 'gif');
  assert.equal(g.extensionMatch, false);
});

test('read_image: 未声明图片能力时拒绝，reason=MODEL_DOES_NOT_SUPPORT_IMAGES', async () => {
  const { byId } = setup();
  await assert.rejects(byId.read_image.run({ ws: 'default', path: '/img/a.png' }, {}), (e) =>
    e.code === 'EUNSUPPORTED' && e.reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES' &&
    /base64/.test(e.message) && /未注入/.test(e.message));

  const { byId: byIdFalse } = setup(null, { supportsImages: false });
  await assert.rejects(byIdFalse.read_image.run({ path: '/img/a.png' }, {}), (e) =>
    e.code === 'EUNSUPPORTED' && e.reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES');
});

test('read_image: 支持图片时返回 text envelope + 原生 image 块（引用不含 base64）', async () => {
  const { AG, byId } = setup(null, { supportsImages: true });
  const r = await byId.read_image.run({ ws: 'default', path: '/img/a.png' }, {});
  assert.equal(r.ok, true);
  const meta = r.data;
  assert.equal(meta.ws, 'default');
  assert.equal(meta.path, '/img/a.png');
  assert.equal(meta.format, 'png');
  assert.equal(meta.mime, 'image/png');
  assert.equal(meta.version, 3);
  assert.equal(meta.size, 123);
  assert.equal(meta.rawSize, Buffer.from(PNG_DATA_URL.split(',')[1], 'base64').length);
  assert.equal(meta.storedSize, 123);
  assert.equal(meta.width, 1);
  assert.equal(meta.height, 1);
  assert.equal(meta.modelSupportsImages, true);
  assert.equal(meta.imageContentInjected, true);
  assert.match(meta.note, /base64/);
  assert.equal(typeof AG.dataUrlByteLength, 'function');

  assert.equal(Array.isArray(r.content), true);
  assert.equal(r.content.length, 2);
  assert.equal(r.content[0].type, 'text');
  const envelope = r.content[0].text;
  assert.match(envelope, /<path>default:\/img\/a\.png<\/path>/);
  assert.match(envelope, /<type>image<\/type>/);
  assert.match(envelope, /<content>[\s\S]*image\/png image, 1x1 px, \d+ bytes \(raw\), stored 123 bytes as data URL[\s\S]*<\/content>/);

  const imageBlock = r.content[1];
  assert.equal(imageBlock.type, 'image');
  assert.equal(imageBlock.image.ws, 'default');
  assert.equal(imageBlock.image.path, '/img/a.png');
  assert.equal(imageBlock.image.version, 3);
  assert.equal(imageBlock.image.mime, 'image/png');
  assert.equal(imageBlock.image.format, 'png');
  assert.equal(imageBlock.image.rawSize, meta.rawSize);
  assert.equal(imageBlock.image.storedSize, 123);
  assert.equal(imageBlock.image.width, 1);
  assert.equal(imageBlock.image.height, 1);
  assert.equal(imageBlock.image.size, meta.rawSize);
  assert.equal(Object.prototype.hasOwnProperty.call(imageBlock.image, 'dataUrl'), false);
  const serialized = JSON.stringify(r.content);
  assert.equal(serialized.includes(PNG_DATA_URL.split(',')[1]), false);
  assert.equal(serialized.includes('base64'), false);
});

test('read_image: 坏图/非图/非文本输入保持既有错误码与 reason', async () => {
  const { byId: byId2 } = setup(async () => ({ path: '/x.txt', version: 1, encoding: 'utf8', mime: 'text/plain', content: 'hello' }), { supportsImages: true });
  await assert.rejects(byId2.read_image.run({ path: '/x.txt' }, {}), (e) => e.code === 'EINVAL');
  const { byId: byId3 } = setup(async () => ({ path: '/x.svg', version: 1, encoding: 'dataurl', mime: 'image/svg+xml', content: 'data:image/svg+xml;base64,PHN2Zz4=' }), { supportsImages: true });
  await assert.rejects(byId3.read_image.run({ path: '/x.svg' }, {}), (e) => e.code === 'EINVAL' && e.reason === 'unsupported_image');
  const { byId: byId4 } = setup(async () => ({ path: '/bad.png', version: 1, encoding: 'dataurl', mime: 'image/png', content: 'data:image/png;base64,AAAA' }), { supportsImages: true });
  await assert.rejects(byId4.read_image.run({ path: '/bad.png' }, {}), (e) => e.code === 'EINVAL' && e.reason === 'unsupported_image');
  const { byId: byId5 } = setup(async () => ({ path: '/x.png', version: 1, encoding: 'dataurl', mime: 'image/png', content: 'not-a-data-url' }), { supportsImages: true });
  await assert.rejects(byId5.read_image.run({ path: '/x.png' }, {}), (e) => e.code === 'EINVAL' && e.reason === 'not_image');
});

test('imageDimensions: PNG/GIF/JPEG/WebP 头部解析；坏图/截断安全返回 null', () => {
  const { AG } = setup();
  const dims = (value) => (value ? { width: value.width, height: value.height } : value);
  const png = Buffer.from(PNG_DATA_URL.split(',')[1], 'base64');
  assert.deepEqual(dims(AG.imageDimensions('png', PNG_DATA_URL)), { width: 1, height: 1 });

  const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x03, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00]);
  assert.deepEqual(dims(AG.imageDimensions('gif', dataUrl('image/gif', gif))), { width: 3, height: 2 });

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x04, 0x00, 0x05, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
  assert.deepEqual(dims(AG.imageDimensions('jpeg', dataUrl('image/jpeg', jpeg))), { width: 5, height: 4 });

  const webp = Buffer.alloc(30);
  Buffer.from('RIFF').copy(webp, 0);
  Buffer.from('WEBP').copy(webp, 8);
  Buffer.from('VP8 ').copy(webp, 12);
  webp[23] = 0x9d; webp[24] = 0x01; webp[25] = 0x2a;
  webp[26] = 0x06; webp[27] = 0x00; // width 6
  webp[28] = 0x07; webp[29] = 0x00; // height 7
  assert.deepEqual(dims(AG.imageDimensions('webp', dataUrl('image/webp', webp))), { width: 6, height: 7 });

  assert.equal(AG.imageDimensions('png', png.slice(0, 10).toString('base64')), null);
  assert.equal(AG.imageDimensions('jpeg', dataUrl('image/jpeg', [0xff, 0xd8, 0xff, 0xc0])), null);
  assert.equal(AG.imageDimensions('png', 'data:image/png;base64,!!!!'), null);
  assert.doesNotThrow(() => AG.imageDimensions('webp', dataUrl('image/webp', webp.slice(0, 15))));
});

test('read_image: project 保留 text+image 内容块；旧形状走默认投影', async () => {
  const { AG } = loadAgent(['util.js', 'tools/registry.js', 'tools/catalog.js']);
  const imageBlock = { type: 'image', image: { ws: 'default', path: '/img/a.png', version: 3, mime: 'image/png', rawSize: 68, storedSize: 123, width: 1, height: 1, size: 68 } };
  let raw = { ok: true, data: { format: 'png', imageContentInjected: true }, content: [{ type: 'text', text: '<path>default:/img/a.png</path>' }, imageBlock] };
  const host = {
    activeWorkspaceId: () => 'default',
    callTool: async () => raw
  };
  const tools = AG.createToolRegistry({ host, defs: AG.AGENT_TOOL_DEFS, resolveWorkspaceId: () => 'default' });
  const res = await tools.call('read_image', { path: '/img/a.png' }, {});
  assert.equal(res.ok, true);
  assert.equal(res.data.format, 'png');
  assert.equal(res.content.length, 2);
  assert.equal(res.content[1].type, 'image');
  assert.deepEqual(res.content[1].image.path, '/img/a.png');

  raw = { ok: true, format: 'png', path: '/img/a.png' };
  const legacy = await tools.call('read_image', { path: '/img/a.png' }, {});
  assert.equal(legacy.ok, true);
  assert.match(legacy.content[0].text, /"format":"png"/);
});
