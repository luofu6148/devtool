(function (AG) {
  'use strict';

  /*
   * devtool host 桥：agent 只通过这里访问 devtool 的公开 API。
   * 当前运行时与 devtool 同页、同一顶层脚本；不宣称安全沙箱，权限门仍是 devtool 工具审批。
   */
  function createHost(options) {
    options = options || {};
    var api = options.api || (typeof window !== 'undefined' ? window.__DEVTOOL_V2__ : null);
    if (!api || typeof api.callTool !== 'function') {
      throw AG.makeError(AG.ERR.EIO, 'devtool 尚未启动：缺少 window.__DEVTOOL_V2__.callTool');
    }
    var services = null;
    try { services = (typeof api.getServices === 'function') ? api.getServices() : null; } catch (_e) { services = null; }
    var lastWritableWorkspaceId = 'default';

    function getServices() {
      if (!services && typeof api.getServices === 'function') {
        try { services = api.getServices(); } catch (_e) { services = null; }
      }
      return services;
    }

    function getToolsService() {
      var s = getServices();
      return (s && s.tools) || null;
    }

    function getWorkspace() {
      try {
        var w = (typeof api.getWorkspace === 'function') ? api.getWorkspace() : null;
        if (w && typeof w === 'object') return w;
      } catch (_e) {}
      var s = getServices();
      return { activeWorkspaceId: (s && s.workspace && s.workspace.currentId) || 'default', workspaces: [] };
    }

    function activeWorkspaceId() {
      var w = getWorkspace();
      var raw = (w && typeof w.activeWorkspaceId === 'string' && w.activeWorkspaceId) || 'default';
      if (raw !== 'agent-files') lastWritableWorkspaceId = raw;
      return raw === 'agent-files' ? (lastWritableWorkspaceId || 'default') : raw;
    }

    function setActiveWorkspace(id) {
      var ws = String(id == null ? '' : id);
      if (!ws) return false;
      try {
        if (api && typeof api.setActiveWorkspace === 'function') {
          return api.setActiveWorkspace(ws) === true;
        }
      } catch (_e) {}
      return false;
    }

    function listTools() {
      try {
        var list = (typeof api.listTools === 'function') ? api.listTools() : [];
        return Array.isArray(list) ? list : [];
      } catch (_e) { return []; }
    }

    function hasTool(id) {
      var list = listTools();
      for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === id) return true;
      return false;
    }

    /*
     * ctx: { sessionId, agentId, depth, actor, origin, signal, ... }
     * 不给 agent 传 approved:true；审批/策略全部由 devtool 处理。
     */
    async function callTool(id, args, ctx) {
      if (typeof id !== 'string' || !id) throw AG.makeError(AG.ERR.EINVAL, '工具 id 必须是非空字符串');
      var c = {};
      if (ctx && typeof ctx === 'object') {
        ['sessionId', 'agentId', 'depth', 'actor', 'origin', 'signal', 'requestId', 'runId', 'callId', 'jobId', 'background', 'spaceId', 'workspaceRoot', 'workspaceGrants', 'topEvalAllowed'].forEach(function (k) {
          if (ctx[k] !== undefined) c[k] = ctx[k];
        });
      }
      if (!c.actor) c.actor = 'agent';
      if (!c.origin) c.origin = c.depth > 0 ? 'subagent' : 'agent';
      try {
        return await api.callTool(id, args || {}, c);
      } catch (err) {
        throw AG.asError(err);
      }
    }

    /*
     * 把 agent 原生工具注册进 devtool 的 Tools，从而审批/审计统一。
     * 只应在用户显式启动 agent 之后调用；重复启动时覆盖注册。
     */
    function registerNativeTool(def) {
      var tools = getToolsService();
      if (!tools || typeof tools.register !== 'function') {
        throw AG.makeError(AG.ERR.EIO, 'devtool Tools 服务不可用，无法注册 agent 工具');
      }
      return tools.register(def);
    }

    function unregisterNativeTool(id) {
      var tools = getToolsService();
      if (tools && typeof tools.unregister === 'function') return tools.unregister(id);
      return false;
    }

    function hasNativeTool(id) {
      var tools = getToolsService();
      return !!(tools && typeof tools.has === 'function' && tools.has(id));
    }

    /*
     * 写 devtool 的“运行日志”工作区（logs）。只做转发，不自己落盘；
     * 找不到 logs 服务时返回 false，调用方不能因此让工具失败。
     */
    function appendLog(kind, entry) {
      try {
        var s = getServices();
        var logs = (s && s.logs) || null;
        if (logs && typeof logs.append === 'function') {
          logs.append(kind, entry);
          return true;
        }
      } catch (_eLog) {}
      return false;
    }

    /*
     * 记录“未进入 devtool Tools”的拒绝（如 catalog prepare 阶段的 EROOT/权限/只读拒绝），
     * 让 devtool 审计里也有 decision:"denied" + 目标 ws/path + 调用者/session。
     * 只转发结构化定位字段与错误码，参数内容/写入片段不传给审计；失败绝不影响调用结果。
     */
    function recordDenied(info) {
      try {
        if (!api || typeof api.auditDenied !== 'function') return false;
        var i = (info && typeof info === 'object') ? info : {};
        var c = (i.ctx && typeof i.ctx === 'object') ? i.ctx : {};
        var err = i.error || {};
        var args = (i.args && typeof i.args === 'object' && !Array.isArray(i.args)) ? i.args : {};
        var target = {};
        ['ws', 'path', 'outputPath', 'from', 'to', 'dir'].forEach(function (k) {
          if (typeof args[k] === 'string' && args[k]) target[k] = args[k].slice(0, 300);
        });
        var req = {
          tool: (typeof i.toolId === 'string' && i.toolId) ? i.toolId : 'unknown',
          risk: (typeof i.risk === 'string' && i.risk) ? i.risk : 'write',
          actor: typeof c.actor === 'string' ? c.actor : 'agent',
          origin: typeof c.origin === 'string' ? c.origin : ((typeof c.depth === 'number' && c.depth > 0) ? 'subagent' : 'agent'),
          sessionId: typeof c.sessionId === 'string' ? c.sessionId : undefined,
          agentId: typeof c.agentId === 'string' ? c.agentId : undefined,
          depth: c.depth,
          requestId: typeof c.requestId === 'string' ? c.requestId : undefined,
          error: (err && typeof err.code === 'string' && err.code) ? err.code : 'EINVAL',
          errorMessage: (err && err.message != null) ? String(err.message).slice(0, 240) : undefined,
          reason: (err && typeof err.reason === 'string') ? err.reason : undefined,
          approval: typeof i.approval === 'string' && i.approval ? i.approval : 'precheck',
          policy: typeof i.policy === 'string' ? i.policy : undefined,
          target: target
        };
        var out = api.auditDenied(req);
        if (out && typeof out.then === 'function') out.then(function () {}, function () {});
        return true;
      } catch (_eDenied) { return false; }
    }

    return {
      api: api,
      getServices: getServices,
      getToolsService: getToolsService,
      getWorkspace: getWorkspace,
      setActiveWorkspace: setActiveWorkspace,
      activeWorkspaceId: activeWorkspaceId,
      listTools: listTools,
      hasTool: hasTool,
      callTool: callTool,
      registerNativeTool: registerNativeTool,
      unregisterNativeTool: unregisterNativeTool,
      hasNativeTool: hasNativeTool,
      log: appendLog,
      recordDenied: recordDenied
    };
  }

  async function waitForDevtool(options) {
    options = options || {};
    var timeoutMs = Number(options.timeoutMs) >= 0 ? Number(options.timeoutMs) : 15000;
    var intervalMs = Math.max(30, Number(options.intervalMs) || 120);
    var started = Date.now();
    for (;;) {
      if (typeof window !== 'undefined' && window.__DEVTOOL_V2__) return window.__DEVTOOL_V2__;
      if (Date.now() - started >= timeoutMs) {
        throw AG.makeError(AG.ERR.ETIMEOUT, '等待 devtool 启动超时（' + timeoutMs + 'ms）');
      }
      await AG.sleep(intervalMs);
    }
  }

  AG.createHost = createHost;
  AG.waitForDevtool = waitForDevtool;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
