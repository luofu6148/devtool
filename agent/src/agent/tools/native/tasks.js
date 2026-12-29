(function (AG) {
  'use strict';

  /*
   * 会话本地任务板工具：todo_write / get_goal / create_goal / update_goal。
   * 状态写入 session-store 事件；不写工作区文件、不访问网络。
   * todo_write 归入 devtool 的 read 风险（仅会话内的代理自用清单，不产生外部副作用）；
   * goal 的 create/update 归为 write，受 devtool 单一策略约束；子代理不可创建/修改 goal。
   */

  var ERR = AG.ERR;
  var STATUSES = ['pending', 'in_progress', 'completed'];
  var ACTIONS = ['edit', 'pause', 'resume', 'complete', 'blocked'];
  var MAX_TODOS = 50;
  var MAX_OBJECTIVE = 2000;
  var MAX_BLOCKED_REASON = 1000;

  function devError(code, message, extra) {
    return AG.makeDevError(code, message, extra);
  }

  function isSubagent(ctx) {
    return !!(ctx && (ctx.origin === 'subagent' || (typeof ctx.depth === 'number' && ctx.depth > 0)));
  }

  function sessionIdOf(ctx) {
    if (!ctx || typeof ctx.sessionId !== 'string' || !ctx.sessionId) {
      throw devError(ERR.EINVAL, '任务工具需要 ctx.sessionId（由 agent 运行时提供）', { field: 'sessionId' });
    }
    return ctx.sessionId;
  }

  function requireRoot(ctx) {
    if (isSubagent(ctx)) {
      throw devError(ERR.EINVAL, '子代理不能创建或修改目标；只能修改自己的 todo', { reason: 'subagent_forbidden' });
    }
  }

  function assertNoExtra(args, allowed) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw devError(ERR.EINVAL, '参数必须是对象');
    Object.keys(args).forEach(function (k) {
      if (allowed.indexOf(k) < 0) throw devError(ERR.EINVAL, '不支持的字段: ' + k, { field: k });
    });
  }

  function hashText(s) {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return ('00000000' + h.toString(16)).slice(-8);
  }

  function normalizeTodos(input) {
    if (!Array.isArray(input)) throw devError(ERR.EINVAL, 'todos 必须是数组');
    if (input.length > MAX_TODOS) throw devError(ERR.EINVAL, 'todos 最多 ' + MAX_TODOS + ' 项');
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < input.length; i++) {
      var item = input[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw devError(ERR.EINVAL, 'todos[' + i + '] 必须是对象');
      var content = typeof item.content === 'string' ? item.content.trim() : '';
      if (!content) throw devError(ERR.EINVAL, 'todos[' + i + '].content 不能为空');
      if (content.length > 500) throw devError(ERR.EINVAL, 'todos[' + i + '].content 过长');
      var status = item.status;
      if (STATUSES.indexOf(status) < 0) throw devError(ERR.EINVAL, 'todos[' + i + '].status 只能是 pending/in_progress/completed');
      var baseId = 'todo_' + hashText(content) + '_' + i;
      var id = baseId;
      var n = 1;
      while (seen[id]) id = baseId + '_' + (n++);
      seen[id] = true;
      out.push({ id: id, content: content, status: status });
    }
    return out;
  }

  function normalizeCreateArgs(args) {
    assertNoExtra(args, ['objective', 'max_goal_rounds']);
    var objective = typeof args.objective === 'string' ? args.objective.trim() : '';
    if (!objective) throw devError(ERR.EINVAL, 'objective 不能为空', { field: 'objective' });
    if (objective.length > MAX_OBJECTIVE) throw devError(ERR.EINVAL, 'objective 过长', { field: 'objective' });
    var rounds = null;
    if (args.max_goal_rounds !== undefined && args.max_goal_rounds !== null) {
      if (typeof args.max_goal_rounds !== 'number' || !isFinite(args.max_goal_rounds) || Math.floor(args.max_goal_rounds) !== args.max_goal_rounds || args.max_goal_rounds < 1 || args.max_goal_rounds > 100) {
        throw devError(ERR.EINVAL, 'max_goal_rounds 必须是 1..100 的整数', { field: 'max_goal_rounds' });
      }
      rounds = args.max_goal_rounds;
    }
    return { objective: objective, max_goal_rounds: rounds };
  }

  async function getProjectionOrThrow(store, sessionId) {
    var proj = await store.getProjection(sessionId);
    if (!proj) throw devError(ERR.ENOENT, '会话不存在: ' + sessionId, { sessionId: sessionId });
    return proj;
  }

  function createTaskTools(options) {
    options = options || {};
    var store = options.store;
    if (!store || typeof store.appendEvent !== 'function' || typeof store.getProjection !== 'function') {
      throw AG.makeError(ERR.EINVAL, 'createTaskTools 需要 session store');
    }

    return [
      {
        id: 'todo_write',
        title: '更新任务清单',
        group: '任务',
        risk: 'read',
        description: '整表替换本会话的 todo（每项 content/status，status=pending|in_progress|completed）；不写工作区文件。',
        input: {
          type: 'object',
          properties: {
            todos: { type: 'array', maxItems: MAX_TODOS }
          },
          required: ['todos'],
          additionalProperties: false
        },
        run: async function (args, ctx) {
          assertNoExtra(args, ['todos']);
          var sessionId = sessionIdOf(ctx);
          var todos = normalizeTodos(args.todos);
          await store.appendEvent(sessionId, { type: 'todo.updated', data: { todos: todos } });
          var counts = { pending: 0, in_progress: 0, completed: 0 };
          todos.forEach(function (t) { counts[t.status]++; });
          return {
            ok: true,
            todos: todos,
            count: todos.length,
            completed: counts.completed,
            inProgress: counts.in_progress,
            pending: counts.pending
          };
        }
      },
      {
        id: 'get_goal',
        title: '查看当前目标',
        group: '任务',
        risk: 'read',
        description: '读取本会话当前 goal（goal_id/objective/status/revision/rounds/blocked_reason）。',
        input: { type: 'object', properties: {}, additionalProperties: false },
        run: async function (args, ctx) {
          assertNoExtra(args, []);
          var sessionId = sessionIdOf(ctx);
          var proj = await getProjectionOrThrow(store, sessionId);
          return { ok: true, goal: proj.goal || null };
        }
      },
      {
        id: 'create_goal',
        title: '创建目标',
        group: '任务',
        risk: 'write',
        description: '为根会话创建目标（objective + 可选 max_goal_rounds）。已有未完成目标时拒绝；子代理不可调用。',
        input: {
          type: 'object',
          properties: {
            objective: { type: 'string' },
            max_goal_rounds: { type: 'integer' }
          },
          required: ['objective'],
          additionalProperties: false
        },
        run: async function (args, ctx) {
          requireRoot(ctx);
          var sessionId = sessionIdOf(ctx);
          var normalized = normalizeCreateArgs(args);
          var proj = await getProjectionOrThrow(store, sessionId);
          if (proj.goal && proj.goal.status !== 'complete') {
            throw devError(ERR.EEXIST, '当前会话已有未完成的目标；请先完成、清除或复用现有目标', {
              goal_id: proj.goal.goal_id, status: proj.goal.status
            });
          }
          var now = AG.nowIso();
          var goal = {
            goal_id: AG.uid('goal'),
            objective: normalized.objective,
            status: 'active',
            revision: 1,
            rounds: 0,
            max_goal_rounds: normalized.max_goal_rounds,
            blocked_reason: null,
            created_at: now,
            updated_at: now
          };
          await store.appendEvent(sessionId, { type: 'goal.updated', data: { goal: goal } });
          return { ok: true, goal: goal };
        }
      },
      {
        id: 'update_goal',
        title: '更新目标',
        group: '任务',
        risk: 'write',
        description: '按 goal_id + revision 更新本会话目标（edit/pause/resume/complete/blocked）。revision 过期返回 STALE_VERSION；子代理不可调用。',
        input: {
          type: 'object',
          properties: {
            goal_id: { type: 'string' },
            revision: { type: 'integer' },
            action: { type: 'string' },
            objective: { type: 'string' },
            max_goal_rounds: { type: 'integer' },
            blocked_reason: { type: 'string' }
          },
          required: ['goal_id', 'revision', 'action'],
          additionalProperties: false
        },
        run: async function (args, ctx) {
          requireRoot(ctx);
          assertNoExtra(args, ['goal_id', 'revision', 'action', 'objective', 'max_goal_rounds', 'blocked_reason']);
          var sessionId = sessionIdOf(ctx);
          if (typeof args.goal_id !== 'string' || !args.goal_id) throw devError(ERR.EINVAL, 'goal_id 不能为空', { field: 'goal_id' });
          if (typeof args.revision !== 'number' || !isFinite(args.revision) || Math.floor(args.revision) !== args.revision || args.revision < 1) {
            throw devError(ERR.EINVAL, 'revision 必须是正整数', { field: 'revision' });
          }
          if (ACTIONS.indexOf(args.action) < 0) throw devError(ERR.EINVAL, 'action 只能是 edit/pause/resume/complete/blocked', { field: 'action' });
          var proj = await getProjectionOrThrow(store, sessionId);
          var current = proj.goal;
          if (!current) throw devError(ERR.ENOENT, '当前会话没有目标', { field: 'goal_id' });
          if (current.goal_id !== args.goal_id) {
            throw devError(ERR.ENOENT, 'goal_id 与当前目标不匹配', { field: 'goal_id', goal_id: current.goal_id });
          }
          if (current.revision !== args.revision) {
            throw devError(ERR.STALE_VERSION, 'revision 已过期：当前为 ' + current.revision + '，请先 get_goal', {
              field: 'revision', revision: current.revision, goal_id: current.goal_id
            });
          }
          var next = AG.cloneJson(current);
          if (args.action === 'edit') {
            var changed = false;
            if (args.objective !== undefined) {
              if (typeof args.objective !== 'string' || !args.objective.trim()) throw devError(ERR.EINVAL, 'objective 不能为空', { field: 'objective' });
              if (args.objective.trim().length > MAX_OBJECTIVE) throw devError(ERR.EINVAL, 'objective 过长', { field: 'objective' });
              next.objective = args.objective.trim();
              changed = true;
            }
            if (args.max_goal_rounds !== undefined) {
              var mr = args.max_goal_rounds;
              if (typeof mr !== 'number' || !isFinite(mr) || Math.floor(mr) !== mr || mr < 1 || mr > 100) {
                throw devError(ERR.EINVAL, 'max_goal_rounds 必须是 1..100 的整数', { field: 'max_goal_rounds' });
              }
              next.max_goal_rounds = mr;
              changed = true;
            }
            if (!changed) throw devError(ERR.EINVAL, 'edit 需要 objective 或 max_goal_rounds');
          } else if (args.action === 'pause') {
            if (next.status === 'complete') throw devError(ERR.EINVAL, '已完成的目标不能暂停', { status: next.status });
            next.status = 'paused';
          } else if (args.action === 'resume') {
            if (next.status !== 'paused' && next.status !== 'blocked') {
              throw devError(ERR.EINVAL, '只有 paused/blocked 的目标可以 resume', { status: next.status });
            }
            next.status = 'active';
            next.blocked_reason = null;
          } else if (args.action === 'complete') {
            next.status = 'complete';
          } else if (args.action === 'blocked') {
            var reason = typeof args.blocked_reason === 'string' ? args.blocked_reason.trim() : '';
            if (!reason) throw devError(ERR.EINVAL, 'blocked 需要 blocked_reason', { field: 'blocked_reason' });
            if (reason.length > MAX_BLOCKED_REASON) throw devError(ERR.EINVAL, 'blocked_reason 过长', { field: 'blocked_reason' });
            next.status = 'blocked';
            next.blocked_reason = reason;
          }
          next.revision = (typeof current.revision === 'number' ? current.revision : 1) + 1;
          next.updated_at = AG.nowIso();
          await store.appendEvent(sessionId, { type: 'goal.updated', data: { goal: next } });
          return { ok: true, goal: next };
        }
      }
    ];
  }

  AG.createTaskTools = createTaskTools;
  AG.TASK_TOOL_IDS = Object.freeze(['todo_write', 'get_goal', 'create_goal', 'update_goal']);
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
