(function (DT) {
  'use strict';

  if (!DT || typeof DT !== 'object') throw new Error('devtool tools.js requires DT');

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
  var isDevError = DT.isDevError || function (err) {
    return !!(err && typeof err.code === 'string' && (err.name === 'DevError' || err.isDevError === true));
  };
  var uid = DT.uid || function (p) { return (p || 'id') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); };
  var nowIso = DT.nowIso || function () { return new Date().toISOString(); };

  var RISKS = Object.freeze({ read: 1, write: 1, danger: 1, advanced: 1 });
  var TOOL_ID_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;

  function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  function cloneMeta(v) {
    if (v == null) return null;
    try {
      if (DT.cloneJson) return DT.cloneJson(v);
      return JSON.parse(JSON.stringify(v));
    } catch (_e) {
      return v;
    }
  }

  function compact(obj) {
    var out = {};
    if (!obj) return out;
    Object.keys(obj).forEach(function (k) { if (obj[k] !== undefined) out[k] = obj[k]; });
    return out;
  }

  function warn(msg, err) {
    try { if (typeof console !== 'undefined' && console.warn) console.warn('[devtool] ' + msg, err || ''); } catch (_e) { /* ignore */ }
  }

  /* 写入/编辑类参数不进入审计与摘要：只留占位，避免把内容片段/密钥写进审计。 */
  var SENSITIVE_ARG_KEYS = Object.freeze({
    content: 1, contents: 1, oldText: 1, newText: 1, edits: 1, data: 1,
    code: 1, text: 1, source: 1, html: 1
  });

  function maskSensitiveArg(key, value) {
    if (!Object.prototype.hasOwnProperty.call(SENSITIVE_ARG_KEYS, key)) return value;
    if (value == null) return value;
    if (typeof value === 'string') return '[\u5df2\u7701\u7565 ' + value.length + ' \u5b57\u7b26]';
    if (Array.isArray(value)) return '[\u5df2\u7701\u7565 ' + value.length + ' \u9879]';
    if (typeof value === 'object') return '[\u5df2\u7701\u7565\u5185\u5bb9]';
    return '[\u5df2\u7701\u7565]';
  }

  /* 审计/审批用的参数摘要：敏感内容字段脱敏，其余长字符串截断，避免把写入内容写进审计。 */
  function summarizeArgs(args) {
    if (args == null) return '';
    try {
      if (isPlainObject(args)) {
        var masked = {};
        Object.keys(args).forEach(function (k) { masked[k] = maskSensitiveArg(k, args[k]); });
        args = masked;
      }
      var s = JSON.stringify(args, function (_k, v) {
        if (typeof v === 'string' && v.length > 160) return v.slice(0, 160) + '\u2026(' + v.length + '\u5b57)';
        return v;
      });
      if (s == null) return '';
      if (s.length > 500) s = s.slice(0, 500) + '\u2026';
      return s;
    } catch (_e) {
      return '[\u65e0\u6cd5\u5e8f\u5217\u5316\u53c2\u6570]';
    }
  }

  /* 审计里的目标信息：只取 ws/path/from/to/dir 等定位字段，不含内容。 */
  var TARGET_KEYS = ['ws', 'path', 'outputPath', 'from', 'to', 'dir'];
  function extractTarget(args) {
    var out = {};
    if (!isPlainObject(args)) return out;
    for (var i = 0; i < TARGET_KEYS.length; i++) {
      var k = TARGET_KEYS[i];
      if (typeof args[k] !== 'string' || args[k].length === 0) continue;
      out[k] = args[k].length > 300 ? args[k].slice(0, 300) + '\u2026' : args[k];
    }
    return out;
  }

  /* 被拒绝的错误码：这些即使审批/策略放行，执行时也按 decision:"denied" 落审计。 */
  var DENY_ERROR_CODES = Object.freeze({
    EROOT: 1, EAPPROVAL: 1, EABORT: 1, EPERM: 1, EACCES: 1, EREADONLY: 1, EFORBIDDEN: 1
  });
  function isDenialError(err) {
    if (!err) return false;
    if (err.denied === true) return true;
    return !!(err.code && DENY_ERROR_CODES[err.code]);
  }

  /*
   * 构造“未进入 Tools.call 的拒绝”审计记录（agent prepare/权限点用）。
   * 只接受结构化定位字段或 args 里的 ws/path/from/to/dir；summary 仅由定位字段拼出，
   * 不接受调用方传入的参数内容/摘要，避免写入片段进审计。
   */
  function buildDeniedAudit(req, nowFn) {
    var r = (req && typeof req === 'object') ? req : {};
    var target = {};
    if (r.target && typeof r.target === 'object' && !Array.isArray(r.target)) {
      TARGET_KEYS.forEach(function (k) {
        if (typeof r.target[k] === 'string' && r.target[k]) target[k] = r.target[k].slice(0, 300);
      });
    } else if (r.args != null) {
      target = extractTarget(r.args);
    }
    var bits = [];
    TARGET_KEYS.forEach(function (k) {
      if (typeof target[k] === 'string' && target[k]) bits.push(k + '=' + target[k]);
    });
    var summary = bits.join(' ');
    var rec = {
      tool: typeof r.tool === 'string' && r.tool ? r.tool : 'unknown',
      risk: typeof r.risk === 'string' && r.risk ? r.risk : 'write',
      actor: typeof r.actor === 'string' && r.actor ? r.actor : 'agent',
      origin: typeof r.origin === 'string' && r.origin ? r.origin : 'agent',
      decision: 'denied',
      ok: false,
      outcome: 'denied',
      approval: typeof r.approval === 'string' && r.approval ? r.approval : 'precheck',
      policy: typeof r.policy === 'string' ? r.policy : undefined,
      requestId: typeof r.requestId === 'string' ? r.requestId : undefined,
      sessionId: typeof r.sessionId === 'string' ? r.sessionId : undefined,
      agentId: typeof r.agentId === 'string' ? r.agentId : undefined,
      depth: (typeof r.depth === 'number' && isFinite(r.depth)) ? Math.max(0, Math.trunc(r.depth)) : 0,
      error: typeof r.error === 'string' && r.error ? r.error : 'EINVAL',
      errorMessage: typeof r.errorMessage === 'string' ? r.errorMessage.slice(0, 240) : undefined,
      reason: typeof r.reason === 'string' ? r.reason : undefined,
      argsSummary: summary,
      summary: summary,
      at: typeof nowFn === 'function' ? nowFn() : nowIso()
    };
    TARGET_KEYS.forEach(function (k) { if (target[k] !== undefined) rec[k] = target[k]; });
    Object.keys(rec).forEach(function (k) { if (rec[k] === undefined) delete rec[k]; });
    return rec;
  }

  /* ---------------------------- 参数最小校验 ---------------------------- */

  function typeOk(expected, value) {
    var types = Array.isArray(expected) ? expected : [expected];
    for (var i = 0; i < types.length; i++) {
      var t = types[i];
      if (t == null || t === 'any') return true;
      if (t === 'string' && typeof value === 'string') return true;
      if (t === 'number' && typeof value === 'number' && isFinite(value)) return true;
      if (t === 'integer' && typeof value === 'number' && isFinite(value) && Math.floor(value) === value) return true;
      if (t === 'boolean' && typeof value === 'boolean') return true;
      if (t === 'object' && isPlainObject(value)) return true;
      if (t === 'array' && Array.isArray(value)) return true;
      if (t === 'null' && value === null) return true;
    }
    return false;
  }

  /*
   * 支持的 input 形态（最小校验，不追求完整 JSON Schema）：
   *  1) 字段表：{ ws: {type:'string', required:true}, path: {type:'string'} }
   *     （也接受 {ws:'string'} 简写）
   *  2) JSON Schema 子集：{type:'object', properties:{...}, required:['ws']}
   *  3) 必填字段名数组：['ws','path']
   * 未声明类型/必填的字段不校验；多余字段允许。
   */
  function validateArgs(input, args) {
    if (!input) return;
    var required = [];
    var props = null;
    if (Array.isArray(input)) {
      required = input;
    } else if (typeof input === 'object') {
      if (input.type === 'object' || input.properties || Array.isArray(input.required)) {
        props = input.properties || {};
        if (Array.isArray(input.required)) required = input.required;
      } else {
        props = input;
      }
    } else {
      return;
    }
    for (var r = 0; r < required.length; r++) {
      var key = required[r];
      if (args[key] === undefined || args[key] === null) {
        throw makeError(E.EINVAL, '缺少必填参数: ' + key, { field: key });
      }
    }
    if (!props) return;
    Object.keys(props).forEach(function (field) {
      var spec = props[field];
      if (spec == null) return;
      if (typeof spec === 'string') spec = { type: spec };
      if (typeof spec !== 'object' || Array.isArray(spec)) return;
      var val = args[field];
      if (val === undefined || val === null) {
        if (spec.required === true) throw makeError(E.EINVAL, '缺少必填参数: ' + field, { field: field });
        return;
      }
      if (spec.type != null && !typeOk(spec.type, val)) {
        throw makeError(E.EINVAL, '参数类型错误: ' + field + ' 应为 ' + String(spec.type), { field: field, expected: spec.type, actual: typeof val });
      }
    });
  }

  /* ================================================================== *
   * Tools：注册表 + 审批 gate + 审计 + 参数校验。
   * def: {id,title,group,risk:'read'|'write'|'danger'|'advanced',description?,input?,run(args,ctx)}
   * ================================================================== */

  function Tools(opts) {
    if (!(this instanceof Tools)) return new Tools(opts);
    opts = opts || {};
    this.approval = opts.approval || null;
    this.audit = typeof opts.audit === 'function' ? opts.audit : null;
    this._defs = new Map();
  }

  Tools.prototype.setApproval = function setApproval(approval) {
    this.approval = approval || null;
    return this;
  };

  Tools.prototype.setAudit = function setAudit(audit) {
    this.audit = typeof audit === 'function' ? audit : null;
    return this;
  };

  Tools.prototype._meta = function _meta(def) {
    return {
      id: def.id,
      title: def.title,
      group: def.group,
      risk: def.risk,
      description: def.description,
      input: cloneMeta(def.input)
    };
  };

  Tools.prototype.register = function register(def) {
    if (!isPlainObject(def)) throw makeError(E.EINVAL, '工具定义必须是对象');
    var id = def.id;
    if (typeof id !== 'string' || !TOOL_ID_RE.test(id)) {
      throw makeError(E.EINVAL, '工具 id 非法（需字母开头，仅字母/数字/._-）: ' + String(id), { id: def.id });
    }
    // 未声明 risk 时按 write 处理（fail-safe，避免误把写工具当只读）
    var risk = def.risk == null ? 'write' : String(def.risk);
    if (!RISKS[risk]) {
      throw makeError(E.EINVAL, '工具 risk 非法: ' + risk + '（允许 read/write/danger/advanced）', { id: id, risk: risk });
    }
    if (typeof def.run !== 'function') {
      throw makeError(E.EINVAL, '工具缺少 run 函数: ' + id, { id: id });
    }
    var norm = {
      id: id,
      title: (typeof def.title === 'string' && def.title) ? def.title : id,
      group: (typeof def.group === 'string' && def.group) ? def.group : '其他',
      risk: risk,
      description: typeof def.description === 'string' ? def.description : '',
      input: def.input == null ? null : cloneMeta(def.input),
      validate: typeof def.validate === 'function' ? def.validate : null,
      run: def.run
    };
    Object.keys(def).forEach(function (k) {
      if (!(k in norm)) norm[k] = def[k];
    });
    this._defs.set(id, norm);
    return this._meta(norm);
  };

  Tools.prototype.unregister = function unregister(id) {
    return this._defs.delete(id);
  };

  Tools.prototype.has = function has(id) {
    return this._defs.has(id);
  };

  Tools.prototype.get = function get(id) {
    var def = this._defs.get(id);
    return def ? this._meta(def) : null;
  };

  Tools.prototype.list = function list() {
    var out = [];
    this._defs.forEach(function (def) { out.push(this._meta(def)); }, this);
    return out;
  };

  Tools.prototype._auditSafe = function _auditSafe(rec) {
    if (typeof this.audit !== 'function') return Promise.resolve();
    var record = compact(rec);
    try {
      var out = this.audit(record);
      if (out && typeof out.then === 'function') {
        return out.then(function () { }, function (err) {
          warn('audit callback failed:', err);
        });
      }
      return Promise.resolve();
    } catch (err) {
      warn('audit callback threw:', err);
      return Promise.resolve();
    }
  };

  Tools.prototype.call = async function call(id, args, ctx) {
    if (typeof id !== 'string' || id.length === 0) {
      throw makeError(E.EINVAL, '工具 id 必须是非空字符串', { tool: id });
    }
    var def = this._defs.get(id);
    if (!def) throw makeError(E.ENOENT, '未知工具: ' + id, { tool: id });

    var c;
    if (ctx === undefined || ctx === null) c = {};
    else if (isPlainObject(ctx)) c = ctx;
    else throw makeError(E.EINVAL, 'ctx 必须是对象');

    var actor = (typeof c.actor === 'string' && c.actor.trim()) ? c.actor.trim() : 'human';
    var origin = (typeof c.origin === 'string' && c.origin.trim()) ? c.origin.trim() : 'ui';
    var requestId = (typeof c.requestId === 'string' && c.requestId) ? c.requestId : uid('req');
    var agentId = typeof c.agentId === 'string' ? c.agentId : undefined;
    var sessionId = typeof c.sessionId === 'string' ? c.sessionId : undefined;
    var preApproved = c.approved === true;
    var depth = (typeof c.depth === 'number' && isFinite(c.depth)) ? Math.max(0, Math.trunc(c.depth)) : 0;
    var signal = c.signal;

    var risk = def.risk;
    var alwaysConfirm = def.alwaysConfirm === true;
    var needsApproval = risk !== 'read' || alwaysConfirm;
    var a = (args === undefined || args === null) ? {} : args;
    var summary = summarizeArgs(a);
    var target = extractTarget(a);

    var allowed = false;
    var approvalInfo = needsApproval ? 'not-requested' : 'not-required';
    var auditPolicy = undefined;
    var self = this;

    try {
      if (!isPlainObject(a)) {
        throw makeError(E.EINVAL, '工具参数必须是对象', { tool: id });
      }
      validateArgs(def.input, a);
      if (typeof def.validate === 'function') {
        def.validate(a, {
          actor: actor,
          origin: origin,
          depth: depth,
          sessionId: sessionId,
          agentId: agentId,
          spaceId: (typeof c.spaceId === 'string' && c.spaceId) ? c.spaceId : undefined
        });
      }

      // alwaysConfirm 的恢复/删除即使调用方带 ctx.approved:true 也不能跳过用户确认。
      var skipApproval = preApproved && !alwaysConfirm;
      if (needsApproval && !skipApproval) {
        if (signal && signal.aborted) {
          approvalInfo = 'aborted';
          throw makeError(E.EABORT || 'EABORT', '工具调用在审批前被取消', {
            tool: id, risk: risk, aborted: true, approval: 'aborted'
          });
        }
        var res;
        if (this.approval && typeof this.approval.request === 'function') {
          try {
            var approvalReq = {
              toolId: def.id,
              title: def.title,
              risk: risk,
              args: a,
              summary: summary,
              actor: actor,
              origin: origin,
              requestId: requestId,
              sessionId: sessionId,
              agentId: agentId,
              depth: depth,
              signal: signal,
              description: def.description
            };
            if (alwaysConfirm) approvalReq.alwaysConfirm = true;
            res = await this.approval.request(approvalReq);
          } catch (err) {
            res = { approved: false, reason: '审批请求失败: ' + ((err && err.message) ? err.message : String(err)) };
          }
        } else {
          res = { approved: false, reason: '未配置审批服务' };
        }
        // 保留审批处理器给出的 approval/policy（策略放行/只读拒绝/人工批准等）；旧 handler 缺省仍按原语义归一。
        var resApproval = (res && typeof res.approval === 'string' && res.approval) ? res.approval : '';
        var resPolicy = (res && typeof res.policy === 'string' && res.policy) ? res.policy : '';
        if (resPolicy) auditPolicy = resPolicy;
        if (!res || res.approved !== true) {
          approvalInfo = resApproval || 'rejected';
          var reason = (res && res.reason != null) ? String(res.reason) : '未获批准';
          if (!reason) reason = '未获批准';
          throw makeError(E.EAPPROVAL, '工具调用被拒绝: ' + id + '（' + reason + '）', {
            tool: id, risk: risk, reason: reason, approval: approvalInfo, policy: auditPolicy
          });
        }
        approvalInfo = resApproval || 'approved';
        // 审批等待期间运行被取消：即使处理器随后放行，也必须在执行前硬拒绝。
        if (signal && signal.aborted) {
          approvalInfo = 'aborted';
          throw makeError(E.EABORT || 'EABORT', '工具调用在审批后、执行前被取消', {
            tool: id, risk: risk, aborted: true, approval: approvalInfo, policy: auditPolicy
          });
        }
      } else if (needsApproval && skipApproval) {
        approvalInfo = 'preapproved';
      }

      allowed = true;
      var runCtx = {
        actor: actor,
        origin: origin,
        approved: preApproved,
        approval: approvalInfo,
        policy: auditPolicy,
        requestId: requestId,
        agentId: agentId,
        sessionId: sessionId,
        depth: depth,
        signal: signal,
        topEvalAllowed: c.topEvalAllowed === true,
        spaceId: (typeof c.spaceId === 'string' && c.spaceId) ? c.spaceId : undefined,
        workspaceRoot: (typeof c.workspaceRoot === 'string' && c.workspaceRoot) ? c.workspaceRoot : undefined,
        workspaceGrants: Array.isArray(c.workspaceGrants) ? c.workspaceGrants : []
      };
      var result = await def.run(a, runCtx);
      await self._auditSafe({
        tool: def.id,
        risk: risk,
        actor: actor,
        origin: origin,
        argsSummary: summary,
        summary: summary,
        ws: target.ws,
        path: target.path,
        from: target.from,
        to: target.to,
        dir: target.dir,
        decision: 'allowed',
        ok: true,
        outcome: 'ok',
        approval: approvalInfo,
        policy: auditPolicy,
        requestId: requestId,
        at: nowIso(),
        agentId: agentId,
        sessionId: sessionId,
        depth: depth
      });
      return result;
    } catch (err) {
      var e = isDevError(err) ? err : makeError(E.EIO, '工具 ' + id + ' 执行失败: ' + ((err && err.message) ? err.message : String(err)), { tool: id, risk: risk, cause: err });
      await self._auditSafe({
        tool: def.id,
        risk: risk,
        actor: actor,
        origin: origin,
        argsSummary: summary,
        summary: summary,
        ws: target.ws,
        path: target.path,
        from: target.from,
        to: target.to,
        dir: target.dir,
        decision: (allowed && !isDenialError(e)) ? 'allowed' : 'denied',
        ok: false,
        outcome: (allowed && !isDenialError(e)) ? 'failed' : 'denied',
        approval: approvalInfo,
        policy: auditPolicy,
        requestId: requestId,
        at: nowIso(),
        error: e.code || E.EIO,
        errorMessage: String(e.message || '').slice(0, 240),
        reason: (typeof e.reason === 'string' ? e.reason : undefined),
        agentId: agentId,
        sessionId: sessionId,
        depth: depth
      });
      throw e;
    }
  };

  /* ================================================================== *
   * 工作区工具注册：workspace.tree/list/stat/read/write/patch/mkdir/move/
   * delete/search/snapshot/snapshots/restore/export/import
   * 风险：read = tree/list/stat/read/search/snapshot/snapshots/export
   *       write = write/patch/mkdir/move/restore/import
   *       danger = delete
   * 参数：{ws,path,...}（move 用 from/to；import 用 data）
   * ================================================================== */

  function needString(args, key) {
    var v = args[key];
    if (typeof v !== 'string') throw makeError(E.EINVAL, '参数 ' + key + ' 必须是字符串', { field: key });
    return v;
  }

  function optString(args, key) {
    var v = args[key];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'string') throw makeError(E.EINVAL, '参数 ' + key + ' 必须是字符串', { field: key });
    return v;
  }

  function optBool(args, key) {
    var v = args[key];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'boolean') throw makeError(E.EINVAL, '参数 ' + key + ' 必须是布尔值', { field: key });
    return v;
  }

  function optNumber(args, key) {
    var v = args[key];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'number' || !isFinite(v)) throw makeError(E.EINVAL, '参数 ' + key + ' 必须是数字', { field: key });
    return v;
  }

  function registerWorkspaceTools(tools, services) {
    if (!tools || typeof tools.register !== 'function') {
      throw makeError(E.EINVAL, 'registerWorkspaceTools 需要 Tools 实例');
    }
    var workspace = null;
    if (services && services.workspace) workspace = services.workspace;
    else if (services && typeof services.read === 'function' && typeof services.tree === 'function') workspace = services;
    if (!workspace || typeof workspace.tree !== 'function') {
      throw makeError(E.EINVAL, 'registerWorkspaceTools 需要 {workspace} 服务');
    }

    var GROUP = '工作区';
    var S = function (required) { return { type: 'string', required: required === true }; };
    var B = { type: 'boolean' };
    var N = { type: 'number' };
    var SNAPSHOT_READ_MAX_TEXT_CHARS = 200000;
    var SNAPSHOT_READ_MAX_BINARY_CHARS = 200000;
    var SNAPSHOT_READ_MAX_DIR_ENTRIES = 500;

    // 与 core 的 snapshotMeta 同口径：fileCount 只数 type==='file'，dirCount 只数 type==='dir'，
    // entryCount 是 files 长度（含目录条目）；旧快照有 files 时一律按 files 重算。
    function snapshotCounts(snap) {
      if (snap && Array.isArray(snap.files)) {
        var fileCount = 0;
        var dirCount = 0;
        for (var i = 0; i < snap.files.length; i++) {
          var f = snap.files[i];
          if (!f || typeof f !== 'object') continue;
          if (f.type === 'file') fileCount++;
          else if (f.type === 'dir') dirCount++;
        }
        return { fileCount: fileCount, dirCount: dirCount, entryCount: snap.files.length };
      }
      var count = function (v) {
        return (typeof v === 'number' && isFinite(v) && v >= 0) ? Math.floor(v) : 0;
      };
      var fc = count(snap && snap.fileCount);
      var dc = count(snap && snap.dirCount);
      var ec = (snap && typeof snap.entryCount === 'number' && isFinite(snap.entryCount) && snap.entryCount >= 0)
        ? Math.floor(snap.entryCount) : (fc + dc);
      return { fileCount: fc, dirCount: dc, entryCount: ec };
    }

    function snapshotSummary(snap) {
      var counts = snapshotCounts(snap);
      var out = {
        id: snap.id,
        ws: snap.ws,
        label: snap.label,
        createdAt: snap.createdAt,
        fileCount: counts.fileCount,
        dirCount: counts.dirCount,
        entryCount: counts.entryCount,
        bytes: (typeof snap.bytes === 'number' && isFinite(snap.bytes)) ? snap.bytes : 0,
        auto: snap.auto === true,
        source: snap.auto === true ? 'auto' : ((typeof snap.createdBy === 'string' && snap.createdBy) ? snap.createdBy : 'manual')
      };
      if (snap.autoReason) out.autoReason = snap.autoReason;
      if (snap.target) out.target = snap.target;
      if (typeof snap.createdBy === 'string' && snap.createdBy) out.createdBy = snap.createdBy;
      if (typeof snap.createdBySessionId === 'string' && snap.createdBySessionId) out.createdBySessionId = snap.createdBySessionId;
      return out;
    }

    function validateStringListArg(args, key) {
      var v = args[key];
      if (v === undefined || v === null) return;
      if (!Array.isArray(v)) throw makeError(E.EINVAL, '参数 ' + key + ' 必须是字符串数组', { field: key });
      for (var i = 0; i < v.length; i++) {
        if (typeof v[i] !== 'string') throw makeError(E.EINVAL, '参数 ' + key + '[' + i + '] 必须是字符串', { field: key, index: i });
      }
    }

    /* 收口 A/B（防 token 浪费）：dataurl（图片/二进制）正文默认不回传给 agent，避免把 base64 当文本
     * 消费；需要正文时显式 includeData:true。文本内容保持原样；core/UI/预览不受影响。 */
    function isDataUrlEntry(e) {
      return !!(e && e.encoding === 'dataurl');
    }
    function omitDataUrlContent(entry) {
      if (!isDataUrlEntry(entry)) return entry;
      var out = {};
      Object.keys(entry).forEach(function (k) {
        if (k === 'content') return;
        out[k] = entry[k];
      });
      out.contentOmitted = true;
      out.contentLength = (typeof entry.content === 'string') ? entry.content.length : 0;
      return out;
    }
    function stripExportDataUrls(exp) {
      var out = {};
      Object.keys(exp || {}).forEach(function (k) { out[k] = exp[k]; });
      var omitted = 0;
      if (Array.isArray(out.entries)) {
        out.entries = out.entries.map(function (e) {
          if (!isDataUrlEntry(e)) return e;
          omitted++;
          return omitDataUrlContent(e);
        });
      }
      if (Array.isArray(out.snapshots)) {
        out.snapshots = out.snapshots.map(function (s) {
          if (!s || !Array.isArray(s.files)) return s;
          var s2 = {};
          Object.keys(s).forEach(function (k) { s2[k] = s[k]; });
          s2.files = s.files.map(function (e) {
            if (!isDataUrlEntry(e)) return e;
            omitted++;
            return omitDataUrlContent(e);
          });
          return s2;
        });
      }
      out.dataUrlsOmitted = omitted;
      if (omitted > 0) out.note = 'dataurl（图片/二进制）正文默认省略（' + omitted + ' 项）；需要完整内容请传 includeData:true；再导入工作区时也必须传 includeData:true。';
      return out;
    }

    var defs = [
      {
        id: 'workspace.tree',
        title: '列出目录树',
        group: GROUP,
        risk: 'read',
        description: '读取工作区目录树：返回指定目录节点及其直接子节点（不含文件内容）。',
        input: { ws: S(true), path: S() },
        run: function (args) {
          var p = optString(args, 'path');
          return workspace.tree(needString(args, 'ws'), p == null || p === '' ? '/' : p);
        }
      },
      {
        id: 'workspace.list',
        title: '列出目录',
        group: GROUP,
        risk: 'read',
        description: '列出指定目录的直接子节点（目录在前，按名称排序；不含内容）。',
        input: { ws: S(true), path: S() },
        run: function (args) {
          var p = optString(args, 'path');
          return workspace.list(needString(args, 'ws'), p == null || p === '' ? '/' : p);
        }
      },
      {
        id: 'workspace.stat',
        title: '查看路径信息',
        group: GROUP,
        risk: 'read',
        description: '返回文件或目录的节点信息（大小、MIME、版本等，不含内容）。',
        input: { ws: S(true), path: S(true) },
        run: function (args) {
          return workspace.stat(needString(args, 'ws'), needString(args, 'path'));
        }
      },
      {
        id: 'workspace.read',
        title: '读取文件',
        group: GROUP,
        risk: 'read',
        description: '读取文件：文本返回 {path,content,encoding,mime,version,size}；图片/二进制（encoding=dataurl）默认只返回元数据（contentOmitted:true、contentLength），不返回 base64 正文（避免 token 浪费）；需要 data URL 原串时传 includeData:true。',
        input: { ws: S(true), path: S(true), includeData: B },
        run: async function (args) {
          var r = await workspace.read(needString(args, 'ws'), needString(args, 'path'));
          var includeData = optBool(args, 'includeData') === true;
          if (!includeData && r && r.encoding === 'dataurl') {
            var out = {};
            Object.keys(r).forEach(function (k) { if (k !== 'content') out[k] = r[k]; });
            out.contentOmitted = true;
            out.contentLength = (typeof r.content === 'string') ? r.content.length : 0;
            out.note = 'dataurl 正文默认省略（避免把 base64 当文本 token）；需要图片/二进制 data URL 原串请传 includeData:true；UI 预览/HTML 内联不受影响。';
            return out;
          }
          return r;
        }
      },
      {
        id: 'workspace.write',
        title: '写入文件',
        group: GROUP,
        risk: 'write',
        description: '创建或覆盖文件（自动创建父目录）。新文件可直接写；写已有文件必须传 expectedVersion（乐观锁，匹配当前版本）或 overwrite:true（强制覆盖），否则抛 STALE_VERSION。默认 encoding=utf8，图片用 dataurl。',
        input: { ws: S(true), path: S(true), content: S(true), encoding: S(), mime: S(), expectedVersion: N, overwrite: B },
        run: async function (args) {
          var wsId = needString(args, 'ws');
          var path = needString(args, 'path');
          var content = needString(args, 'content');
          var opts = {};
          var enc = optString(args, 'encoding');
          var mime = optString(args, 'mime');
          var ev = optNumber(args, 'expectedVersion');
          var ow = optBool(args, 'overwrite');
          if (enc !== undefined) opts.encoding = enc;
          if (mime !== undefined) opts.mime = mime;
          if (ev !== undefined) opts.expectedVersion = ev;
          // 并发保护（工具层，不改 core）：未传 expectedVersion 且未显式 overwrite:true 时，
          // 以 expectedVersion=0 走 core 的“仅新建”语义：目标不存在才创建，已存在则原子地 STALE_VERSION。
          var createOnly = (ev === undefined && ow !== true);
          if (createOnly) opts.expectedVersion = 0;
          try {
            return await workspace.write(wsId, path, content, opts);
          } catch (e) {
            if (createOnly && e && e.code === E.STALE_VERSION) {
              throw makeError(E.STALE_VERSION, '写入被拒绝：目标文件已存在。写已有文件请传 expectedVersion（乐观锁）或 overwrite:true（强制覆盖）: ' + path, {
                ws: wsId, path: path, field: 'expectedVersion', hint: 'expectedVersion 或 overwrite:true', cause: e
              });
            }
            throw e;
          }
        }
      },
      {
        id: 'workspace.patch',
        title: '替换文件文本',
        group: GROUP,
        risk: 'write',
        description: '在文本文件中替换 oldText 为 newText（默认只替换第一处，all=true 全部替换）；可传 expectedVersion。',
        input: { ws: S(true), path: S(true), oldText: S(true), newText: S(true), expectedVersion: N, all: B },
        run: function (args) {
          var opts = { oldText: needString(args, 'oldText'), newText: needString(args, 'newText') };
          var ev = optNumber(args, 'expectedVersion');
          var all = optBool(args, 'all');
          if (ev !== undefined) opts.expectedVersion = ev;
          if (all !== undefined) opts.all = all;
          return workspace.patch(needString(args, 'ws'), needString(args, 'path'), opts);
        }
      },
      {
        id: 'workspace.mkdir',
        title: '创建目录',
        group: GROUP,
        risk: 'write',
        description: '创建目录（父目录必须已存在；已存在时报 EEXIST）。',
        input: { ws: S(true), path: S(true) },
        run: function (args) {
          return workspace.mkdir(needString(args, 'ws'), needString(args, 'path'));
        }
      },
      {
        id: 'workspace.move',
        title: '移动/重命名',
        group: GROUP,
        risk: 'write',
        description: '移动文件或目录（目录移动整棵子树）；from/to 为工作区内路径；覆盖文件需 overwrite=true。',
        input: { ws: S(true), to: S(true), from: S(), path: S(), overwrite: B },
        validate: function (args) {
          var from = args.from != null ? args.from : args.path;
          if (typeof from !== 'string' || from.length === 0) {
            throw makeError(E.EINVAL, '缺少参数 from（或 path）', { field: 'from' });
          }
        },
        run: function (args) {
          var from = args.from != null ? args.from : args.path;
          if (typeof from !== 'string' || from.length === 0) throw makeError(E.EINVAL, '缺少参数 from（或 path）', { field: 'from' });
          var to = needString(args, 'to');
          return workspace.move(needString(args, 'ws'), from, to, { overwrite: optBool(args, 'overwrite') === true });
        }
      },
      {
        id: 'workspace.delete',
        title: '删除文件/目录',
        group: GROUP,
        risk: 'danger',
        description: '删除文件，或递归删除目录（recursive=true）；不能删除工作区根。返回 deleted 为删除条目总数（含目录节点本身；另附 deletedEntries/deletedFiles/deletedDirs）。删除只删除当前目标，不会自动创建快照（包括审批策略为 auto 时）；需要备份请先显式调用 workspace.snapshot.create。',
        input: { ws: S(true), path: S(true), recursive: B },
        run: function (args) {
          var wsId = needString(args, 'ws');
          var path = needString(args, 'path');
          var recursive = optBool(args, 'recursive') === true;
          return workspace.delete(wsId, path, { recursive: recursive });
        }
      },
      {
        id: 'workspace.search',
        title: '搜索文本',
        group: GROUP,
        risk: 'read',
        description: '在指定目录（或单个文件）下搜索文本，支持正则/大小写/最大条数；跳过图片与二进制文件。',
        input: { ws: S(true), query: S(true), path: S(), regex: B, caseSensitive: B, max: N },
        run: function (args) {
          var p = optString(args, 'path');
          var opts = {
            path: p == null || p === '' ? '/' : p,
            regex: optBool(args, 'regex') === true,
            caseSensitive: optBool(args, 'caseSensitive') === true
          };
          var max = optNumber(args, 'max');
          if (max !== undefined) opts.max = max;
          return workspace.search(needString(args, 'ws'), needString(args, 'query'), opts);
        }
      },
      {
        id: 'workspace.snapshot',
        title: '创建快照',
        group: GROUP,
        risk: 'read',
        description: '为工作区当前所有条目创建快照（label 可选）。默认只返回快照元数据 {id,ws,label,createdAt,fileCount,dirCount,entryCount}；fileCount 只统计 type=file 的文件（不含目录），dirCount 统计目录条目（含快照内的根目录节点），entryCount 是 files 数组长度（文件+目录）；不把整份文件内容/图片 base64 回传；需要完整 files 时传 includeFiles:true（调试/导出用，不常用）。',
        input: { ws: S(true), label: S(), includeFiles: B },
        run: async function (args, ctx) {
          var opts = {};
          if (ctx && typeof ctx.actor === 'string' && ctx.actor) opts.createdBy = ctx.actor;
          if (ctx && typeof ctx.sessionId === 'string' && ctx.sessionId) opts.createdBySessionId = ctx.sessionId;
          var snap = await workspace.snapshot(needString(args, 'ws'), optString(args, 'label'), opts);
          if (optBool(args, 'includeFiles') === true) return snap;
          var out = snapshotSummary(snap);
          out.filesOmitted = true;
          out.note = '快照已创建；默认只回传元数据（避免整份文件内容/图片 base64 占用 token）；fileCount 只统计文件，dirCount 统计目录条目（含快照内根目录），entryCount 为 files 长度；files 仍保留目录条目。恢复由用户手动执行（命令台 restore <id>，走审批）；需要完整 files 可传 includeFiles:true。';
          return out;
        }
      },
      {
        id: 'workspace.snapshots',
        title: '列出快照',
        group: GROUP,
        risk: 'read',
        description: '列出工作区快照（按创建时间倒序，不含文件内容；fileCount 只统计 type=file 的文件，dirCount 统计目录条目，entryCount 为 files 长度；旧快照按 files 重算）。',
        input: { ws: S(true) },
        run: function (args) {
          return workspace.listSnapshots(needString(args, 'ws'));
        }
      },
      {
        id: 'workspace.restore',
        title: '恢复快照',
        group: GROUP,
        risk: 'write',
        description: '把快照中的目录/文件写回工作区：文件内容与版本一起恢复为快照内记录的 version（不递增、不沿用目标当前版本）；快照后新增的条目保守保留。旧的全工作区恢复 API，保留兼容；新的文件级恢复请用 workspace.snapshot.restoreFile（返回 version/sourceVersion/snapshotVersion）。',
        input: { ws: S(true), id: S(), snapshotId: S() },
        validate: function (args) {
          var id = args.id != null ? args.id : args.snapshotId;
          if (typeof id !== 'string' || id.length === 0) {
            throw makeError(E.EINVAL, '缺少参数 id（或 snapshotId）', { field: 'id' });
          }
        },
        run: function (args) {
          var id = args.id != null ? args.id : args.snapshotId;
          if (typeof id !== 'string' || id.length === 0) throw makeError(E.EINVAL, '缺少参数 id（或 snapshotId）', { field: 'id' });
          return workspace.restoreSnapshot(needString(args, 'ws'), id);
        }
      },
      {
        id: 'workspace.snapshot.create',
        title: '显式创建快照',
        group: GROUP,
        risk: 'write',
        description: '显式创建文件备份快照（写操作，按审批策略）。可用 paths 从当前文件树选择文件或文件夹；受全局快照备份区硬配额限制（最多 ' + DT.MAX_SNAPSHOTS + ' 个、总字节 ' + DT.MAX_SNAPSHOT_TOTAL_BYTES + '；配额覆盖所有工作区的手动/AI/导入快照及历史 auto 快照，不是每会话限制）；_self/logs/agent-files 特殊空间不支持新快照创建。不会自动创建快照（不按每次编辑，也不在删除前），也不会自动清理任何快照；返回元数据（版本 id、label、时间、来源 createdBy、fileCount=文件数、dirCount=目录数、entryCount=files 长度、bytes），其中 files 仍包含目录条目；不返回文件正文；需要正文用 workspace.snapshot.read。',
        input: { ws: S(true), paths: { type: 'array', items: { type: 'string' } }, label: S() },
        validate: function (args) {
          validateStringListArg(args, 'paths');
        },
        run: async function (args, ctx) {
          var wsId = needString(args, 'ws');
          var opts = {};
          if (Array.isArray(args.paths)) opts.paths = args.paths.slice();
          if (ctx && typeof ctx.actor === 'string' && ctx.actor) opts.createdBy = ctx.actor;
          if (ctx && typeof ctx.sessionId === 'string' && ctx.sessionId) opts.createdBySessionId = ctx.sessionId;
          var snap = await workspace.snapshot(wsId, optString(args, 'label'), opts);
          var out = snapshotSummary(snap);
          out.filesOmitted = true;
          out.note = '快照已创建；默认只回传元数据（不把文件内容/base64 灌入上下文）。快照保存创建时的来源路径，文件/文件夹改名、移动或工作区改名不会自动追踪；恢复单个文件用 workspace.snapshot.restoreFile（默认恢复旧路径，可传 targetPath 指定当前文件；需用户人工确认），删除用 workspace.snapshot.delete；两者即使 auto 也强制人工确认。';
          return out;
        }
      },
      {
        id: 'workspace.snapshot.list',
        title: '列出快照/按路径反查',
        group: GROUP,
        risk: 'read',
        description: '只读列出快照元数据（全局文件备份区，按创建时间倒序；含 ws=来源工作区元数据、bytes=快照内容字节估算、createdBy、fileCount=仅文件数、dirCount=目录条目数、entryCount=files 长度；历史 auto 快照另有 auto/autoReason 标记）；旧快照的 fileCount 按 files 重算；files 仍包含目录条目。可选 path 反查包含该路径或其子树的快照（返回 matchCount/matches，不含正文）。传 ws 可按来源工作区过滤；来源工作区已删除时快照仍可全局列出/过滤。',
        input: { ws: S(), path: S() },
        run: async function (args) {
          var wsId = optString(args, 'ws');
          var p = optString(args, 'path');
          var opts = (p != null && p !== '') ? { path: p } : undefined;
          var list = await workspace.listAllSnapshots(opts);
          if (wsId) list = list.filter(function (s) { return s.ws === wsId; });
          var out = { scope: wsId ? 'workspace' : 'global', count: list.length, snapshots: list };
          if (wsId) out.ws = wsId;
          if (opts) {
            try {
              if (typeof workspace.normalizePath === 'function') out.path = workspace.normalizePath(p);
              else if (typeof DT.normalizePath === 'function') out.path = DT.normalizePath(p);
              else out.path = p;
            } catch (_e) { out.path = p; }
          }
          return out;
        }
      },
      {
        id: 'workspace.snapshot.read',
        title: '读取快照内容',
        group: GROUP,
        risk: 'read',
        description: '只读读取全局快照（不要求来源工作区存在）：path 省略或指向目录时返回直接子条目元数据（目录条目仍保留，不因计数被删除；最多 ' + SNAPSHOT_READ_MAX_DIR_ENTRIES + ' 项）；指向文件时返回内容（文本最多 ' + SNAPSHOT_READ_MAX_TEXT_CHARS + ' 字符，超出截断并标 truncated）。snapshot 元数据中 fileCount 只统计 type=file 的文件，dirCount 统计目录条目，entryCount 为 files 长度；旧快照按 files 重算。图片/二进制（encoding=dataurl）默认只返回元数据（contentOmitted:true），只有 includeData:true 才返回 data URL 原串，单次最多 ' + SNAPSHOT_READ_MAX_BINARY_CHARS + ' 字符；超过直接 ELIMIT，不自动灌入上下文。',
        input: { ws: S(), id: S(true), path: S(), includeData: B },
        run: async function (args) {
          var id = needString(args, 'id');
          var p = optString(args, 'path');
          var includeData = optBool(args, 'includeData') === true;
          var r = await workspace.readSnapshotAny(id, p);
          if (r.type === 'dir') {
            var total = Array.isArray(r.entries) ? r.entries.length : 0;
            var entries = Array.isArray(r.entries) ? r.entries.slice(0, SNAPSHOT_READ_MAX_DIR_ENTRIES) : [];
            return {
              snapshot: r.snapshot,
              path: r.path,
              type: 'dir',
              count: entries.length,
              total: total,
              truncated: total > entries.length,
              entries: entries
            };
          }
          var content = (typeof r.content === 'string') ? r.content : '';
          var out = {
            snapshot: r.snapshot,
            path: r.path,
            type: 'file',
            name: r.name,
            size: r.size,
            mime: r.mime,
            encoding: r.encoding,
            version: r.version,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
            contentLength: content.length
          };
          if (r.encoding === 'dataurl') {
            if (!includeData) {
              out.contentOmitted = true;
              out.note = '图片/二进制快照内容默认只返回元数据；只有任务确实需要 data URL 原串时才传 includeData:true（会占用大量上下文）。';
              return out;
            }
            if (content.length > SNAPSHOT_READ_MAX_BINARY_CHARS) {
              throw makeError(E.ELIMIT, 'includeData 单次返回超过快照读取上限：' + content.length + ' 字符 > ' + SNAPSHOT_READ_MAX_BINARY_CHARS, {
                field: 'includeData', path: r.path, chars: content.length, limit: SNAPSHOT_READ_MAX_BINARY_CHARS
              });
            }
            out.content = content;
            out.truncated = false;
            out.note = 'includeData=true 返回 data URL 原串；读取二进制会占用大量上下文。';
            return out;
          }
          if (content.length > SNAPSHOT_READ_MAX_TEXT_CHARS) {
            out.content = content.slice(0, SNAPSHOT_READ_MAX_TEXT_CHARS);
            out.truncated = true;
            out.returnedChars = SNAPSHOT_READ_MAX_TEXT_CHARS;
            out.note = '文本超过快照读取上限，已截断；需要更多请使用工作区读取工具按路径分页读取当前文件，或缩小恢复/导出范围。';
          } else {
            out.content = content;
            out.truncated = false;
          }
          return out;
        }
      },
      {
        id: 'workspace.snapshot.restoreFile',
        title: '恢复快照文件（需人工确认）',
        group: GROUP,
        risk: 'danger',
        alwaysConfirm: true,
        description: '从全局快照恢复单个文件到 ws 指定的现有工作区（源快照可来自任意工作区，包括已删除的工作区；ws 是目标工作区，省略=default；危险；即使 auto 策略也必须由用户人工确认；readonly 拒绝；子代理不能调用或代为批准）。path 为快照内文件路径；默认恢复到快照记录的旧路径（不存在会创建）；要恢复到当前文件必须显式传 targetPath（target 为等价别名）。文件内容与快照内记录的 version 一起恢复（目标已存在也不递增/不沿用当前版本；新目标同样用快照版本）；返回 version=恢复后版本，并带 sourceVersion/snapshotVersion；后续编辑以该 version 作 expectedVersion。仍经 write 的路径/编码/dataurl/大小/父目录校验。快照路径是创建时来源，不自动跟随文件改名/移动。不删除快照、不恢复目录/整个工作区，不做恢复前自动全量快照，不做合并。',
        input: { ws: S(true), id: S(true), path: S(true), target: S(), targetPath: S() },
        validate: function (args) {
          if (args.target != null && typeof args.target !== 'string') throw makeError(E.EINVAL, '参数 target 必须是字符串', { field: 'target' });
          if (args.targetPath != null && typeof args.targetPath !== 'string') throw makeError(E.EINVAL, '参数 targetPath 必须是字符串', { field: 'targetPath' });
        },
        run: async function (args) {
          var target = optString(args, 'targetPath');
          var targetAlias = optString(args, 'target');
          if (target !== undefined && targetAlias !== undefined && target !== targetAlias) {
            throw makeError(E.EINVAL, 'target 与 targetPath 指向不同路径，只能传其一或传相同值', {
              field: 'targetPath', target: targetAlias, targetPath: target
            });
          }
          if (target === undefined) target = targetAlias;
          return workspace.restoreSnapshotFileTo(needString(args, 'id'), needString(args, 'path'), needString(args, 'ws'), target);
        }
      },
      {
        id: 'workspace.snapshot.delete',
        title: '删除快照（需人工确认）',
        group: GROUP,
        risk: 'danger',
        alwaysConfirm: true,
        description: '按 id 全局删除快照并释放全局快照备份区配额（不要求来源工作区存在；危险；即使 auto 策略也必须由用户人工确认；readonly 拒绝；子代理不能调用或代为批准）。只删除指定快照记录，不删除工作区文件。',
        input: { ws: S(), id: S(true) },
        run: async function (args) {
          return workspace.deleteSnapshotById(needString(args, 'id'));
        }
      },
      {
        id: 'workspace.snapshot.deleteMany',
        title: '批量删除快照（需人工确认）',
        group: GROUP,
        risk: 'danger',
        alwaysConfirm: true,
        description: '批量删除快照并释放全局快照备份区配额（危险；即使 auto 也强制用户人工确认，一次调用只触发一次审批；readonly 拒绝；子代理不能调用或代为批准）。ids 为 1..' + DT.MAX_SNAPSHOT_DELETE_BATCH + ' 个快照 id（自动去重）；ws 指定时只能删除该工作区的快照，任一不存在/不属于该工作区则整批失败、不删任何；ws 省略是全局备份区跨工作区删除，不要求来源工作区存在。删除不可恢复；只删快照记录，不删工作区文件。',
        input: { ids: { type: 'array', items: { type: 'string' } }, ws: S() },
        validate: function (args, ctx) {
          validateStringListArg(args, 'ids');
          if (!Array.isArray(args.ids) || args.ids.length === 0) {
            throw makeError(E.EINVAL, '参数 ids 必须是非空数组', { field: 'ids' });
          }
          var seen = Object.create(null);
          var unique = 0;
          for (var i = 0; i < args.ids.length; i++) {
            var id = args.ids[i];
            if (typeof id !== 'string' || !id) {
              throw makeError(E.EINVAL, '参数 ids[' + i + '] 必须是非空字符串', { field: 'ids', index: i });
            }
            if (!seen[id]) { seen[id] = true; unique++; }
          }
          var limit = (typeof DT.MAX_SNAPSHOT_DELETE_BATCH === 'number' && DT.MAX_SNAPSHOT_DELETE_BATCH > 0) ? DT.MAX_SNAPSHOT_DELETE_BATCH : 100;
          if (unique > limit) {
            throw makeError(E.ELIMIT, '一次最多批量删除 ' + limit + ' 个快照', { field: 'ids', count: unique, limit: limit });
          }
          if (args.ws !== undefined && args.ws !== null && (typeof args.ws !== 'string' || !args.ws)) {
            throw makeError(E.EINVAL, '参数 ws 必须是非空字符串', { field: 'ws' });
          }
        },
        run: async function (args) {
          var wsArg = (args.ws !== undefined && args.ws !== null) ? needString(args, 'ws') : undefined;
          return workspace.deleteSnapshots(args.ids, wsArg);
        }
      },
      {
        id: 'workspace.export',
        title: '导出工作区',
        group: GROUP,
        risk: 'read',
        description: '导出工作区为 {schema:"devtool-workspace/1", workspace, entries[, snapshots]}，可带快照。默认省略 dataurl（图片/二进制）正文（contentOmitted:true/dataUrlsOmitted，避免 base64 占用 token），文本内容保留；需要完整导出（再导入/备份）传 includeData:true。',
        input: { ws: S(true), includeSnapshots: B, includeData: B },
        run: async function (args) {
          var exp = await workspace.exportWorkspace(needString(args, 'ws'), { includeSnapshots: optBool(args, 'includeSnapshots') === true });
          if (optBool(args, 'includeData') === true) return exp;
          return stripExportDataUrls(exp);
        }
      },
      {
        id: 'workspace.import',
        title: '导入工作区',
        group: GROUP,
        risk: 'write',
        description: '导入工作区数据（对象或 JSON 字符串）为新工作区；name 可覆盖名称；包含 snapshots 时一并导入。',
        input: { data: { required: true }, name: S() },
        run: function (args) {
          var data = args.data;
          if (typeof data !== 'string' && !isPlainObject(data)) {
            throw makeError(E.EINVAL, '参数 data 必须是导入数据对象或 JSON 字符串', { field: 'data' });
          }
          var opts = {};
          var name = optString(args, 'name');
          if (name !== undefined) opts.name = name;
          return workspace.importWorkspace(data, opts);
        }
      },
      {
        id: 'workspace.glob',
        title: '按模式查找文件',
        group: GROUP,
        risk: 'read',
        description: '按 glob 模式查找文件：* 匹配单段任意字符、? 匹配单段单字符、** 匹配跨多段（含 0 段）；相对 dir（默认 /），或 pattern 以 / 开头按工作区根解析（忽略 dir）。返回排序后的绝对路径，默认仅文件；不读内容、不审批。',
        input: { ws: S(true), pattern: S(true), dir: S(), path: S() },
        run: async function (args) {
          var wsId = needString(args, 'ws');
          var pattern = needString(args, 'pattern');
          var dirArg = args.dir != null ? args.dir : args.path;
          if (dirArg != null && typeof dirArg !== 'string') throw makeError(E.EINVAL, '参数 dir 必须是字符串', { field: 'dir' });
          var dirIn = (dirArg == null || dirArg === '') ? '/' : dirArg;
          var paths = await workspace.glob(wsId, pattern, { dir: dirIn });
          var effectiveDir = pattern.charAt(0) === '/' ? '/' : (DT.normalizePath ? DT.normalizePath(dirIn) : dirIn);
          return { ws: wsId, pattern: pattern, dir: effectiveDir, count: paths.length, paths: paths };
        }
      },
      {
        id: 'workspace.applyEdits',
        title: '批量文本编辑',
        group: GROUP,
        risk: 'write',
        description: '原子多 hunk 文本编辑：按数组顺序对演化中的文本逐个应用 {oldText,newText,replaceAll?}；replaceAll=true 替换所有且至少 1 处，否则要求恰好 1 处；任一处失败/超限不写文件；最终 version+1、事件 op=patch；可传 expectedVersion。',
        input: { ws: S(true), path: S(true), edits: { type: 'array', required: true }, expectedVersion: N },
        validate: function (args) {
          var edits = args.edits;
          if (!Array.isArray(edits) || edits.length === 0) throw makeError(E.EINVAL, 'edits 必须是非空数组', { field: 'edits' });
          for (var i = 0; i < edits.length; i++) {
            var ed = edits[i];
            if (!ed || typeof ed !== 'object' || Array.isArray(ed)) throw makeError(E.EINVAL, 'edits[' + i + '] 必须是对象', { field: 'edits', editIndex: i });
            if (typeof ed.oldText !== 'string' || ed.oldText.length === 0) throw makeError(E.EINVAL, 'edits[' + i + '].oldText 必须是非空字符串', { field: 'oldText', editIndex: i });
            if (typeof ed.newText !== 'string') throw makeError(E.EINVAL, 'edits[' + i + '].newText 必须是字符串', { field: 'newText', editIndex: i });
            if (ed.replaceAll != null && typeof ed.replaceAll !== 'boolean') throw makeError(E.EINVAL, 'edits[' + i + '].replaceAll 必须是布尔值', { field: 'replaceAll', editIndex: i });
          }
        },
        run: function (args) {
          var edits = args.edits.map(function (ed) {
            return { oldText: ed.oldText, newText: ed.newText, replaceAll: ed.replaceAll === true };
          });
          var opts = {};
          var ev = optNumber(args, 'expectedVersion');
          if (ev !== undefined) opts.expectedVersion = ev;
          return workspace.applyEdits(needString(args, 'ws'), needString(args, 'path'), edits, opts);
        }
      },
      {
        id: 'workspace.copy',
        title: '复制文件/目录',
        group: GROUP,
        risk: 'write',
        description: '复制文件或目录（目录复制整棵子树）为新节点：源保留，新节点 version=1；目标父目录必须已存在；目标已存在需 overwrite=true（仅允许文件覆盖文件）；目录冲突/文件覆盖目录/目录覆盖文件 -> EEXIST；不复制到自身/自身子树。',
        input: { ws: S(true), from: S(true), to: S(true), overwrite: B },
        run: function (args) {
          return workspace.copy(needString(args, 'ws'), needString(args, 'from'), needString(args, 'to'), { overwrite: optBool(args, 'overwrite') === true });
        }
      }
    ];

    for (var i = 0; i < defs.length; i++) tools.register(defs[i]);
    return defs.map(function (d) { return d.id; });
  }

  DT.Tools = Tools;
  DT.registerWorkspaceTools = registerWorkspaceTools;
  DT.tools = { Tools: Tools, registerWorkspaceTools: registerWorkspaceTools };
  DT.auditMeta = {
    summarizeArgs: summarizeArgs,
    extractTarget: extractTarget,
    isDenialError: isDenialError,
    buildDeniedAudit: buildDeniedAudit
  };
})(DT);
