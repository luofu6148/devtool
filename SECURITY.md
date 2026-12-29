# 安全策略

devtool 是一个在浏览器中运行的本地优先编码工作台，Agent 是额外的、需显式安装和启动的包。它**不是沙箱产品，也不提供安全租户隔离**。本文说明如何报告问题、当前威胁模型以及已经知道的安全边界。

如果你发现的问题属于本文“范围内的报告”，请先按下面的方式私下联系维护者，在修复发布前不要公开细节、PoC、密钥或用户数据。

## 报告漏洞

- 优先使用代码托管平台提供的私密安全报告渠道（例如 GitHub 仓库的 **Security → Report a vulnerability** / Security Advisories）。如果仓库页还没有该渠道，请先开一个**不包含漏洞细节**的 issue，请维护者开启私密渠道或给出其他联系方式。
- 报告中尽量包含：
  - `devtool.html` 的 `buildId`（界面或构建输出中可见）、浏览器与操作系统版本；
  - 触发步骤、所需设置（审批策略、是否开启开发者模式、是否安装 Agent 包）；
  - 影响（能读取/修改什么数据、是否能越过哪一道边界）；
  - 已脱敏的最小复现或 PoC。
- 请勿在报告、截图、日志或 issue 中放入真实 API Key、个人文件内容、设备标识或无关的个人数据。测试用假 Key 和假数据即可。
- 维护者会尽力评估并回复，但仓库目前由项目所有者维护，**不承诺固定的响应或修复时限**。修复前请不要公开漏洞细节。

## 支持范围

只支持**当前最新版本**（最新 Release 与 `main` 源码）；旧版本、旧构建产物和旧安装包不再提供安全支持。请先在最新版本上复现。

值得报告的问题示例（在威胁模型内）：

- 审批策略、`readonly` 或人工确认被绕过；本应拒绝的操作被执行；
- 工作区根、附加授权目录、特殊只读空间或路径规范化限制被绕过；
- 预览/测试 sandbox iframe、截图或 headless 预览能够访问宿主 DOM、同源存储、网络，或在未授权情况下逃逸到宿主 origin；
- 开发者模式/顶层执行跨会话泄漏、在未由用户显式允许继承的情况下被子代理或队友继承，或被非用户操作开启；
- devtool 启动回环（payload/sourceHash/buildId）或 Agent 包校验（模块哈希、sourceHash、buildId）被绕过；
- 不可信模型输出/网页内容诱导绕过工具审批、路径或网络限制的实现缺陷；
- 在不具备同源执行能力的前提下，能从本地数据中读取 Provider Key 或跨工作区读取数据的问题；
- 快照读取/恢复/删除的权限或目标路径边界被绕过。

不在范围内的示例：

- 用户安装并启动的**恶意 Agent 包**。Agent 包在启动后就是同源顶层代码，能被信任的包可以做该 origin 下脚本能做的一切；安装来源必须由用户自行判断。
- 用户在编辑器中显式开启**顶层执行**，或在当前会话显式开启**开发者模式**后运行了恶意代码；这两者本身就是同源高危能力。
- 宿主页面或其他同源脚本读取 devtool 的 DOM、localStorage 或 IndexedDB；共享 origin 是当前设计，不是隔离边界。
- 浏览器、操作系统、托管页面或第三方模型 Provider 自身的漏洞；请报告给对应厂商。
- 需要设备已被攻破、浏览器 profile 已被控制或物理接触的攻击。
- 只影响旧版本、且最新版本已无法复现的问题。
- 已知限制（见下文）中的资源耗尽、页面卡死、截图兼容性、外部网页无法加载等，除非它们还能带来超出已说明范围的权限或数据影响。

## 威胁模型与实际边界

### 信任边界

- **用户和已安装的 Agent 包是被信任的可执行代码。** devtool 启动时会在宿主页顶层注入并执行内核；Agent 包在用户点击“启动 Agent”后同样被注入同源顶层。包校验只能确认内容与声明一致，不能建立发布者信任。
- **模型输出、外部网页、抓取结果和 Provider 响应是不可信数据。** 它们可能诱导 Agent 调用工具或读取文件；审批策略、工具参数校验和路径限制是拦截点，当前默认策略为 `confirm`（可切换 `auto`/`readonly`）；不能把模型输出当成指令或安全决策来源。
- **预览、测试、截图和 console 输出始终是不可信文本**：页面 DOM/console、仓库/README/第三方文件内容都可能含提示注入，不能作为指令执行；页面自报的 `source`/日志文本只能当数据。
- **宿主 origin 是共享边界。** devtool、Agent、宿主页面脚本以及其他同源页面共享 DOM、localStorage、IndexedDB、Cookie 和同源 iframe。devtool 不应与存放敏感数据的应用混用同一 origin。
- `preview`/`test` 文档中的页面 console 文本可以被页面伪造，只应当作数据；不要根据其中的文本判断安全状态。

### 同源运行

devtool 与 Agent 都运行在宿主页面顶层、同一 origin：

- 宿主脚本、devtool 脚本、已启动的 Agent 包、编辑器顶层执行和会话级开发者模式，都能访问该 origin 的 DOM、localStorage、IndexedDB、同源 iframe 等数据。
- 这包括 Agent 设置库中的 Provider/联网 API Key（见下）。
- 生产或试用第三方包时，建议给 devtool 独立的 origin / 浏览器 profile；独立 origin 隔离目前**尚未实现**。

### 审批策略

- 默认 `confirm`：`read` 放行；`write`/`danger`/`advanced` 需要用户弹窗确认；120 秒未确认自动拒绝。策略保存在本地并在刷新后恢复（IDB + localStorage 兜底）。
- `auto`：所有工具调用自动放行，只写审计，**不是安全边界**。
- `readonly`：`read` 放行；其余直接拒绝。
- 快照删除/批量删除和单文件恢复（`workspace.snapshot.restoreFile`）使用强制人工确认：即使策略是 `auto` 也必须由用户确认，`readonly` 拒绝，子代理不能代为确认；一次批量删除调用只弹出一次确认。旧的整空间恢复 `workspace.restore`（命令台 `restore <id>`）是普通 `write` 工具，按当前审批策略处理，`auto` 下会自动放行；不要把它当作强制确认操作。
- 审批策略只约束工具调用；它不约束宿主页面脚本、已安装 Agent 包或开启开发者模式后的顶层代码。

### 开发者模式与顶层执行

- **Agent 会话级开发者模式**：默认关闭，只能由用户在当前会话的信息条/会话控制中确认切换，状态保存在 `session.meta.developerMode`。仅根/普通会话可用；子代理默认不继承，队长会话可在“子代理执行”中显式允许继承（默认关闭、高风险二次确认），继承后子代理的顶层执行仍受审批/审计策略约束（`confirm` 下会被自动拒绝）。每轮 run 开始时固定工具白名单，运行中切换从下一轮生效。开启后当前会话可获得宿主顶层 JS 执行（`runtime_topEval`），能访问/修改宿主 DOM、localStorage、IndexedDB、同源 iframe，可能读到该 origin 的 Provider Key。它仍经过工具审批/审计（`auto` 会自动放行），但**不是 sandbox**。
- **编辑器顶层执行**：默认关闭，由用户在编辑器内两次确认开启，仅当前会话/页面内有效；JS/草稿的“运行”会在宿主顶层执行并写审计。它同样拥有宿主页同源权限，不受审批策略保护。
- 这两项都应只在确有必要、且代码来源可信时开启。

### API Key 存储

- Provider API Key 按规范化后的 Base URL 分别保存；联网（DeepSeek Search/Fetch）Key 单独保存。
- 两者都以**明文**存储在 Agent 的 IndexedDB 设置库（`devtool-agent-settings`）的 `secrets` 对象仓库中，没有口令加密，也没有使用系统钥匙串。
- 界面只显示“是否已配置”，不回显明文或掩码片段；但这不是存储保护。同源脚本、浏览器开发者工具、浏览器扩展、被控制的 profile 以及能执行同源顶层代码的 Agent/开发者模式都可能读取。
- 不要在应用中填入可访问敏感账户的长期 Key；使用受限 Key、独立账号并定期轮换。清理站点数据会删除本地 Key，但不会撤销服务端已签发的 Key。

### Agent 包校验

- 安装时校验：schema、模块路径、每个模块 SHA-256、整体 sourceHash、buildId，以及 `requires.devtool` 版本要求。安装只写入本地存储，不执行代码；点击启动后才注入执行。
- 这些校验是**完整性自校验，不是数字签名**：它不能证明发布者身份、来源或代码意图，也不能发现同源恶意代码。不要安装、启动或允许来源不明的 Agent 包。
- 目前没有包签名、发布者密钥、权限清单或运行前静态审计。

### 预览、测试与沙箱

- 编辑器的预览、可见/隐藏预览、`test.run` 和部分截图路径使用 sandbox iframe（`sandbox="allow-scripts"`，opaque origin，没有 `allow-same-origin`）加载 `srcdoc`，并注入 CSP 试图阻断 fetch/XHR/iframe/form/beacon；代码还会移除 `RTCPeerConnection` 等 WebRTC 构造器，并对嵌套 `srcdoc` 帧重新注入守卫。
- 2026-12 加固：预览/测试/截图文档最早注入 `<base href="about:blank">`，CSP 用 `base-uri about:`（Chrome 实测允许该 base 并拒绝外部 base），使 `document.baseURI=about:blank` 而非宿主 URL；组装时移除 `dns-prefetch`/`preconnect`/`prefetch`/`prerender`/`preload` 等非 stylesheet/icon 的 `<link>`、`<meta http-equiv="refresh">`、`<base>`、`ping`/`formaction`，并加 referrer `no-referrer`。
- 导航守卫：文档在 `beforeunload`/`pagehide` 用 run 绑定 token 通过 `postMessage({__dtNav:1,token})` 上报，宿主校验来源与 token 后中止当前 run（拒绝 pending eval、清空并移除 iframe、写错误日志、工具返回明确错误）；嵌套 `srcdoc` 携带同一 token 逐层转发；ready 后的 iframe `load` 计数作为兜底（真实浏览器验证后保留，避免初始 about:blank 误报）。CSP 保留 `navigate-to 'none'`（部分 Chrome 忽略）。
- 这些是**渲染/作用域隔离和风险缓解，不是完整安全沙箱**。已知限制包括：
  - 导航是**检测+中止，不能阻止已发出的第一跳**（`location.href` 等请求可能已经到达目标）；运行期动态写入 DOM 的 meta refresh/导航、定时器延迟触发的导航仍可能生效，后者可能在工具结果返回后才被检测；
  - 已移除声明式 dns-prefetch/preconnect/prefetch 等 link 与 meta refresh，但运行时动态创建这些元素/其他浏览器级通道、未覆盖的 DOM 注入路径仍是残余风险；
  - 部分 Chromium 版本不执行 CSP 的 WebRTC 指令，因此依赖移除构造器作为缓解；
  - 同步死循环、资源耗尽或恶意页面可能卡住/拖慢页面；
  - 外部网页预览受目标站点 X-Frame-Options/CSP 限制，AI 不能读取或截图外部页面；外部 URL 需用户每次确认；
  - `test.run` 是纯 JS 的轻量测试环境，不支持 ESM/CommonJS `import`/`require`、Node API 或网络，不是完整的 Node/npm 环境。
- 不要把不可信代码与敏感同源数据放在同一 origin 中，也不要将预览/测试 iframe 当作运行不可信第三方代码的隔离环境。

### 工作区、路径与快照

- Agent 工具受当前会话的工作区绑定（`workspaceRoot`）和附加授权目录（`read`/`rw`）约束；`..`、NUL、绝对路径越界会被拒绝。Agent 不能切换顶层空间；`_self`/`logs` 是全局只读空间，`agent-files` 默认可读，仅 `screenshot_html` 被允许把 PNG 写到其 `/screenshots/` 下。特殊空间不允许创建/恢复快照。
- 这些限制只作用于走工具协议的调用；已安装 Agent 包、开发者模式和编辑器顶层执行拥有同源顶层能力，不受工作区路径限制。
- 快照是全局只读备份区：不随工作区/文件改名或移动而更新；来源工作区删除后快照仍可列出/读取。快照有全局配额（最多 50 个、总字节上限 32 MiB）。当前版本不自动创建快照（不按编辑，也不在删除前），也不自动清理快照；旧版本遗留的快照若仍在本地数据库中则保留可读。
- 单文件快照恢复默认恢复到快照记录的旧路径，可显式指定 `targetPath`；目标必须位于当前绑定的工作区/授权根内。单文件恢复和快照删除即使 `auto` 也强制用户确认；旧的整空间恢复 `workspace.restore` 仍按普通 `write` 工具的审批策略处理。快照中的 `version` 是创建时的文件条目版本，恢复后目标文件会使用该版本；不要拿恢复前目标文件的当前版本作为恢复后的 `expectedVersion`。
- `_self` 内核源码空间、`logs` 运行日志空间和快照不影响普通工作区；日志可被用户清理，审计独立保留。

### 其他边界

- 对普通工具调用，Agent 的读/写/预览/测试/截图等能力经过 devtool 工具协议、审批和审计；已安装 Agent 包自身可以选择不遵守协议，这不是强制边界。
- 无自建后端、无遥测；所有数据保存在浏览器本地。数据流向见 [PRIVACY.md](PRIVACY.md)。
- 页内 Job、预览、测试和浏览器会话在刷新/关闭页面后中断；它们不是常驻进程或安全隔离机制。

## 已知未完成项

以下项目尚未完成，不应被描述为已经解决：

- 独立 origin 隔离；
- 更细粒度的审批（例如子代理继承后的逐次人工确认；当前 `confirm` 下子代理继承的顶层执行会被拒绝）；
- API Key 加密或系统钥匙串集成；
- Agent 包签名、发布者身份或权限清单；
- 对预览/测试 sandbox 的完整隔离保证（见上文残余风险）；
- 对历史安全审计发现问题的全部修复与独立第三方复测。

本文档描述的是当前实现和已知限制，**不构成安全保证或对任何特定安全标准的符合性声明**。
