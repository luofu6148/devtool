import test from 'node:test';
// 模块在 vm realm 中运行，跨 realm 数组/对象用非 strict deepEqual。
import assert from 'node:assert';
import { loadAgent } from './_load-agent.mjs';

const { AG } = loadAgent(['util.js', 'session-store.js']);

test('projectEvents: compaction.prune 替换旧 tool 结果正文，保留配对/错误/seq', () => {
  const events = [
    { seq: 1, type: 'user.message', data: { content: 'u' } },
    {
      seq: 2,
      type: 'assistant.message',
      data: { content: '', toolCalls: [{ callId: 'c1', name: 'read', arguments: '{}' }] }
    },
    {
      seq: 3,
      type: 'tool.result',
      data: { callId: 'c1', name: 'read', content: 'ORIGINAL', ok: false, error: { code: 'E', message: 'm' } }
    },
    {
      seq: 4,
      type: 'compaction.prune',
      data: { compactionId: 'cmp', replacements: [{ seq: 3, content: [{ type: 'text', text: 'PRUNED' }] }] }
    }
  ];
  const before = JSON.stringify(events);
  const p = AG.projectEvents(events);
  assert.equal(JSON.stringify(events), before, '不修改入参');
  const tool = p.messages.find((m) => m.seq === 3);
  assert.equal(tool.role, 'tool');
  assert.equal(tool.toolCallId, 'c1');
  assert.equal(tool.name, 'read');
  assert.equal(tool.ok, false);
  assert.deepEqual(tool.error, { code: 'E', message: 'm' });
  assert.deepEqual(tool.content, [{ type: 'text', text: 'PRUNED' }]);
  assert.equal(tool.pruned, true);
});

test('projectEvents: compaction.summary 在原位置插入隐藏 checkpoint，保留近期尾部', () => {
  const events = [
    { seq: 1, type: 'user.message', data: { content: 'old user' } },
    { seq: 2, type: 'assistant.message', data: { content: 'old answer' } },
    {
      seq: 3,
      type: 'compaction.summary',
      data: {
        compactionId: 'cmp1',
        summary: 'S1',
        content: 'PRE <compacted-summary>\\nS1\\n</compacted-summary>',
        shadowedSeqs: [1, 2],
        shadowedRange: { startSeq: 1, endSeq: 2 },
        savedTokens: 10
      }
    },
    { seq: 4, type: 'user.message', data: { content: 'recent tail' } }
  ];
  const p = AG.projectEvents(events);
  assert.equal(p.messages.length, 2);
  assert.equal(p.messages[0].role, 'user');
  assert.equal(p.messages[0].seq, 3);
  assert.equal(p.messages[0].synthetic, true);
  assert.equal(p.messages[0].hidden, true);
  assert.equal(p.messages[0].compaction, true);
  assert.ok(p.messages[0].content.includes('<compacted-summary>'));
  assert.equal(p.messages[1].seq, 4);
  assert.equal(p.messages[1].content, 'recent tail');
});

test('projectEvents: 连续 checkpoint 只保留新 checkpoint；缺失 shadowedSeqs 时用 range 兜底', () => {
  const events = [
    { seq: 1, type: 'user.message', data: { content: 'u1' } },
    { seq: 2, type: 'assistant.message', data: { content: 'a1' } },
    {
      seq: 3,
      type: 'compaction.summary',
      data: { compactionId: 'cmp1', summary: 'S1', content: 'C1', shadowedSeqs: [1, 2] }
    },
    { seq: 4, type: 'user.message', data: { content: 'u2' } },
    { seq: 5, type: 'assistant.message', data: { content: 'a2' } },
    { seq: 6, type: 'user.message', data: { content: 'u3' } },
    {
      seq: 7,
      type: 'compaction.summary',
      data: {
        compactionId: 'cmp2', summary: 'S2', content: 'C2',
        shadowedRange: { startSeq: 3, endSeq: 5 }
      }
    }
  ];
  const p = AG.projectEvents(events);
  assert.deepEqual(p.messages.map((m) => m.seq), [7, 6]);
  assert.equal(p.messages[0].content, 'C2');
  assert.equal(p.messages[0].compaction, true);
  assert.equal(p.messages[1].content, 'u3');
});

test('projectEvents: 压缩事件不污染 todos/goal/runs；不会把已遮蔽的源消息复活', () => {
  const events = [
    { seq: 1, type: 'run.started', at: '2026-01-01T00:00:00.000Z', runId: 'r1', data: { agentId: 'root' } },
    { seq: 2, type: 'user.message', data: { content: 'u' } },
    { seq: 3, type: 'assistant.message', data: { content: 'a' } },
    {
      seq: 4,
      type: 'compaction.summary',
      data: { compactionId: 'cmp', summary: 'S', content: 'C', shadowedSeqs: [2, 3] }
    },
    { seq: 5, type: 'run.finished', runId: 'r1', data: { status: 'done' } },
    { seq: 6, type: 'todo.updated', data: { todos: [{ id: 't', content: 'x', status: 'completed' }] } }
  ];
  const p = AG.projectEvents(events);
  assert.equal(p.messages.length, 1);
  assert.equal(p.messages[0].seq, 4);
  assert.equal(p.runs.length, 1);
  assert.equal(p.runs[0].status, 'done');
  assert.equal(p.todos[0].id, 't');
});

test('projectEvents: 工作区指令保留 instructions/instructionsMeta（克隆），被阴影后不可见', () => {
  const meta = {
    mode: 'baseline',
    hashes: { global: 'h-global', workspace: 'h-workspace' },
    sources: [
      { key: 'global', label: '全局 AGENTS.md（Agent 设置）', present: true, hash: 'h-global' },
      { key: 'workspace', label: '/AGENTS.md', present: true, hash: 'h-workspace', workspaceId: 'ws' }
    ],
    maxBytes: 65536
  };
  const events = [
    {
      seq: 1,
      type: 'user.message',
      data: {
        content: '<system-reminder>\nGLOBAL\n</system-reminder>',
        synthetic: true,
        hidden: true,
        instructions: true,
        instructionsMeta: meta
      }
    },
    { seq: 2, type: 'user.message', data: { content: '普通消息' } }
  ];
  const p = AG.projectEvents(events);
  const first = p.messages[0];
  assert.equal(first.synthetic, true);
  assert.equal(first.hidden, true);
  assert.equal(first.instructions, true);
  assert.deepEqual(JSON.parse(JSON.stringify(first.instructionsMeta)), meta);
  first.instructionsMeta.hashes.global = 'mutated';
  assert.equal(meta.hashes.global, 'h-global', 'instructionsMeta 是独立克隆');
  assert.equal(p.messages[1].instructions, undefined);

  const shadowed = AG.projectEvents(events.concat([{
    seq: 3,
    type: 'compaction.summary',
    data: { compactionId: 'cmp', summary: 'S', content: 'SUMMARY', shadowedSeqs: [1] }
  }]));
  assert.equal(shadowed.messages.some((m) => m.instructions === true), false);
  assert.equal(shadowed.messages[0].content, 'SUMMARY');
});
