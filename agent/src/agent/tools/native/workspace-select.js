(function (AG) {
  'use strict';

  /*
   * A2.1 工作区切换：用户必须先在本会话开启“允许切换工作区”。
   * 授权存 session.meta.agentWorkspaceSwitch，默认关；子代理永不开放。
   * 工具本身仍走 devtool Tools 的审批/审计；这里只调用 devtool 新增的公开 API。
   */

  function isSubagent(ctx) {
    return !!(ctx && (ctx.origin === 'subagent' || (typeof ctx.depth === 'number' && ctx.depth > 0)));
  }

  function createWorkspaceSelectTools(options) {
    options = options || {};
    var ref = options.workspaceRef || { service: null };
    var host = options.host;

    return [
      {
        id: 'workspace.select',
        title: '切换工作区',
        group: '工作区',
        risk: 'write',
        description: '切换 devtool 当前工作区。必须由用户先在当前会话开启工作区切换授权；不能切到 _self/agent-files；工具调用仍经过审批策略。切换后后续 workspace_* 工具使用新工作区。',
        input: {
          type: 'object',
          properties: {
            workspaceId: { type: 'string', required: true }
          }
        },
        run: async function (args, ctx) {
          throw AG.makeError(AG.ERR.EUNSUPPORTED, '2.1.0 起不再允许 Agent 切换顶层空间；请在会话级选择工作区根', {
            reason: 'workspace_switch_disabled'
          });
          args = args || {};
          if (isSubagent(ctx)) {
            throw AG.makeError(AG.ERR.EINVAL, '子代理不能切换工作区', { reason: 'subagent_forbidden' });
          }
          var sessionId = ctx && ctx.sessionId;
          if (!sessionId) throw AG.makeError(AG.ERR.EINVAL, '缺少 sessionId');
          var service = ref.service;
          if (!service || typeof service.getWorkspaceSwitch !== 'function') {
            throw AG.makeError(AG.ERR.EIO, '工作区切换授权服务未就绪');
          }
          var allowed = await service.getWorkspaceSwitch(sessionId);
          if (!allowed) {
            throw AG.makeError(AG.ERR.EINVAL, '用户尚未在本会话开启工作区切换授权', {
              reason: 'workspace_switch_not_granted'
            });
          }
          var target = typeof args.workspaceId === 'string' ? args.workspaceId.trim() : '';
          if (!target) throw AG.makeError(AG.ERR.EINVAL, 'workspaceId 必须是非空字符串');
          if (target === '_self' || target === 'agent-files') {
            throw AG.makeError(AG.ERR.EINVAL, '不能切换到受限工作区: ' + target, { reason: 'workspace_restricted' });
          }
          var info = host && typeof host.getWorkspace === 'function' ? (host.getWorkspace() || {}) : {};
          var list = Array.isArray(info.workspaces) ? info.workspaces : [];
          try {
            var services = host && typeof host.getServices === 'function' ? host.getServices() : null;
            var wsService = services && services.workspace;
            if (wsService && typeof wsService.listWorkspaces === 'function') {
              var live = await wsService.listWorkspaces({ includeSelf: true });
              if (Array.isArray(live)) list = live;
            }
          } catch (_eList) {}
          var found = null;
          for (var i = 0; i < list.length; i++) {
            if (list[i] && String(list[i].id) === target) { found = list[i]; break; }
          }
          if (!found) throw AG.makeError(AG.ERR.ENOENT, '工作区不存在: ' + target, { id: target });
          if (String(info.activeWorkspaceId || '') === target) {
            return { ok: true, workspaceId: target, name: found.name || target, unchanged: true };
          }
          if (!host || typeof host.setActiveWorkspace !== 'function') {
            throw AG.makeError(AG.ERR.EUNSUPPORTED, '当前 devtool 不支持切换工作区');
          }
          var changed = host.setActiveWorkspace(target);
          if (!changed) {
            throw AG.makeError(AG.ERR.EUNSUPPORTED, '当前 devtool 版本不支持切换工作区，请更新 devtool');
          }
          return {
            ok: true,
            workspaceId: target,
            name: found.name || target,
            note: '已在宿主切换工作区；当前会话后续工作区工具会使用新工作区。'
          };
        }
      }
    ];
  }

  AG.createWorkspaceSelectTools = createWorkspaceSelectTools;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
