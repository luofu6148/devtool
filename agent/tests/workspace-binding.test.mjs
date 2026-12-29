import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const FILES = [
  'util.js',
  'session-store.js',
  'tools/registry.js',
  'tools/catalog.js',
  'instructions.js',
  'service.js'
];

function setup(options = {}) {
  const { AG } = loadAgent(FILES);
  const state = {
    spaceId: options.spaceId || 'default',
    rootPath: options.rootPath || '/',
    dirs: new Set(options.dirs || ['/', '/proj', '/proj/sub']),
    workspaces: options.workspaces || [
      { id: 'default', name: '默认空间' },
      { id: 'project', name: '项目空间' },
      { id: 'agent-files', name: '聊天附件' },
      { id: 'logs', name: '运行日志' }
    ],
    reads: [],
    calls: []
  };
  function isDir(path) { return state.dirs.has(path); }
  const workspaceService = {
    async listWorkspaces() { return state.workspaces.slice(); },
    async stat(ws, path) {
      if (!isDir(path)) {
        const err = new Error('missing ' + path);
        err.code = 'ENOENT';
        throw err;
      }
      return { type: 'dir', path };
    },
    async read(ws, path) {
      state.reads.push({ ws, path });
      if (path.endsWith('/AGENTS.md')) return { content: 'PROJECT_RULE', encoding: 'utf8', path };
      return { content: 'x', encoding: 'utf8', path };
    }
  };
  const host = {
    activeWorkspaceId: () => state.spaceId,
    callTool: async (id, args) => {
      state.calls.push({ id, args });
      return { ok: true, path: args.path || '/', content: 'x' };
    },
    getServices: () => ({ workspace: workspaceService })
  };
  const tools = AG.createToolRegistry({
    host,
    defs: AG.AGENT_TOOL_DEFS.concat(AG.AGENT_EXTRA_TOOL_DEFS),
    resolveWorkspaceId: () => state.spaceId
  });
  return { AG, state, host, tools };
}

async function makeService(env, options = {}) {
  const store = env.AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const service = env.AG.createAgentService({
    store,
    host: env.host,
    tools: env.tools,
    maxActiveRuns: 1,
    ...options
  });
  return { store, service };
}

test('session workspace binding: default, validate, persist, reject special/missing', async () => {
  const env = setup();
  const { store, service } = await makeService(env);
  const s = await service.createSession({ title: 'x' });
  assert.equal(s.meta.agentWorkspace.spaceId, 'default');
  assert.equal(s.meta.agentWorkspace.rootPath, '/');

  const b = await service.setWorkspaceBinding(s.id, { spaceId: 'default', rootPath: 'proj' });
  assert.equal(b.spaceId, 'default');
  assert.equal(b.rootPath, '/proj');
  const saved = await store.getSession(s.id);
  assert.equal(saved.meta.agentWorkspace.spaceId, 'default');
  assert.equal(saved.meta.agentWorkspace.rootPath, '/proj');
  assert.equal(await service.getWorkspaceBinding(s.id).then((x) => x.rootPath), '/proj');

  await assert.rejects(
    () => service.setWorkspaceBinding(s.id, { spaceId: 'agent-files', rootPath: '/' }),
    /特殊空间/
  );
  await assert.rejects(
    () => service.setWorkspaceBinding(s.id, { spaceId: 'default', rootPath: '/missing' }),
    (err) => err.code === 'ENOENT'
  );
});

test('workspace path guard: bound root, relative paths, escape rejection, agent-files read-only', async () => {
  const env = setup();
  const ctx = {
    sessionId: 's1', runId: 'r1', callId: 'c1',
    spaceId: 'default', workspaceRoot: '/proj'
  };

  let r = await env.tools.call('workspace_read', { path: 'a.js' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(env.state.calls.at(-1).args.path, '/proj/a.js');

  r = await env.tools.call('workspace_read', { path: '/proj/a.js' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(env.state.calls.at(-1).args.path, '/proj/a.js');

  r = await env.tools.call('workspace_read', { path: '/other/a.js' }, ctx);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EROOT');
  assert.equal(r.error.reason, 'workspace_root_escape');

  r = await env.tools.call('workspace_read', { path: '../a.js' }, ctx);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EROOT');

  r = await env.tools.call('workspace_list', {}, ctx);
  assert.equal(r.ok, true);
  assert.equal(env.state.calls.at(-1).args.path, '/proj');

  r = await env.tools.call('workspace_read', { ws: 'agent-files', path: '/uploads/x.md' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(env.state.calls.at(-1).args.ws, 'agent-files');
  assert.equal(env.state.calls.at(-1).args.path, '/uploads/x.md');

  r = await env.tools.call('workspace_write', { ws: 'agent-files', path: '/uploads/x.md', content: 'x' }, ctx);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EROOT');
});

test('instructions loader reads AGENTS.md from bound workspace root', async () => {
  const env = setup();
  const loader = env.AG.createInstructionsLoader({
    host: env.host,
    getGlobalInstructions: () => '',
    maxBytes: 4096
  });
  const loaded = await loader.load({ spaceId: 'default', rootPath: '/proj' });
  assert.equal(env.state.reads.at(-1).path, '/proj/AGENTS.md');
  assert.equal(loaded.workspace.present, true);
  assert.equal(loaded.workspace.workspaceRoot, '/proj');
  const plan = env.AG.planInstructions(loaded, null);
  assert.ok(plan.content.includes('Instructions from: /AGENTS.md（工作区 default:/proj）'));
});

test('workspace path guard: _self/logs/agent-files 默认可只读，写入/删除/移动一律 EROOT readonly', async () => {
  const env = setup();
  const ctx = {
    sessionId: 's1', runId: 'r1', callId: 'c1',
    spaceId: 'default', workspaceRoot: '/proj'
  };
  for (const ws of ['_self', 'logs', 'agent-files']) {
    const r = await env.tools.call('workspace_read', { ws, path: '/x.txt' }, ctx);
    assert.equal(r.ok, true, ws + ' 读取应允许: ' + JSON.stringify(r));
    const call = env.state.calls.at(-1);
    assert.equal(call.id, 'workspace.read');
    assert.equal(call.args.ws, ws);
    assert.equal(call.args.path, '/x.txt');

    const w = await env.tools.call('workspace_write', { ws, path: '/x.txt', content: 'x' }, ctx);
    assert.equal(w.ok, false, ws + ' 写入应拒绝');
    assert.equal(w.error.code, 'EROOT');
    assert.match(String(w.error.reason || ''), /readonly/);
    assert.equal(w.error.reason, ws === 'agent-files' ? 'agent_files_readonly' : 'workspace_space_readonly');
    const before = env.state.calls.length;
    const d = await env.tools.call('workspace_delete', { ws, path: '/x.txt' }, ctx);
    assert.equal(d.ok, false, ws + ' 删除应拒绝');
    assert.equal(d.error.code, 'EROOT');
    assert.match(String(d.error.reason || ''), /readonly/);
    assert.equal(env.state.calls.length, before, '拒绝发生在 prepare，不应进入 devtool');
  }
  // 只读空间仍受当前工作区根守卫约束之外的路径归一化；不改变当前会话绑定。
  const listLogs = await env.tools.call('workspace_list', { ws: 'logs' }, ctx);
  assert.equal(listLogs.ok, true);
  assert.equal(env.state.calls.at(-1).args.ws, 'logs');
  assert.equal(env.state.calls.at(-1).args.path, '/');
  const listSelf = await env.tools.call('workspace_list', { ws: '_self' }, ctx);
  assert.equal(listSelf.ok, true);
  assert.equal(env.state.calls.at(-1).args.ws, '_self');
});

test('service ensureInstructions uses the session binding, not the active devtool space', async () => {
  const env = setup();
  const { service } = await makeService(env);
  const s = await service.createSession({ title: 'bound' });
  await service.setWorkspaceBinding(s.id, { spaceId: 'default', rootPath: '/proj' });
  env.state.reads.length = 0;
  const status = await service.ensureInstructions(s.id);
  assert.equal(env.state.reads.at(-1).path, '/proj/AGENTS.md');
  assert.equal(status.injected, true);
});

test('workspace grants: read/rw validation, special read-only, persist and remove', async () => {
  const env = setup();
  const { service } = await makeService(env);
  const s = await service.createSession({ title: 'grants' });

  let g = await service.addWorkspaceGrant(s.id, { spaceId: 'project', rootPath: '/proj', mode: 'read' });
  assert.equal(g.spaceId, 'project');
  assert.equal(g.rootPath, '/proj');
  assert.equal(g.mode, 'read');
  g = await service.addWorkspaceGrant(s.id, { spaceId: 'default', rootPath: '/proj', mode: 'rw' });
  assert.equal(g.mode, 'rw');
  const grants = await service.getWorkspaceGrants(s.id);
  assert.equal(grants.length, 2);

  await assert.rejects(
    () => service.addWorkspaceGrant(s.id, { spaceId: 'logs', rootPath: '/', mode: 'rw' }),
    /特殊空间/
  );
  await assert.rejects(
    () => service.addWorkspaceGrant(s.id, { spaceId: 'agent-files', rootPath: '/', mode: 'rw' }),
    /特殊空间/
  );
  g = await service.addWorkspaceGrant(s.id, { spaceId: 'logs', rootPath: '/', mode: 'read' });
  assert.equal(g.mode, 'read');
  await service.removeWorkspaceGrant(s.id, { spaceId: 'project', rootPath: '/proj' });
  const after = await service.getWorkspaceGrants(s.id);
  assert.equal(after.length, 2);
  assert.ok(!after.some((x) => x.spaceId === 'project'));
});

test('workspace path guard: grants allow read/rw per mode and reject readonly writes', async () => {
  const env = setup();
  const ctx = {
    sessionId: 's1', runId: 'r1', callId: 'c1',
    spaceId: 'default', workspaceRoot: '/proj',
    workspaceGrants: [
      { spaceId: 'project', rootPath: '/proj', mode: 'rw' },
      { spaceId: 'logs', rootPath: '/', mode: 'read' }
    ]
  };
  let r = await env.tools.call('workspace_read', { ws: 'logs', path: '/run.log' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(env.state.calls.at(-1).args.ws, 'logs');
  assert.equal(env.state.calls.at(-1).args.path, '/run.log');

  r = await env.tools.call('workspace_write', { ws: 'logs', path: '/run.log', content: 'x' }, ctx);
  assert.equal(r.ok, false);
  assert.equal(r.error.reason, 'workspace_grant_readonly');

  r = await env.tools.call('workspace_write', { ws: 'project', path: '/proj/a.js', content: 'x' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(env.state.calls.at(-1).args.ws, 'project');
  assert.equal(env.state.calls.at(-1).args.path, '/proj/a.js');

  r = await env.tools.call('workspace_list', { ws: 'logs' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(env.state.calls.at(-1).args.path, '/');
});

test('workspace path guard: extra directory grant in current space is honored', async () => {
  const env = setup();
  const ctx = {
    sessionId: 's1', runId: 'r1', callId: 'c1',
    spaceId: 'default', workspaceRoot: '/proj',
    workspaceGrants: [
      { spaceId: 'default', rootPath: '/shared', mode: 'rw' },
      { spaceId: 'default', rootPath: '/readonly', mode: 'read' }
    ]
  };
  let r = await env.tools.call('workspace_write', { ws: 'default', path: '/shared/a.js', content: 'x' }, ctx);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(env.state.calls.at(-1).args.path, '/shared/a.js');

  r = await env.tools.call('workspace_read', { ws: 'default', path: '/readonly/a.txt' }, ctx);
  assert.equal(r.ok, true, JSON.stringify(r));

  r = await env.tools.call('workspace_write', { ws: 'default', path: '/readonly/a.txt', content: 'x' }, ctx);
  assert.equal(r.ok, false);
  assert.ok(r.error && r.error.code === 'EROOT', JSON.stringify(r));
});

test('read-only grant overrides writable current workspace root', async () => {
  const env = setup({ rootPath: '/', dirs: ['/', '/secret', '/other'] });
  const ctx = {
    sessionId: 's1', runId: 'r1', callId: 'c1',
    spaceId: 'default', workspaceRoot: '/',
    workspaceGrants: [{ spaceId: 'default', rootPath: '/secret', mode: 'read' }]
  };
  let r = await env.tools.call('workspace_write', { ws: 'default', path: '/secret/a.js', content: 'x' }, ctx);
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error.reason, 'workspace_grant_readonly');

  r = await env.tools.call('workspace_read', { ws: 'default', path: '/secret/a.js' }, ctx);
  assert.equal(r.ok, true, JSON.stringify(r));

  r = await env.tools.call('workspace_write', { ws: 'default', path: '/other/a.js', content: 'x' }, ctx);
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('grant mode downgrade rw -> read replaces and blocks writes', async () => {
  const env = setup({ dirs: ['/', '/proj', '/proj/sub', '/shared'] });
  const { store, service } = await makeService(env);
  const s = await service.createSession({ title: 'downgrade' });
  await service.addWorkspaceGrant(s.id, { spaceId: 'default', rootPath: '/shared', mode: 'rw' });
  await service.addWorkspaceGrant(s.id, { spaceId: 'default', rootPath: '/shared', mode: 'read' });
  const grants = await service.getWorkspaceGrants(s.id);
  assert.equal(grants.length, 1);
  assert.equal(grants[0].mode, 'read');

  const ctx = {
    sessionId: s.id, runId: 'r1', callId: 'c1',
    spaceId: 'default', workspaceRoot: '/',
    workspaceGrants: grants
  };
  const r = await env.tools.call('workspace_write', { ws: 'default', path: '/shared/a.js', content: 'x' }, ctx);
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error.reason, 'workspace_grant_readonly');
});
