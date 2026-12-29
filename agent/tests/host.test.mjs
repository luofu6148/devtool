import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

function setup() {
  const { AG } = loadAgent(['util.js', 'host.js']);
  let rawActive = 'default';
  const api = {
    callTool: async () => ({ ok: true }),
    getWorkspace: () => ({ activeWorkspaceId: rawActive, workspaces: [] }),
    getServices: () => ({})
  };
  const host = AG.createHost({ api });
  return { host, setRaw: (id) => { rawActive = id; } };
}

test('host.activeWorkspaceId: agent-files 只读快照不回锁，回退到上一个可写工作区', () => {
  const { host, setRaw } = setup();
  assert.equal(host.activeWorkspaceId(), 'default');
  setRaw('agent-files');
  assert.equal(host.activeWorkspaceId(), 'default');
  assert.equal(host.getWorkspace().activeWorkspaceId, 'agent-files');
  setRaw('logs');
  assert.equal(host.activeWorkspaceId(), 'logs');
  setRaw('agent-files');
  assert.equal(host.activeWorkspaceId(), 'logs');
  setRaw('default');
  assert.equal(host.activeWorkspaceId(), 'default');
});

test('host.callTool 透传 topEvalAllowed（开发者模式执行门），并保持其他白名单字段', async () => {
  const { AG } = loadAgent(['util.js', 'host.js']);
  let got = null;
  const api = {
    callTool: async (id, args, ctx) => { got = { id, args, ctx }; return { ok: true }; },
    getWorkspace: () => ({ activeWorkspaceId: 'default', workspaces: [] }),
    getServices: () => ({})
  };
  const host = AG.createHost({ api });
  await host.callTool('runtime.topEval', { code: '1+1' }, {
    sessionId: 's1', agentId: 'root', depth: 0, origin: 'agent',
    topEvalAllowed: true, unknownField: 'drop-me'
  });
  assert.equal(got.ctx.topEvalAllowed, true);
  assert.equal(got.ctx.sessionId, 's1');
  assert.equal(got.ctx.agentId, 'root');
  assert.equal('unknownField' in got.ctx, false);
});
