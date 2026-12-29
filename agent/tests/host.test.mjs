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
