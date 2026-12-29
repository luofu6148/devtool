import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

test('prompt: 队长不看到 token/预算口径；复用看 canResume/resumeHint；任务难度按目标/职责而非猜测容量', () => {
  const { AG } = loadAgent(['util.js', 'prompt.js']);
  const prompt = AG.buildSystemPrompt();
  assert.equal(/预算|token/i.test(prompt), false, '系统提示不应出现 token/预算口径');
  assert.match(prompt, /subagent_list/);
  assert.match(prompt, /send_message/);
  assert.match(prompt, /canResume\/resumeHint/);
  assert.match(prompt, /任务难度与范围只由任务目标和子代理的角色\/职责决定/);
  assert.match(prompt, /上下文增长由自动压缩处理/);
  assert.match(prompt, /第一轮任务不要出于容量顾虑而缩小范围/);
});

test('catalog: 模型可见的子代理工具描述不含 token/预算/剩余口径，保留复用与唤醒语义', () => {
  const { AG } = loadAgent(['util.js', 'tools/registry.js', 'tools/catalog.js', 'tools/top-level.js']);
  const ids = ['subagent.spawn', 'subagent.fork', 'send_message', 'subagent.list', 'subagent.wait', 'subagent.stop'];
  const defs = new Map(AG.AGENT_EXTRA_TOOL_DEFS.filter((d) => ids.includes(d.id)).map((d) => [d.id, d]));
  for (const id of ids) {
    const d = defs.get(id);
    assert.ok(d, '缺少工具: ' + id);
    assert.equal(/预算|token|剩余|remaining|budget|effective/i.test(d.description), false,
      id + ' 描述仍含 token/预算口径: ' + d.description);
  }
  assert.match(defs.get('subagent.spawn').description, /轮次默认不限/);
  assert.match(defs.get('subagent.spawn').description, /自动压缩/);
  assert.match(defs.get('send_message').description, /已结束\/已停止的子代理收到显式消息会唤醒并继续/);
  assert.match(defs.get('subagent.list').description, /canResume\/resumeHint/);
});

test('native 子代理工具描述同样不含 token/预算/剩余口径', () => {
  const { AG } = loadAgent(['util.js', 'tools/native/subagents.js']);
  const defs = AG.createSubagentTools({ subagentRef: { manager: null } });
  for (const id of ['subagent.spawn', 'subagent.fork', 'send_message', 'subagent.stop', 'subagent.list', 'subagent.wait']) {
    const d = defs.find((it) => it.id === id);
    assert.ok(d, '缺少 native 工具: ' + id);
    assert.equal(/预算|token|剩余|remaining|budget|effective/i.test(d.description), false,
      id + ' native 描述仍含 token/预算口径: ' + d.description);
  }
});
