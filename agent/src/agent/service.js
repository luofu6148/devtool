(function (AG) {
  'use strict';

  /*
   * AgentService：会话级运行管理。
   * - 同一会话串行；不同会话可由调用方并行推进（本层不做全局并发上限）。
   * - 每会话一个 active run + 一个内存队列（下一轮消息）。
   * - 状态/消息/工具结果全部写 session-store；Provider 配置可运行时更新。
   * - 不创建第二套审批：工具调用在 loop 里经 host.callTool -> devtool。
   */

  var ERR = AG.ERR;
  var DEFAULT_TITLE = '新会话';
  var DEFAULT_SUBAGENT_DIGEST_DELAY_MS = 40;
  var DEFAULT_SUBAGENT_DIGEST_RETRY_MS = 250;
  var DEFAULT_MAX_CONSECUTIVE_WAKES = 3;
  var DEFAULT_SUBAGENT_TOKEN_BUDGET = 0;
  var MIN_SUBAGENT_TIME_LIMIT_MS = 1000;
  var MAX_SUBAGENT_TIME_LIMIT_MS = 86400000;

  function normalizeSubagentTokenBudget(value) {
    if (value === undefined || value === null || value === '') return DEFAULT_SUBAGENT_TOKEN_BUDGET;
    var n = Number(value);
    if (!isFinite(n) || n < 0) return DEFAULT_SUBAGENT_TOKEN_BUDGET;
    return Math.floor(n);
  }

  function clone(v) { return v == null ? v : AG.cloneJson(v); }

  function mergeCompactionOptionPatch(current, patch) {
    var next = Object.assign({}, current || {});
    if (!AG.isPlainObject(patch)) return next;
    var hasRetainTokens = Object.prototype.hasOwnProperty.call(patch, 'retainTokens') &&
      patch.retainTokens !== undefined && patch.retainTokens !== null;
    var hasRetainRatio = Object.prototype.hasOwnProperty.call(patch, 'retainRatio') &&
      patch.retainRatio !== undefined && patch.retainRatio !== null;
    if (hasRetainTokens && hasRetainRatio) {
      throw AG.makeError(ERR.EINVAL, 'compactionOptions.retainTokens 与 retainRatio 互斥');
    }
    Object.keys(patch).forEach(function (k) { next[k] = patch[k]; });
    if (hasRetainTokens) delete next.retainRatio;
    else if (hasRetainRatio) delete next.retainTokens;
    return next;
  }

  function deriveTitle(content) {
    var s = String(content == null ? '' : content).replace(/\s+/g, ' ').trim();
    if (!s) return DEFAULT_TITLE;
    var chars = Array.from(s);
    if (chars.length <= 60) return s;
    return chars.slice(0, 60).join('') + '…';
  }

  function createAgentService(options) {
    options = options || {};
    var store = options.store;
    if (!store) throw AG.makeError(ERR.EINVAL, 'createAgentService 需要 session store');
    var host = options.host || null;
    var tools = options.tools || null;
    if (!tools) {
      if (!host) throw AG.makeError(ERR.EINVAL, 'createAgentService 需要 host 或 tools');
      tools = AG.createToolRegistry({ host: host, defs: AG.AGENT_TOOL_DEFS });
    }
    var listeners = Object.create(null);
    var activeRuns = new Map();
    var queues = new Map();
    var compactionSessions = new Set();
    /*
     * 统一 owner pending inbox（2.3）：
     * - 后台 job 完成通知、队友完成 digest、AI 互聊消息都进入同一个会话收件箱；
     * - 父会话运行中：由 loop 在下一模型 step 前（以及准备给出最终答复前）注入当前 run；
     * - 父会话空闲：当前整批 pending 合并成一次 wake run（默认延迟 subagentDigestDelayMs 去抖）；
     * - idle wake 受 maxConsecutiveWakes 限制（0=不限）；用户普通消息重置计数；
     * - 运行失败且通知尚未写入历史时保留重试；已写入历史或取消则不再重复投递。
     */
    var pendingInbox = new Map();
    var wakeCounts = new Map();
    /*
     * 非 done 结束的子代理（超时/取消/token 预算/自然失败）标记为 stopped：
     * 其收件箱只有显式 agent-message（队长/用户消息）才允许再唤醒，
     * 纯 job/队友完成通知保留但绝不自动启动 run。
     */
    var stoppedSessions = new Set();
    /*
     * 子代理 token 预算被显式配置且耗尽后，用户/队长显式唤醒可豁免该会话的
     * 累计 token 硬预算（默认 tokenBudget=0 时本来就不受限）。只由显式唤醒设置。
     */
    var budgetExemptSessions = new Set();
    var inboxDrainPromise = null;
    var inboxDrainRequested = false;
    var imageCache = new Map();
    var contextEngine = null;
    var disposed = false;
    var maxActiveRuns = Number(options.maxActiveRuns) > 0 ? Math.max(1, Math.floor(Number(options.maxActiveRuns))) : 3;
    var digestDelayRaw = Number(options.subagentDigestDelayMs);
    var subagentDigestDelayMs = (isFinite(digestDelayRaw) && digestDelayRaw >= 0)
      ? Math.floor(digestDelayRaw)
      : DEFAULT_SUBAGENT_DIGEST_DELAY_MS;
    var digestRetryRaw = Number(options.subagentDigestRetryMs);
    var subagentDigestRetryMs = (isFinite(digestRetryRaw) && digestRetryRaw > 0)
      ? Math.floor(digestRetryRaw)
      : DEFAULT_SUBAGENT_DIGEST_RETRY_MS;
    var maxWakesRaw = options.maxConsecutiveWakes;
    var maxConsecutiveWakes = DEFAULT_MAX_CONSECUTIVE_WAKES;
    if (maxWakesRaw !== undefined && maxWakesRaw !== null && maxWakesRaw !== '') {
      var maxWakesNum = Number(maxWakesRaw);
      if (isFinite(maxWakesNum) && maxWakesNum >= 0) maxConsecutiveWakes = Math.floor(maxWakesNum);
    }
    var autoTitle = options.autoTitle !== false;
    var loopOptions = Object.assign({}, options.loopOptions || {});
    /*
     * 子代理有效 token 预算（默认 0=不限；只有显式配置才启用硬预算）。
     * 只用于子代理 run；根会话不传预算、不受影响。manager 创建后会通过
     * setSubagentTokenBudget 把自身的 tokenBudget 同步过来，保证与续跑拒绝同一口径。
     */
    var subagentTokenBudget = normalizeSubagentTokenBudget(options.subagentTokenBudget);
    function setSubagentTokenBudget(value) {
      subagentTokenBudget = normalizeSubagentTokenBudget(value);
      return subagentTokenBudget;
    }
    function getSubagentTokenBudget() {
      return subagentTokenBudget;
    }
    var getGlobalInstructions = typeof options.getGlobalInstructions === 'function'
      ? options.getGlobalInstructions
      : function () { return ''; };
    var instructionMaxBytes = Number(options.instructionMaxBytes);
    if (!isFinite(instructionMaxBytes) || instructionMaxBytes <= 0) {
      instructionMaxBytes = Number(AG.INSTRUCTIONS_DEFAULT_MAX_BYTES) > 0
        ? Number(AG.INSTRUCTIONS_DEFAULT_MAX_BYTES)
        : 65536;
    } else {
      instructionMaxBytes = Math.floor(instructionMaxBytes);
    }
    var instructionsLoader = options.instructionsLoader || null;
    var instructionsState = new Map();
    /*
     * 开发者模式是会话级持久化状态：session.meta.developerMode（布尔，缺省 false）。
     * - 根/普通会话只能由用户开关；非归档时生效；
     * - 子代理/队友默认不继承；仅当根会话 developerMode===true 且
     *   meta.subagentInheritDeveloperMode===true 且根未归档时，有效值为 true
     *   （可出现在工具列表并执行，仍受审批/审计/审计策略约束）；
     * - 写入必须经 metaPatch 合并，不能覆盖已有工作区绑定/授权等 meta 字段；
     * - 运行时可见性另由 loop 的每轮 run 白名单与 registry 执行门共同保证。
     */
    var developerModeToggledSessions = new Set();

    function rootDeveloperModeEnabled(session) {
      if (!session || session.archived === true) return false;
      var meta = (session.meta && typeof session.meta === 'object' && !Array.isArray(session.meta))
        ? session.meta
        : null;
      return !!(meta && meta.developerMode === true);
    }

    // 仅用于非子代理会话的同步判断；子代理必须走 resolveEffectiveDeveloperMode（异步读根会话）。
    function effectiveDeveloperMode(session) {
      if (!session || session.archived === true) return false;
      var identity = runIdentityFromSession(session, session.id);
      if (identity.subagent === true) return false;
      return rootDeveloperModeEnabled(session);
    }

    async function resolveRootSessionFor(session) {
      if (!session) return null;
      var sid = session.id ? String(session.id) : '';
      var rootId = session.rootSessionId ? String(session.rootSessionId) : sid;
      if (!rootId || rootId === sid) return session;
      try { return await store.getSession(rootId); } catch (_eRootSession) { return null; }
    }

    async function resolveEffectiveDeveloperMode(session) {
      if (!session || session.archived === true) return false;
      var identity = runIdentityFromSession(session, session.id);
      if (identity.subagent !== true) return rootDeveloperModeEnabled(session);
      var root = await resolveRootSessionFor(session);
      if (!root || root.archived === true) return false;
      if (!rootDeveloperModeEnabled(root)) return false;
      var rootMeta = (root.meta && typeof root.meta === 'object' && !Array.isArray(root.meta)) ? root.meta : null;
      return !!(rootMeta && rootMeta.subagentInheritDeveloperMode === true);
    }

    /*
     * 会话级子代理执行设置（根/普通会话）：
     * - meta.subagentTimeLimitMs: 0=不限，或 1000..86400000 的整数；
     * - meta.subagentInheritTimeLimit: 子代理是否可继承此上限用于其再派生子代理；
     * - meta.subagentInheritDeveloperMode: 子代理是否继承队长的开发者模式/宿主顶层执行。
     * 子代理/队友只读根会话设置（inherited:true），不能修改自身。
     */
    function readSubagentSettingsMeta(meta) {
      var m = (meta && typeof meta === 'object' && !Array.isArray(meta)) ? meta : {};
      var limit = m.subagentTimeLimitMs;
      if (typeof limit !== 'number' || !isFinite(limit) || Math.floor(limit) !== limit ||
          limit < MIN_SUBAGENT_TIME_LIMIT_MS || limit > MAX_SUBAGENT_TIME_LIMIT_MS) {
        limit = 0;
      }
      return {
        timeLimitMs: limit,
        inheritTimeLimit: m.subagentInheritTimeLimit === true,
        inheritDeveloperMode: m.subagentInheritDeveloperMode === true
      };
    }

    async function getSubagentSettings(sessionId) {
      var sid = (sessionId === undefined || sessionId === null) ? '' : String(sessionId);
      if (!sid) throw AG.makeError(ERR.EINVAL, 'getSubagentSettings 需要 sessionId');
      var session = await store.getSession(sid);
      if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sid, { id: sid });
      var identity = runIdentityFromSession(session, sid);
      var isSubagent = identity.subagent === true;
      if (!isSubagent) {
        if (session.archived === true) {
          return {
            timeLimitMs: 0, inheritTimeLimit: false, inheritDeveloperMode: false,
            effectiveDeveloperMode: false, isSubagent: false, inherited: false
          };
        }
        var own = readSubagentSettingsMeta(session.meta);
        return {
          timeLimitMs: own.timeLimitMs,
          inheritTimeLimit: own.inheritTimeLimit,
          inheritDeveloperMode: own.inheritDeveloperMode,
          effectiveDeveloperMode: await resolveEffectiveDeveloperMode(session),
          isSubagent: false,
          inherited: false
        };
      }
      var root = await resolveRootSessionFor(session);
      if (!root || root.archived === true || session.archived === true) {
        return {
          timeLimitMs: 0, inheritTimeLimit: false, inheritDeveloperMode: false,
          effectiveDeveloperMode: false, isSubagent: true, inherited: true
        };
      }
      var rootSettings = readSubagentSettingsMeta(root.meta);
      var effective = rootDeveloperModeEnabled(root) && rootSettings.inheritDeveloperMode === true;
      return {
        timeLimitMs: rootSettings.timeLimitMs,
        inheritTimeLimit: rootSettings.inheritTimeLimit,
        inheritDeveloperMode: rootSettings.inheritDeveloperMode,
        effectiveDeveloperMode: effective,
        isSubagent: true,
        inherited: true
      };
    }

    function validateSubagentSettingsPatch(patch) {
      if (!AG.isPlainObject(patch)) {
        throw AG.makeError(ERR.EINVAL, 'setSubagentSettings 的 patch 必须是对象');
      }
      var allowed = { timeLimitMs: true, inheritTimeLimit: true, inheritDeveloperMode: true };
      var keys = Object.keys(patch);
      for (var i = 0; i < keys.length; i++) {
        if (!allowed[keys[i]]) {
          throw AG.makeError(ERR.EINVAL, '不支持的子代理设置字段: ' + keys[i], {
            field: keys[i], reason: 'unknown_field'
          });
        }
      }
      var metaPatch = {};
      if (Object.prototype.hasOwnProperty.call(patch, 'timeLimitMs')) {
        var limit = patch.timeLimitMs;
        if (typeof limit !== 'number' || !isFinite(limit) || Math.floor(limit) !== limit ||
            !(limit === 0 || (limit >= MIN_SUBAGENT_TIME_LIMIT_MS && limit <= MAX_SUBAGENT_TIME_LIMIT_MS))) {
          throw AG.makeError(ERR.EINVAL,
            'subagentTimeLimitMs 必须是 0 或 ' + MIN_SUBAGENT_TIME_LIMIT_MS + '..' + MAX_SUBAGENT_TIME_LIMIT_MS + ' 的整数',
            { field: 'timeLimitMs', reason: 'invalid_time_limit' });
        }
        metaPatch.subagentTimeLimitMs = limit;
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'inheritTimeLimit')) {
        if (typeof patch.inheritTimeLimit !== 'boolean') {
          throw AG.makeError(ERR.EINVAL, 'inheritTimeLimit 必须是布尔值', {
            field: 'inheritTimeLimit', reason: 'invalid_boolean'
          });
        }
        metaPatch.subagentInheritTimeLimit = patch.inheritTimeLimit;
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'inheritDeveloperMode')) {
        if (typeof patch.inheritDeveloperMode !== 'boolean') {
          throw AG.makeError(ERR.EINVAL, 'inheritDeveloperMode 必须是布尔值', {
            field: 'inheritDeveloperMode', reason: 'invalid_boolean'
          });
        }
        metaPatch.subagentInheritDeveloperMode = patch.inheritDeveloperMode;
      }
      return metaPatch;
    }

    async function setSubagentSettings(sessionId, patch) {
      var sid = (sessionId === undefined || sessionId === null) ? '' : String(sessionId);
      if (!sid) throw AG.makeError(ERR.EINVAL, 'setSubagentSettings 需要 sessionId');
      var metaPatch = validateSubagentSettingsPatch(patch);
      var session = await store.getSession(sid);
      if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sid, { id: sid });
      var identity = runIdentityFromSession(session, sid);
      if (identity.subagent === true) {
        throw AG.makeError(ERR.EINVAL, '子代理/队友会话不能修改子代理执行设置', {
          sessionId: sid, reason: 'subagent_forbidden'
        });
      }
      if (session.archived === true) {
        throw AG.makeError(ERR.EINVAL, '归档会话不能修改子代理执行设置，请先恢复会话', {
          sessionId: sid, reason: 'session_archived'
        });
      }
      var updated = await store.updateSession(sid, { metaPatch: metaPatch });
      emit('session:update', { sessionId: sid, session: updated, reason: 'subagent_settings' });
      var settings = await getSubagentSettings(sid);
      return { session: updated, settings: settings };
    }

    async function getDeveloperMode(sessionId) {
      try {
        var sid = (sessionId === undefined || sessionId === null) ? '' : String(sessionId);
        if (!sid) return false;
        var session = await store.getSession(sid);
        return await resolveEffectiveDeveloperMode(session);
      } catch (_eDevModeGet) {
        return false;
      }
    }
    async function setDeveloperMode(sessionId, enabled) {
      var sid = (sessionId === undefined || sessionId === null) ? '' : String(sessionId);
      if (!sid) throw AG.makeError(ERR.EINVAL, 'setDeveloperMode 需要 sessionId');
      var session = await store.getSession(sid);
      if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sid, { id: sid });
      var identity = runIdentityFromSession(session, sid);
      if (identity.subagent === true) {
        throw AG.makeError(ERR.EINVAL, '子代理/队友会话不能开启开发者模式', {
          sessionId: sid, reason: 'subagent_forbidden'
        });
      }
      var next = enabled === true;
      if (next && session.archived === true) {
        throw AG.makeError(ERR.EINVAL, '归档会话不能开启开发者模式，请先恢复会话', {
          sessionId: sid, reason: 'session_archived'
        });
      }
      // 原子合并写入单个 meta 键，保留 agentWorkspace/agentWorkspaceGrants 等其他字段。
      var updated = await store.updateSession(sid, { metaPatch: { developerMode: next } });
      developerModeToggledSessions.add(sid);
      emit('session:update', { sessionId: sid, session: updated, reason: 'developer_mode' });
      return updated;
    }
    // 兼容旧调用名：按会话通知状态变化（实际状态以 meta 为准，不再有全局开关）。
    function notifyDeveloperModeChanged(sessionId) {
      var sid = (sessionId === undefined || sessionId === null) ? '' : String(sessionId);
      if (sid) developerModeToggledSessions.add(sid);
    }
    var runtime = {
      provider: options.provider || null,
      providerName: options.providerName || 'openai-compatible',
      model: options.model || '',
      maxOutputTokens: Number(options.maxOutputTokens) > 0 ? Number(options.maxOutputTokens) : null,
      contextWindow: Number(options.contextWindow) > 0 ? Math.floor(Number(options.contextWindow)) : null,
      supportsImages: options.supportsImages === true,
      maxImagesPerRequest: (function () {
        var mi = Number(options.maxImagesPerRequest);
        if (!isFinite(mi) || mi < 1) return 8;
        return Math.max(1, Math.min(32, Math.floor(mi)));
      })(),
      reasoningReplay: options.reasoningReplay === true,
      temperature: (typeof options.temperature === 'number' && isFinite(options.temperature)) ? options.temperature : undefined,
      extraBody: (options.extraBody && typeof options.extraBody === 'object') ? options.extraBody : null,
      systemPromptExtra: typeof options.systemPromptExtra === 'string' ? options.systemPromptExtra : '',
      compactionOptions: mergeCompactionOptionPatch({}, options.compactionOptions || {}),
      loopOptions: loopOptions
    };

    function on(name, fn) {
      if (typeof fn !== 'function') return function () {};
      (listeners[name] = listeners[name] || []).push(fn);
      return function () { off(name, fn); };
    }
    function off(name, fn) {
      var arr = listeners[name] || [];
      var i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    }
    function emit(name, payload) {
      var arr = (listeners[name] || []).slice();
      for (var i = 0; i < arr.length; i++) {
        try { arr[i](payload); } catch (e) {
          try { console.warn('[devtool-agent] event ' + name, e); } catch (_e) {}
        }
      }
    }

    function currentProvider() {
      var p = runtime.provider;
      if (typeof p === 'function') {
        try { p = p(); } catch (_e) { p = null; }
      }
      return p && typeof p.streamChat === 'function' ? p : null;
    }

    /* ---------------------- 会话身份 / Team 模式 ---------------------- */

    function sessionSubagentMeta(session) {
      var meta = session && session.meta && typeof session.meta === 'object' ? session.meta : null;
      var sub = meta && meta.subagent && typeof meta.subagent === 'object' ? meta.subagent : null;
      return sub && !Array.isArray(sub) ? sub : null;
    }

    /*
     * owner/运行身份以会话记录为准，不信任调用方传入的 agentId：
     * - 队友会话用创建时写入的 meta.subagent.agentId；
     * - 根会话固定为 'root'；
     * - 旧数据缺少 meta 时按会话 id 派生稳定名。
     */
    function agentIdFromSession(session, fallbackSessionId) {
      var sub = sessionSubagentMeta(session);
      if (sub && typeof sub.agentId === 'string' && sub.agentId.trim()) return sub.agentId.trim();
      var sid = String((session && session.id) || fallbackSessionId || '');
      var rootId = (session && session.rootSessionId) ? String(session.rootSessionId) : sid;
      if (sid && sid !== rootId) return 'agent_' + sid.slice(-12);
      return 'root';
    }

    function runIdentityFromSession(session, fallbackSessionId) {
      var sub = sessionSubagentMeta(session);
      var rawDepth = session ? session.depth : undefined;
      var depth = (typeof rawDepth === 'number' && isFinite(rawDepth) && rawDepth >= 0)
        ? Math.floor(rawDepth)
        : 0;
      var isSubagent = depth > 0 || !!(session && session.parentSessionId) || !!(sub && sub.agentId);
      return {
        agentId: agentIdFromSession(session, fallbackSessionId),
        depth: isSubagent ? Math.max(1, depth) : 0,
        subagent: isSubagent
      };
    }

    function isTeamTaskToolName(name) {
      return typeof name === 'string' && name.indexOf('team_task_') === 0;
    }

    function filterTeamModelTools(modelTools, teamMode) {
      var list = Array.isArray(modelTools) ? modelTools : [];
      if (teamMode === true) return list;
      return list.filter(function (t) {
        var n = t && t.function && t.function.name;
        return !isTeamTaskToolName(n);
      });
    }

    /*
     * 按当前会话的开发者模式有效状态裁剪模型工具列表。
     * 与 loop 每轮请求前的过滤同一口径，保证上下文投影/压缩估算与实际请求一致。
     */
    function filterDeveloperModeModelTools(modelTools, allowed) {
      var list = Array.isArray(modelTools) ? modelTools : [];
      if (allowed === true) return list;
      return list.filter(function (t) {
        var n = t && t.function && t.function.name;
        return n !== 'runtime_topEval';
      });
    }

    /*
     * Team 模式由根会话的 team.mode 事件投影决定，根与全部后代共享。
     * 根缺失、根已归档、投影读失败一律按关闭处理（fail closed）。
     */
    async function resolveTeamModeInfo(sessionId) {
      var sid = (sessionId === undefined || sessionId === null) ? '' : String(sessionId);
      var empty = { enabled: false, rootSessionId: null, isRoot: false, rootArchived: false, editable: false };
      if (!sid) return empty;
      var session = null;
      try { session = await store.getSession(sid); } catch (_eSession) { session = null; }
      if (!session) return empty;
      var rootSessionId = String(session.rootSessionId || session.id);
      var isRoot = rootSessionId === String(session.id);
      var root = session;
      if (!isRoot) {
        try { root = await store.getSession(rootSessionId); } catch (_eRoot) { root = null; }
      }
      var rootArchived = !!(root && root.archived === true);
      var enabled = false;
      if (root && !rootArchived) {
        try {
          var proj = await store.getProjection(rootSessionId);
          enabled = !!(proj && proj.teamMode === true);
        } catch (_eProj) {
          enabled = false;
        }
      }
      return {
        enabled: enabled,
        rootSessionId: rootSessionId,
        isRoot: isRoot,
        rootArchived: rootArchived,
        editable: isRoot && !!root && !rootArchived
      };
    }

    async function resolveTeamMode(sessionId) {
      try {
        var info = await resolveTeamModeInfo(sessionId);
        return info.enabled === true;
      } catch (_e) {
        return false;
      }
    }

    async function getTeamMode(sessionId) {
      return await resolveTeamModeInfo(sessionId);
    }

    async function setTeamMode(sessionId, enabled) {
      if (typeof enabled !== 'boolean') {
        throw AG.makeError(ERR.EINVAL, '团队模式开关必须是布尔值', { field: 'enabled' });
      }
      var session = await store.getSession(sessionId);
      if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sessionId, { id: sessionId });
      var rootSessionId = String(session.rootSessionId || session.id);
      if (rootSessionId !== String(session.id)) {
        throw AG.makeError(ERR.EINVAL, '只有根会话可以切换团队模式；队友会话跟随队长', {
          reason: 'team_mode_root_only', rootSessionId: rootSessionId
        });
      }
      if (session.archived === true) {
        throw AG.makeError(ERR.EINVAL, '会话已归档，不能修改团队模式', { reason: 'session_archived' });
      }
      var before = await resolveTeamModeInfo(rootSessionId);
      if (before.enabled === enabled) return Object.assign({}, before, { changed: false });
      var stored = await store.appendEvent(rootSessionId, {
        type: 'team.mode',
        data: { enabled: enabled }
      });
      emit('session:event', { sessionId: rootSessionId, event: stored });
      var after = await resolveTeamModeInfo(rootSessionId);
      return Object.assign({}, after, { changed: true });
    }

    /*
     * 把日志里的持久化图片引用解析成 Provider 可发送的 data URL。
     * 只读 host.workspace.read，不写日志/不触发事件；失败一律返回 null，
     * 由 loop 降级为文本占位。按 ws|path|version 做进程内缓存。
     */
    var IMAGE_CACHE_LIMIT = 32;
    var IMAGE_DATA_URL_RE = /^data:image\//i;

    function cachedImageResult(entry) {
      return entry ? { dataUrl: entry.dataUrl, mime: entry.mime } : null;
    }

    async function resolveImage(ref) {
      if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return null;
      var ws = (typeof ref.ws === 'string' && ref.ws) ? ref.ws : '';
      var p = (typeof ref.path === 'string' && ref.path) ? ref.path : '';
      if (!ws || !p) return null;
      var refVersion = (ref.version !== undefined && ref.version !== null && ref.version !== '')
        ? String(ref.version)
        : '';
      if (refVersion) {
        var hit = imageCache.get(ws + '|' + p + '|' + refVersion);
        if (hit) return cachedImageResult(hit);
      }
      try {
        var services = host && typeof host.getServices === 'function' ? host.getServices() : null;
        var wsService = services && services.workspace;
        if (!wsService || typeof wsService.read !== 'function') return null;
        var raw = await wsService.read(ws, p);
        if (!raw || raw.encoding !== 'dataurl') return null;
        if (typeof raw.content !== 'string' || !IMAGE_DATA_URL_RE.test(raw.content)) return null;
        if (refVersion && raw.version !== undefined && raw.version !== null &&
            String(raw.version) !== refVersion) return null;
        var mime = (typeof raw.mime === 'string' && raw.mime)
          ? raw.mime
          : ((typeof ref.mime === 'string' && ref.mime) ? ref.mime : '');
        if (!/^image\//i.test(mime)) {
          var match = /^data:([^;,]+)/i.exec(raw.content);
          mime = match ? match[1].toLowerCase() : '';
        }
        if (!/^image\//i.test(mime)) return null;
        var out = { dataUrl: raw.content, mime: mime };
        var actualVersion = (raw.version !== undefined && raw.version !== null && raw.version !== '')
          ? String(raw.version)
          : refVersion;
        var cacheKey = ws + '|' + p + '|' + actualVersion;
        if (imageCache.has(cacheKey)) imageCache.delete(cacheKey);
        imageCache.set(cacheKey, out);
        while (imageCache.size > IMAGE_CACHE_LIMIT) {
          var firstKey = imageCache.keys().next().value;
          imageCache.delete(firstKey);
        }
        return cachedImageResult(out);
      } catch (_e) {
        return null;
      }
    }

    function snapshotRuntime() {
      return {
        provider: currentProvider(),
        providerName: runtime.providerName,
        model: runtime.model,
        maxOutputTokens: runtime.maxOutputTokens,
        contextWindow: runtime.contextWindow,
        supportsImages: runtime.supportsImages,
        maxImagesPerRequest: runtime.maxImagesPerRequest,
        reasoningReplay: runtime.reasoningReplay,
        temperature: runtime.temperature,
        extraBody: runtime.extraBody,
        systemPromptExtra: runtime.systemPromptExtra,
        compactionOptions: AG.cloneJson(runtime.compactionOptions || {}),
        loopOptions: Object.assign({}, runtime.loopOptions || {})
      };
    }

    function resolveInstructionsLoader() {
      if (instructionsLoader) return instructionsLoader;
      if (typeof AG.createInstructionsLoader !== 'function') return null;
      instructionsLoader = AG.createInstructionsLoader({
        host: host,
        getGlobalInstructions: getGlobalInstructions,
        maxBytes: instructionMaxBytes
      });
      return instructionsLoader;
    }

    function findVisibleInstructionsMeta(projection) {
      var messages = projection && Array.isArray(projection.messages) ? projection.messages : [];
      for (var i = messages.length - 1; i >= 0; i--) {
        var m = messages[i];
        if (!m || m.role !== 'user' || m.instructions !== true) continue;
        // 最新一条指令消息决定当前模型可见基线；元数据损坏时按不可见处理，重新发基线。
        return AG.isPlainObject(m.instructionsMeta) ? m.instructionsMeta : null;
      }
      return null;
    }

    function summarizeInstructionSources(snapshot) {
      var list = [];
      var keys = ['global', 'workspace'];
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var s = snapshot && snapshot[key];
        if (!s || typeof s !== 'object') continue;
        var item = {
          key: s.key || key,
          label: s.label || key,
          present: s.present === true,
          hash: typeof s.hash === 'string' && s.hash ? s.hash : null,
          bytes: s.bytes || 0,
          originalBytes: s.originalBytes || 0,
          truncated: s.truncated === true
        };
        if (s.workspaceId !== undefined) item.workspaceId = s.workspaceId;
        if (s.workspaceRoot !== undefined) item.workspaceRoot = s.workspaceRoot;
        if (s.unavailable === true) item.unavailable = true;
        list.push(item);
      }
      return list;
    }

    async function ensureInstructions(sessionId, opts) {
      opts = opts || {};
      var runId = opts.runId || null;
      var status = {
        sessionId: sessionId,
        runId: runId,
        at: AG.nowIso(),
        injected: false
      };
      try {
        var loader = resolveInstructionsLoader();
        if (!loader || typeof loader.load !== 'function') {
          status.reason = 'loader_unavailable';
          instructionsState.set(sessionId, status);
          return status;
        }
        var projection = await store.getProjection(sessionId);
        if (!projection) {
          status.reason = 'session_missing';
          instructionsState.set(sessionId, status);
          return status;
        }
        var previousMeta = findVisibleInstructionsMeta(projection);
        var workspaceBinding = opts.workspaceBinding || null;
        if (!workspaceBinding) {
          try { workspaceBinding = await resolveWorkspaceBinding(sessionId); } catch (_eBind) { workspaceBinding = null; }
        }
        var current = workspaceBinding
          ? await loader.load({ spaceId: workspaceBinding.spaceId, rootPath: workspaceBinding.rootPath })
          : await loader.load();
        if (current && current.error) status.error = clone(current.error);
        status.maxBytes = current && current.maxBytes ? current.maxBytes : instructionMaxBytes;
        status.loadHashes = current && current.hashes ? clone(current.hashes) : null;
        status.loadSources = summarizeInstructionSources(current);
        if (typeof AG.planInstructions !== 'function') {
          status.reason = 'planner_unavailable';
          instructionsState.set(sessionId, status);
          return status;
        }
        var plan = AG.planInstructions(current, previousMeta);
        if (!plan) {
          status.reason = 'unchanged';
          if (opts.preserveInjectedStatus === true) {
            try {
              var previousStatus = instructionsState.get(sessionId);
              if (previousStatus && previousStatus.injected === true) {
                status.injected = true;
                if (previousStatus.mode) status.mode = previousStatus.mode;
                if (previousStatus.seq !== undefined) status.seq = previousStatus.seq;
              }
            } catch (_ePrevStatus) {}
          }
          status.hashes = previousMeta && AG.isPlainObject(previousMeta.hashes)
            ? clone(previousMeta.hashes)
            : (current && current.hashes ? clone(current.hashes) : null);
          status.sources = previousMeta && Array.isArray(previousMeta.sources)
            ? clone(previousMeta.sources)
            : status.loadSources;
          instructionsState.set(sessionId, status);
          return status;
        }
        var event = {
          type: 'user.message',
          synthetic: true,
          hidden: true,
          visible: false,
          data: plan.eventData
        };
        if (runId) event.runId = runId;
        var stored = await store.appendEvent(sessionId, event);
        emit('session:event', { sessionId: sessionId, event: stored });
        status.injected = true;
        status.mode = plan.meta.mode;
        status.hashes = clone(plan.meta.hashes);
        status.sources = clone(plan.meta.sources);
        status.seq = stored.seq;
        instructionsState.set(sessionId, status);
        return status;
      } catch (err) {
        var e = AG.asError(err);
        status.reason = 'error';
        status.error = { code: e.code || ERR.EIO, message: e.message || String(e) };
        try { instructionsState.set(sessionId, status); } catch (_eStatus) {}
        return status;
      }
    }

    function getInstructions(sessionId) {
      var s = instructionsState.get(sessionId);
      return s ? clone(s) : null;
    }

    /*
     * 开发者模式状态切换提醒（会话级）：
     * - 以 hidden/synthetic user 消息落到当前会话事件：模型可见、UI 隐藏；
     * - 不进入 inbox、不触发 wake/delivery、不启动额外 run，也不改普通用户消息；
     * - 只在当前会话有效状态与“该会话最近一次提醒”不一致、或最近提醒是旧版
     *   “当前页面/运行时全局”口径时追加一次升级纠正提醒；
     * - 开启状态持久化在 session.meta.developerMode，刷新后仍按 meta 恢复；
     * - 新提醒带 scope=session/version=2 标记（事件 data + 文案），旧全局提醒会被
     *   下一条正确口径覆盖，避免模型继续按“影响所有会话”理解。
     */
    function findLastDeveloperModeNotice(projection) {
      var marker = AG.DEVELOPER_MODE_NOTICE_MARKER || '[开发者模式提醒]';
      var messages = projection && Array.isArray(projection.messages) ? projection.messages : [];
      for (var i = messages.length - 1; i >= 0; i--) {
        var m = messages[i];
        if (!m || m.role !== 'user' || m.synthetic !== true || m.hidden !== true || typeof m.content !== 'string') continue;
        if (m.content.indexOf(marker) !== 0) continue;
        var enabled = m.content.indexOf('开发者模式已开启') >= 0;
        var disabled = m.content.indexOf('开发者模式已关闭') >= 0;
        if (!enabled && !disabled) continue;
        var scopeText = AG.DEVELOPER_MODE_NOTICE_SCOPE_TEXT || '当前会话级 · 版本 2';
        var currentScope = m.content.indexOf('当前会话级') >= 0 &&
          m.content.indexOf('版本 2') >= 0 &&
          m.content.indexOf(scopeText) >= 0;
        return {
          enabled: enabled,
          seq: m.seq,
          content: m.content,
          sessionScoped: currentScope,
          version: currentScope ? 2 : 1
        };
      }
      return null;
    }

    async function ensureDeveloperModeNotice(sessionId, runId, isSubagent) {
      var session = null;
      try { session = await store.getSession(sessionId); } catch (_eDevSession) { session = null; }
      if (!session) return null;
      var enabled = await resolveEffectiveDeveloperMode(session);
      var marker = AG.DEVELOPER_MODE_NOTICE_MARKER || '[开发者模式提醒]';
      var projection = null;
      try { projection = await store.getProjection(sessionId); } catch (_eDevProj) { return null; }
      if (!projection) return null;
      var last = findLastDeveloperModeNotice(projection);
      var needed = false;
      if (last && last.sessionScoped !== true) {
        // 旧版全局口径提醒：无论当前状态如何都补一条会话级纠正。
        needed = true;
      } else if (enabled) {
        needed = !(last && last.enabled === true);
      } else if (last && last.enabled === true) {
        needed = true;
      } else if (!last && developerModeToggledSessions.has(sessionId)) {
        needed = true;
      }
      if (!needed) return null;
      var text = typeof AG.buildDeveloperModeNotice === 'function'
        ? AG.buildDeveloperModeNotice({ enabled: enabled, subagent: isSubagent === true })
        : (marker + ' 开发者模式' + (enabled ? '已开启' : '已关闭') + '（当前会话级 · 版本 2）。');
      var event = {
        type: 'user.message',
        synthetic: true,
        hidden: true,
        visible: false,
        data: {
          content: text,
          synthetic: true,
          hidden: true,
          visible: false,
          developerMode: true,
          developerModeNotice: true,
          developerModeEnabled: enabled,
          developerModeScope: AG.DEVELOPER_MODE_NOTICE_SCOPE || 'session',
          developerModeNoticeVersion: AG.DEVELOPER_MODE_NOTICE_VERSION || 2
        }
      };
      if (runId) event.runId = runId;
      var stored = await store.appendEvent(sessionId, event);
      emit('session:event', { sessionId: sessionId, event: stored });
      return { enabled: enabled, seq: stored.seq };
    }

    function configure(patch) {
      if (!AG.isPlainObject(patch)) throw AG.makeError(ERR.EINVAL, 'configure patch 必须是对象');
      if (Object.prototype.hasOwnProperty.call(patch, 'provider')) runtime.provider = patch.provider || null;
      if (Object.prototype.hasOwnProperty.call(patch, 'providerName')) {
        if (typeof patch.providerName !== 'string') throw AG.makeError(ERR.EINVAL, 'providerName 必须是字符串');
        runtime.providerName = patch.providerName || 'openai-compatible';
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'model')) {
        if (patch.model !== null && typeof patch.model !== 'string') throw AG.makeError(ERR.EINVAL, 'model 必须是字符串或 null');
        runtime.model = patch.model || '';
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'maxOutputTokens')) {
        var m = Number(patch.maxOutputTokens);
        runtime.maxOutputTokens = (patch.maxOutputTokens !== null && patch.maxOutputTokens !== undefined && isFinite(m) && m > 0) ? m : null;
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'contextWindow')) {
        var cw = Number(patch.contextWindow);
        runtime.contextWindow = (patch.contextWindow !== null && patch.contextWindow !== undefined && isFinite(cw) && cw > 0) ? Math.floor(cw) : null;
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'supportsImages')) {
        if (typeof patch.supportsImages !== 'boolean') throw AG.makeError(ERR.EINVAL, 'supportsImages 必须是布尔值');
        runtime.supportsImages = patch.supportsImages;
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'maxImagesPerRequest')) {
        if (patch.maxImagesPerRequest === null) runtime.maxImagesPerRequest = 8;
        else {
          var mi = Number(patch.maxImagesPerRequest);
          if (!isFinite(mi) || Math.floor(mi) !== mi || mi < 1 || mi > 32) {
            throw AG.makeError(ERR.EINVAL, 'maxImagesPerRequest 必须是 1..32 的整数或 null');
          }
          runtime.maxImagesPerRequest = mi;
        }
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'reasoningReplay')) {
        if (typeof patch.reasoningReplay !== 'boolean') throw AG.makeError(ERR.EINVAL, 'reasoningReplay 必须是布尔值');
        runtime.reasoningReplay = patch.reasoningReplay;
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'temperature')) {
        runtime.temperature = (typeof patch.temperature === 'number' && isFinite(patch.temperature)) ? patch.temperature : undefined;
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'extraBody')) {
        runtime.extraBody = (patch.extraBody && typeof patch.extraBody === 'object') ? patch.extraBody : null;
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'systemPromptExtra')) {
        runtime.systemPromptExtra = typeof patch.systemPromptExtra === 'string' ? patch.systemPromptExtra : '';
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'compactionOptions')) {
        if (!AG.isPlainObject(patch.compactionOptions)) throw AG.makeError(ERR.EINVAL, 'compactionOptions 必须是对象');
        runtime.compactionOptions = mergeCompactionOptionPatch(runtime.compactionOptions || {}, patch.compactionOptions);
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'loopOptions')) {
        if (!AG.isPlainObject(patch.loopOptions)) throw AG.makeError(ERR.EINVAL, 'loopOptions 必须是对象');
        loopOptions = Object.assign({}, loopOptions, patch.loopOptions);
        runtime.loopOptions = loopOptions;
      }
      return snapshotRuntime();
    }

    function getRuntime() {
      return {
        provider: runtime.provider ? '[configured]' : null,
        providerName: runtime.providerName,
        model: runtime.model,
        maxOutputTokens: runtime.maxOutputTokens,
        contextWindow: runtime.contextWindow,
        supportsImages: runtime.supportsImages,
        maxImagesPerRequest: runtime.maxImagesPerRequest,
        reasoningReplay: runtime.reasoningReplay,
        temperature: runtime.temperature,
        extraBody: AG.cloneJson(runtime.extraBody),
        systemPromptExtra: runtime.systemPromptExtra,
        compactionOptions: AG.cloneJson(runtime.compactionOptions || {}),
        loopOptions: Object.assign({}, loopOptions)
      };
    }

    function requireProvider() {
      var p = currentProvider();
      if (!p) throw AG.makeError(ERR.EPROVIDER, '尚未配置模型 Provider：请先在设置中填写 Base URL、API Key 和模型名');
      return p;
    }

    function queueFor(sessionId) {
      var q = queues.get(sessionId);
      if (!q) { q = []; queues.set(sessionId, q); }
      return q;
    }

    function getQueueInfo(sessionId) {
      var q = queues.get(sessionId) || [];
      return q.map(function (it, i) {
        return { id: it.id, content: it.content, position: i + 1 };
      });
    }

    function beginRun(sessionId, content, opts) {
      opts = opts || {};
      var rt = snapshotRuntime();
      if (!rt.provider) throw AG.makeError(ERR.EPROVIDER, '尚未配置模型 Provider');
      if (activeRuns.has(sessionId)) throw AG.makeError(ERR.EINVAL, '会话已有运行中的 run');
      var controller = new AbortController();
      var handle = {
        runId: AG.uid('run'),
        sessionId: sessionId,
        controller: controller,
        status: 'starting',
        startedAt: Date.now(),
        promise: null
      };
      activeRuns.set(sessionId, handle);
      handle.promise = (async function () {
        var result = null;
        var loopFinishSeen = false;
        var wrappedEmit = function (name, payload) {
          if (name === 'run:finish' && payload && payload.runId === handle.runId) loopFinishSeen = true;
          emit(name, payload);
        };
        try {
          var repaired = null;
          try {
            repaired = await store.repair(sessionId);
            if (repaired && repaired.repaired === true) {
              emit('session:repaired', { sessionId: sessionId, actions: repaired.actions || [], session: repaired.session || null });
            }
          } catch (eRepair) {
            // 修复失败不伪造成功；让本次 run 直接报错，避免在坏历史上继续写。
            throw eRepair;
          }
          if (controller.signal.aborted) {
            result = { ok: false, status: 'cancelled', runId: handle.runId, sessionId: sessionId, error: { code: ERR.EABORT, message: '运行已取消', aborted: true, reason: 'user' }, finalText: '' };
            if (!loopFinishSeen) wrappedEmit('run:finish', { sessionId: sessionId, runId: handle.runId, status: 'cancelled', error: result.error, finalText: '' });
            return result;
          }
          // 运行身份/深度以会话记录为准：用户从 UI 直接续聊队友时 opts 里没有 agentId/depth。
          var sessionForRun = null;
          try { sessionForRun = await store.getSession(sessionId); } catch (_eRunSession) { sessionForRun = null; }
          var derivedIdentity = runIdentityFromSession(sessionForRun, sessionId);
          var runAgentId = (opts.agentId !== undefined && opts.agentId !== null && String(opts.agentId))
            ? String(opts.agentId)
            : derivedIdentity.agentId;
          var runDepth = (opts.depth !== undefined && opts.depth !== null && isFinite(Number(opts.depth)))
            ? Math.max(0, Math.floor(Number(opts.depth)))
            : derivedIdentity.depth;
          var runSubagent = opts.subagent === true || runDepth > 0 || derivedIdentity.subagent;
          /*
           * 显式唤醒（用户消息/队长 send_message）发生在 token 预算耗尽之后时：
           * - 用户消息走 service.sendMessage，子会话 meta.subagent.error 仍是 token_budget；
           * - 队长消息由 manager 先设置 exempt 集合，或由 run:start 处理。
           * 两种都在本 run 开始前清除硬预算，避免下一轮立刻又 token_budget。
           */
          var runBudgetExempt = false;
          if (runSubagent && subagentTokenBudget > 0) {
            var budgetSid = String(sessionId);
            if (budgetExemptSessions.has(budgetSid)) {
              runBudgetExempt = true;
            } else {
              var budgetSubMeta = sessionForRun && sessionForRun.meta && sessionForRun.meta.subagent;
              var budgetSubErr = budgetSubMeta && budgetSubMeta.error;
              if ((budgetSubErr && budgetSubErr.reason === 'token_budget') ||
                  (budgetSubMeta && budgetSubMeta.budgetExempt === true)) {
                budgetExemptSessions.add(budgetSid);
                runBudgetExempt = true;
              }
            }
          }
          // 先确定本会话的工作区绑定，再加载该工作区的项目指令；失败不阻止本轮。
          var workspaceBinding = null;
          try { workspaceBinding = await resolveWorkspaceBinding(sessionId, { persist: true }); } catch (_eWorkspaceBinding) {}
          var workspaceGrants = [];
          try { workspaceGrants = await resolveWorkspaceGrants(sessionId); } catch (_eWorkspaceGrants) {}
          // 在用户消息之前注入/更新工作区指令基线；失败不阻止本轮。
          try {
            await ensureInstructions(sessionId, { runId: handle.runId, workspaceBinding: workspaceBinding });
          } catch (_eInstructions) {}
          if (autoTitle && !opts.synthetic) {
            try {
              var sess = sessionForRun || await store.getSession(sessionId);
              if (sess && (!sess.title || sess.title === DEFAULT_TITLE)) {
                var nextTitle = deriveTitle(content);
                if (nextTitle && nextTitle !== sess.title) {
                  var updated = await store.updateSession(sessionId, { title: nextTitle });
                  emit('session:update', { sessionId: sessionId, session: updated, reason: 'title' });
                }
              }
            } catch (_eTitle) {}
          }
          var teamMode = false;
          try { teamMode = await resolveTeamMode(sessionId); } catch (_eTeamMode) { teamMode = false; }
          // 每轮 run 开始时固定当前会话的开发者模式有效状态（根自身；或根开启且允许继承时的子代理）。
          var runDeveloperMode = await resolveEffectiveDeveloperMode(sessionForRun);
          var systemPrompt = AG.buildSystemPrompt({
            extra: rt.systemPromptExtra,
            teamMode: teamMode,
            developerMode: runDeveloperMode,
            subagent: runSubagent
          });
          // 2.1.0 起 Agent 不再自行切换顶层空间；工作区由会话绑定和用户选择。
          var workspaceSwitchAllowed = false;
          handle.status = 'running';
          result = await AG.runAgentTurn({
            store: store,
            provider: rt.provider,
            tools: tools,
            sessionId: sessionId,
            runId: handle.runId,
            agentId: runAgentId,
            depth: runDepth,
            workspaceBinding: workspaceBinding,
            workspaceGrants: workspaceGrants,
            userContent: content,
            userSynthetic: opts.synthetic === true,
            userHidden: opts.hidden === true,
            userInbox: opts.inbox === true,
            jobId: opts.jobId,
            userAgentMessage: opts.agentMessage === true,
            userFromAgentId: opts.fromAgentId,
            userFromSessionId: opts.fromSessionId,
            userMessageId: opts.messageId,
            subagent: runSubagent,
            developerMode: runDeveloperMode,
            // 执行时再核对会话当前有效状态（关闭/归档/子代理立即拒绝），不只依赖 run 开始时的快照。
            checkDeveloperMode: function () { return getDeveloperMode(sessionId); },
            subagentTokenBudget: (runSubagent && subagentTokenBudget > 0 && !runBudgetExempt) ? subagentTokenBudget : 0,
            teamMode: teamMode,
            workspaceSwitchAllowed: workspaceSwitchAllowed,
            systemPrompt: systemPrompt,
            model: rt.model,
            maxTokens: rt.maxOutputTokens,
            supportsImages: rt.supportsImages === true,
            maxProviderImages: rt.maxImagesPerRequest,
            resolveImage: resolveImage,
            reasoningReplay: rt.reasoningReplay,
            temperature: rt.temperature,
            extraBody: rt.extraBody,
            providerName: rt.providerName,
            contextEngine: contextEngine,
            contextWindow: rt.contextWindow,
            compactionOptions: rt.compactionOptions,
            ensureInstructions: async function (ensureSessionId, ensureOpts) {
              var ensureResult = await ensureInstructions(ensureSessionId, ensureOpts);
              try {
                await ensureDeveloperModeNotice(ensureSessionId, ensureOpts && ensureOpts.runId, runSubagent);
              } catch (_eDevNotice) {}
              return ensureResult;
            },
            takeInbox: function () { return takeInboxForStep(sessionId, handle.runId); },
            restoreInbox: function (batch) { restoreInboxBatch(sessionId, batch); },
            signal: controller.signal,
            emit: wrappedEmit,
            options: Object.assign({}, loopOptions, rt.loopOptions || {})
          });
          return result;
        } catch (err) {
          var e = AG.asError(err);
          result = {
            ok: false,
            status: controller.signal.aborted ? 'cancelled' : 'error',
            runId: handle.runId,
            sessionId: sessionId,
            error: controller.signal.aborted
              ? { code: ERR.EABORT, message: '运行已取消', aborted: true, reason: 'user' }
              : { code: e.code || ERR.EIO, message: e.message || String(e) },
            finalText: ''
          };
          if (!loopFinishSeen) {
            wrappedEmit('run:finish', {
              sessionId: sessionId,
              runId: handle.runId,
              status: result.status,
              error: result.error,
              finalText: ''
            });
          }
          return result;
        } finally {
          handle.status = result ? result.status : 'error';
          handle.endedAt = Date.now();
          if (activeRuns.get(sessionId) === handle) activeRuns.delete(sessionId);
          var ownQ = queues.get(sessionId);
          if (ownQ && ownQ.length === 0) queues.delete(sessionId);
          // 停止时 stop() 已丢弃“停止前已排队”的消息；错误/取消后仍留在队列里的，
          // 是停止后新发的或显式保留的用户消息。按全局活跃上限继续调度。
          if (!disposed) {
            drainGlobalQueue();
            drainInbox();
          }
        }
      })().catch(function (err) {
        // 理论上到不了这里；保证 activeRuns 不会悬挂。
        if (activeRuns.get(sessionId) === handle) activeRuns.delete(sessionId);
        var e = AG.asError(err);
        handle.status = 'error';
        return { ok: false, status: 'error', runId: handle.runId, sessionId: sessionId, error: { code: e.code || ERR.EIO, message: e.message || String(e) }, finalText: '' };
      });
  return handle;
    }

    function enqueueMessage(sessionId, content, opts) {
      var q = queueFor(sessionId);
      var item = { id: AG.uid('q'), content: content, opts: opts || {} };
      q.push(item);
      emit('queue:add', { sessionId: sessionId, queueId: item.id, content: content, position: q.length });
      return { queued: true, queueId: item.id, position: q.length };
    }

    function drainGlobalQueue() {
      if (disposed) return;
      var ids = Array.from(queues.keys());
      for (var i = 0; i < ids.length; i++) {
        if (activeRuns.size >= maxActiveRuns) break;
        var sid = ids[i];
        if (activeRuns.has(sid)) continue;
        if (compactionSessions.has(sid)) continue;
        var q = queues.get(sid);
        if (!q || !q.length) { if (q) queues.delete(sid); continue; }
        var item = q.shift();
        emit('queue:remove', { sessionId: sid, queueId: item.id, content: item.content, position: 0 });
        if (!q.length) queues.delete(sid);
        try {
          var nextHandle = beginRun(sid, item.content, item.opts || {});
          if (nextHandle && nextHandle.promise && typeof nextHandle.promise.catch === 'function') nextHandle.promise.catch(function () {});
        } catch (errNext) {
          emit('queue:error', {
            sessionId: sid,
            message: errNext && errNext.message ? errNext.message : String(errNext),
            code: errNext && errNext.code ? errNext.code : ERR.EIO
          });
        }
      }
    }

    /* ---------------------- 统一 owner pending inbox ---------------------- */

    function inboxBucketFor(sessionId, create) {
      var sid = String(sessionId == null ? '' : sessionId);
      var bucket = pendingInbox.get(sid);
      if (!bucket && create) {
        bucket = {
          items: [],
          timer: null,
          inflight: false,
          capped: false,
          inflightSubagentKeys: null
        };
        pendingInbox.set(sid, bucket);
      }
      return bucket || null;
    }

    function clearInboxTimer(bucket) {
      if (!bucket || !bucket.timer) return;
      try { clearTimeout(bucket.timer); } catch (_e) {}
      bucket.timer = null;
    }

    function inboxCounts(items) {
      var list = Array.isArray(items) ? items : [];
      var out = {
        total: 0,
        job: 0,
        subagent: 0,
        agentMessage: 0,
        jobIds: [],
        subagentJobIds: [],
        agentIds: [],
        fromAgentIds: []
      };
      for (var i = 0; i < list.length; i++) {
        var it = list[i] || {};
        out.total++;
        if (it.kind === 'subagent') {
          out.subagent++;
          if (it.jobId !== undefined && it.jobId !== null) out.subagentJobIds.push(it.jobId);
          if (it.agentId !== undefined && it.agentId !== null) out.agentIds.push(it.agentId);
        } else if (it.kind === 'agent-message') {
          out.agentMessage++;
          if (it.fromAgentId !== undefined && it.fromAgentId !== null) out.fromAgentIds.push(it.fromAgentId);
        } else {
          out.job++;
          if (it.jobId !== undefined && it.jobId !== null) out.jobIds.push(it.jobId);
        }
      }
      return out;
    }

    function inboxCountPayload(items) {
      var c = inboxCounts(items);
      return {
        count: c.total,
        jobCount: c.job,
        subagentCount: c.subagent,
        agentMessageCount: c.agentMessage,
        jobIds: c.jobIds,
        subagentJobIds: c.subagentJobIds,
        agentIds: c.agentIds,
        fromAgentIds: c.fromAgentIds
      };
    }

    function inboxStatePayload(sessionId, bucket, wakeCount) {
      var c = inboxCounts(bucket ? bucket.items : []);
      return {
        sessionId: sessionId,
        pending: c.total,
        jobCount: c.job,
        subagentCount: c.subagent,
        agentMessageCount: c.agentMessage,
        jobIds: c.jobIds,
        subagentJobIds: c.subagentJobIds,
        agentIds: c.agentIds,
        fromAgentIds: c.fromAgentIds,
        wakeCount: wakeCount || 0,
        maxConsecutiveWakes: maxConsecutiveWakes,
        wakeCapped: !!(bucket && bucket.capped),
        wakeScheduled: !!(bucket && bucket.timer),
        wakeInFlight: !!(bucket && bucket.inflight)
      };
    }

    function getInbox(sessionId) {
      var sid = String(sessionId == null ? '' : sessionId);
      var bucket = pendingInbox.get(sid) || null;
      var out = inboxStatePayload(sid, bucket, wakeCounts.get(sid) || 0);
      out.items = bucket
        ? bucket.items.map(function (it) {
          if (it.kind === 'subagent') {
            var d = it.digest || {};
            return {
              kind: 'subagent',
              jobId: it.jobId === undefined ? null : it.jobId,
              agentId: it.agentId === undefined ? null : it.agentId,
              status: d.status || null,
              statusLabel: d.statusLabel || null,
              title: d.title || null
            };
          }
          return {
            kind: it.kind,
            jobId: it.jobId === undefined ? null : it.jobId,
            agentId: it.agentId === undefined ? null : it.agentId
          };
        })
        : [];
      return out;
    }

    function formatInboxBatch(items) {
      var list = Array.isArray(items) ? items : [];
      if (!list.length) return '';
      var allSubagent = true;
      var subDigests = [];
      for (var i = 0; i < list.length; i++) {
        if (list[i] && list[i].kind === 'subagent') subDigests.push(list[i].digest);
        else allSubagent = false;
      }
      if (allSubagent) return formatSubagentDigest(subDigests);
      if (list.length === 1) return list[0].text || '';
      var c = inboxCounts(list);
      var parts = [];
      if (c.job > 0) parts.push('后台任务 ' + c.job);
      if (c.subagent > 0) parts.push('队友完成 ' + c.subagent);
      if (c.agentMessage > 0) parts.push('队友消息 ' + c.agentMessage);
      var lines = [
        '[收件箱] 共 ' + c.total + ' 条待处理通知（' + parts.join('，') + '）',
        '以下为系统/后台通知，不是用户新指令；请按需用 job_output / subagent_list 查看，并只做增量处理。'
      ];
      var blocks = [];
      var subAdded = false;
      for (var j = 0; j < list.length; j++) {
        var it = list[j] || {};
        if (it.kind === 'subagent') {
          if (subAdded) continue;
          subAdded = true;
          blocks.push(formatSubagentDigest(subDigests));
        } else if (it.text) {
          blocks.push(String(it.text));
        }
      }
      return lines.join('\n') + '\n\n' + blocks.join('\n\n');
    }

    function buildInboxBatch(items) {
      var list = Array.isArray(items) ? items.slice() : [];
      var counts = inboxCounts(list);
      var meta = {};
      if (list.length === 1 && list[0] && list[0].meta && typeof list[0].meta === 'object') {
        Object.keys(list[0].meta).forEach(function (k) {
          if (list[0].meta[k] !== undefined) meta[k] = list[0].meta[k];
        });
      }
      return {
        items: list,
        text: formatInboxBatch(list),
        meta: meta,
        counts: counts,
        pending: 0,
        wakeCount: 0,
        maxConsecutiveWakes: maxConsecutiveWakes
      };
    }

    function inboxWakeOpts(items) {
      var opts = { synthetic: true, hidden: true, inbox: true };
      if (items && items.length === 1 && items[0] && items[0].meta && typeof items[0].meta === 'object') {
        var m = items[0].meta;
        if (m.jobId !== undefined && m.jobId !== null) opts.jobId = m.jobId;
        if (m.agentMessage === true) opts.agentMessage = true;
        if (m.fromAgentId !== undefined && m.fromAgentId !== null) opts.fromAgentId = m.fromAgentId;
        if (m.fromSessionId !== undefined && m.fromSessionId !== null) opts.fromSessionId = m.fromSessionId;
        if (m.messageId !== undefined && m.messageId !== null) opts.messageId = m.messageId;
      }
      return opts;
    }

    function emitInboxWakeCapped(sessionId, bucket, wakeCount) {
      var payload = inboxStatePayload(sessionId, bucket, wakeCount);
      payload.reason = 'max_consecutive_wakes';
      payload.at = AG.nowIso();
      emit('inbox:wake-capped', payload);
    }

    function emitInboxDropped(sessionId, items, reason) {
      var list = Array.isArray(items) ? items : [];
      var subItems = list.filter(function (it) { return it && it.kind === 'subagent'; });
      if (subItems.length) {
        emit('subagent:digest-dropped', {
          sessionId: sessionId,
          count: subItems.length,
          jobIds: subItems.map(function (it) { return it.jobId; }),
          reason: reason
        });
      }
      var payload = Object.assign({ sessionId: sessionId, reason: reason, at: AG.nowIso() }, inboxCountPayload(list));
      emit('inbox:dropped', payload);
    }

    function emitInboxDeliveryError(sessionId, items, error) {
      var list = Array.isArray(items) ? items : [];
      var info = {
        code: (error && error.code) || ERR.EIO,
        message: (error && error.message) || '收件箱通知投递失败',
        reason: (error && error.reason) || 'delivery_failed'
      };
      var subItems = list.filter(function (it) { return it && it.kind === 'subagent'; });
      if (subItems.length) {
        emit('subagent:digest-error', {
          sessionId: sessionId,
          count: subItems.length,
          jobIds: subItems.map(function (it) { return it.jobId; }),
          error: info
        });
      }
      var jobItems = list.filter(function (it) { return it && it.kind === 'job'; });
      for (var i = 0; i < jobItems.length; i++) {
        emit('job:notice-error', {
          sessionId: sessionId,
          jobId: jobItems[i].jobId,
          error: info
        });
      }
      var payload = Object.assign({ sessionId: sessionId, error: info, at: AG.nowIso() }, inboxCountPayload(list));
      emit('inbox:error', payload);
    }

    function queueInboxItem(sessionId, item) {
      var sid = String(sessionId);
      var bucket = inboxBucketFor(sid, true);
      if (item.kind === 'subagent') {
        var key = item.digest && item.digest.key;
        if (key) {
          for (var i = 0; i < bucket.items.length; i++) {
            var existing = bucket.items[i];
            if (existing && existing.kind === 'subagent' && existing.digest && existing.digest.key === key) return false;
          }
          if (bucket.inflightSubagentKeys && bucket.inflightSubagentKeys.has(key)) return false;
        }
      }
      item.id = AG.uid('ibx');
      item.queuedAt = AG.nowIso();
      bucket.items.push(item);
      var payload = inboxStatePayload(sid, bucket, wakeCounts.get(sid) || 0);
      payload.itemKind = item.kind;
      payload.jobId = item.jobId === undefined ? null : item.jobId;
      payload.agentId = item.agentId === undefined ? null : item.agentId;
      emit('inbox:queued', payload);
      return true;
    }

    function queueJobNotice(notice) {
      var sid = notice && notice.sessionId;
      if (!sid || !notice.text) return false;
      var queued = queueInboxItem(sid, {
        kind: 'job',
        jobId: notice.jobId === undefined ? null : notice.jobId,
        agentId: notice.agentId === undefined ? null : notice.agentId,
        depth: notice.depth === undefined ? null : notice.depth,
        text: String(notice.text),
        meta: { jobId: notice.jobId === undefined ? null : notice.jobId }
      });
      if (queued) maybeScheduleInboxWake(sid, subagentDigestDelayMs);
      return queued;
    }

    function queueAgentMessageNotice(notice) {
      var sid = notice && notice.sessionId;
      if (!sid || !notice.text) return false;
      var queued = queueInboxItem(sid, {
        kind: 'agent-message',
        jobId: notice.jobId === undefined ? null : notice.jobId,
        agentId: notice.agentId === undefined ? null : notice.agentId,
        depth: notice.depth === undefined ? null : notice.depth,
        text: String(notice.text),
        fromAgentId: notice.fromAgentId === undefined ? null : notice.fromAgentId,
        meta: {
          jobId: notice.jobId === undefined ? null : notice.jobId,
          agentMessage: true,
          fromAgentId: notice.fromAgentId,
          fromSessionId: notice.fromSessionId,
          messageId: notice.messageId
        }
      });
      if (queued) maybeScheduleInboxWake(sid, subagentDigestDelayMs);
      return queued;
    }

    function takeInboxForStep(sessionId, runId) {
      var sid = String(sessionId);
      var bucket = pendingInbox.get(sid);
      if (!bucket || !bucket.items.length) return null;
      clearInboxTimer(bucket);
      var items = bucket.items.splice(0, bucket.items.length);
      var batch = buildInboxBatch(items);
      batch.sessionId = sid;
      batch.runId = runId || null;
      batch.pending = bucket.items.length;
      batch.wakeCount = wakeCounts.get(sid) || 0;
      batch.maxConsecutiveWakes = maxConsecutiveWakes;
      if (!bucket.items.length && !bucket.timer && !bucket.inflight) pendingInbox.delete(sid);
      return batch;
    }

    function restoreInboxBatch(sessionId, batch) {
      var sid = String(sessionId);
      var items = batch && Array.isArray(batch.items) ? batch.items : [];
      if (!items.length) return;
      var bucket = inboxBucketFor(sid, true);
      bucket.items = items.concat(bucket.items);
    }

    function inboxHasAgentMessage(bucket) {
      if (!bucket || !Array.isArray(bucket.items)) return false;
      for (var i = 0; i < bucket.items.length; i++) {
        if (bucket.items[i] && bucket.items[i].kind === 'agent-message') return true;
      }
      return false;
    }

    function maybeScheduleInboxWake(sessionId, delayMs) {
      if (disposed) return;
      var sid = String(sessionId);
      var bucket = pendingInbox.get(sid);
      if (!bucket || !bucket.items.length || bucket.inflight || bucket.timer) return;
      // 已 stopped 的子代理：只有显式 agent-message 才允许自动唤醒；纯 job/队友通知保留等待。
      var stoppedExplicit = false;
      if (stoppedSessions.has(sid)) {
        if (!inboxHasAgentMessage(bucket)) return;
        stoppedExplicit = true;
      }
      if (activeRuns.has(sid) || compactionSessions.has(sid)) return;
      var q = queues.get(sid);
      if (q && q.length) return;
      if (activeRuns.size >= maxActiveRuns) return;
      var wakeCount = wakeCounts.get(sid) || 0;
      if (!stoppedExplicit && maxConsecutiveWakes > 0 && wakeCount >= maxConsecutiveWakes) {
        if (!bucket.capped) {
          bucket.capped = true;
          emitInboxWakeCapped(sid, bucket, wakeCount);
        }
        return;
      }
      var delay = (typeof delayMs === 'number' && isFinite(delayMs) && delayMs >= 0)
        ? Math.floor(delayMs)
        : subagentDigestDelayMs;
      bucket.timer = setTimeout(function () {
        bucket.timer = null;
        if (disposed) return;
        drainInbox();
      }, delay);
    }

    function resetWakeCount(sessionId, reason) {
      var sid = String(sessionId);
      var previous = wakeCounts.get(sid) || 0;
      var bucket = pendingInbox.get(sid);
      var changed = false;
      if (previous > 0) { wakeCounts.delete(sid); changed = true; }
      if (bucket && bucket.capped) { bucket.capped = false; changed = true; }
      if (changed) {
        emit('inbox:wake-reset', {
          sessionId: sid,
          previousWakeCount: previous,
          reason: reason || 'user_message',
          pending: bucket ? bucket.items.length : 0
        });
      }
    }

    function clearInboxSession(sessionId, reason) {
      var sid = String(sessionId);
      var bucket = pendingInbox.get(sid);
      var droppedItems = [];
      if (bucket) {
        droppedItems = bucket.items ? bucket.items.slice() : [];
        clearInboxTimer(bucket);
        pendingInbox.delete(sid);
      }
      wakeCounts.delete(sid);
      if (droppedItems.length) {
        emitInboxDropped(sid, droppedItems, reason || 'cleared');
      }
      return droppedItems.length;
    }

    function markSubagentStopped(sessionId, stopped) {
      var sid = (sessionId === undefined || sessionId === null) ? '' : String(sessionId);
      if (!sid) return false;
      if (stopped === true) stoppedSessions.add(sid);
      else stoppedSessions.delete(sid);
      return stoppedSessions.has(sid);
    }

    function isSubagentStopped(sessionId) {
      var sid = (sessionId === undefined || sessionId === null) ? '' : String(sessionId);
      return !!sid && stoppedSessions.has(sid);
    }

    function exemptSubagentBudget(sessionId, enabled) {
      var sid = (sessionId === undefined || sessionId === null) ? '' : String(sessionId);
      if (!sid) return false;
      if (enabled === false) budgetExemptSessions.delete(sid);
      else budgetExemptSessions.add(sid);
      return budgetExemptSessions.has(sid);
    }

    function isSubagentBudgetExempt(sessionId) {
      var sid = (sessionId === undefined || sessionId === null) ? '' : String(sessionId);
      return !!sid && budgetExemptSessions.has(sid);
    }

    function clearSessionQueue(sessionId, reason) {
      var sid = String(sessionId);
      var q = queues.get(sid);
      if (!q || !q.length) {
        if (q) queues.delete(sid);
        return 0;
      }
      var dropped = q.splice(0, q.length);
      queues.delete(sid);
      emit('queue:clear', {
        sessionId: sid,
        reason: reason || 'clear',
        dropped: dropped.map(function (it) { return { id: it.id, content: it.content }; })
      });
      return dropped.length;
    }

    function cancelJobNotice(sessionId, jobId) {
      var sid = String(sessionId);
      var bucket = pendingInbox.get(sid);
      if (!bucket || !bucket.items.length) return false;
      var out = [];
      var removed = false;
      for (var i = 0; i < bucket.items.length; i++) {
        var it = bucket.items[i];
        if (it && it.kind !== 'subagent' && String(it.jobId) === String(jobId)) {
          removed = true;
          continue;
        }
        out.push(it);
      }
      if (!removed) return false;
      bucket.items = out;
      if (!out.length && !bucket.inflight) {
        clearInboxTimer(bucket);
        pendingInbox.delete(sid);
      }
      return removed;
    }

    /* ------------------------------------------------------------------ *
     * 队友完成 digest 格式（作为统一收件箱里的一个内容区块）
     *
     * - 每个子代理仍各自写 subagent.finished 事件、任务元数据与 emit；
     * - 同一父会话短时间内完成的多个队友在收件箱里合并成一个 digest 区块；
     * - digest 只含计数 + jobId/agentId/标题/状态 + 一行摘要，完整摘要仍在事件/任务面板；
     * - 后台 job 通知、AI 消息、队友 digest 何时注入/唤醒由统一 inbox 调度。
     * ------------------------------------------------------------------ */

    /* 预算口径与子代理管理器一致：有效 tokens = 未命中缓存输入 + 输出。 */
    function usageEffectiveTotal(usage) {
      if (typeof AG.usageEffectiveTokens === 'function') return AG.usageEffectiveTokens(usage);
      return 0;
    }

    function digestOneLine(text, maxChars) {
      var s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
      var max = maxChars > 0 ? Math.floor(maxChars) : 160;
      if (s.length <= max) return s;
      return s.slice(0, Math.max(0, max - 1)) + '…';
    }

    /*
     * 父会话 digest 不暴露 token 用量/预算：被预算耗尽停止的队友在父模型看来
     * 只是“已停止”，并提示可用 send_message 显式唤醒继续（保留已有上下文）。
     */
    var SUBAGENT_RESUME_HINT = '可用 send_message 显式唤醒继续（保留已有上下文）';
    var SUBAGENT_RESUMABLE_STOP_LABEL = '已停止（可唤醒）';

    function digestErrorText(err) {
      if (err == null) return '';
      if (typeof err === 'string') return err;
      if (typeof err !== 'object') return String(err);
      var code = err.code ? '[' + String(err.code) + '] ' : '';
      var message = err.message != null ? String(err.message) : String(err);
      var reason = err.reason && err.reason !== 'token_budget' ? ' (' + String(err.reason) + ')' : '';
      return code + message + reason;
    }

    function subagentDigestStatus(data) {
      var err = data && data.error && typeof data.error === 'object' ? data.error : null;
      var reason = err && err.reason ? String(err.reason) : '';
      if (data && (data.state === 'done' || (data.ok === true && !data.state))) {
        return { key: 'ok', label: '成功' };
      }
      if (data && data.state === 'cancelled') return { key: 'cancelled', label: '已取消' };
      if (reason === 'token_budget' || (data && data.budgetExceeded === true)) {
        return { key: 'stopped', label: SUBAGENT_RESUMABLE_STOP_LABEL };
      }
      if (reason === 'interrupted') return { key: 'interrupted', label: '已中断' };
      if (reason === 'timeout') return { key: 'timeout', label: '超时' };
      return { key: 'error', label: '失败' };
    }

    function subagentDigestSummaryLine(data, statusInfo) {
      var err = data && data.error && typeof data.error === 'object' ? data.error : null;
      var resultLine = digestOneLine(data && data.resultSummary, 160);
      if (statusInfo.key === 'ok') return resultLine || '(无结果摘要)';
      if (statusInfo.key === 'stopped') {
        var parts = [SUBAGENT_RESUME_HINT];
        if (resultLine) parts.push('结果: ' + resultLine);
        else parts.push('无结果');
        return parts.join('；');
      }
      if (statusInfo.key === 'interrupted') {
        return digestOneLine((err && err.message) || '运行中断', 160);
      }
      if (statusInfo.key === 'cancelled') {
        var reason = err && err.reason ? String(err.reason) : '';
        if (reason === 'model_cancel') return '模型取消';
        if (reason === 'user_cancel') return '用户取消';
        return digestOneLine((err && err.message) || '已取消', 160);
      }
      if (statusInfo.key === 'timeout') {
        return digestOneLine((err && err.message) || '超过时间预算', 160);
      }
      return digestOneLine(digestErrorText(err) || '运行失败', 160);
    }

    function makeSubagentDigestItem(data) {
      var statusInfo = subagentDigestStatus(data);
      var err = data && data.error && typeof data.error === 'object' ? data.error : null;
      var reason = err && err.reason ? String(err.reason) : '';
      var canResume = !!(data && (data.state === 'done' || data.state === 'error' ||
        data.state === 'cancelled' || data.canResume === true || reason === 'token_budget'));
      return {
        key: String(data.jobId === undefined || data.jobId === null ? '' : data.jobId) + '|' +
          String(data.finishedAt || '') + '|' + String(data.state || '') + '|' +
          String(data.turns === undefined || data.turns === null ? '' : data.turns),
        jobId: data.jobId === undefined ? null : data.jobId,
        agentId: data.agentId === undefined ? null : data.agentId,
        title: digestOneLine(data.title || '(无标题)', 80),
        state: data.state === undefined ? null : data.state,
        ok: data.ok === true,
        status: statusInfo.key,
        statusLabel: statusInfo.label,
        summaryLine: subagentDigestSummaryLine(data, statusInfo),
        hasResult: data.hasResult === true ||
          !!(data.resultSummary && String(data.resultSummary).trim()),
        errorCode: err && err.code ? String(err.code) : null,
        errorReason: reason === 'token_budget' ? 'stopped' : (reason || null),
        canResume: canResume,
        resumeHint: canResume ? SUBAGENT_RESUME_HINT : null,
        timeBudgetMs: data && data.timeBudgetMs !== undefined ? data.timeBudgetMs : null,
        timedOut: !!(data && (data.timedOut === true || (err && err.reason === 'timeout')))
      };
    }

    function formatSubagentDigest(items) {
      var counts = { ok: 0, error: 0, stopped: 0, interrupted: 0, timeout: 0, cancelled: 0 };
      for (var i = 0; i < items.length; i++) {
        if (counts[items[i].status] !== undefined) counts[items[i].status] += 1;
      }
      var labels = [
        ['ok', '成功'],
        ['error', '失败'],
        ['stopped', SUBAGENT_RESUMABLE_STOP_LABEL],
        ['interrupted', '已中断'],
        ['timeout', '超时'],
        ['cancelled', '已取消']
      ];
      var countParts = [];
      for (var c = 0; c < labels.length; c++) {
        if (counts[labels[c][0]] > 0) countParts.push(labels[c][1] + ' ' + counts[labels[c][0]]);
      }
      var lines = [];
      lines.push('[队友完成摘要] 共 ' + items.length + ' 个队友任务结束' +
        (countParts.length ? '（' + countParts.join('，') + '）' : ''));
      for (var j = 0; j < items.length; j++) {
        var item = items[j];
        lines.push((j + 1) + '. [' + item.statusLabel + '] jobId=' +
          String(item.jobId === null || item.jobId === undefined ? '-' : item.jobId) +
          ' agentId=' + String(item.agentId === null || item.agentId === undefined ? '-' : item.agentId) +
          ' 标题=' + item.title + ' — ' + item.summaryLine);
      }
      return lines.join('\n');
    }

    async function inboxMessagePersisted(sessionId, runId, text) {
      if (!runId || !text) return false;
      try {
        var events = await store.listEvents(sessionId);
        for (var i = events.length - 1; i >= 0; i--) {
          var ev = events[i];
          if (!ev || ev.type !== 'user.message') continue;
          var erid = (ev.runId !== undefined && ev.runId !== null)
            ? String(ev.runId)
            : ((ev.data && ev.data.runId !== undefined && ev.data.runId !== null) ? String(ev.data.runId) : '');
          if (erid !== String(runId)) continue;
          var d = ev.data && typeof ev.data === 'object' ? ev.data : {};
          if (d.hidden === true && d.synthetic === true && String(d.content) === text) return true;
          if (d.inbox === true && String(d.content) === text) return true;
        }
      } catch (_e) {}
      return false;
    }

    function queueSubagentDigest(data) {
      var sid = data && data.parentSessionId ? String(data.parentSessionId) : '';
      if (!sid) return false;
      var item = {
        kind: 'subagent',
        jobId: data.jobId === undefined ? null : data.jobId,
        agentId: data.agentId === undefined ? null : data.agentId,
        digest: makeSubagentDigestItem(data),
        meta: {}
      };
      var queued = queueInboxItem(sid, item);
      if (!queued) return false;
      var bucket = pendingInbox.get(sid);
      var subForSession = 0;
      if (bucket) {
        for (var i = 0; i < bucket.items.length; i++) {
          if (bucket.items[i] && bucket.items[i].kind === 'subagent') subForSession++;
        }
      }
      emit('subagent:digest-queued', {
        sessionId: sid,
        jobId: item.jobId,
        agentId: item.agentId,
        pending: subForSession
      });
      maybeScheduleInboxWake(sid, subagentDigestDelayMs);
      return true;
    }

    async function settleInboxWake(sid, bucket, items, text, handle, result) {
      try {
        var status = result && result.status ? String(result.status) : 'done';
        var runId = handle && handle.runId ? handle.runId : (result && result.runId ? result.runId : null);
        var persisted = false;
        if (status !== 'done') persisted = await inboxMessagePersisted(sid, runId, text);
        bucket.inflight = false;
        bucket.inflightSubagentKeys = null;
        if (disposed) return;
        var current = pendingInbox.get(sid);
        if (status === 'done' || persisted) {
          if (current === bucket) {
            if (bucket.items.length) {
              maybeScheduleInboxWake(sid, subagentDigestDelayMs);
            } else if (!bucket.timer) {
              pendingInbox.delete(sid);
            }
          }
          return;
        }
        if (current !== bucket) return;
        if (status === 'cancelled') {
          var cancelled = items.concat(bucket.items.splice(0, bucket.items.length));
          clearInboxTimer(bucket);
          pendingInbox.delete(sid);
          emitInboxDropped(sid, cancelled, 'run_cancelled');
          return;
        }
        bucket.items = items.concat(bucket.items);
        emitInboxDeliveryError(sid, items, {
          code: (result && result.error && result.error.code) || ERR.EIO,
          message: (result && result.error && result.error.message) || '收件箱通知投递失败',
          reason: 'delivery_failed'
        });
        maybeScheduleInboxWake(sid, subagentDigestRetryMs);
      } catch (_eSettle) {
        try {
          bucket.inflight = false;
          bucket.inflightSubagentKeys = null;
          if (!disposed && pendingInbox.get(sid) === bucket && items && items.length) {
            bucket.items = items.concat(bucket.items);
            maybeScheduleInboxWake(sid, subagentDigestRetryMs);
          }
        } catch (_eRestore) {}
      }
    }

    async function drainInboxOnce() {
      if (disposed) return;
      var ids = Array.from(pendingInbox.keys());
      for (var i = 0; i < ids.length; i++) {
        if (disposed) return;
        var sid = ids[i];
        if (activeRuns.has(sid) || compactionSessions.has(sid)) continue;
        var q = queues.get(sid);
        if (q && q.length) continue;
        if (activeRuns.size >= maxActiveRuns) break;
        var bucket = pendingInbox.get(sid);
        if (!bucket || bucket.inflight) continue;
        if (!bucket.items.length) {
          if (!bucket.timer) pendingInbox.delete(sid);
          continue;
        }
        // 已 stopped 的子代理只接受显式 agent-message 唤醒；其它通知保留但不启动 run。
        if (stoppedSessions.has(sid) && !inboxHasAgentMessage(bucket)) {
          clearInboxTimer(bucket);
          continue;
        }
        var wakeCount = wakeCounts.get(sid) || 0;
        if (maxConsecutiveWakes > 0 && wakeCount >= maxConsecutiveWakes) {
          clearInboxTimer(bucket);
          if (!bucket.capped) {
            bucket.capped = true;
            emitInboxWakeCapped(sid, bucket, wakeCount);
          }
          continue;
        }
        clearInboxTimer(bucket);
        bucket.inflight = true;
        var session = null;
        try { session = await store.getSession(sid); } catch (_eSession) { session = null; }
        if (disposed) { bucket.inflight = false; return; }
        if (pendingInbox.get(sid) !== bucket) { bucket.inflight = false; continue; }
        if (!bucket.items.length) {
          bucket.inflight = false;
          if (!bucket.timer) pendingInbox.delete(sid);
          continue;
        }
        if (!session || session.archived === true) {
          bucket.inflight = false;
          var dropped = bucket.items.splice(0, bucket.items.length);
          clearInboxTimer(bucket);
          pendingInbox.delete(sid);
          emitInboxDropped(sid, dropped, !session ? 'session_missing' : 'session_archived');
          continue;
        }
        if (activeRuns.has(sid) || compactionSessions.has(sid) || ((queues.get(sid) || []).length > 0)) {
          bucket.inflight = false;
          continue;
        }
        var items = bucket.items.splice(0, bucket.items.length);
        var inflightKeys = new Set();
        for (var k = 0; k < items.length; k++) {
          var item = items[k];
          if (item && item.kind === 'subagent' && item.digest && item.digest.key) inflightKeys.add(item.digest.key);
        }
        bucket.inflightSubagentKeys = inflightKeys;
        var batch = buildInboxBatch(items);
        var handle = null;
        try {
          handle = beginRun(sid, batch.text, inboxWakeOpts(items));
          if (stoppedSessions.has(sid)) markSubagentStopped(sid, false);
        } catch (errLaunch) {
          var eLaunch = AG.asError(errLaunch);
          bucket.inflight = false;
          bucket.inflightSubagentKeys = null;
          bucket.items = items.concat(bucket.items);
          emitInboxDeliveryError(sid, items, {
            code: eLaunch.code || ERR.EIO,
            message: eLaunch.message || String(eLaunch),
            reason: 'delivery_failed'
          });
          maybeScheduleInboxWake(sid, subagentDigestRetryMs);
          continue;
        }
        var nextWakeCount = wakeCount + 1;
        wakeCounts.set(sid, nextWakeCount);
        bucket.capped = false;
        var deliveredPayload = Object.assign({
          sessionId: sid,
          mode: 'wake',
          runId: handle && handle.runId ? handle.runId : null,
          wakeCount: nextWakeCount,
          maxConsecutiveWakes: maxConsecutiveWakes,
          pending: bucket.items.length,
          at: AG.nowIso()
        }, inboxCountPayload(items));
        emit('inbox:delivered', deliveredPayload);
        (function (sidArg, bucketArg, itemsArg, textArg, handleArg) {
          var settle = function (res) {
            return settleInboxWake(sidArg, bucketArg, itemsArg, textArg, handleArg, res);
          };
          if (handleArg && handleArg.promise && typeof handleArg.promise.then === 'function') {
            handleArg.promise.then(settle, function (errPromise) {
              var ePromise = AG.asError(errPromise);
              return settle({
                status: 'error',
                error: { code: ePromise.code || ERR.EIO, message: ePromise.message || String(ePromise) }
              });
            }).catch(function () {});
          } else {
            settle({ status: 'done' });
          }
        })(sid, bucket, items, batch.text, handle);
      }
    }

    function drainInbox() {
      if (disposed) return Promise.resolve();
      if (inboxDrainPromise) {
        inboxDrainRequested = true;
        return inboxDrainPromise;
      }
      inboxDrainPromise = (async function () {
        try {
          do {
            inboxDrainRequested = false;
            await drainInboxOnce();
          } while (inboxDrainRequested && !disposed);
        } catch (eDrain) {
          try { console.warn('[devtool-agent] drainInbox', eDrain); } catch (_eWarn) {}
        } finally {
          inboxDrainPromise = null;
        }
      })();
      return inboxDrainPromise;
    }

    async function notifyJobFinished(notice) {
      if (!notice || !notice.sessionId) return { ok: false, reason: 'no_session' };
      var sid = String(notice.sessionId);
      var session = null;
      try { session = await store.getSession(sid); } catch (_eSession) { session = null; }
      if (!session) return { ok: false, reason: 'session_missing' };
      var data = {
        sessionId: sid,
        jobId: notice.jobId === undefined ? null : notice.jobId,
        kind: notice.kind === undefined ? null : notice.kind,
        label: notice.label === undefined ? null : notice.label,
        toolId: notice.toolId === undefined ? null : notice.toolId,
        agentId: notice.agentId === undefined ? null : notice.agentId,
        depth: notice.depth === undefined ? null : notice.depth,
        state: notice.state === undefined ? null : notice.state,
        ok: notice.ok === true,
        error: notice.error === undefined ? null : notice.error,
        errorCode: notice.errorCode === undefined ? null : notice.errorCode,
        cancelled: notice.cancelled === true,
        timedOut: notice.timedOut === true,
        text: typeof notice.text === 'string' ? notice.text.slice(0, 4096) : ''
      };
      try {
        var stored = await store.appendEvent(sid, { type: 'job.finished', data: data });
        emit('session:event', { sessionId: sid, event: stored });
      } catch (eAppend) {
        return {
          ok: false,
          reason: 'append_failed',
          error: { code: (eAppend && eAppend.code) || ERR.EIO, message: (eAppend && eAppend.message) || String(eAppend) }
        };
      }
      emit('job:finished', data);
      queueJobNotice({
        sessionId: sid,
        jobId: data.jobId,
        text: data.text,
        agentId: data.agentId,
        depth: data.depth,
        kind: data.kind,
        label: data.label
      });
      return { ok: true };
    }

    async function notifyAgentMessage(notice) {
      if (!notice || !notice.recipientSessionId) return { ok: false, reason: 'no_session' };
      var sid = String(notice.recipientSessionId);
      var session = null;
      try { session = await store.getSession(sid); } catch (_eSession) { session = null; }
      if (!session) return { ok: false, reason: 'session_missing' };
      var text = typeof notice.text === 'string' && notice.text ? notice.text : String(notice.content || '');
      if (!text) return { ok: false, reason: 'empty_message' };
      var recipientAgentId = notice.toAgentId ||
        (session.meta && session.meta.subagent && session.meta.subagent.agentId) ||
        (session.parentSessionId ? null : 'root') || 'root';
      queueAgentMessageNotice({
        sessionId: sid,
        jobId: notice.jobId,
        text: text,
        agentMessage: true,
        fromAgentId: notice.fromAgentId,
        fromSessionId: notice.fromSessionId,
        messageId: notice.messageId,
        agentId: recipientAgentId,
        depth: session.depth || 0
      });
      return { ok: true, toSessionId: sid };
    }

    async function notifySubagentFinished(notice) {
      if (!notice || !notice.parentSessionId) return { ok: false, reason: 'no_parent' };
      var sid = String(notice.parentSessionId);
      var session = null;
      try { session = await store.getSession(sid); } catch (_eParent) { session = null; }
      if (!session) return { ok: false, reason: 'session_missing' };
      var resultSummary = typeof notice.resultSummary === 'string' ? notice.resultSummary : '';
      var usageEffective = usageEffectiveTotal(notice.usage);
      var tokensUsedRaw = Number(notice.tokensUsed);
      var tokensUsed = (notice.tokensUsed !== undefined && notice.tokensUsed !== null &&
        isFinite(tokensUsedRaw) && tokensUsedRaw >= 0)
        ? Math.floor(tokensUsedRaw)
        : usageEffective;
      var budgetRaw = Number(notice.tokenBudget);
      var tokenBudget = (notice.tokenBudget !== undefined && notice.tokenBudget !== null &&
        isFinite(budgetRaw) && budgetRaw >= 0)
        ? Math.floor(budgetRaw)
        : 0;
      if (tokensUsed === 0 && notice.error && typeof notice.error === 'object' &&
          notice.error.spentTokens !== undefined && notice.error.spentTokens !== null) {
        var spentErr = Number(notice.error.spentTokens);
        if (isFinite(spentErr) && spentErr >= 0) tokensUsed = Math.floor(spentErr);
      }
      if (tokenBudget === 0 && notice.error && typeof notice.error === 'object' &&
          notice.error.budgetTokens !== undefined && notice.error.budgetTokens !== null) {
        var budgetErr = Number(notice.error.budgetTokens);
        if (isFinite(budgetErr) && budgetErr >= 0) tokenBudget = Math.floor(budgetErr);
      }
      var errorReason = notice.error && typeof notice.error === 'object' && notice.error.reason
        ? String(notice.error.reason)
        : '';
      var budgetExceeded = notice.budgetExceeded === true ||
        (tokenBudget > 0 && tokensUsed >= tokenBudget) ||
        errorReason === 'token_budget';
      var tokensRemaining = tokenBudget > 0 ? Math.max(0, tokenBudget - tokensUsed) : null;
      var hasResult = notice.hasResult === true || !!resultSummary.trim();
      var turnsRaw = Number(notice.turns);
      var turns = (notice.turns !== undefined && notice.turns !== null &&
        isFinite(turnsRaw) && turnsRaw >= 0)
        ? Math.floor(turnsRaw)
        : null;
      var lastRunRaw = Number(notice.lastRunDurationMs);
      var lastRunDurationMs = (notice.lastRunDurationMs !== undefined && notice.lastRunDurationMs !== null &&
        isFinite(lastRunRaw) && lastRunRaw >= 0)
        ? Math.floor(lastRunRaw)
        : null;
      var totalDurationRaw = Number(notice.totalDurationMs);
      var totalDurationMs = (notice.totalDurationMs !== undefined && notice.totalDurationMs !== null &&
        isFinite(totalDurationRaw) && totalDurationRaw >= 0)
        ? Math.floor(totalDurationRaw)
        : null;
      var noticeTimeBudgetRaw = Number(notice.timeBudgetMs);
      var noticeTimeBudgetMs = (notice.timeBudgetMs !== undefined && notice.timeBudgetMs !== null &&
        isFinite(noticeTimeBudgetRaw) && noticeTimeBudgetRaw >= 0)
        ? Math.floor(noticeTimeBudgetRaw)
        : 0;
      var noticeTimedOut = notice.timedOut === true ||
        (notice.error && typeof notice.error === 'object' && notice.error.reason === 'timeout');
      var noticeState = notice.state === undefined ? null : notice.state;
      var noticeCanResume = noticeState === 'done' || noticeState === 'error' ||
        noticeState === 'cancelled' || errorReason === 'token_budget';
      var data = {
        parentSessionId: sid,
        parentAgentId: notice.parentAgentId === undefined ? null : notice.parentAgentId,
        jobId: notice.jobId === undefined ? null : notice.jobId,
        sessionId: notice.childSessionId === undefined ? null : notice.childSessionId,
        agentId: notice.agentId === undefined ? null : notice.agentId,
        mode: notice.mode === undefined ? null : notice.mode,
        title: notice.title === undefined ? null : notice.title,
        state: notice.state === undefined ? null : notice.state,
        ok: notice.ok === true,
        error: notice.error === undefined ? null : notice.error,
        resultSummary: resultSummary,
        usage: notice.usage === undefined ? null : notice.usage,
        cache: notice.cache === undefined ? null : notice.cache,
        startedAt: notice.startedAt === undefined ? null : notice.startedAt,
        finishedAt: notice.finishedAt === undefined ? null : notice.finishedAt,
        durationMs: notice.durationMs === undefined ? null : notice.durationMs,
        lastRunDurationMs: lastRunDurationMs,
        totalDurationMs: totalDurationMs,
        turns: turns,
        timeBudgetMs: noticeTimeBudgetMs,
        timeoutTriggered: notice.timeoutTriggered === true,
        timedOut: noticeTimedOut,
        tokenBudget: tokenBudget,
        tokensUsed: tokensUsed,
        tokensRemaining: tokensRemaining,
        budgetExceeded: budgetExceeded,
        budgetBasis: 'effective',
        hasResult: hasResult,
        canResume: noticeCanResume,
        resumeHint: noticeCanResume ? SUBAGENT_RESUME_HINT : null,
        text: typeof notice.text === 'string' ? notice.text.slice(0, 4096) : ''
      };
      try {
        var stored = await store.appendEvent(sid, { type: 'subagent.finished', data: data });
        emit('session:event', { sessionId: sid, event: stored });
      } catch (eAppend) {
        return {
          ok: false,
          reason: 'append_failed',
          error: { code: (eAppend && eAppend.code) || ERR.EIO, message: (eAppend && eAppend.message) || String(eAppend) }
        };
      }
      emit('subagent:finished', data);
      // 任务面板/事件保留单个结果；父会话只收聚合 digest，不逐条启动 run。
      queueSubagentDigest(data);
      return { ok: true };
    }

    async function sendMessage(sessionId, content, opts) {
      if (disposed) throw AG.makeError(ERR.EIO, 'agent 服务已销毁');
      if (typeof content !== 'string' || !content.trim()) throw AG.makeError(ERR.EINVAL, '消息不能为空');
      var session = await store.getSession(sessionId);
      if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sessionId, { id: sessionId });
      var provider = currentProvider();
      if (!provider) throw AG.makeError(ERR.EPROVIDER, '尚未配置模型 Provider：请先在设置中填写 Base URL、API Key 和模型名');
      // 用户发起的普通消息是“人回来了”的信号：重置连续 idle wake 计数，
      // 被 wake 上限压住的 pending 通知会在本次 run 的 next-step 注入；
      // 同时清除 stopped 标记（用户显式消息允许重新唤醒已停止的子代理）。
      if (!(opts && opts.synthetic === true)) {
        resetWakeCount(sessionId, 'user_message');
        if (stoppedSessions.has(String(sessionId))) markSubagentStopped(sessionId, false);
      }
      if (activeRuns.has(sessionId) || compactionSessions.has(sessionId) || activeRuns.size >= maxActiveRuns) {
        return enqueueMessage(sessionId, content, opts);
      }
      var handle = beginRun(sessionId, content, opts || {});
      return { queued: false, runId: handle.runId, promise: handle.promise };
    }

    function stop(sessionId) {
      var had = false;
      if (clearSessionQueue(sessionId, 'stop') > 0) had = true;
      var handle = activeRuns.get(sessionId);
      if (handle) {
        had = true;
        try { handle.controller.abort(); } catch (_e) {}
      }
      return had;
    }

    function stopAll() {
      var ids = [];
      activeRuns.forEach(function (_h, id) { ids.push(id); });
      queues.forEach(function (_q, id) { if (ids.indexOf(id) < 0) ids.push(id); });
      var any = false;
      for (var i = 0; i < ids.length; i++) {
        if (stop(ids[i])) any = true;
      }
      return any;
    }

    function removeQueued(sessionId, queueId) {
      var q = queues.get(sessionId);
      if (!q || !q.length) return false;
      for (var i = 0; i < q.length; i++) {
        if (q[i].id === queueId) {
          var removed = q.splice(i, 1)[0];
          emit('queue:remove', { sessionId: sessionId, queueId: removed.id, content: removed.content, position: i + 1 });
          if (!q.length) queues.delete(sessionId);
          return true;
        }
      }
      return false;
    }

    function getActiveRun(sessionId) {
      var h = activeRuns.get(sessionId);
      if (!h) return null;
      return { runId: h.runId, sessionId: h.sessionId, status: h.status, startedAt: h.startedAt };
    }

    function isActive(sessionId) {
      return activeRuns.has(sessionId);
    }

    async function openSession(sessionId) {
      if (!activeRuns.has(sessionId)) {
        try {
          var rep = await store.repair(sessionId);
          if (rep && rep.repaired === true) {
            emit('session:repaired', { sessionId: sessionId, actions: rep.actions || [], session: rep.session || null });
          }
        } catch (_e) {}
      }
      return store.getProjection(sessionId);
    }

    async function repairAll() {
      var list = await store.listSessions({ includeArchived: true, includeSubagents: true });
      var out = [];
      for (var i = 0; i < list.length; i++) {
        var s = list[i];
        if (activeRuns.has(s.id)) continue;
        try {
          var rep = await store.repair(s.id);
          if (rep && rep.repaired === true) {
            out.push({ sessionId: s.id, actions: rep.actions || [] });
            emit('session:repaired', { sessionId: s.id, actions: rep.actions || [], session: rep.session || null });
          }
        } catch (_e) {}
      }
      return out;
    }

    async function createSession(input) {
      var next = Object.assign({}, input || {});
      var meta = (AG.isPlainObject(next.meta) ? Object.assign({}, next.meta) : {});
      var binding;
      if (AG.isPlainObject(meta.agentWorkspace)) {
        binding = await validateWorkspaceBinding(meta.agentWorkspace);
      } else {
        var spaceId = (typeof next.workspaceId === 'string' && next.workspaceId) ? next.workspaceId : currentSpaceId();
        if (isSpecialWorkspaceSpace(spaceId)) spaceId = 'default';
        binding = { spaceId: spaceId, rootPath: '/' };
      }
      meta.agentWorkspace = binding;
      if (!Array.isArray(meta.agentWorkspaceGrants)) meta.agentWorkspaceGrants = [];
      next.meta = meta;
      next.workspaceId = binding.spaceId;
      var s = await store.createSession(next);
      emit('session:update', { sessionId: s.id, session: s, reason: 'created' });
      return s;
    }

    async function updateSession(sessionId, patch) {
      if (!AG.isPlainObject(patch)) throw AG.makeError(ERR.EINVAL, 'patch 必须是对象');
      var hasArchiveFlag = patch.archived === true || patch.archived === false;
      /*
       * 归档即撤销开发者模式：不用“归档后仍保留开启标记”的状态；恢复归档后需用户
       * 重新手动开启。用 metaPatch 只关掉 developerMode，保留工作区绑定/授权。
       */
      var archivePatch = patch;
      if (patch.archived === true) {
        archivePatch = Object.assign({}, patch, {
          metaPatch: Object.assign({}, AG.isPlainObject(patch.metaPatch) ? patch.metaPatch : {}, {
            developerMode: false,
            subagentTimeLimitMs: 0,
            subagentInheritTimeLimit: false,
            subagentInheritDeveloperMode: false
          })
        });
      }
      var descendants = [];
      if (hasArchiveFlag) {
        descendants = await collectDescendantSessionIds(sessionId);
        if (patch.archived === true) {
          var busy = [sessionId].concat(descendants);
          for (var bi = 0; bi < busy.length; bi++) {
            if (activeRuns.has(busy[bi]) || compactionSessions.has(busy[bi])) {
              throw AG.makeError(ERR.EINVAL, '会话树正在运行或压缩，不能归档；请先停止或等待结束', {
                sessionId: busy[bi]
              });
            }
          }
        }
      }
      if (hasArchiveFlag) {
        for (var ai = 0; ai < descendants.length; ai++) {
          var childId = descendants[ai];
          try {
            var childPatch = { archived: patch.archived };
            if (patch.archived === true) {
              childPatch.metaPatch = {
                developerMode: false,
                subagentTimeLimitMs: 0,
                subagentInheritTimeLimit: false,
                subagentInheritDeveloperMode: false
              };
            }
            var child = await store.updateSession(childId, childPatch);
            emit('session:update', { sessionId: childId, session: child, reason: 'archive_cascade' });
          } catch (_eArchiveChild) {}
        }
      }
      var s = await store.updateSession(sessionId, archivePatch);
      if (patch.archived === true) developerModeToggledSessions.delete(sessionId);
      emit('session:update', { sessionId: sessionId, session: s, reason: 'update' });
      return s;
    }

    async function collectDescendantSessionIds(rootId) {
      var out = [];
      var seen = Object.create(null);
      var queue = [rootId];
      while (queue.length) {
        var current = queue.shift();
        if (!current || typeof store.listChildren !== 'function') continue;
        var children = [];
        try { children = await store.listChildren(current); } catch (_eChildren) { children = []; }
        for (var i = 0; i < children.length; i++) {
          var cid = children[i] && children[i].id ? String(children[i].id) : '';
          if (!cid || cid === rootId || seen[cid]) continue;
          seen[cid] = true;
          out.push(cid);
          queue.push(cid);
        }
      }
      return out;
    }

    async function stopSessionForDelete(sessionId) {
      var handle = activeRuns.get(sessionId);
      if (handle) {
        stop(sessionId);
        try { await handle.promise; } catch (_e) {}
        handle = activeRuns.get(sessionId);
        if (handle) {
          // 极端情况下新的 run 由队列启动；再停一次
          stop(sessionId);
          try { await handle.promise; } catch (_e2) {}
        }
      } else {
        stop(sessionId);
      }
      queues.delete(sessionId);
      clearInboxSession(sessionId, 'session_deleted');
      stoppedSessions.delete(String(sessionId));
      budgetExemptSessions.delete(String(sessionId));
      instructionsState.delete(sessionId);
      developerModeToggledSessions.delete(sessionId);
    }

    async function deleteSession(sessionId) {
      if (compactionSessions.has(sessionId)) {
        throw AG.makeError(ERR.EINVAL, '会话正在压缩上下文，请等待压缩结束', { sessionId: sessionId });
      }
      var descendants = await collectDescendantSessionIds(sessionId);
      for (var di = 0; di < descendants.length; di++) {
        if (compactionSessions.has(descendants[di])) {
          throw AG.makeError(ERR.EINVAL, '队友会话正在压缩上下文，请等待压缩结束', { sessionId: descendants[di] });
        }
      }
      var allSessionIds = [sessionId].concat(descendants);
      /*
       * 删除清理范围：
       * - 页内 job：取消并清 owner（避免删除后完成通知/ session_missing）；
       * - 内存子代理任务/owner：从 manager 移除，阻止后续 finalize 通知；
       * - 排队/收件箱/唤醒计数/指令状态：随 stopSessionForDelete 一起清空；
       * - 工作区文件、附件/截图共享文件与审计记录不在会话删除范围内。
       * 先清运行中的 job/子任务，再停 run，避免停 run 期间补发通知。
       */
      if (typeof options.cleanupSessionRuntime === 'function') {
        try {
          await options.cleanupSessionRuntime(allSessionIds.slice());
        } catch (_eCleanupRuntime) {}
      }
      // 先停掉整棵子树，再由深到浅删除；store 自身的 deleteSession 不做级联。
      for (var ds = descendants.length - 1; ds >= 0; ds--) {
        await stopSessionForDelete(descendants[ds]);
      }
      for (var dd = descendants.length - 1; dd >= 0; dd--) {
        var childId = descendants[dd];
        var childOk = false;
        try { childOk = await store.deleteSession(childId, { cascade: true }); } catch (_eChildDel) { childOk = false; }
        if (childOk) emit('session:deleted', { sessionId: childId, parentSessionId: sessionId, cascade: true });
      }
      await stopSessionForDelete(sessionId);
      var ok = await store.deleteSession(sessionId, { cascade: true });
      if (ok) emit('session:deleted', { sessionId: sessionId });
      return ok;
    }

    function dispose() {
      disposed = true;
      stopAll();
      queues.clear();
      compactionSessions.clear();
      pendingInbox.forEach(function (bucket) { clearInboxTimer(bucket); });
      pendingInbox.clear();
      wakeCounts.clear();
      stoppedSessions.clear();
      budgetExemptSessions.clear();
      inboxDrainRequested = false;
    }

    function currentCompactionOptions() {
      if (contextEngine && typeof contextEngine.resolveCompactionOptions === 'function') {
        try { return contextEngine.resolveCompactionOptions({}); } catch (_e) {}
      }
      var out = {};
      var defaults = AG.contextDefaults || {};
      Object.keys(defaults).forEach(function (k) { out[k] = defaults[k]; });
      var custom = runtime.compactionOptions || {};
      Object.keys(custom).forEach(function (k) { out[k] = custom[k]; });
      return out;
    }

    async function getContext(sessionId, overrides) {
      overrides = overrides || {};
      if (typeof AG.projectContext !== 'function') {
        throw AG.makeError(ERR.EINVAL, '上下文计量模块未加载');
      }
      var events = await store.listEvents(sessionId);
      var opts = currentCompactionOptions();
      var contextTeamMode = false;
      try { contextTeamMode = await resolveTeamMode(sessionId); } catch (_eContextTeam) { contextTeamMode = false; }
      var contextSubagent = false;
      var contextSession = null;
      try {
        contextSession = await store.getSession(sessionId);
        contextSubagent = runIdentityFromSession(contextSession, sessionId).subagent;
      } catch (_eContextSession) { contextSubagent = false; contextSession = null; }
      var contextDeveloperMode = await resolveEffectiveDeveloperMode(contextSession);
      var systemPrompt = AG.buildSystemPrompt({
        extra: runtime.systemPromptExtra,
        teamMode: contextTeamMode,
        developerMode: contextDeveloperMode,
        subagent: contextSubagent
      });
      var modelTools = tools && typeof tools.modelTools === 'function' ? tools.modelTools() : [];
      modelTools = filterTeamModelTools(modelTools, contextTeamMode);
      modelTools = filterDeveloperModeModelTools(modelTools, contextDeveloperMode);
      var contextWindow = overrides.contextWindow !== undefined ? overrides.contextWindow : runtime.contextWindow;
      var reservedOutput = overrides.reservedOutputTokens !== undefined
        ? overrides.reservedOutputTokens
        : runtime.maxOutputTokens;
      return AG.projectContext(events, {
        contextWindow: contextWindow,
        reservedOutputTokens: reservedOutput,
        thresholdRatio: opts.thresholdRatio,
        headroomTokens: opts.headroomTokens,
        retainRatio: opts.retainRatio,
        retainTokens: opts.retainTokens,
        maxSummaryTokens: opts.maxSummaryTokens,
        compactionRetries: opts.compactionRetries,
        maxOverflowRetries: opts.maxOverflowRetries,
        systemPrompt: systemPrompt,
        modelTools: modelTools,
        includeReasoning: runtime.reasoningReplay === true
      });
    }

    function normalizeWorkspaceRoot(input) {
      var s = (input === undefined || input === null) ? '/' : String(input).trim();
      if (!s) s = '/';
      if (s.indexOf('\u0000') !== -1) throw AG.makeError(ERR.EINVAL, '工作区根路径不能包含 NUL 字符');
      if (s.charAt(0) !== '/') s = '/' + s;
      var parts = s.split('/');
      var out = [];
      for (var i = 0; i < parts.length; i++) {
        var p = parts[i];
        if (!p || p === '.') continue;
        if (p === '..') {
          if (!out.length) throw AG.makeError(ERR.EROOT, '工作区根路径不能越出空间根: ' + s);
          out.pop();
        } else {
          out.push(p);
        }
      }
      return out.length ? '/' + out.join('/') : '/';
    }

    function currentSpaceId() {
      try {
        if (host && typeof host.activeWorkspaceId === 'function') {
          var id = host.activeWorkspaceId();
          if (typeof id === 'string' && id) return id;
        }
      } catch (_e) {}
      try {
        var services = host && typeof host.getServices === 'function' ? host.getServices() : null;
        var ws = services && services.workspace;
        if (ws && typeof ws.currentId === 'string' && ws.currentId) return ws.currentId;
      } catch (_e2) {}
      return 'default';
    }

    function isSpecialWorkspaceSpace(spaceId) {
      return spaceId === '_self' || spaceId === 'agent-files' || spaceId === 'logs';
    }

    function getWorkspaceService() {
      try {
        var services = host && typeof host.getServices === 'function' ? host.getServices() : null;
        var ws = services && services.workspace;
        return ws && typeof ws === 'object' ? ws : null;
      } catch (_e) { return null; }
    }

    async function validateWorkspaceBinding(input) {
      if (!AG.isPlainObject(input)) throw AG.makeError(ERR.EINVAL, '工作区绑定必须是对象');
      var spaceId = input.spaceId !== undefined ? input.spaceId : input.workspaceId;
      if (typeof spaceId !== 'string' || !spaceId.trim()) {
        throw AG.makeError(ERR.EINVAL, '工作区绑定缺少 spaceId');
      }
      spaceId = spaceId.trim();
      if (isSpecialWorkspaceSpace(spaceId)) {
        throw AG.makeError(ERR.EINVAL, '特殊空间不能作为普通工作区: ' + spaceId, { field: 'spaceId', reason: 'special_space' });
      }
      var rootPath = normalizeWorkspaceRoot(input.rootPath);
      var ws = getWorkspaceService();
      if (ws && typeof ws.listWorkspaces === 'function') {
        var list = await ws.listWorkspaces({ includeSelf: false });
        var found = Array.isArray(list) && list.some(function (w) { return w && w.id === spaceId; });
        if (!found) throw AG.makeError(ERR.ENOENT, '工作区所在空间不存在: ' + spaceId, { field: 'spaceId', spaceId: spaceId });
      }
      if (ws && typeof ws.stat === 'function') {
        var stat = await ws.stat(spaceId, rootPath);
        if (!stat || stat.type !== 'dir') {
          throw AG.makeError(ERR.EINVAL, '工作区根必须是已存在的目录: ' + rootPath, { field: 'rootPath', rootPath: rootPath, reason: 'not_directory' });
        }
      }
      return { spaceId: spaceId, rootPath: rootPath };
    }

    function readSavedWorkspaceBinding(session) {
      var meta = session && session.meta && typeof session.meta === 'object' ? session.meta : null;
      var raw = meta && meta.agentWorkspace;
      if (raw && typeof raw === 'object' && typeof raw.spaceId === 'string' && raw.spaceId) {
        var spaceId = raw.spaceId;
        if (isSpecialWorkspaceSpace(spaceId)) return null;
        try {
          return { spaceId: spaceId, rootPath: normalizeWorkspaceRoot(raw.rootPath) };
        } catch (_e) { return null; }
      }
      return null;
    }

    async function resolveWorkspaceBinding(sessionId, opts) {
      var session = await store.getSession(sessionId);
      if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sessionId, { id: sessionId });
      var saved = readSavedWorkspaceBinding(session);
      if (saved) return saved;
      var spaceId = (typeof session.workspaceId === 'string' && session.workspaceId && !isSpecialWorkspaceSpace(session.workspaceId))
        ? session.workspaceId
        : currentSpaceId();
      if (isSpecialWorkspaceSpace(spaceId)) spaceId = 'default';
      var binding = { spaceId: spaceId, rootPath: '/' };
      if (opts && opts.persist === true) {
        var meta = Object.assign({}, (session.meta && typeof session.meta === 'object') ? session.meta : {}, {
          agentWorkspace: binding
        });
        try {
          await store.updateSession(sessionId, { meta: meta, workspaceId: binding.spaceId });
        } catch (_ePersist) {}
      }
      return binding;
    }

    async function getWorkspaceBinding(sessionId, opts) {
      return resolveWorkspaceBinding(sessionId, opts);
    }

    async function setWorkspaceBinding(sessionId, input) {
      var session = await store.getSession(sessionId);
      if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sessionId, { id: sessionId });
      if (activeRuns.has(sessionId) || compactionSessions.has(sessionId)) {
        throw AG.makeError(ERR.EINVAL, '会话正在运行或压缩，不能切换工作区；请先停止或等待本轮结束', {
          sessionId: sessionId, reason: 'run_active'
        });
      }
      var queued = queues.get(sessionId);
      if (queued && queued.length) {
        throw AG.makeError(ERR.EINVAL, '会话有排队中的消息，不能切换工作区', {
          sessionId: sessionId, reason: 'queue_not_empty'
        });
      }
      var binding = await validateWorkspaceBinding(input);
      var meta = Object.assign({}, (session.meta && typeof session.meta === 'object') ? session.meta : {}, {
        agentWorkspace: binding
      });
      var updated = await store.updateSession(sessionId, { meta: meta, workspaceId: binding.spaceId });
      emit('session:update', { sessionId: sessionId, session: updated, reason: 'workspace-binding' });
      return binding;
    }

    function normalizeWorkspaceGrant(input) {
      if (!AG.isPlainObject(input)) throw AG.makeError(ERR.EINVAL, '工作区授权必须是对象');
      var spaceId = typeof input.spaceId === 'string' ? input.spaceId.trim() : '';
      if (!spaceId) throw AG.makeError(ERR.EINVAL, '工作区授权缺少 spaceId');
      var rootPath = normalizeWorkspaceRoot(input.rootPath);
      var mode = input.mode === 'rw' ? 'rw' : 'read';
      return { spaceId: spaceId, rootPath: rootPath, mode: mode };
    }

    async function validateWorkspaceGrant(input) {
      var grant = normalizeWorkspaceGrant(input);
      if (grant.mode === 'rw' && isSpecialWorkspaceSpace(grant.spaceId)) {
        throw AG.makeError(ERR.EINVAL, '特殊空间只能授予只读附加访问: ' + grant.spaceId, {
          field: 'spaceId', reason: 'special_space_readonly'
        });
      }
      var ws = getWorkspaceService();
      if (ws && typeof ws.listWorkspaces === 'function') {
        var list = await ws.listWorkspaces({ includeSelf: true });
        var found = Array.isArray(list) && list.some(function (w) { return w && w.id === grant.spaceId; });
        if (!found) throw AG.makeError(ERR.ENOENT, '授权空间不存在: ' + grant.spaceId, { field: 'spaceId', spaceId: grant.spaceId });
      }
      if (ws && typeof ws.stat === 'function') {
        var stat = await ws.stat(grant.spaceId, grant.rootPath);
        if (!stat || stat.type !== 'dir') {
          throw AG.makeError(ERR.EINVAL, '授权目录必须是已存在的目录: ' + grant.rootPath, {
            field: 'rootPath', rootPath: grant.rootPath, reason: 'not_directory'
          });
        }
      }
      return grant;
    }

    function readSavedWorkspaceGrants(session) {
      var meta = session && session.meta && typeof session.meta === 'object' ? session.meta : null;
      var raw = meta && Array.isArray(meta.agentWorkspaceGrants) ? meta.agentWorkspaceGrants : [];
      var out = [];
      for (var i = 0; i < raw.length; i++) {
        try {
          var g = normalizeWorkspaceGrant(raw[i]);
          if (g.mode === 'rw' && isSpecialWorkspaceSpace(g.spaceId)) g.mode = 'read';
          out.push(g);
        } catch (_eG) {}
      }
      return out;
    }

    async function resolveWorkspaceGrants(sessionId) {
      var session = await store.getSession(sessionId);
      if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sessionId, { id: sessionId });
      return readSavedWorkspaceGrants(session);
    }

    async function getWorkspaceGrants(sessionId) {
      return resolveWorkspaceGrants(sessionId);
    }

    async function addWorkspaceGrant(sessionId, input) {
      var session = await store.getSession(sessionId);
      if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sessionId, { id: sessionId });
      if (activeRuns.has(sessionId) || compactionSessions.has(sessionId)) {
        throw AG.makeError(ERR.EINVAL, '会话正在运行或压缩，不能修改附加授权；请先停止或等待本轮结束', {
          sessionId: sessionId, reason: 'run_active'
        });
      }
      var queued = queues.get(sessionId);
      if (queued && queued.length) {
        throw AG.makeError(ERR.EINVAL, '会话有排队中的消息，不能修改附加授权', {
          sessionId: sessionId, reason: 'queue_not_empty'
        });
      }
      var grant = await validateWorkspaceGrant(input);
      var grants = readSavedWorkspaceGrants(session);
      var replaced = false;
      for (var i = 0; i < grants.length; i++) {
        if (grants[i].spaceId === grant.spaceId && grants[i].rootPath === grant.rootPath) {
          grants[i] = grant;
          replaced = true;
          break;
        }
      }
      if (!replaced) grants.push(grant);
      var meta = Object.assign({}, (session.meta && typeof session.meta === 'object') ? session.meta : {}, {
        agentWorkspaceGrants: grants
      });
      var updated = await store.updateSession(sessionId, { meta: meta });
      emit('session:update', { sessionId: sessionId, session: updated, reason: 'workspace-grants' });
      return grant;
    }

    async function removeWorkspaceGrant(sessionId, input) {
      var session = await store.getSession(sessionId);
      if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sessionId, { id: sessionId });
      if (activeRuns.has(sessionId) || compactionSessions.has(sessionId)) {
        throw AG.makeError(ERR.EINVAL, '会话正在运行或压缩，不能修改附加授权；请先停止或等待本轮结束', {
          sessionId: sessionId, reason: 'run_active'
        });
      }
      var spaceId = AG.isPlainObject(input) && typeof input.spaceId === 'string' ? input.spaceId.trim() : '';
      var rootPath = AG.isPlainObject(input) ? normalizeWorkspaceRoot(input.rootPath) : null;
      var grants = readSavedWorkspaceGrants(session);
      var out = [];
      var removed = false;
      for (var i = 0; i < grants.length; i++) {
        var g = grants[i];
        if (spaceId && g.spaceId === spaceId && (rootPath === null || g.rootPath === rootPath)) {
          removed = true;
          continue;
        }
        out.push(g);
      }
      if (!removed) throw AG.makeError(ERR.ENOENT, '没有匹配的附加授权', { spaceId: spaceId || null, rootPath: rootPath });
      var meta = Object.assign({}, (session.meta && typeof session.meta === 'object') ? session.meta : {}, {
        agentWorkspaceGrants: out
      });
      var updated = await store.updateSession(sessionId, { meta: meta });
      emit('session:update', { sessionId: sessionId, session: updated, reason: 'workspace-grants' });
      return true;
    }

    async function getWorkspaceSwitch(sessionId) {
      var session = await store.getSession(sessionId);
      return !!(session && session.meta && session.meta.agentWorkspaceSwitch === true);
    }

    async function setWorkspaceSwitch(sessionId, enabled) {
      var session = await store.getSession(sessionId);
      if (!session) throw AG.makeError(ERR.ENOENT, '会话不存在: ' + sessionId, { id: sessionId });
      var meta = Object.assign({}, (session.meta && typeof session.meta === 'object') ? session.meta : {});
      meta.agentWorkspaceSwitch = enabled === true;
      var updated = await store.updateSession(sessionId, { meta: meta });
      emit('session:update', { sessionId: sessionId, session: updated, reason: 'workspace-switch' });
      return meta.agentWorkspaceSwitch === true;
    }

    async function compact(sessionId, opts) {
      opts = opts || {};
      if (!contextEngine) throw AG.makeError(ERR.EINVAL, '上下文压缩模块未加载');
      if (activeRuns.has(sessionId)) {
        throw AG.makeError(ERR.EINVAL, '会话正在运行，不能手动压缩上下文；请先停止或等待本轮结束', {
          sessionId: sessionId, reason: 'run_active'
        });
      }
      if (compactionSessions.has(sessionId)) {
        throw AG.makeError(ERR.EINVAL, '当前会话已经在压缩上下文', { sessionId: sessionId, reason: 'compaction_busy' });
      }
      var queued = queues.get(sessionId);
      if (queued && queued.length) {
        throw AG.makeError(ERR.EINVAL, '会话有排队中的消息，不能手动压缩上下文', {
          sessionId: sessionId, reason: 'queue_not_empty'
        });
      }
      if (!currentProvider()) throw AG.makeError(ERR.EPROVIDER, '尚未配置模型 Provider');
      try {
        var repaired = await store.repair(sessionId);
        if (repaired && repaired.repaired === true) {
          emit('session:repaired', {
            sessionId: sessionId,
            actions: repaired.actions || [],
            session: repaired.session || null
          });
        }
      } catch (eRepair) {
        throw eRepair;
      }
      compactionSessions.add(sessionId);
      try {
        var compactTeamMode = false;
        try { compactTeamMode = await resolveTeamMode(sessionId); } catch (_eCompactTeam) { compactTeamMode = false; }
        var compactModelTools = tools && typeof tools.modelTools === 'function' ? tools.modelTools() : [];
        compactModelTools = filterTeamModelTools(compactModelTools, compactTeamMode);
        var compactSession = null;
        try { compactSession = await store.getSession(sessionId); } catch (_eCompactSession) { compactSession = null; }
        var compactIdentity = runIdentityFromSession(compactSession, sessionId);
        var compactDeveloperMode = await resolveEffectiveDeveloperMode(compactSession);
        var compactSystemPrompt = AG.buildSystemPrompt({
          extra: runtime.systemPromptExtra,
          teamMode: compactTeamMode,
          developerMode: compactDeveloperMode,
          subagent: compactIdentity.subagent
        });
        compactModelTools = filterDeveloperModeModelTools(compactModelTools, compactDeveloperMode);
        return await contextEngine.withSessionLock(sessionId, function () {
          return contextEngine.compactNow({
            sessionId: sessionId,
            signal: opts.signal,
            emit: emit,
            agentId: (opts.agentId !== undefined && opts.agentId !== null && String(opts.agentId))
              ? String(opts.agentId)
              : compactIdentity.agentId,
            depth: (opts.depth !== undefined && opts.depth !== null && isFinite(Number(opts.depth)))
              ? Math.max(0, Math.floor(Number(opts.depth)))
              : compactIdentity.depth,
            systemPrompt: compactSystemPrompt,
            modelTools: compactModelTools
          });
        });
      } finally {
        compactionSessions.delete(sessionId);
        if (!disposed) {
          drainGlobalQueue();
          drainInbox();
        }
      }
    }

    function getContextBudget(overrides) {
      overrides = overrides || {};
      var opts = currentCompactionOptions();
      var contextWindow = overrides.contextWindow !== undefined ? overrides.contextWindow : runtime.contextWindow;
      var reserved = overrides.reservedOutputTokens !== undefined
        ? overrides.reservedOutputTokens
        : runtime.maxOutputTokens;
      if (typeof AG.resolveContextBudget !== 'function') {
        return { available: false, error: { code: ERR.EINVAL, message: '上下文预算模块未加载' } };
      }
      return AG.resolveContextBudget({
        contextWindow: contextWindow,
        reservedOutputTokens: reserved,
        thresholdRatio: opts.thresholdRatio,
        headroomTokens: opts.headroomTokens,
        retainRatio: opts.retainRatio,
        retainTokens: opts.retainTokens,
        maxSummaryTokens: opts.maxSummaryTokens,
        compactionRetries: opts.compactionRetries,
        maxOverflowRetries: opts.maxOverflowRetries
      });
    }

    var service = {
      store: store,
      tools: tools,
      host: host,
      on: on,
      off: off,
      emit: emit,
      configure: configure,
      getRuntime: getRuntime,
      setSubagentTokenBudget: setSubagentTokenBudget,
      getSubagentTokenBudget: getSubagentTokenBudget,
      getSubagentSettings: getSubagentSettings,
      setSubagentSettings: setSubagentSettings,
      sendMessage: sendMessage,
      stop: stop,
      stopAll: stopAll,
      removeQueued: removeQueued,
      getQueue: getQueueInfo,
      getInbox: getInbox,
      clearInboxSession: clearInboxSession,
      clearSessionQueue: clearSessionQueue,
      markSubagentStopped: markSubagentStopped,
      isSubagentStopped: isSubagentStopped,
      exemptSubagentBudget: exemptSubagentBudget,
      isSubagentBudgetExempt: isSubagentBudgetExempt,
      getActiveRun: getActiveRun,
      isActive: isActive,
      createSession: createSession,
      getSession: function (id) { return store.getSession(id); },
      listSessions: function (opts) { return store.listSessions(opts); },
      updateSession: updateSession,
      deleteSession: deleteSession,
      openSession: openSession,
      repairAll: repairAll,
      getProjection: function (id) { return store.getProjection(id); },
      getContext: getContext,
      getWorkspaceBinding: getWorkspaceBinding,
      setWorkspaceBinding: setWorkspaceBinding,
      getWorkspaceGrants: getWorkspaceGrants,
      addWorkspaceGrant: addWorkspaceGrant,
      removeWorkspaceGrant: removeWorkspaceGrant,
      getWorkspaceSwitch: getWorkspaceSwitch,
      setWorkspaceSwitch: setWorkspaceSwitch,
      resolveTeamMode: resolveTeamMode,
      getTeamMode: getTeamMode,
      setTeamMode: setTeamMode,
      compact: compact,
      getContextBudget: getContextBudget,
      resolveImage: resolveImage,
      ensureInstructions: ensureInstructions,
      getInstructions: getInstructions,
      getDeveloperMode: getDeveloperMode,
      setDeveloperMode: setDeveloperMode,
      notifyJobFinished: notifyJobFinished,
      cancelJobNotice: cancelJobNotice,
      notifyAgentMessage: notifyAgentMessage,
      notifySubagentFinished: notifySubagentFinished,
      notifyDeveloperModeChanged: notifyDeveloperModeChanged,
      dispose: dispose
    };
    if (typeof AG.createContextEngine === 'function') {
      contextEngine = AG.createContextEngine({
        store: store,
        emit: emit,
        getProvider: currentProvider,
        getTools: function () { return tools; },
        getSystemPrompt: function () {
          // 调用方通常会传 systemPrompt；这里是不带会话上下文的兜底，按关闭口径处理。
          return AG.buildSystemPrompt({ extra: runtime.systemPromptExtra, developerMode: false });
        },
        getProviderName: function () { return runtime.providerName; },
        getModel: function () { return runtime.model; },
        getContextWindow: function () { return runtime.contextWindow; },
        getMaxOutputTokens: function () { return runtime.maxOutputTokens; },
        getReasoningReplay: function () { return runtime.reasoningReplay; },
        getTemperature: function () { return runtime.temperature; },
        getExtraBody: function () { return runtime.extraBody; },
        getCompactionOptions: function () { return runtime.compactionOptions; }
      });
    }
    return service;
  }

  AG.createAgentService = createAgentService;
  AG.agentServiceDefaults = {
    DEFAULT_TITLE: DEFAULT_TITLE,
    deriveTitle: deriveTitle
  };
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
