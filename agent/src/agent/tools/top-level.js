(function (AG) {
  'use strict';

  /*
   * 宿主顶层执行（开发者模式，按需）。
   * 与开发工具编辑器的“顶层执行”使用同一个 window.top 目标；
   * 默认不向模型展示；只有用户在当前会话开启开发者模式（session.meta.developerMode）
   * 后才会进入该会话每轮 run 的工具/执行白名单；其他会话互不影响。
   * 子代理/队友默认不继承，仅当队长会话开启开发者模式且允许子代理继承
   * （session.meta.subagentInheritDeveloperMode）时，当前 run 白名单才包含它；
   * 执行前仍复核有效状态，并受审批/审计/审计策略约束。
   * 它不是 sandbox：脚本拥有宿主页 origin 的完整权限，跨 origin 的其他标签仍受同源策略限制。
   */

  var ERR = AG.ERR;
  var TOOL_ID = 'runtime.topEval';
  var MAX_CODE_CHARS = 200000;
  var MAX_RESULT_CHARS = 60000;

  var DESCRIPTION = [
    '在宿主页顶层 window 执行一段 JavaScript（与开发工具编辑器的顶层执行同一目标）。',
    '只有用户在当前会话的信息条芯片或会话控制里开启“开发者模式”（会话级持久化，仅影响当前会话）后，此工具才会进入当前会话 run 的工具/执行白名单；未开启时不可用，不要假装执行；其他会话互不影响。',
    '子代理/队友默认不继承，仅当队长会话开启开发者模式且允许子代理继承（会话控制里的“允许子代理继承”开关）时，当前 run 白名单才包含此工具；继承开启时子代理可执行，仍受审批/审计/审计策略约束；未继承时不要尝试绕过。',
    '若用户不再需要，提醒用户在“当前会话”的信息条芯片或会话控制里关闭开发者模式（开关只由用户控制，AI 不要自行关闭）。',
    '脚本可直接读取/修改当前宿主页的 DOM、localStorage、IndexedDB 和同源 iframe；',
    '不能跨 origin 访问其他浏览器标签或窗口；它不是 sandbox，拥有宿主页 origin 的完整权限，',
    '可能读到该 origin 的数据（包括 Agent 设置里的 Provider Key），也可能改坏宿主 UI。',
    '同步死循环会卡住宿主页，只能刷新。返回值的文本表示（最多约 60000 字符）。'
  ].join('');

  var NOTE = '宿主页顶层 JS：无 sandbox；跨 origin 其他标签不可访问；同步死循环只能刷新。';

  function schema() {
    return {
      type: 'object',
      properties: {
        code: { type: 'string', minLength: 1, maxLength: MAX_CODE_CHARS, description: '要在宿主页顶层执行的 JavaScript 代码' },
        label: { type: 'string', maxLength: 120, description: '可选标签，用于界面/审计摘要' }
      },
      required: ['code'],
      additionalProperties: false
    };
  }

  function normalizeArgs(args) {
    if (!AG.isPlainObject(args)) throw AG.makeError(ERR.EINVAL, 'runtime.topEval 参数必须是对象');
    var keys = Object.keys(args);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i] !== 'code' && keys[i] !== 'label') {
        throw AG.makeError(ERR.EINVAL, 'runtime.topEval 不支持字段: ' + keys[i], { field: keys[i] });
      }
    }
    var code = args.code;
    if (typeof code !== 'string' || !code.trim()) {
      throw AG.makeError(ERR.EINVAL, 'runtime.topEval 的 code 必须是非空字符串', { field: 'code' });
    }
    if (code.length > MAX_CODE_CHARS) {
      throw AG.makeError(ERR.EINVAL, 'runtime.topEval 的 code 过长（最多 ' + MAX_CODE_CHARS + ' 字符）', { field: 'code' });
    }
    var label = '';
    if (args.label !== undefined) {
      if (typeof args.label !== 'string') throw AG.makeError(ERR.EINVAL, 'runtime.topEval 的 label 必须是字符串', { field: 'label' });
      label = args.label.trim().slice(0, 120);
    }
    return { code: code, label: label };
  }

  function resultText(value) {
    var type = value === null ? 'null' : (Array.isArray(value) ? 'array' : typeof value);
    var text;
    if (typeof value === 'undefined') {
      text = 'undefined';
    } else if (typeof value === 'string') {
      text = value;
    } else if (value === null) {
      text = 'null';
    } else {
      try {
        text = JSON.stringify(value, null, 2);
      } catch (_e) {
        text = String(value);
      }
      if (text === undefined) text = String(value);
    }
    var totalChars = text.length;
    var truncated = false;
    if (text.length > MAX_RESULT_CHARS) {
      text = text.slice(0, MAX_RESULT_CHARS) + '\n…（结果已截断，最多 ' + MAX_RESULT_CHARS + ' 字符）';
      truncated = true;
    }
    return { type: type, text: text, truncated: truncated, totalChars: totalChars };
  }

  /*
   * 纯执行器：注入 window/环境，便于 Node 测试。
   * options.window 是 Agent 所在的窗口对象；顶层目标是 window.top。
   */
  async function runTopLevel(args, options) {
    options = options || {};
    var norm = normalizeArgs(args);
    if (options.getEnabled && options.getEnabled() !== true) {
      throw AG.makeError(ERR.EAPPROVAL, '开发者模式未在当前会话开启，宿主顶层执行不可用', { reason: 'developer_mode_required' });
    }
    var win = options.window;
    if (!win) throw AG.makeError(ERR.EIO, '当前环境没有可用的 window，无法执行宿主顶层 JS');
    if (win.parent && win.parent !== win) {
      /* 允许使用 window.top；eval 跨 origin 时会自然抛出，下面统一报错。 */
    }
    var top;
    try { top = win.top || win; } catch (eTop) {
      throw AG.makeError(ERR.EIO, '无法访问宿主顶层 window: ' + (eTop && eTop.message ? eTop.message : String(eTop)));
    }
    var evalFn = null;
    try { evalFn = top && top.eval; } catch (eEvalGet) {
      throw AG.makeError(ERR.EIO, '无法访问宿主顶层 eval（可能跨 origin）: ' + (eEvalGet && eEvalGet.message ? eEvalGet.message : String(eEvalGet)));
    }
    if (typeof evalFn !== 'function') throw AG.makeError(ERR.EIO, '宿主顶层没有可用的 eval');
    var value;
    try {
      value = evalFn.call(top, norm.code);
      if (value && typeof value.then === 'function') value = await value;
    } catch (eRun) {
      var ae = AG.asError(eRun);
      throw AG.makeError(ae.code || ERR.EIO, '宿主顶层执行失败: ' + (ae.message || String(eRun)), { cause: eRun });
    }
    if (options.signal && options.signal.aborted) {
      throw AG.makeError(ERR.EABORT, '运行已取消；宿主顶层代码可能已经执行', { aborted: true });
    }
    var out = resultText(value);
    return {
      ok: true,
      target: 'window.top',
      level: 'top',
      topLevel: true,
      label: norm.label || '',
      valueType: out.type,
      valueText: out.text,
      truncated: out.truncated,
      totalChars: out.totalChars,
      note: NOTE
    };
  }

  function createTopLevelCatalogDef() {
    return {
      id: TOOL_ID,
      title: '宿主顶层执行',
      risk: 'advanced',
      description: DESCRIPTION,
      inputSchema: schema(),
      prepare: function (args) {
        var norm = normalizeArgs(args);
        return norm;
      }
    };
  }

  function createTopLevelNativeDef(options) {
    options = options || {};
    return {
      id: TOOL_ID,
      title: '宿主顶层执行',
      group: '开发者',
      risk: 'advanced',
        description: DESCRIPTION,
        input: schema(),
      run: function (args, ctx) {
          /*
           * 只认当前 run 的白名单（ctx.topEvalAllowed 由 loop 按会话有效状态生成；
           * 子代理默认不继承，仅队长开启开发者模式且允许继承时为 true）。
           * 即使有人绕过模型工具列表直接调用该原生工具，没有白名单也必须拒绝。
           */
          var runAllowed = !!(ctx && ctx.topEvalAllowed === true) ||
            (typeof options.getEnabled === 'function' && options.getEnabled(ctx) === true);
          return runTopLevel(args, {
            getEnabled: function () { return runAllowed; },
            window: options.window,
            signal: ctx && ctx.signal
          });
        }
    };
  }

  AG.TOP_LEVEL_TOOL_ID = TOOL_ID;
  AG.topLevelDescription = DESCRIPTION;
  AG.topLevelSchema = schema;
  AG.topLevelNormalizeArgs = normalizeArgs;
  AG.topLevelResultText = resultText;
  AG.runTopLevel = runTopLevel;
  AG.createTopLevelCatalogDef = createTopLevelCatalogDef;
  AG.createTopLevelNativeDef = createTopLevelNativeDef;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
