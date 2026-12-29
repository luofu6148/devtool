import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx = { DT: {}, console, TextEncoder, TextDecoder, Buffer, setTimeout, clearTimeout };
vm.createContext(ctx);
for (const rel of ['src/app/core/util.js', 'src/app/core/tools.js']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx, { filename: rel });
}

test('native tool runCtx forwards workspace binding/grants', async () => {
  const tools = ctx.DT.Tools ? new ctx.DT.Tools() : null;
  assert.ok(tools, 'DT.Tools missing');
  let seen = null;
  tools.register({
    id: 'native.ctx', title: 'ctx', risk: 'read',
    run: async (args, runCtx) => { seen = runCtx; return { ok: true }; }
  });
  await tools.call('native.ctx', {}, {
    actor: 'agent', origin: 'agent', sessionId: 's1',
    spaceId: 'default', workspaceRoot: '/测试工作区',
    workspaceGrants: [{ spaceId: 'default', rootPath: '/测试目录', mode: 'rw' }]
  });
  assert.equal(seen.spaceId, 'default');
  assert.equal(seen.workspaceRoot, '/测试工作区');
  assert.deepEqual(Array.from(seen.workspaceGrants), [
    { spaceId: 'default', rootPath: '/测试目录', mode: 'rw' }
  ]);
});
