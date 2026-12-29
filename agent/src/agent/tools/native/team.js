(function (AG) {
  'use strict';

  /*
   * DSH Team 式共享任务板（最小实现）：
   * - 任务存在根会话的 team.task.updated / team.task.deleted 事件里，投影到 teamTasks；
   * - 根代理和同一棵树里的队友共享同一块任务板；
   * - 工具：create / list / get / update（claim/release/edit/set_dependencies/complete/reopen/reassign/delete）。
   * - 根会话的 team.mode 事件（投影 teamMode，默认 false）门控任务板：
   *   关闭时工具不可见，运行期也拒绝任何操作；根与队友继承同一模式。
   * - 所有写操作按根会话串行化，避免 readBoard -> append 之间的 CAS 竞态。
   */

  var ERR = AG.ERR;
  var ACTIONS = ['claim', 'release', 'edit', 'set_dependencies', 'complete', 'reopen', 'reassign', 'delete'];
  var MAX_SUBJECT = 200;
  var MAX_DESCRIPTION = 8000;
  var MAX_SCOPES = 50;
  var MAX_BLOCKERS = 50;
  var DEFAULT_MAX_TASKS = 256;
  var TERMINAL_SUBAGENT_STATES = { done: true, error: true, cancelled: true };
  var TEAM_DISABLED_MESSAGE = '团队模式未开启；请先在根会话任务面板开启“团队模式”';

  function mk(code, message, extra) { return AG.makeError(code, message, extra); }
  function trim(v) { return typeof v === 'string' ? v.trim() : ''; }
  function now() { return (typeof AG.nowIso === 'function') ? AG.nowIso() : new Date().toISOString(); }
  function clone(v) { return (v === undefined) ? undefined : JSON.parse(JSON.stringify(v)); }
  function isPlain(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

  function requiredText(value, field, max) {
    if (typeof value !== 'string') throw mk(ERR.EINVAL, field + ' 必须是字符串');
    var s = value.trim();
    if (!s) throw mk(ERR.EINVAL, field + ' 不能为空');
    if (s.length > max) throw mk(ERR.EINVAL, field + ' 过长（最多 ' + max + ' 字符）');
    return s;
  }

  function sessionSubagentMeta(session) {
    var meta = session && session.meta && typeof session.meta === 'object' ? session.meta : null;
    var sub = meta && meta.subagent && typeof meta.subagent === 'object' ? meta.subagent : null;
    return sub && !Array.isArray(sub) ? sub : null;
  }

  /*
   * owner 身份以会话记录为准，不信任调用方 ctx.agentId：
   * UI 直接续聊队友时 opts 里没有 agentId，service 默认曾把它标成 root。
   */
  function sessionAgentId(session) {
    var sub = sessionSubagentMeta(session);
    if (sub && typeof sub.agentId === 'string' && sub.agentId.trim()) return sub.agentId.trim();
    var sid = String(session.id);
    var rootId = String(session.rootSessionId || session.id);
    if (sid !== rootId) return 'agent_' + sid.slice(-12);
    return 'root';
  }

  async function callerOf(store, ctx) {
    if (!store || typeof store.getSession !== 'function' || typeof store.getProjection !== 'function' || typeof store.appendEvent !== 'function') {
      throw mk(ERR.EIO, 'Team 任务板需要 session store');
    }
    if (!ctx || !ctx.sessionId) throw mk(ERR.EINVAL, 'Team 操作缺少 sessionId');
    var session = await store.getSession(ctx.sessionId);
    if (!session) throw mk(ERR.ENOENT, '会话不存在: ' + ctx.sessionId);
    var rootSessionId = String(session.rootSessionId || session.id);
    return {
      session: session,
      sessionId: String(session.id),
      rootSessionId: rootSessionId,
      agentId: sessionAgentId(session),
      isRoot: rootSessionId === String(session.id)
    };
  }

  async function readBoard(store, rootId) {
    var proj = await store.getProjection(rootId);
    var raw = proj && Array.isArray(proj.teamTasks) ? proj.teamTasks : [];
    var byId = Object.create(null);
    var list = [];
    for (var i = 0; i < raw.length; i++) {
      if (!raw[i] || !raw[i].taskId) continue;
      var task = clone(raw[i]);
      task.blockedBy = Array.isArray(task.blockedBy) ? task.blockedBy : [];
      task.writeScopes = Array.isArray(task.writeScopes) ? task.writeScopes : [];
      task.ownerId = task.ownerId || null;
      task.ownerName = task.ownerName || null;
      task.status = task.status || 'pending';
      task.revision = typeof task.revision === 'number' ? task.revision : 1;
      delete task.ready;
      byId[String(task.taskId)] = task;
      list.push(task);
    }
    for (var j = 0; j < list.length; j++) {
      var t = list[j];
      t.ready = false;
      if (t.status === 'pending' && !t.ownerId && depsReady({ byId: byId }, t)) t.ready = true;
    }
    return {
      tasks: list,
      byId: byId,
      hasProjection: !!proj,
      rootArchived: !!(proj && proj.session && proj.session.archived === true),
      teamMode: !!(proj && proj.teamMode === true)
    };
  }

  function assertTeamEnabled(board) {
    if (!board || board.hasProjection !== true) {
      throw mk(ERR.ENOENT, '团队任务板的根会话不存在或不可用', { reason: 'team_root_missing' });
    }
    if (board.rootArchived === true) {
      throw mk(ERR.EINVAL, TEAM_DISABLED_MESSAGE, { reason: 'team_mode_disabled', rootArchived: true });
    }
    if (board.teamMode !== true) {
      throw mk(ERR.EINVAL, TEAM_DISABLED_MESSAGE, { reason: 'team_mode_disabled' });
    }
  }

  function depsReady(board, task) {
    var blockers = Array.isArray(task.blockedBy) ? task.blockedBy : [];
    for (var i = 0; i < blockers.length; i++) {
      var dep = board && board.byId ? board.byId[String(blockers[i])] : null;
      if (!dep || dep.status !== 'completed') return false;
    }
    return true;
  }

  /* 依赖图（task -> blockedBy）是否有环；overrideId 用于校验 set_dependencies 的候选图。 */
  function hasDependencyCycle(board, overrideId, overrideBlockers) {
    var deps = Object.create(null);
    var tasks = board && Array.isArray(board.tasks) ? board.tasks : [];
    for (var i = 0; i < tasks.length; i++) {
      var t = tasks[i];
      if (!t || !t.taskId) continue;
      deps[String(t.taskId)] = Array.isArray(t.blockedBy) ? t.blockedBy.map(String) : [];
    }
    if (overrideId) deps[String(overrideId)] = overrideBlockers.map(String);
    var marks = Object.create(null);
    function visit(id) {
      var mark = marks[id];
      if (mark === 1) return true;
      if (mark === 2) return false;
      marks[id] = 1;
      var list = deps[id] || [];
      for (var j = 0; j < list.length; j++) {
        if (visit(list[j])) return true;
      }
      marks[id] = 2;
      return false;
    }
    var ids = Object.keys(deps);
    for (var k = 0; k < ids.length; k++) {
      if (visit(ids[k])) return true;
    }
    return false;
  }

  async function appendEvent(store, service, rootId, type, data) {
    var event = { type: type, data: data };
    var stored = await store.appendEvent(rootId, event);
    try {
      if (service && typeof service.emit === 'function') {
        service.emit('session:event', { sessionId: rootId, event: stored });
      }
    } catch (_e) {}
    return stored;
  }

  function validateScopes(input) {
    if (input === undefined || input === null) return [];
    if (!Array.isArray(input)) throw mk(ERR.EINVAL, 'write_scopes 必须是数组');
    if (input.length > MAX_SCOPES) throw mk(ERR.EINVAL, 'write_scopes 最多 ' + MAX_SCOPES + ' 项');
    var out = [];
    for (var i = 0; i < input.length; i++) {
      if (typeof input[i] !== 'string') throw mk(ERR.EINVAL, 'write_scopes 项必须是字符串');
      var s = trim(input[i]);
      if (!s) continue;
      if (s.charAt(0) === '/' || /^[A-Za-z]:/.test(s) || s.indexOf('\\') !== -1) throw mk(ERR.EINVAL, 'write_scopes 必须是工作区相对路径，不能是绝对路径/盘符: ' + s);
      var parts = s.split('/');
      for (var p = 0; p < parts.length; p++) {
        if (!parts[p] || parts[p] === '.' || parts[p] === '..') throw mk(ERR.EINVAL, 'write_scopes 不允许空段/./..: ' + s);
      }
      if (out.indexOf(s) < 0) out.push(s);
    }
    return out;
  }

  function validateBlockers(input, board, selfId) {
    if (input === undefined || input === null) return [];
    if (!Array.isArray(input)) throw mk(ERR.EINVAL, 'blocked_by 必须是数组');
    if (input.length > MAX_BLOCKERS) throw mk(ERR.EINVAL, 'blocked_by 最多 ' + MAX_BLOCKERS + ' 项');
    var out = [];
    for (var i = 0; i < input.length; i++) {
      if (typeof input[i] !== 'string') throw mk(ERR.EINVAL, 'blocked_by 项必须是字符串');
      var id = trim(input[i]);
      if (!id) throw mk(ERR.EINVAL, 'blocked_by 项不能为空');
      if (selfId && id === selfId) throw mk(ERR.EINVAL, '任务不能依赖自己', { reason: 'dependency_cycle' });
      if (out.indexOf(id) >= 0) throw mk(ERR.EINVAL, 'blocked_by 不能重复: ' + id);
      if (!board || !board.byId || !board.byId[id]) throw mk(ERR.ENOENT, '依赖任务不存在: ' + id);
      out.push(id);
    }
    return out;
  }

  function isOwnerOrRoot(caller, task) {
    return caller.isRoot || (task.ownerId && String(task.ownerId) === caller.sessionId);
  }

  function authorizeOwner(caller, task, action) {
    if (!isOwnerOrRoot(caller, task)) {
      throw mk(ERR.EINVAL, '只有 owner 或根代理可以 ' + action, { reason: 'team_unauthorized' });
    }
  }

  /*
   * 重派目标必须会跑：只接受同一棵树的根、或 live 的队友会话。
   * 已归档 / 已终结（done/error/cancelled）的会话拒绝；历史名册不构成权限。
   */
  async function resolveOwner(store, caller, name) {
    var target = trim(name);
    if (!target) return { ownerId: null, ownerName: null, target: 'unassigned' };

    var rootSession = null;
    try { rootSession = await store.getSession(caller.rootSessionId); } catch (_eRoot) { rootSession = null; }
    var isRootTarget = target === 'root' || target === 'lead' ||
      target === caller.rootSessionId || target === caller.sessionId;
    if (isRootTarget) {
      if (!rootSession) throw mk(ERR.ENOENT, '根会话不存在: ' + caller.rootSessionId, { reason: 'owner_root_missing' });
      if (rootSession.archived === true) {
        throw mk(ERR.EINVAL, '不能重派给已归档的根会话: ' + target, { reason: 'owner_not_runnable' });
      }
      return { ownerId: String(rootSession.id), ownerName: 'root' };
    }

    var all = [];
    try { all = await store.listSessions({ includeArchived: true, includeSubagents: true }); } catch (_eList) { all = []; }
    var sawArchived = false;
    var sawTerminal = false;
    for (var i = 0; i < all.length; i++) {
      var s = all[i];
      if (!s) continue;
      var sid = String(s.id);
      var sroot = String(s.rootSessionId || s.id);
      if (sroot !== caller.rootSessionId || sid === caller.rootSessionId) continue;
      var sub = sessionSubagentMeta(s);
      var subAgentId = (sub && typeof sub.agentId === 'string' && sub.agentId.trim()) ? sub.agentId.trim() : '';
      if (!subAgentId && !s.parentSessionId) continue;
      var matches = (sid === target) || (subAgentId && subAgentId === target) ||
        (!subAgentId && sid.slice(-12) === target.replace(/^agent_/, ''));
      if (!matches) continue;
      if (s.archived === true) { sawArchived = true; continue; }
      var state = sub && typeof sub.state === 'string' ? sub.state : '';
      if (TERMINAL_SUBAGENT_STATES[state] === true) { sawTerminal = true; continue; }
      return { ownerId: sid, ownerName: subAgentId || sid };
    }
    if (sawTerminal || sawArchived) {
      throw mk(ERR.EINVAL, '不能重派给不会运行的会话（已归档或已终结）: ' + target, {
        reason: sawTerminal ? 'owner_terminal' : 'owner_archived'
      });
    }
    throw mk(ERR.ENOENT, '找不到同一代理树里可重派的 owner: ' + target);
  }

  function decorate(task) {
    var out = clone(task);
    out.ready = !!task.ready;
    return out;
  }

  function stripDerived(task) {
    var out = clone(task);
    delete out.ready;
    return out;
  }

  function createTeamTools(options) {
    options = options || {};
    var store = options.store;
    var service = options.service || null;
    var serviceRef = options.serviceRef || null;
    var maxTasks = Number(options.maxTasks);
    if (!isFinite(maxTasks) || maxTasks < 1) maxTasks = DEFAULT_MAX_TASKS;
    else maxTasks = Math.floor(maxTasks);
    var rootLocks = Object.create(null);
    function currentService() { return (serviceRef && serviceRef.service) || service || null; }

    /* 同一根会话的写操作串行执行，保证 expected_revision 的 CAS 真正互斥。 */
    function withRootLock(rootId, task) {
      var key = String(rootId);
      var prev = rootLocks[key] || Promise.resolve();
      var run = prev.then(function () { return task(); }, function () { return task(); });
      var tail = run.then(function () {}, function () {});
      rootLocks[key] = tail;
      tail.then(function () {
        if (rootLocks[key] === tail) delete rootLocks[key];
      });
      return run;
    }

    return [
      {
        id: 'team.task.create',
        title: '创建共享任务',
        group: 'Team',
        risk: 'write',
        description: '在共享 Team 任务板上创建一个未认领的待办任务；可指定依赖和写作用域（工作区相对路径）。仅团队模式开启的会话可用。',
        input: {
          type: 'object',
          properties: {
            subject: { type: 'string', required: true },
            description: { type: 'string', required: true },
            blocked_by: { type: 'array', items: { type: 'string' }, required: false },
            write_scopes: { type: 'array', items: { type: 'string' }, required: false }
          }
        },
        run: async function (args, ctx) {
          args = args || {};
          var caller = await callerOf(store, ctx);
          return withRootLock(caller.rootSessionId, async function () {
            var board = await readBoard(store, caller.rootSessionId);
            assertTeamEnabled(board);
            var subject = requiredText(args.subject, 'subject', MAX_SUBJECT);
            var description = requiredText(args.description, 'description', MAX_DESCRIPTION);
            var blockedBy = validateBlockers(args.blocked_by, board, null);
            var writeScopes = validateScopes(args.write_scopes);
            if (board.tasks.length >= maxTasks) {
              throw mk(ERR.ELIMIT, '共享任务板任务数已达上限（' + maxTasks + '）', {
                reason: 'team_task_limit', limit: maxTasks
              });
            }
            var taskId = (typeof AG.uid === 'function' ? AG.uid('tt') : ('tt_' + Date.now()));
            if (hasDependencyCycle(board, taskId, blockedBy)) {
              throw mk(ERR.EINVAL, '依赖关系不能成环', { reason: 'dependency_cycle' });
            }
            var task = {
              taskId: taskId,
              revision: 1,
              subject: subject,
              description: description,
              status: 'pending',
              ownerId: null,
              ownerName: null,
              blockedBy: blockedBy,
              writeScopes: writeScopes,
              createdByAgentId: caller.agentId,
              createdBySessionId: caller.sessionId,
              createdAt: now(),
              updatedAt: now()
            };
            await appendEvent(store, currentService(), caller.rootSessionId, 'team.task.updated', { task: stripDerived(task) });
            var afterCreate = await readBoard(store, caller.rootSessionId);
            return { ok: true, task: decorate(afterCreate.byId[taskId] || task) };
          });
        }
      },
      {
        id: 'team.task.list',
        title: '查看共享任务',
        group: 'Team',
        risk: 'read',
        description: '列出共享 Team 任务板；可按状态、owner、未认领、ready 过滤并分页。仅团队模式开启的会话可用。',
        input: {
          type: 'object',
          properties: {
            status: { type: 'string', required: false },
            owner: { type: 'string', required: false },
            unowned: { type: 'boolean', required: false },
            ready: { type: 'boolean', required: false },
            cursor: { type: 'integer', required: false },
            limit: { type: 'integer', required: false }
          }
        },
        run: async function (args, ctx) {
          args = args || {};
          var caller = await callerOf(store, ctx);
          var board = await readBoard(store, caller.rootSessionId);
          assertTeamEnabled(board);
          if (args.status !== undefined) {
            if (typeof args.status !== 'string' || ['pending', 'in_progress', 'completed'].indexOf(args.status) < 0) {
              throw mk(ERR.EINVAL, 'status 必须是 pending / in_progress / completed');
            }
          }
          if (args.owner !== undefined && typeof args.owner !== 'string') throw mk(ERR.EINVAL, 'owner 必须是字符串');
          if (args.unowned !== undefined && typeof args.unowned !== 'boolean') throw mk(ERR.EINVAL, 'unowned 必须是布尔值');
          if (args.ready !== undefined && typeof args.ready !== 'boolean') throw mk(ERR.EINVAL, 'ready 必须是布尔值');
          if (args.owner !== undefined && args.unowned !== undefined) throw mk(ERR.EINVAL, 'owner 和 unowned 不能同时过滤');
          var cursor = args.cursor === undefined ? 0 : args.cursor;
          var limit = args.limit === undefined ? 50 : args.limit;
          if (typeof cursor !== 'number' || !Number.isInteger(cursor) || cursor < 0) throw mk(ERR.EINVAL, 'cursor 必须是非负整数');
          if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) throw mk(ERR.EINVAL, 'limit 必须是 1..100');
          var owner = args.owner === undefined ? undefined : trim(args.owner);
          if (owner === '') throw mk(ERR.EINVAL, 'owner 不能为空字符串；未认领任务请用 unowned');
          var filtered = board.tasks.filter(function (t) {
            if (args.status !== undefined && t.status !== args.status) return false;
            if (owner !== undefined && String(t.ownerName || '') !== owner && String(t.ownerId || '') !== owner) return false;
            if (args.unowned !== undefined && (!!t.ownerId) === args.unowned) return false;
            if (args.ready !== undefined && !!t.ready !== args.ready) return false;
            return true;
          });
          var page = filtered.slice(cursor, cursor + limit);
          return {
            ok: true,
            tasks: page.map(decorate),
            total: filtered.length,
            nextCursor: cursor + limit < filtered.length ? cursor + limit : null
          };
        }
      },
      {
        id: 'team.task.get',
        title: '读取共享任务',
        group: 'Team',
        risk: 'read',
        description: '读取一条共享 Team 任务的最新完整内容（含 revision/owner/依赖）。仅团队模式开启的会话可用。',
        input: { type: 'object', properties: { task_id: { type: 'string', required: true } } },
        run: async function (args, ctx) {
          args = args || {};
          var caller = await callerOf(store, ctx);
          var board = await readBoard(store, caller.rootSessionId);
          assertTeamEnabled(board);
          var id = requiredText(args.task_id, 'task_id', 200);
          var task = board.byId[id];
          if (!task) throw mk(ERR.ENOENT, '共享任务不存在: ' + id);
          return { ok: true, task: decorate(task) };
        }
      },
      {
        id: 'team.task.update',
        title: '更新共享任务',
        group: 'Team',
        risk: 'write',
        description: '用 expected_revision 对共享任务做 CAS 更新：claim/release/edit/set_dependencies/complete/reopen/reassign/delete。claim 只能认领 ready 且未认领的 pending 任务；reassign/delete 仅根代理。仅团队模式开启的会话可用。',
        input: {
          type: 'object',
          properties: {
            task_id: { type: 'string', required: true },
            expected_revision: { type: 'integer', required: true },
            action: { type: 'string', required: true },
            subject: { type: 'string', required: false },
            description: { type: 'string', required: false },
            blocked_by: { type: 'array', items: { type: 'string' }, required: false },
            write_scopes: { type: 'array', items: { type: 'string' }, required: false },
            owner: { type: 'string', required: false }
          }
        },
        run: async function (args, ctx) {
          args = args || {};
          var caller = await callerOf(store, ctx);
          return withRootLock(caller.rootSessionId, async function () {
            var board = await readBoard(store, caller.rootSessionId);
            assertTeamEnabled(board);
            var id = requiredText(args.task_id, 'task_id', 200);
            if (typeof args.expected_revision !== 'number' || !Number.isInteger(args.expected_revision) || args.expected_revision < 1) {
              throw mk(ERR.EINVAL, 'expected_revision 必须是正整数');
            }
            var expected = args.expected_revision;
            if (typeof args.action !== 'string' || ACTIONS.indexOf(trim(args.action)) < 0) {
              throw mk(ERR.EINVAL, 'action 非法: ' + String(args.action));
            }
            var action = trim(args.action);
            var task = board.byId[id];
            if (!task) throw mk(ERR.ENOENT, '共享任务不存在: ' + id);
            if (Number(task.revision) !== expected) {
              throw mk(ERR.STALE_VERSION, '共享任务 revision 已过期：当前 ' + task.revision, {
                taskId: id, expectedRevision: expected, revision: task.revision
              });
            }

            if (action === 'claim') {
              if (task.ownerId) throw mk(ERR.EINVAL, '任务已被认领，不能重复 claim', { reason: 'task_already_claimed', owner: task.ownerName || task.ownerId });
              if (task.status !== 'pending') throw mk(ERR.EINVAL, '只有待办任务可以 claim（当前 ' + task.status + '）', { reason: 'task_blocked' });
              if (!task.ready) throw mk(ERR.EINVAL, '任务尚未 ready（依赖未完成）', { reason: 'task_blocked' });
              task.ownerId = caller.sessionId;
              task.ownerName = caller.agentId;
              task.status = 'in_progress';
            } else if (action === 'release') {
              authorizeOwner(caller, task, 'release');
              if (task.status !== 'in_progress') throw mk(ERR.EINVAL, '只有进行中的任务可以 release（当前 ' + task.status + '）', { reason: 'invalid_transition' });
              task.ownerId = null;
              task.ownerName = null;
              task.status = 'pending';
            } else if (action === 'complete') {
              authorizeOwner(caller, task, 'complete');
              if (task.status !== 'in_progress') throw mk(ERR.EINVAL, '只有进行中的任务可以 complete（当前 ' + task.status + '）', { reason: 'invalid_transition' });
              task.status = 'completed';
            } else if (action === 'reopen') {
              authorizeOwner(caller, task, 'reopen');
              if (task.status !== 'completed') throw mk(ERR.EINVAL, '只有已完成的任务可以 reopen（当前 ' + task.status + '）', { reason: 'invalid_transition' });
              task.ownerId = null;
              task.ownerName = null;
              task.status = 'pending';
            } else if (action === 'edit') {
              authorizeOwner(caller, task, 'edit');
              if (args.subject === undefined && args.description === undefined && args.write_scopes === undefined) {
                throw mk(ERR.EINVAL, 'edit 至少需要 subject / description / write_scopes 之一', { reason: 'empty_edit' });
              }
              if (args.subject !== undefined) task.subject = requiredText(args.subject, 'subject', MAX_SUBJECT);
              if (args.description !== undefined) task.description = requiredText(args.description, 'description', MAX_DESCRIPTION);
              if (args.write_scopes !== undefined) task.writeScopes = validateScopes(args.write_scopes);
            } else if (action === 'set_dependencies') {
              authorizeOwner(caller, task, 'set_dependencies');
              if (args.blocked_by === undefined) throw mk(ERR.EINVAL, 'set_dependencies 需要 blocked_by', { reason: 'missing_blocked_by' });
              var blockers = validateBlockers(args.blocked_by, board, id);
              if (hasDependencyCycle(board, id, blockers)) {
                throw mk(ERR.EINVAL, '依赖关系不能成环', { reason: 'dependency_cycle' });
              }
              task.blockedBy = blockers;
            } else if (action === 'reassign') {
              if (!caller.isRoot) throw mk(ERR.EINVAL, '只有根代理可以 reassign', { reason: 'root_only' });
              if (task.status !== 'pending' && task.status !== 'in_progress') {
                throw mk(ERR.EINVAL, '只有待办或进行中的任务可以 reassign（当前 ' + task.status + '）', { reason: 'invalid_transition' });
              }
              if (args.owner !== undefined && typeof args.owner !== 'string') throw mk(ERR.EINVAL, 'owner 必须是字符串');
              var resolved = await resolveOwner(store, caller, args.owner === undefined ? '' : args.owner);
              if (!resolved.ownerId) {
                task.ownerId = null;
                task.ownerName = null;
                task.status = 'pending';
              } else {
                if (!depsReady(board, task)) {
                  throw mk(ERR.EINVAL, '任务尚有未完成依赖，不能重派', { reason: 'task_blocked' });
                }
                task.ownerId = resolved.ownerId;
                task.ownerName = resolved.ownerName;
                task.status = 'in_progress';
              }
            } else if (action === 'delete') {
              if (!caller.isRoot) throw mk(ERR.EINVAL, '只有根代理可以 delete', { reason: 'root_only' });
              var dependent = null;
              for (var di = 0; di < board.tasks.length; di++) {
                var candidate = board.tasks[di];
                if (!candidate || String(candidate.taskId) === id) continue;
                if (Array.isArray(candidate.blockedBy) && candidate.blockedBy.map(String).indexOf(id) >= 0) {
                  dependent = candidate;
                  break;
                }
              }
              if (dependent) {
                throw mk(ERR.EINVAL, '任务仍被 ' + dependent.taskId + ' 依赖，不能删除', {
                  reason: 'has_dependents', dependentTaskId: String(dependent.taskId)
                });
              }
              await appendEvent(store, currentService(), caller.rootSessionId, 'team.task.deleted', { taskId: id });
              return { ok: true, deleted: true, taskId: id };
            } else {
              throw mk(ERR.EINVAL, 'action 非法: ' + action);
            }

            task.revision = expected + 1;
            task.updatedAt = now();
            await appendEvent(store, currentService(), caller.rootSessionId, 'team.task.updated', { task: stripDerived(task) });
            // 重新投影，得到 ready 等派生字段（依赖/owner 可能变化）。
            var after = await readBoard(store, caller.rootSessionId);
            return { ok: true, task: decorate(after.byId[id] || task) };
          });
        }
      }
    ];
  }

  AG.createTeamTools = createTeamTools;
  AG.TEAM_DEFAULT_MAX_TASKS = DEFAULT_MAX_TASKS;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
