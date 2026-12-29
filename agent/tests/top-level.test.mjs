import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

function load() {
  const { AG } = loadAgent(['util.js', 'tools/top-level.js']);
  return AG;
}

function fakeWindowTop() {
  const top = {
    marker: 41,
    eval: function (code) {
      // 仅用于测试：模拟 window.top.eval，并把 this 保持为 top 对象。
      return Function('return (' + code + ')').call(this);
    }
  };
  return { top };
}

test('runtime.topEval: 参数校验与开发者模式门槛', async () => {
  const AG = load();
  assert.equal(AG.topLevelSchema().required[0], 'code');
  assert.throws(() => AG.topLevelNormalizeArgs({}), (e) => e.code === 'EINVAL');
  assert.throws(() => AG.topLevelNormalizeArgs({ code: '  ' }), (e) => e.code === 'EINVAL');
  assert.throws(() => AG.topLevelNormalizeArgs({ code: '1', x: 2 }), (e) => e.code === 'EINVAL');

  const win = fakeWindowTop();
  await assert.rejects(
    AG.runTopLevel({ code: '1+1' }, { window: win, getEnabled: () => false }),
    (e) => e.code === 'EAPPROVAL'
  );
  const res = await AG.runTopLevel({ code: 'this.marker + 1', label: '宿主测试' }, { window: win, getEnabled: () => true });
  assert.equal(res.ok, true);
  assert.equal(res.target, 'window.top');
  assert.equal(res.valueText, '42');
  assert.equal(res.label, '宿主测试');
  assert.equal(res.topLevel, true);
  assert.equal(res.totalChars, 2);
  assert.match(res.note, /sandbox/);
});

test('runtime.topEval: await thenable、错误、结果截断与顶层目标', async () => {
  const AG = load();
  const top = {
    async eval() { return Promise.resolve({ ok: true, n: 3 }); }
  };
  let res = await AG.runTopLevel({ code: 'Promise.resolve(3)' }, { window: { top }, getEnabled: () => true });
  assert.equal(res.valueText.includes('"n": 3'), true);

  const badTop = { eval: function () { throw new Error('cross origin blocked'); } };
  await assert.rejects(
    AG.runTopLevel({ code: 'this.x' }, { window: { top: badTop }, getEnabled: () => true }),
    (e) => /宿主顶层执行失败/.test(e.message) && /cross origin blocked/.test(e.message)
  );

  const bigTop = { eval: function () { return 'x'.repeat(AG.topLevelResultText('').text.length + 70000); } };
  res = await AG.runTopLevel({ code: 'big' }, { window: { top: bigTop }, getEnabled: () => true });
  assert.equal(res.truncated, true);
  assert.ok(res.valueText.length <= 60200);
  assert.equal(res.totalChars, 70000);
  assert.match(res.valueText, /结果已截断/);
});

test('runtime.topEval: catalog/native 定义一致，风险为 advanced', () => {
  const AG = load();
  const cat = AG.createTopLevelCatalogDef();
  assert.equal(cat.id, AG.TOP_LEVEL_TOOL_ID);
  assert.equal(cat.risk, 'advanced');
  assert.equal(cat.inputSchema.required[0], 'code');
  const nativeDef = AG.createTopLevelNativeDef({ getEnabled: () => false, window: null });
  assert.equal(nativeDef.id, cat.id);
  assert.equal(nativeDef.risk, 'advanced');
  assert.equal(nativeDef.group, '开发者');
  assert.equal(typeof nativeDef.run, 'function');
  assert.match(nativeDef.description, /开发者模式/);
});
