(function (DT) {
  'use strict';

  if (!DT || typeof DT !== 'object') throw new Error('devtool approval.js requires DT');

  var E = DT.ERR || {
    ENOENT: 'ENOENT', EEXIST: 'EEXIST', ENOTDIR: 'ENOTDIR', EISDIR: 'EISDIR',
    ENOTEMPTY: 'ENOTEMPTY', EINVAL: 'EINVAL', EROOT: 'EROOT',
    STALE_VERSION: 'STALE_VERSION', EAPPROVAL: 'EAPPROVAL', EIO: 'EIO', ELIMIT: 'ELIMIT'
  };
  var makeError = DT.makeError || function (code, msg, extra) {
    var e = new Error(msg || code); e.name = 'DevError'; e.code = code; e.isDevError = true;
    if (extra) Object.keys(extra).forEach(function (k) { e[k] = extra[k]; });
    return e;
  };

  /*
   * 把 handler 的返回值归一化为 {approved, reason, approval?, policy?}。
   *  - boolean / 仅 {approved,reason} 的旧 handler 保持原样（不额外加 approval/policy）；
   *  - 对象里若带 approval（如 'approved'/'rejected'/'policy:auto'/'policy:readonly'）
   *    与 policy（'auto'/'confirm'/'readonly'）则原样透传，供 tools.js 审计与调用方区分。
   */
  function normalizeResult(res) {
    if (res === true) return { approved: true, reason: '' };
    if (res === false) return { approved: false, reason: '用户拒绝' };
    if (res && typeof res === 'object') {
      var approved = res.approved === true;
      var reason = '';
      if (typeof res.reason === 'string') reason = res.reason;
      else if (res.reason != null) reason = String(res.reason);
      if (!approved && !reason) reason = '用户拒绝';
      var out = { approved: approved, reason: reason };
      if (typeof res.approval === 'string' && res.approval) out.approval = res.approval;
      if (typeof res.policy === 'string' && res.policy) out.policy = res.policy;
      return out;
    }
    if (res == null) return { approved: false, reason: '未获批准' };
    return { approved: false, reason: '审批处理器返回了无效结果' };
  }

  /* ================================================================== *
   * Approval：单一审批入口。
   * - 不操作 DOM；由 app 通过 setHandler 接到 UI 确认弹窗。
   * - 没有 handler 时一律拒绝（fail-closed）。
   * - 内部串行队列：同一时刻只跑一个 handler（UI 弹窗一次一个）。
   * - request(req) 永不 throw（除非 req 本身非法），统一返回 {approved, reason[, approval, policy]}。
   *   缺省/fail-closed 的结果不带 approval（由 tools.js 归一为 'rejected'）；带 approval/policy 的
   *   结果（策略放行/只读拒绝等）原样透传。
   * ================================================================== */

  function Approval(opts) {
    if (!(this instanceof Approval)) return new Approval(opts);
    this._handler = null;
    this._chain = Promise.resolve();
    this._pending = 0;
    if (opts && typeof opts.handler === 'function') this._handler = opts.handler;
  }

  Approval.prototype.setHandler = function setHandler(fn) {
    if (fn != null && typeof fn !== 'function') {
      throw makeError(E.EINVAL, 'setHandler 需要函数或 null');
    }
    this._handler = fn || null;
    return this;
  };

  Approval.prototype.hasHandler = function hasHandler() {
    return typeof this._handler === 'function';
  };

  Approval.prototype.pending = function pending() {
    return this._pending;
  };

  Approval.prototype._invoke = async function _invoke(req) {
    var handler = this._handler;
    if (typeof handler !== 'function') {
      return { approved: false, reason: '未设置审批处理器，已拒绝' };
    }
    var res;
    try {
      res = await handler(req);
    } catch (err) {
      var msg = (err && err.message) ? err.message : String(err);
      return { approved: false, reason: '审批处理出错: ' + msg };
    }
    return normalizeResult(res);
  };

  Approval.prototype.request = function request(req) {
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      return Promise.reject(makeError(E.EINVAL, '审批请求必须是对象'));
    }
    var copy = Object.assign({}, req);
    var self = this;
    self._pending++;
    var run = function () {
      return self._invoke(copy).then(function (out) {
        self._pending = Math.max(0, self._pending - 1);
        return out;
      }, function (err) {
        self._pending = Math.max(0, self._pending - 1);
        return { approved: false, reason: '审批处理出错: ' + ((err && err.message) ? err.message : String(err)) };
      });
    };
    // 前一个任务已由 run 捕获，不会让链断裂
    var result = self._chain.then(run, run);
    self._chain = result.then(function () { }, function () { });
    return result;
  };

  DT.Approval = Approval;
  DT.approval = { Approval: Approval };
})(DT);
