(function (AG) {
  'use strict';

  /*
   * A2.1 子代理工具：subagent_spawn / subagent_fork / send_message。
   * 子代理 run 仍走同一个 AgentService/loop，只是独立 session/上下文。
   */

  function requireManager(ref) {
    var manager = ref && ref.manager;
    if (!manager) throw AG.makeError(AG.ERR.EIO, '子代理管理器未就绪');
    return manager;
  }

  function createSubagentTools(options) {
    options = options || {};
    var ref = options.subagentRef || { manager: null };

    return [
      {
        id: 'subagent.spawn',
        title: '启动子代理（新上下文）',
        group: '子代理',
        risk: 'write',
        description: '启动一个独立子代理。它只看到本次 brief，不继承父会话历史，也看不到父会话当前回合；按自己的上下文运行。完成后父会话收到摘要；开发者模式默认不继承（仅队长会话开启且允许继承时可用 runtime_topEval）。',
        input: {
          type: 'object',
          properties: {
            brief: { type: 'string', required: true },
            title: { type: 'string' }
          }
        },
        run: async function (args, ctx) {
          args = args || {};
          var manager = requireManager(ref);
          return await manager.leaderSpawn({
            parentSessionId: ctx && ctx.sessionId,
            parentAgentId: (ctx && ctx.agentId) || 'root',
            brief: args.brief,
            title: args.title
          });
        }
      },
      {
        id: 'subagent.fork',
        title: '启动子代理（继承父历史投影）',
        group: '子代理',
        risk: 'write',
        description: '启动一个继承父会话历史投影的子代理。它只继承父会话到已完成边界的压缩投影；不包含父会话当前进行中的回合，也看不到父当前工具调用之后的新内容。按自己的上下文继续；开发者模式默认不继承。',
        input: {
          type: 'object',
          properties: {
            brief: { type: 'string', required: true },
            title: { type: 'string' }
          }
        },
        run: async function (args, ctx) {
          args = args || {};
          var manager = requireManager(ref);
          return await manager.leaderFork({
            parentSessionId: ctx && ctx.sessionId,
            parentAgentId: (ctx && ctx.agentId) || 'root',
            brief: args.brief,
            title: args.title
          });
        }
      },
      {
        id: 'send_message',
        title: '给队友发消息',
        group: '子代理',
        risk: 'read',
        description: '向同一根树内的父代理/子代理/兄弟代理发送一条消息；发送者身份自动附带。消息进入接收者收件箱：运行中在下一模型 step 前处理，空闲时启动一次 run；不是同回合即时 steer；已结束或已停止的子代理可显式唤醒继续（新一轮 run，保留已有上下文）。任务列表/等待结果里的 canResume/resumeHint 表示是否可用本工具显式唤醒。',
        input: {
          type: 'object',
          properties: {
            to: { type: 'string', required: true },
            content: { type: 'string', required: true }
          }
        },
        run: async function (args, ctx) {
          args = args || {};
          var manager = requireManager(ref);
          return await manager.leaderSendMessage({
            fromSessionId: ctx && ctx.sessionId,
            fromAgentId: (ctx && ctx.agentId) || 'root',
            to: args.to,
            content: args.content
          });
        }
      },
      {
        id: 'subagent.stop',
        title: '手动停止子代理',
        group: '子代理',
        risk: 'write',
        description: '手动停止当前会话直接发起的子代理/队友任务（立即截断，不是自动超时；超时由用户设置的子代理时间上限控制，默认不设）。只允许父会话停止自己的直接子代理。停止后纯 job/队友通知不会自动唤醒它；补充信息继续用 send_message（新一轮 run 恢复），用户也可在 UI 直接发消息。',
        input: {
          type: 'object',
          properties: {
            jobId: { type: 'string', minLength: 1, maxLength: 160, description: '要停止的子代理 jobId' }
          },
          required: ['jobId'],
          additionalProperties: false
        },
        run: async function (args, ctx) {
          args = args || {};
          var manager = requireManager(ref);
          var parentSessionId = ctx && ctx.sessionId;
          if (!parentSessionId) {
            throw AG.makeError(AG.ERR.EINVAL, 'subagent.stop 需要父会话 id', { reason: 'parent_missing' });
          }
          var jobId = args.jobId;
          if (typeof jobId !== 'string' || !jobId.trim()) {
            throw AG.makeError(AG.ERR.EINVAL, 'subagent.stop 需要 jobId', { reason: 'job_missing' });
          }
          var task = manager.getTask(jobId);
          if (!task) {
            throw AG.makeError(AG.ERR.ENOENT, '子任务不存在: ' + jobId, {
              reason: 'job_not_found', jobId: jobId
            });
          }
          if (String(task.parentSessionId) !== String(parentSessionId)) {
            throw AG.makeError(AG.ERR.EINVAL, '只能停止当前会话的直接子代理', {
              reason: 'not_parent', jobId: jobId, parentSessionId: task.parentSessionId
            });
          }
          var res = await manager.cancel(jobId, { byModel: true });
          return Object.assign({ ok: true, jobId: jobId, byModel: true }, res);
        }
      },
      {
        id: 'subagent.list',
        title: '查看队友任务',
        group: '子代理',
        risk: 'read',
        description: '列出当前会话直接发起的子代理/队友任务及状态（排队/运行/完成/失败/取消）；不返回完整消息或 trace。任务带 canResume/resumeHint：为 true 时可用 send_message 显式唤醒继续（保留已有上下文）。',
        input: { type: 'object', properties: {}, additionalProperties: false },
        run: async function (args, ctx) {
          var manager = requireManager(ref);
          var tasks = manager.leaderListTasks(ctx && ctx.sessionId);
          return { ok: true, count: tasks.length, tasks: tasks };
        }
      },
      {
        id: 'subagent.wait',
        title: '等待队友任务',
        group: '子代理',
        risk: 'read',
        description: '等待指定 jobId/jobIds，或当前会话全部直接子代理结束；支持 timeoutMs（默认 30000，最大 600000）。超时或被取消不杀子代理，返回当前状态。返回的任务带 canResume/resumeHint：为 true 时可用 send_message 显式唤醒继续（保留已有上下文）。',
        input: {
          type: 'object',
          properties: {
            jobId: { type: 'string' },
            jobIds: { type: 'array', items: { type: 'string' } },
            timeoutMs: { type: 'integer', minimum: 1, maximum: 600000 }
          },
          additionalProperties: false
        },
        run: async function (args, ctx) {
          args = args || {};
          var manager = requireManager(ref);
          var parentSessionId = ctx && ctx.sessionId;
          if (!parentSessionId) throw AG.makeError(AG.ERR.EINVAL, '缺少父会话 id');
          var all = manager.listTasks(parentSessionId);
          var wanted = null;
          if (Array.isArray(args.jobIds) && args.jobIds.length) {
            wanted = {};
            for (var wi = 0; wi < args.jobIds.length; wi++) {
              if (typeof args.jobIds[wi] === 'string' && args.jobIds[wi]) wanted[args.jobIds[wi]] = true;
            }
          } else if (typeof args.jobId === 'string' && args.jobId) {
            wanted = {};
            wanted[args.jobId] = true;
          }
          var initial = all.filter(function (t) {
            return !wanted || wanted[t.jobId] === true;
          });
          if (wanted && !initial.length) {
            throw AG.makeError(AG.ERR.ENOENT, '当前会话找不到指定的子代理任务');
          }
          var timeoutMs = Number(args.timeoutMs);
          if (!isFinite(timeoutMs) || timeoutMs <= 0) timeoutMs = 30000;
          timeoutMs = Math.max(1, Math.min(600000, Math.floor(timeoutMs)));
          var started = Date.now();
          var signal = ctx && ctx.signal;
          function terminal(t) {
            return t && (t.state === 'done' || t.state === 'error' || t.state === 'cancelled');
          }
          for (;;) {
            var current = manager.listTasks(parentSessionId).filter(function (t) {
              return !wanted || wanted[t.jobId] === true;
            });
            if (!current.length || current.every(terminal)) {
              return { ok: true, timedOut: false, tasks: current.map(manager.toLeaderSummary) };
            }
            if (signal && signal.aborted) {
              throw AG.makeError(AG.ERR.EABORT, '等待子代理被取消', { aborted: true, reason: 'user' });
            }
            var elapsed = Date.now() - started;
            if (elapsed >= timeoutMs) {
              return { ok: true, timedOut: true, tasks: current.map(manager.toLeaderSummary) };
            }
            var waitMs = Math.max(1, Math.min(150, timeoutMs - elapsed));
            await new Promise(function (resolve) { setTimeout(resolve, waitMs); });
          }
        }
      }
    ];
  }

  AG.createSubagentTools = createSubagentTools;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
