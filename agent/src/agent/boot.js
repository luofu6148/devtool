(function (AG) {
  'use strict';

  /*
   * Agent 显式启动入口。JSON 包安装/模块注入本身不执行任何 run；
   * 只有 devtool 的 Agent 入口调用 AG.startAgent() 才创建 store/service/UI。
   *
   * 生命周期：
   *   JSON 安装 -> 校验 -> 显式启动 -> startAgent()
   *   startAgent() 创建 session/settings/store，注册 9 个原生工具到 devtool，
   *   创建 service 并挂载 UI；不自动向模型发请求。
   */

  var ERR = AG.ERR;
  var DEFAULT_PROVIDER_TIMEOUT_MS = 300000;
  var DEEPSEEK_DEFAULT_MAX_OUTPUT = 256000;
  var DEEPSEEK_DEFAULT_CONTEXT = 1048576;

  function looksLikeDeepSeek(config) {
    if (!config) return false;
    return /deepseek/i.test(String(config.providerName || '') + ' ' + String(config.baseUrl || ''));
  }

  function reasoningExtra(config) {
    if (!looksLikeDeepSeek(config)) return null;
    var mode = String((config && config.reasoningMode) || 'auto');
    if (mode === 'off') return { thinking: { type: 'disabled' } };
    if (mode === 'low' || mode === 'high' || mode === 'max') {
      return { thinking: { type: 'enabled' }, reasoning_effort: mode };
    }
    return null;
  }

  function createProviderManager(options) {
    options = options || {};
    var settings = options.settings;
    var factory = options.providerFactory || AG.createOpenAIProvider;
    var state = {
      config: null,
      provider: null,
      extraBody: null,
      loadedAt: 0
    };

    async function reload() {
      if (!settings) throw AG.makeError(ERR.EINVAL, 'ProviderManager 需要 settings store');
      var snap = await settings.getSnapshot();
      var config = snap.provider;
      var key = await settings.getApiKey('provider', config.baseUrl);
      var provider = null;
      if (config.baseUrl && config.model) {
        var providerConfig = {
          baseUrl: config.baseUrl,
          apiKey: key || '',
          model: config.model,
          timeoutMs: options.timeoutMs === undefined ? DEFAULT_PROVIDER_TIMEOUT_MS : options.timeoutMs
        };
        var extra = reasoningExtra(config);
        if (extra) providerConfig.extraBody = extra;
        provider = factory(providerConfig);
        state.extraBody = extra || null;
      } else {
        state.extraBody = null;
      }
      state.config = config;
      state.provider = provider;
      state.loadedAt = Date.now();
      return provider;
    }

    function current() {
      return state.provider;
    }
    function config() {
      return state.config ? AG.cloneJson(state.config) : null;
    }
    function supportsImages() {
      return !!(state.config && state.config.supportsImages === true);
    }
    function maxImagesPerRequest() {
      if (state.config && state.config.maxImagesPerRequest !== undefined && state.config.maxImagesPerRequest !== null) {
        var n = Number(state.config.maxImagesPerRequest);
        if (isFinite(n) && n > 0) return Math.max(1, Math.min(32, Math.floor(n)));
      }
      return null;
    }
    function ready() {
      return !!(state.config && state.config.baseUrl && state.config.model && state.provider);
    }
    function model() {
      return state.config ? state.config.model : '';
    }
    function providerName() {
      return (state.config && state.config.providerName) || 'openai-compatible';
    }
    function maxOutputTokens() {
      if (state.config && state.config.maxOutputTokens !== undefined && state.config.maxOutputTokens !== null) {
        return Number(state.config.maxOutputTokens);
      }
      return looksLikeDeepSeek(state.config) ? DEEPSEEK_DEFAULT_MAX_OUTPUT : null;
    }
    function contextWindow() {
      if (state.config && state.config.contextWindow !== undefined && state.config.contextWindow !== null) {
        return Number(state.config.contextWindow);
      }
      return looksLikeDeepSeek(state.config) ? DEEPSEEK_DEFAULT_CONTEXT : null;
    }
    function temperature() {
      return (state.config && typeof state.config.temperature === 'number') ? state.config.temperature : undefined;
    }
    function extraBody() {
      return state.extraBody ? AG.cloneJson(state.extraBody) : null;
    }
    function reasoningReplay() {
      return looksLikeDeepSeek(state.config);
    }

    async function discoveryProvider() {
      if (!settings) throw AG.makeError(ERR.EINVAL, 'ProviderManager 需要 settings store');
      var snap = await settings.getSnapshot();
      var config = snap.provider || null;
      if (!config || !config.baseUrl) return null;
      var key = await settings.getApiKey('provider', config.baseUrl);
      return factory({
        baseUrl: config.baseUrl,
        apiKey: key || '',
        model: config.model || '',
        timeoutMs: options.timeoutMs === undefined ? DEFAULT_PROVIDER_TIMEOUT_MS : options.timeoutMs
      });
    }

    return {
      reload: reload,
      discoveryProvider: discoveryProvider,
      current: current,
      config: config,
      supportsImages: supportsImages,
      maxImagesPerRequest: maxImagesPerRequest,
      ready: ready,
      model: model,
      providerName: providerName,
      maxOutputTokens: maxOutputTokens,
      contextWindow: contextWindow,
      reasoningReplay: reasoningReplay,
      temperature: temperature,
      extraBody: extraBody
    };
  }

  async function startAgent(options) {
    options = options || {};
    if (AG._runtime) {
      try { if (AG._runtime.ui && typeof AG._runtime.ui.open === 'function') AG._runtime.ui.open(); } catch (_e) {}
      return AG._runtime;
    }

    var host = options.host || AG.createHost({ api: options.api || (typeof window !== 'undefined' ? window.__DEVTOOL_V2__ : null) });
    var ownsStore = !options.store;
    var ownsSettings = !options.settings;
    var store = options.store;
    if (!store) {
      store = AG.createSessionStore({ backend: options.sessionBackend || 'idb', dbName: options.sessionDbName });
      await store.open();
    } else if (typeof store.open === 'function') {
      await store.open();
    }

    var settings = options.settings;
    if (!settings) {
      settings = AG.createSettingsStore({ backend: options.settingsBackend || 'idb', dbName: options.settingsDbName });
    }
    await settings.open();

    var providerManager = createProviderManager({
      settings: settings,
      providerFactory: options.providerFactory,
      timeoutMs: options.providerTimeoutMs
    });
    await providerManager.reload();

    // 原生工具接入 devtool Tools；审批/审计仍由 devtool 统一处理。
    var nativeResult = { defs: [], registered: [], missing: AG.AGENT_NATIVE_TOOL_IDS || [], complete: false };
    var nativeRegistered = false;
    var jobRef = { manager: null };
    var subagentRef = { manager: null };
    var workspaceRef = { service: null };
    var serviceRef = { service: null };
    if (options.registerNativeTools !== false && typeof AG.registerAgentNativeTools === 'function') {
      nativeResult = AG.registerAgentNativeTools({
        host: host,
        store: store,
        jobRef: jobRef,
        subagentRef: subagentRef,
        workspaceRef: workspaceRef,
        serviceRef: serviceRef,
        getApiKey: function () { return settings.getApiKey('web'); },
        supportsImages: function () { return providerManager.supportsImages(); },
        fetchImpl: options.fetchImpl,
        getOriginalQuestion: options.getOriginalQuestion,
        webBaseUrl: options.webBaseUrl,
        webTimeoutMs: options.webTimeoutMs,
        webMinIntervalMs: options.webMinIntervalMs
      });
      nativeRegistered = true;
      nativeResult.askUser = (host && typeof host.hasTool === 'function') ? host.hasTool('ask_user') : true;
      if (nativeResult.askUser === false) nativeResult.complete = false;
    }

    var tools = options.tools;
    if (!tools) {
      var defs = (typeof AG.AGENT_TOOL_DEFS !== 'undefined') ? AG.AGENT_TOOL_DEFS.slice() : [];
      if (Array.isArray(AG.AGENT_EXTRA_TOOL_DEFS)) defs = defs.concat(AG.AGENT_EXTRA_TOOL_DEFS);
      tools = AG.createToolRegistry({
        host: host,
        defs: defs,
        startBackgroundJob: function (spec) {
          if (!jobRef.manager) {
            throw AG.makeError(AG.ERR.EIO, '后台 job 管理器未就绪');
          }
          return jobRef.manager.submitToolJob(spec);
        }
      });
    }

    /*
     * 开发者模式（会话级持久化，默认关）：只门控宿主顶层执行，不是第二套审批。
     * 状态在 session.meta.developerMode；仅当存在开启且未归档的根/普通会话时，
     * 才把 runtime.topEval 注册到工具表（模型请求仍按每轮 run 白名单逐会话裁剪）；
     * 顶层工具与编辑器顶层执行同一个 window.top 目标；子代理/队友始终不得使用。
     */
    var topLevelRegistered = false;
    var topLevelNativeDef = (typeof AG.createTopLevelNativeDef === 'function')
      ? AG.createTopLevelNativeDef({
        // 只认 loop 生成的当前 run 白名单；直接调用原生工具也必须带 ctx.topEvalAllowed。
        getEnabled: function (ctx) { return !!(ctx && ctx.topEvalAllowed === true); },
        window: (options.topWindow !== undefined) ? options.topWindow : (typeof window !== 'undefined' ? window : null)
      })
      : null;
    var topLevelCatalogDef = (typeof AG.createTopLevelCatalogDef === 'function') ? AG.createTopLevelCatalogDef() : null;

    function addTopLevelTool() {
      if (topLevelRegistered) return;
      if (!topLevelNativeDef || !topLevelCatalogDef) {
        throw AG.makeError(AG.ERR.EIO, '宿主顶层执行模块未加载（AG.createTopLevelNativeDef 缺失）');
      }
      if (typeof tools.add !== 'function' || typeof tools.remove !== 'function') {
        throw AG.makeError(AG.ERR.EIO, '当前工具注册表不支持动态添加顶层执行工具');
      }
      var catalogAdded = false;
      try {
        if (!tools.resolve(AG.TOP_LEVEL_TOOL_ID)) {
          tools.add(topLevelCatalogDef);
          catalogAdded = true;
        }
        if (!host || typeof host.registerNativeTool !== 'function') {
          throw AG.makeError(AG.ERR.EIO, '宿主不提供 registerNativeTool，无法注册顶层执行工具');
        }
        host.registerNativeTool(topLevelNativeDef);
        topLevelRegistered = true;
      } catch (eAdd) {
        if (catalogAdded) {
          try { tools.remove(AG.TOP_LEVEL_TOOL_ID); } catch (_eRemove) {}
        }
        try { if (host && typeof host.unregisterNativeTool === 'function') host.unregisterNativeTool(AG.TOP_LEVEL_TOOL_ID); } catch (_eUnreg) {}
        throw eAdd;
      }
    }

    function removeTopLevelTool() {
      if (tools && typeof tools.remove === 'function') {
        try { tools.remove(AG.TOP_LEVEL_TOOL_ID); } catch (_eRemove) {}
      }
      if (host && typeof host.unregisterNativeTool === 'function') {
        try { host.unregisterNativeTool(AG.TOP_LEVEL_TOOL_ID); } catch (_eUnreg) {}
      }
      topLevelRegistered = false;
    }

    var loopOptions = Object.assign({
      maxEmptyRetries: 2,
      maxResourceRetries: 2,
      maxContinuations: 2
    }, options.loopOptions || {});

    var service = AG.createAgentService({
      store: store,
      tools: tools,
      host: host,
      provider: function () { return providerManager.current(); },
      providerName: providerManager.providerName(),
      model: providerManager.model(),
      maxOutputTokens: providerManager.maxOutputTokens(),
      contextWindow: providerManager.contextWindow(),
      supportsImages: providerManager.supportsImages(),
      maxImagesPerRequest: providerManager.maxImagesPerRequest(),
      reasoningReplay: providerManager.reasoningReplay(),
      temperature: providerManager.temperature(),
      extraBody: providerManager.extraBody(),
      getGlobalInstructions: function () { return settings.getGlobalInstructions(); },
      /*
       * 删除会话（含级联子树）时先清理页内 job / 内存子代理任务与 owner；
       * 管理器在 service 创建之后才赋值，这里闭包读取 refs，调用时已就绪。
       */
      cleanupSessionRuntime: async function (sessionIds) {
        var ids = Array.isArray(sessionIds) ? sessionIds.map(String) : [];
        if (!ids.length) return;
        try {
          if (jobRef.manager && typeof jobRef.manager.cancelSessionJobs === 'function') {
            jobRef.manager.cancelSessionJobs(ids);
          }
        } catch (_eCleanJobs) {}
        try {
          if (subagentRef.manager && typeof subagentRef.manager.discardSessions === 'function') {
            subagentRef.manager.discardSessions(ids);
          }
        } catch (_eCleanSubs) {}
      },
      instructionMaxBytes: options.instructionMaxBytes,
      compactionOptions: options.compactionOptions,
      loopOptions: loopOptions,
      autoTitle: options.autoTitle,
      subagentDigestDelayMs: options.subagentDigestDelayMs,
      subagentDigestRetryMs: options.subagentDigestRetryMs,
      maxConsecutiveWakes: options.maxConsecutiveWakes
    });

    var jobManager = null;
    workspaceRef.service = service;
    serviceRef.service = service;
    if (typeof AG.createAgentJobManager === 'function') {
      jobManager = AG.createAgentJobManager({
        host: host,
        tools: tools,
        getService: function () { return service; },
        pollMs: options.jobPollMs
      });
      jobRef.manager = jobManager;
    }

    var subagentManager = null;
    if (typeof AG.createSubagentManager === 'function') {
      subagentManager = AG.createSubagentManager({
        store: store,
        service: service,
        maxDepth: options.maxSubagentDepth,
        maxChildrenPerParent: options.maxSubagentChildren,
        maxTurnsPerChild: options.maxSubagentTurns,
        maxMessagesPerSession: options.maxAgentMessages,
        maxMessageChars: options.maxAgentMessageChars,
        timeBudgetMs: options.subagentTimeBudgetMs,
        tokenBudget: options.subagentTokenBudget
      });
      subagentRef.manager = subagentManager;
    }

    var runtime = {
      host: host,
      store: store,
      settings: settings,
      tools: tools,
      service: service,
      jobManager: jobManager,
      subagentManager: subagentManager,
      providerManager: providerManager,
      nativeTools: nativeResult,
      nativeRegistered: nativeRegistered,
      options: options,
      ui: null,
      startedAt: Date.now()
    };

    /*
     * runtime.topEval 的原生实现与 catalog 在启动时注册到工具层（若模块存在），
     * 之后不再随会话开关动态增删：这样即使在运行中切换开关，模型旧白名单里的
     * 调用仍会进入 registry 执行门得到 EAPPROVAL/developer_mode_required，
     * 而不是因为工具名消失变成 ENOENT“未知工具”。可见性完全由每轮 run 的
     * 模型工具过滤（loop）+ 执行白名单（ctx.topEvalAllowed）+ 执行前复核决定，
     * 默认关闭时任何会话/子代理都不会在模型工具列表里看到它。
     */
    try { addTopLevelTool(); } catch (_eTopReg) { removeTopLevelTool(); }

    async function readSnapshot() {
      var snapshot = await settings.getSnapshot();
      snapshot.providerReady = providerManager.ready();
      snapshot.providerName = providerManager.providerName();
      snapshot.missing = snapshot.missing || [];
      snapshot.topLevelToolRegistered = topLevelRegistered === true;
      return snapshot;
    }

    async function applySettings() {
      await providerManager.reload();
      service.configure({
        provider: function () { return providerManager.current(); },
        providerName: providerManager.providerName(),
        model: providerManager.model(),
        maxOutputTokens: providerManager.maxOutputTokens(),
        contextWindow: providerManager.contextWindow(),
        supportsImages: providerManager.supportsImages(),
        maxImagesPerRequest: providerManager.maxImagesPerRequest(),
        reasoningReplay: providerManager.reasoningReplay(),
        temperature: providerManager.temperature(),
        extraBody: providerManager.extraBody()
      });
      var snapshot = await readSnapshot();
      try { service.emit('settings:update', snapshot); } catch (_e) {}
      return snapshot;
    }

    async function saveProviderConfig(patch) {
      await settings.saveProviderConfig(patch);
      return applySettings();
    }

    async function setApiKey(scope, key, baseUrl) {
      await settings.setApiKey(scope, key, baseUrl);
      return applySettings();
    }

    async function clearApiKey(scope, baseUrl) {
      await settings.clearApiKey(scope, baseUrl);
      return applySettings();
    }

    async function removeProviderApi(baseUrl) {
      await settings.removeProviderApi(baseUrl);
      return applySettings();
    }

    async function getSettingsSnapshot() {
      return readSnapshot();
    }

    async function saveGlobalInstructions(text) {
      await settings.saveGlobalInstructions(text);
      var snapshot = await readSnapshot();
      try { service.emit('settings:update', snapshot); } catch (_eInstr) {}
      return snapshot;
    }

    function providerErrorInfo(ae) {
      var error = { code: ae.code || ERR.EPROVIDER, message: ae.message || String(ae) };
      if (typeof ae.status === 'number') error.status = ae.status;
      if (typeof ae.category === 'string') error.category = ae.category;
      if (ae.providerError && typeof ae.providerError === 'object') error.providerError = ae.providerError;
      if (typeof ae.requestId === 'string') error.requestId = ae.requestId;
      if (typeof ae.retryAfterMs === 'number') error.retryAfterMs = ae.retryAfterMs;
      return error;
    }

    async function testProvider() {
      var p = providerManager.current();
      if (!p || typeof p.listModels !== 'function') {
        return { ok: false, error: { code: ERR.EPROVIDER, message: '尚未配置模型 Provider（Base URL 与模型名必填）' } };
      }
      var t0 = Date.now();
      try {
        var r = await p.listModels({});
        return { ok: true, models: (r && r.models) || [], latencyMs: Date.now() - t0 };
      } catch (e) {
        var ae = AG.asError(e);
        return {
          ok: false,
          latencyMs: Date.now() - t0,
          error: providerErrorInfo(ae)
        };
      }
    }

    async function discoverModels() {
      var t0 = Date.now();
      try {
        var p = await providerManager.discoveryProvider();
        if (!p || typeof p.listModels !== 'function') {
          return { ok: false, error: { code: ERR.EPROVIDER, message: '请先保存 Base URL 再自动探测模型' } };
        }
        var r = await p.listModels({});
        return { ok: true, models: (r && r.models) || [], latencyMs: Date.now() - t0 };
      } catch (e) {
        var ae = AG.asError(e);
        return { ok: false, latencyMs: Date.now() - t0, error: providerErrorInfo(ae) };
      }
    }

    // 供设置页/调试使用的受限快照：不返回 API Key；runtime.settings 仍可内部读取。
    runtime.applySettings = applySettings;
    runtime.saveProviderConfig = saveProviderConfig;
    runtime.setApiKey = setApiKey;
    runtime.clearApiKey = clearApiKey;
    runtime.removeProviderApi = removeProviderApi;
    runtime.getSettingsSnapshot = getSettingsSnapshot;
    runtime.saveGlobalInstructions = saveGlobalInstructions;
    runtime.getInstructions = function (sessionId) {
      return service.getInstructions(sessionId);
    };
    runtime.testProvider = testProvider;
    runtime.discoverModels = discoverModels;
    runtime.applyLoopOptions = function (patch) {
      if (!AG.isPlainObject(patch)) throw AG.makeError(ERR.EINVAL, 'loopOptions 必须是对象');
      service.configure({ loopOptions: patch });
      return service.getRuntime().loopOptions;
    };
    runtime.getContext = function (sessionId, overrides) {
      return service.getContext(sessionId, overrides);
    };
    runtime.compactContext = function (sessionId, compactOpts) {
      return service.compact(sessionId, compactOpts);
    };
    runtime.getContextBudget = function (overrides) {
      return service.getContextBudget(overrides);
    };
    runtime.applyCompactionOptions = function (patch) {
      if (!AG.isPlainObject(patch)) throw AG.makeError(ERR.EINVAL, 'compactionOptions 必须是对象');
      service.configure({ compactionOptions: patch });
      return AG.cloneJson(service.getRuntime().compactionOptions || {});
    };
    runtime.cancelSubagent = function (jobId, cancelOpts) {
      if (!subagentManager) throw AG.makeError(ERR.EIO, '子代理管理器未就绪');
      return subagentManager.cancel(jobId, cancelOpts);
    };
    runtime.getWorkspaceBinding = function (sessionId, opts) {
      return service.getWorkspaceBinding(sessionId, opts);
    };
    runtime.setWorkspaceBinding = function (sessionId, binding) {
      return service.setWorkspaceBinding(sessionId, binding);
    };
    runtime.getWorkspaceGrants = function (sessionId) {
      return service.getWorkspaceGrants(sessionId);
    };
    runtime.addWorkspaceGrant = function (sessionId, grant) {
      return service.addWorkspaceGrant(sessionId, grant);
    };
    runtime.removeWorkspaceGrant = function (sessionId, grant) {
      return service.removeWorkspaceGrant(sessionId, grant);
    };
    runtime.listWorkspaceOptions = async function () {
      var services = host && typeof host.getServices === 'function' ? host.getServices() : null;
      var ws = services && services.workspace;
      if (!ws || typeof ws.listWorkspaces !== 'function') {
        throw AG.makeError(ERR.EIO, 'workspace 服务不可用');
      }
      var list = await ws.listWorkspaces({ includeSelf: true });
      return (Array.isArray(list) ? list : []).map(function (w) {
        var id = w && w.id ? String(w.id) : '';
        return {
          id: id,
          name: (w && w.name) ? String(w.name) : id,
          selectable: id !== '_self' && id !== 'agent-files' && id !== 'logs',
          special: id === '_self' || id === 'agent-files' || id === 'logs',
          readOnly: id === 'agent-files' || id === '_self'
        };
      });
    };
    runtime.listWorkspaceDirectories = async function (spaceId, path) {
      var services = host && typeof host.getServices === 'function' ? host.getServices() : null;
      var ws = services && services.workspace;
      if (!ws || typeof ws.list !== 'function' || typeof ws.stat !== 'function') {
        throw AG.makeError(ERR.EIO, 'workspace 服务不可用');
      }
      var id = String(spaceId == null ? '' : spaceId);
      if (!id) throw AG.makeError(ERR.EINVAL, '缺少 spaceId');
      var p = String(path == null || path === '' ? '/' : path);
      var st = await ws.stat(id, p);
      if (!st || st.type !== 'dir') throw AG.makeError(ERR.EINVAL, '路径不是目录: ' + p);
      var nodes = await ws.list(id, p);
      var dirs = (Array.isArray(nodes) ? nodes : []).filter(function (n) {
        return n && n.type === 'dir';
      }).map(function (n) {
        return { path: n.path, name: n.name };
      });
      return { spaceId: id, path: st.path || p, dirs: dirs };
    };
    runtime.createWorkspaceDirectory = async function (spaceId, path) {
      var services = host && typeof host.getServices === 'function' ? host.getServices() : null;
      var ws = services && services.workspace;
      if (!ws || typeof ws.mkdir !== 'function') throw AG.makeError(ERR.EIO, 'workspace 服务不可用');
      var id = String(spaceId == null ? '' : spaceId);
      if (!id) throw AG.makeError(ERR.EINVAL, '缺少 spaceId');
      if (id === '_self' || id === 'agent-files' || id === 'logs') {
        throw AG.makeError(ERR.EINVAL, '特殊空间不能作为普通工作区: ' + id);
      }
      return await ws.mkdir(id, path);
    };
    /*
     * 会话级子代理执行设置：转发 service。
     * - getSubagentSettings 对根读自身 meta；子代理/队友读根会话并带 inherited:true；
     * - setSubagentSettings 原子合并 metaPatch 并拒绝子代理/归档/未知字段；
     * - 返回值与 setDeveloperMode 风格一致，附带 settings 与受限 snapshot。
     */
    runtime.getSubagentSettings = function (sessionId) {
      return service.getSubagentSettings(sessionId);
    };
    runtime.setSubagentSettings = async function (sessionId, patch) {
      var result = await service.setSubagentSettings(sessionId, patch);
      var snapshot = await readSnapshot();
      try { service.emit('settings:update', snapshot); } catch (_eSubSetEmit) {}
      return {
        ok: true,
        sessionId: (sessionId === undefined || sessionId === null) ? '' : String(sessionId),
        session: result.session,
        settings: result.settings,
        snapshot: snapshot
      };
    };
    runtime.getWorkspaceSwitch = function (sessionId) {
      return service.getWorkspaceSwitch(sessionId);
    };
    runtime.setWorkspaceSwitch = function (sessionId, enabled) {
      return service.setWorkspaceSwitch(sessionId, enabled);
    };

    /*
     * 会话级开发者模式：setDeveloperMode(sessionId, enabled)。
     * - 服务层用 metaPatch 原子写 session.meta.developerMode（保留工作区绑定/授权）；
     * - 子代理/归档会话由 service 拒绝；
     * - 成功写入 meta 后无需增删工具注册（工具层始终有执行门挡着）；仅当启动时
     *   顶层模块注册失败且本次为开启时再尝试一次，失败则回滚会话标记。
     */
    runtime.setDeveloperMode = async function (sessionId, enabled) {
      var sid = (sessionId === undefined || sessionId === null) ? '' : String(sessionId);
      if (!sid) throw AG.makeError(ERR.EINVAL, 'setDeveloperMode 需要 sessionId');
      var next = enabled === true;
      var updated = await service.setDeveloperMode(sid, next);
      if (next && !topLevelRegistered) {
        try {
          addTopLevelTool();
        } catch (eDev) {
          // 注册失败时回滚本会话标记，避免 UI 显示开启但运行时不可用。
          try { await service.setDeveloperMode(sid, false); } catch (_eRollback) {}
          throw eDev;
        }
      }
      var snapshot = await readSnapshot();
      try { service.emit('settings:update', snapshot); } catch (_eDevEmit) {}
      return {
        ok: true,
        sessionId: sid,
        developerMode: effectiveDeveloperModeResult(updated),
        session: updated,
        topLevelToolRegistered: topLevelRegistered === true,
        snapshot: snapshot
      };
    };
    function effectiveDeveloperModeResult(session) {
      if (!session || session.archived === true) return false;
      if (session.parentSessionId || (Number(session.depth) || 0) > 0 ||
          (session.meta && session.meta.subagent)) return false;
      return !!(session.meta && session.meta.developerMode === true);
    }
    runtime.getDeveloperMode = function (sessionId) {
      return service.getDeveloperMode(sessionId);
    };
    runtime._removeTopLevelTool = removeTopLevelTool;

    // 修复上次页面崩溃残留的 run；不自动续跑。
    try { await service.repairAll(); } catch (_eRepair) {}
    // 页面刷新后从持久会话重建队友任务（不自动启动新 run）。
    if (subagentManager && typeof subagentManager.hydrate === 'function') {
      try { await subagentManager.hydrate(); } catch (_eHydrate) {}
    }

    async function cleanupFailedStart() {
      try { if (subagentManager && typeof subagentManager.dispose === 'function') subagentManager.dispose(); } catch (_eSubs) {}
      try { if (jobManager && typeof jobManager.dispose === 'function') jobManager.dispose(); } catch (_eJobs) {}
      try { service.dispose(); } catch (_eSvc) {}
      try { removeTopLevelTool(); } catch (_eTop) {}
      if (nativeRegistered) {
        var ids = (AG.AGENT_NATIVE_TOOL_IDS || []).slice();
        for (var i = 0; i < ids.length; i++) {
          try { if (host && typeof host.unregisterNativeTool === 'function') host.unregisterNativeTool(ids[i]); } catch (_eT) {}
        }
      }
      if (ownsStore) { try { if (store && typeof store.close === 'function') await store.close(); } catch (_eStore) {} }
      if (ownsSettings) { try { if (settings && typeof settings.close === 'function') await settings.close(); } catch (_eSet) {} }
    }

    if (options.mountUI !== false) {
      if (typeof AG.mountAgentUI !== 'function') {
        await cleanupFailedStart();
        throw AG.makeError(ERR.EIO, 'agent UI 模块未加载（AG.mountAgentUI 缺失）');
      }
      try {
        runtime.ui = AG.mountAgentUI(runtime) || null;
      } catch (eUI) {
        await cleanupFailedStart();
        throw eUI;
      }
    }

    AG._runtime = runtime;
    AG._runtimeHandle = {
      nativeRegistered: nativeRegistered
    };
    return runtime;
  }

  async function stopAgent(options) {
    options = options || {};
    var runtime = AG._runtime;
    if (!runtime) return false;
    AG._runtime = null;
    try { if (runtime.ui && typeof runtime.ui.destroy === 'function') await runtime.ui.destroy(); } catch (_eUI) {}
    try { if (runtime.subagentManager && typeof runtime.subagentManager.dispose === 'function') runtime.subagentManager.dispose(); } catch (_eSubs) {}
    try { if (runtime.jobManager && typeof runtime.jobManager.dispose === 'function') runtime.jobManager.dispose(); } catch (_eJobs) {}
    try { if (runtime.service && typeof runtime.service.dispose === 'function') runtime.service.dispose(); } catch (_eS) {}
    try { if (typeof runtime._removeTopLevelTool === 'function') runtime._removeTopLevelTool(); } catch (_eTop) {}
    if (runtime.nativeRegistered) {
      var ids = (AG.AGENT_NATIVE_TOOL_IDS || []).slice();
      for (var i = 0; i < ids.length; i++) {
        try { if (runtime.host && typeof runtime.host.unregisterNativeTool === 'function') runtime.host.unregisterNativeTool(ids[i]); } catch (_eT) {}
      }
    }
    try { if (runtime.ui && typeof runtime.ui.close === 'function') runtime.ui.close(); } catch (_eC) {}
    try { if (runtime.store && typeof runtime.store.close === 'function') await runtime.store.close(); } catch (_eStore) {}
    try { if (runtime.settings && typeof runtime.settings.close === 'function') await runtime.settings.close(); } catch (_eSet) {}
    return true;
  }

  AG.createProviderManager = createProviderManager;
  AG.startAgent = startAgent;
  AG.stopAgent = stopAgent;
  AG.getRuntime = function () { return AG._runtime || null; };
  AG.bootDefaults = {
    PROVIDER_TIMEOUT_MS: DEFAULT_PROVIDER_TIMEOUT_MS
  };
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
