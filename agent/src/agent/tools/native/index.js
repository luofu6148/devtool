(function (AG) {
  'use strict';

  /*
   * 把 agent 原生工具注册进 devtool Tools，统一审批/审计。
   * 只应在用户显式启动 agent 后调用；重复启动会覆盖注册（tools.register 幂等覆盖）。
   */

  var NATIVE_IDS = Object.freeze([
    'workspace.spaces',
    'sandbox.run',
    'read_image',
    'screenshot.html',
    'web_search',
    'web_fetch',
    'todo_write',
    'get_goal',
    'create_goal',
    'update_goal',
    'job.list',
    'job.output',
    'job.kill',
    'subagent.spawn',
    'subagent.fork',
    'subagent.list',
    'subagent.wait',
    'subagent.stop',
    'send_message',
    'team.task.create',
    'team.task.list',
    'team.task.get',
    'team.task.update'
  ]);

  function createAgentNativeTools(options) {
    options = options || {};
    var host = options.host;
    if (!host) throw AG.makeError(AG.ERR.EINVAL, 'createAgentNativeTools 需要 host');
    var defs = [];
    if (typeof AG.createWorkspaceImageTools === 'function') {
      defs = defs.concat(AG.createWorkspaceImageTools({
        host: host,
        supportsImages: options.supportsImages
      }));
    }
    if (typeof AG.createScreenshotTools === 'function') {
      defs = defs.concat(AG.createScreenshotTools({
        host: host,
        supportsImages: options.supportsImages
      }));
    }
    if (typeof AG.createSandboxTools === 'function') {
      defs = defs.concat(AG.createSandboxTools({
        document: options.document,
        window: options.window,
        setTimeout: options.setTimeout,
        clearTimeout: options.clearTimeout,
        now: options.now
      }));
    }
    if (typeof AG.createWebTools === 'function') {
      var getKey = options.getApiKey;
      if (typeof getKey !== 'function') {
        getKey = function () {
          if (typeof options.apiKey === 'string' && options.apiKey) return options.apiKey;
          return '';
        };
      }
      defs = defs.concat(AG.createWebTools({
        getApiKey: getKey,
        baseUrl: options.webBaseUrl,
        fetchImpl: options.fetchImpl,
        getOriginalQuestion: options.getOriginalQuestion,
        timeoutMs: options.webTimeoutMs,
        minIntervalMs: options.webMinIntervalMs
      }));
    }
    if (typeof AG.createTaskTools === 'function') {
      defs = defs.concat(AG.createTaskTools({ store: options.store }));
    }
    if (typeof AG.createJobTools === 'function') {
      defs = defs.concat(AG.createJobTools({
        host: host,
        jobRef: options.jobRef
      }));
    }
    if (typeof AG.createSubagentTools === 'function') {
      defs = defs.concat(AG.createSubagentTools({
        host: host,
        subagentRef: options.subagentRef
      }));
    }
    if (typeof AG.createTeamTools === 'function') {
      defs = defs.concat(AG.createTeamTools({
        store: options.store,
        service: options.service,
        serviceRef: options.serviceRef
      }));
    }
    return defs;
  }

  function registerAgentNativeTools(options) {
    options = options || {};
    var host = options.host;
    if (!host || typeof host.registerNativeTool !== 'function') {
      throw AG.makeError(AG.ERR.EINVAL, 'registerAgentNativeTools 需要 host.registerNativeTool');
    }
    var defs = createAgentNativeTools(options);
    var registered = [];
    for (var i = 0; i < defs.length; i++) {
      var def = defs[i];
      if (!def || !def.id) continue;
      // 不覆盖 devtool 内置的 20 个工具之外的同名工具；这里只注册 agent 独有的工具。
      host.registerNativeTool(def);
      registered.push(def.id);
    }
    // 确认 catalog 里的原生工具是否都注册了（缺模块时尽早暴露，而不是模型调用后才发现）。
    var missing = NATIVE_IDS.filter(function (id) { return registered.indexOf(id) < 0; });
    return {
      defs: defs,
      registered: registered,
      missing: missing,
      complete: missing.length === 0
    };
  }

  AG.createAgentNativeTools = createAgentNativeTools;
  AG.registerAgentNativeTools = registerAgentNativeTools;
  AG.AGENT_NATIVE_TOOL_IDS = NATIVE_IDS;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
