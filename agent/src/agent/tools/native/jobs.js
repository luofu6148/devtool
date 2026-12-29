(function (AG) {
  'use strict';

  /*
   * Agent 原生后台 job 工具（模型侧名为 job_list / job_output / job_kill）。
   * 底层读写 devtool 的共享 DT.Jobs；命令台 jobs.* 仍可看到全部 job，
   * 但 Agent 工具只操作“当前会话自己提交”的页内 job：
   * 其他会话、父/子代理会话、无 owner（命令台/其他工具提交）的 job 默认不可见/不可读/不可取消。
   * 页内 job 仅当前页面有效；刷新/关页即失，不持久化。
   */

  function requireManager(jobRef) {
    var manager = jobRef && jobRef.manager;
    if (!manager) {
      throw AG.makeError(AG.ERR.EIO, '后台 job 管理器未就绪');
    }
    return manager;
  }

  function sessionIdOf(ctx) {
    var sid = ctx && ctx.sessionId != null ? String(ctx.sessionId) : '';
    if (!sid) {
      throw AG.makeError(AG.ERR.EINVAL, '缺少会话身份（ctx.sessionId），无法操作当前会话的后台 job');
    }
    return sid;
  }

  function createJobTools(options) {
    options = options || {};
    var jobRef = options.jobRef || { manager: null };

    return [
      {
        id: 'job.list',
        title: '列出后台任务',
        group: '任务',
        risk: 'read',
        description: '列出当前会话自己提交的页内异步 job（仅本会话；其他会话、父子代理会话、命令台/其他工具提交的 job 不可见）；只返回状态摘要，不返回完整 result。',
        input: { type: 'object', properties: {}, additionalProperties: false },
        run: function (args, ctx) {
          var manager = requireManager(jobRef);
          var sessionId = sessionIdOf(ctx);
          var jobs = manager.listJobs({ sessionId: sessionId });
          return {
            ok: true,
            count: Array.isArray(jobs) ? jobs.length : 0,
            jobs: jobs,
            note: '页内异步 job：仅当前页面有效且仅本会话可见，刷新/关页即失；用 job_output 读取结果，job_kill 取消。'
          };
        }
      },
      {
        id: 'job.output',
        title: '读取后台任务输出',
        group: '任务',
        risk: 'read',
        description: '读取当前会话自己提交的页内后台 job 状态/结果；wait:true 可等待终态（不取消 job），运行中返回当前状态。仅能访问本会话的 job；其他会话/父子代理会话/命令台提交的 job 按不存在拒绝。',
        input: {
          type: 'object',
          properties: {
            jobId: { type: 'string', required: true },
            wait: { type: 'boolean' },
            timeoutMs: { type: 'integer' }
          }
        },
        run: async function (args, ctx) {
          args = args || {};
          var manager = requireManager(jobRef);
          var sessionId = sessionIdOf(ctx);
          return await manager.readJobOutput(args.jobId, {
            wait: args.wait === true,
            timeoutMs: args.timeoutMs,
            signal: ctx && ctx.signal,
            sessionId: sessionId
          });
        }
      },
      {
        id: 'job.kill',
        title: '取消后台任务',
        group: '任务',
        risk: 'write',
        description: '取消当前会话自己提交的 queued/running 页内后台 job；模型主动取消的任务不再发完成通知。仅能取消本会话的 job；其他会话/父子代理会话/命令台提交的 job 会被拒绝且不会被取消。',
        input: {
          type: 'object',
          properties: {
            jobId: { type: 'string', required: true },
            reason: { type: 'string' }
          }
        },
        run: function (args, ctx) {
          args = args || {};
          var manager = requireManager(jobRef);
          var sessionId = sessionIdOf(ctx);
          return manager.cancelJob(args.jobId, { reason: args.reason, byModel: true, sessionId: sessionId });
        }
      }
    ];
  }

  AG.createJobTools = createJobTools;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
