(function (DT) {
  'use strict';

  if (!DT || typeof DT !== 'object') throw new Error('devtool policy.js requires DT');

  /*
   * 审批策略（审批门策略）：纯函数、无 DOM、Node 可测。
   *  - confirm（默认）：read 工具放行；write/danger/advanced 需人工弹窗确认；
   *  - auto：所有工具调用自动放行，只记审计，不弹审批窗；
   *  - readonly：read 工具放行；write/danger/advanced 直接拒绝（不弹窗）。
   * 语义分工：策略只决定“工具门禁”如何处理；顶层 JS 执行仍由编辑器两步确认独立控制。
   * 未知策略/缺省按默认 confirm 处理（fail-safe；旧 settings 未保存策略时不会自动放行）。
   */

  var DEFAULT = 'confirm';
  var TIMEOUT_MS = 120000;
  var POLICIES = Object.freeze(['auto', 'confirm', 'readonly']);

  function normalize(v) {
    if (typeof v !== 'string') return DEFAULT;
    var s = v.trim().toLowerCase();
    if (s === 'auto' || s === 'confirm' || s === 'readonly') return s;
    return DEFAULT;
  }

  function get(settings) {
    if (typeof settings === 'string') return normalize(settings);
    if (!settings || typeof settings !== 'object') return DEFAULT;
    return normalize(settings.approvalPolicy);
  }

  /*
   * resolve({risk, policy, actor, toolId}) -> {action:'allow'|'ask'|'deny', policy, reason}
   *  - risk 缺省/非字符串按 write 处理（fail-safe，不把未知风险当成只读）；
   *  - 只有 risk==='read' 视为只读；
   *  - 返回的 policy 为归一化后的策略名。
   */
  function resolve(input) {
    var x = (input && typeof input === 'object') ? input : {};
    var policy = normalize(x.policy);
    var risk = (typeof x.risk === 'string' && x.risk) ? x.risk : 'write';
    var isRead = risk === 'read';

    if (policy === 'auto') {
      return { action: 'allow', policy: policy, reason: '策略 auto：自动放行（仅记审计）' };
    }
    if (isRead) {
      return { action: 'allow', policy: policy, reason: '只读操作放行（策略 ' + policy + '）' };
    }
    if (policy === 'readonly') {
      return { action: 'deny', policy: policy, reason: '策略 readonly：只读模式，拒绝 ' + risk + ' 操作' };
    }
    return { action: 'ask', policy: policy, reason: '策略 confirm：' + risk + ' 操作需人工确认' };
  }

  /*
   * 强制人工确认硬门槛（用于恢复/删除快照）。
   * - 普通工具：完全复用 resolve，不改变默认策略；
   * - alwaysConfirm=true：即使 auto 也必须 ask；readonly 直接 deny；
   *   子代理/深度>0 不能请求人工确认，直接 deny（不能由子代理批准）；
   * - 未传 alwaysConfirm 时行为与 resolve 完全相同。
   */
  function gate(input) {
    var x = (input && typeof input === 'object') ? input : {};
    if (x.alwaysConfirm !== true) return resolve(x);
    var policy = normalize(x.policy);
    if (policy === 'readonly') {
      return { action: 'deny', policy: policy, reason: '策略 readonly：只读模式，拒绝必须人工确认的恢复/删除操作' };
    }
    if (x.origin === 'subagent' || (typeof x.depth === 'number' && x.depth > 0)) {
      return { action: 'deny', policy: policy, reason: '子代理不能请求人工确认（强制人工确认操作），已自动拒绝' };
    }
    return { action: 'ask', policy: policy, reason: '该操作必须由用户人工确认（即使策略为 ' + policy + '）' };
  }

  function label(p) {
    var n = normalize(p);
    if (n === 'confirm') return '写与危险需确认';
    if (n === 'readonly') return '只读（拒绝写）';
    return '自动放行';
  }

  function description(p) {
    var n = normalize(p);
    if (n === 'confirm') return '只读工具（tree/read/glob/search 等 risk=read）自动放行；写、删除、高级执行（write/danger/advanced）弹窗确认，超时自动拒绝。';
    if (n === 'readonly') return '只读工具（risk=read）自动放行；写、删除、高级执行直接拒绝，不弹窗、不执行；适合只看/演示。';
    return '所有工具调用自动放行，只记审计、不弹审批窗；适合信任的自动化/agent 场景。';
  }

  DT.Policy = {
    DEFAULT: DEFAULT,
    TIMEOUT_MS: TIMEOUT_MS,
    POLICIES: POLICIES,
    normalize: normalize,
    get: get,
    resolve: resolve,
    gate: gate,
    label: label,
    description: description
  };
})(DT);
