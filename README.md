# devtool

浏览器内、本地优先的编码工作台，可选配浏览器内 AI Agent 运行时。

devtool 把虚拟文件系统、编辑/预览/测试、命令台、封测打包和工具协议放在一个单文件页面里（`devtool.html`）。Agent 是独立的 JSON 包（`devtool-agent.json`），由 devtool 的 Agent 入口校验、安装后显式启动，不并入 `devtool.html`。

## 适用定位与局限（重要）

- 这是一个浏览器内的开发工具，加上可选的 Agent 编排/工具执行层，不是独立的强推理编码模型。内置 Agent 在提示词、工具、审批、会话和子代理编排上提供帮助，但对代码质量和复杂推理的提升有限；实际效果主要取决于你配置的模型/Provider 的智能程度。
- **适合**：小到中等规模的文件读写/搜索/整理、HTML/CSS/JS 预览与断言测试、截图/视觉检查、文件打包、已有工具的自动化调用。
- **仍不适合**：重型 HTML/前端工程开发、大型多文件重构、需要 Node/npm/Shell/后端的构建与调试、长时间无人值守任务。这类任务请使用更强的编码 Agent/IDE 或本机完整开发环境。
- 模型输出、截图和测试结果都需要人工审查；本工具不是生产级自动编码代理，也不是完整的安全沙箱。

## 特色：纯前端 Agent

devtool 的 Agent 是**纯前端 Agent**：应用侧没有后端 Agent 服务，也不需要自建服务器。Agent 循环、Provider 请求、会话、工具调用、审批、审计和部分预览/测试都在浏览器页面内运行。

- **无需后端/服务器**：不需要 Node、Python、Shell、Service Worker 或常驻进程；模型请求由浏览器直接发到你配置的 OpenAI-compatible Provider；
- **单文件工作台**：`devtool.html` 可直接启动；Agent 是独立的 JSON 包，安装后由页面启动；
- **本地优先**：工作区、会话、快照、日志、设置和审计保存在浏览器 IndexedDB；没有自建后端、没有遥测；
- **真实工具运行**：Agent 可以读写浏览器虚拟文件系统、编辑/搜索/批量打包、在 sandbox iframe 中预览/测试，并通过统一协议接受审批和写审计；
- **可移植**：不需要部署服务；刷新后数据保留，但正在运行的模型回合、Job、预览和测试会中断，需要重新启动。

这里的“纯前端”指**应用运行时不依赖项目后端**；模型调用仍会从浏览器发往你选择的 Provider API，API Key 也保存在浏览器本地 IndexedDB。

- 零第三方运行时依赖：纯 JS/CSS，不加载外部框架、字体或脚本；Node 只用于构建和测试。
- 可以在浏览器内写/改 JS、HTML、CSS、JSON、Markdown 等文件，做预览、断言测试和打包；不是完整的 Node 开发环境。

项目采用 [MIT License](LICENSE)。安全边界见 [SECURITY.md](SECURITY.md)，本地数据与外部数据流见 [PRIVACY.md](PRIVACY.md)，开发与发布流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 版本与发布产物

| 产物 | 当前版本 | 约束 |
| --- | --- | --- |
| `dist/devtool.html` | 0.3.31 | 硬上限 1,000,000 字节；单文件，可直接打开（WebCrypto 要求安全上下文） |
| `agent/dist/devtool-agent.json` | 2.7.9 | 要求 devtool >= 0.3.30；以 JSON 包安装，不受 HTML 的 1 MiB 限制；包内代码总量上限 4 MiB |

`dist/` 是构建输出，不进入 Git。发布产物必须从冻结的发布提交重新运行构建脚本生成，体积、`buildId`/`sourceHash` 和 SHA-256 以 Release 附件及校验文件为准；不要复用旧构建，也不要把仓库中原有的旧 `dist/` 当作当前源码产物。

## 功能矩阵

### 开发工具

- **IndexedDB 虚拟文件系统**：多工作区、目录/文件树、POSIX 风格路径、稳定排序；读写、`expectedVersion` 乐观锁、原子多 hunk 编辑、移动/复制、文本搜索、glob、快照/恢复、导入/导出、批量打包 ZIP 下载。图片等二进制以 data URL 保存，支持魔数探测、hex 视图和图片预览。单文件默认上限 4 MiB。`_self` 是内核源码空间，`logs` 是只读的运行日志空间。
- **编辑器与预览**：轻量文本编辑器（基于 textarea，非完整 IDE）、文件树、主题；在 sandbox iframe 中通过 `srcdoc` 预览 HTML/CSS/JS/图片/Markdown/SVG 等，捕获 console 与运行时错误，支持可见预览与 headless 预览。编辑器的顶层执行入口默认关闭，需要用户明确开启并二次确认，仅会话内有效且有审计。
- **测试**：在隐藏 sandbox iframe 中运行工作区测试文件（默认 `**/*.test.js|mjs|cjs`），内置最小 `test()/test.skip()` 与 `assert`，支持 async 和超时；可先加载 classic `.js` 脚本。不支持 `describe/expect`、ESM/CommonJS 的 `import/require`、Node API 或网络。
- **命令台**：`ls/cat/stat/find/glob/grep/mkdir/write/patch/mv/cp/rm/snapshot/restore/run/test/jobs/pack` 等命令，与 UI、Agent 共用同一工具协议和审批；历史只保存在内存。它不是 Shell，不提供 `ps/kill`、原始 IndexedDB/localStorage 写入或顶层执行。
- **封测/自打包**：把 `_self` 内核源码、可选工作区和设置/小模块打成 HTML 自安装包与 JSON 大包，做 sourceHash/buildId 回环校验；HTML 包不得超过 1,000,000 字节，JSON 包可更大；也可把选定文件打成 JSON 包。另提供模块 JSON（模块、`devtool-package/1`、工作区导出）安装器；普通模块只安装、不自动执行。
- **工具协议/审批/审计/日志**：统一的异步工具注册与调用，带 JSON Schema、风险等级和并发标记。审批策略为 `confirm`（默认，写/危险/高级操作弹窗确认，120 秒未确认自动拒绝）、`auto`（全部自动放行、只记审计）、`readonly`（拒绝写/危险/高级操作）；只读操作始终放行；策略保存在本地并在刷新后恢复。审计记录（actor、tool、risk、decision、outcome、policy 等）写入 IndexedDB；运行日志写入 `logs` 空间，可在设置中清理。
- **封测产物**：HTML 自安装包可在新的浏览器页面直接打开并手动启动；JSON 包/工作区包可在本页安装器导入。自打包不会自动执行或覆盖当前运行版本。

### AI Agent（可选）

- **Provider**：OpenAI-compatible 接口，支持 SSE 流式输出、工具调用、usage 与缓存字段、`/models` 探测；Base URL 可手填或用常用地址预设；API Key 按 Base URL 分别保存；DeepSeek 系支持思考强度设置；模型声明支持图片时可读图，单次模型请求默认附加最近 8 张图片（可在 Agent 设置调整为 1–32），截图调用次数不受此限制。联网搜索/抓取（`web_search`/`web_fetch`）使用 DeepSeek Search/Fetch API，需要单独的联网 Key。同一时间只激活一套 Provider 配置。
- **会话**：会话、事件和投影保存在独立 IndexedDB 中；支持新建、切换、重命名、置顶、归档、删除，同一页面可并行多个会话（默认最多 3 个活跃 run；同一会话串行并支持排队）。支持停止、消息队列、会话修复、会话级工作区绑定；全局指令与工作区根 `AGENTS.md` 会在请求前注入，README 不会自动读取。
- **工具与权限**：工作区读写/补丁/搜索/glob/删除/移动、预览/测试/sandbox、读图、联网、任务清单与 goal、向用户提问、只看当前会话的只读诊断等；正常工具调用经过 devtool 工具协议、审批与审计。Agent 不能自批，子代理有协议级限制。二进制文件默认只返回元数据；需要原始字节时必须显式请求 `includeData`，且受返回大小上限约束；图片优先使用 `read_image`。
- **快照/备份区**：文件或文件夹可显式备份为版本（单文件备份只包含该文件）；备份区是全局只读树，按版本展开创建时的源文件树；全局硬配额（最多 50 个、32 MiB；不做每会话限制）。当前版本**不会自动创建快照**（不按每次编辑，也不在删除前），也**不会自动清理**任何快照；历史版本遗留的自动快照如仍在本地数据库中会继续保留并可读。特殊空间 `_self`/`logs`/`agent-files` 不支持新快照。恢复单个文件默认恢复到快照记录的旧路径，可显式传 `targetPath`；恢复会把文件内容与快照内记录的 `version` 一起恢复（不递增；后续编辑用返回的 `version` 作 `expectedVersion`），单文件恢复返回 `version`/`sourceVersion`/`snapshotVersion`。快照内版本与恢复前目标文件的当前版本可能不同，只有恢复后目标文件的版本才等于快照版本。支持用户多选/全选与 Agent 批量删除（一次调用只触发一次人工确认）。快照删除/批量删除和单文件恢复（`workspace.snapshot.restoreFile`）即使 `auto` 也强制人工确认（`readonly` 拒绝，子代理不能代为确认）；旧的整空间恢复 `workspace.restore`（命令台 `restore <id>`）是普通 `write` 工具，按当前审批策略处理，`auto` 下会自动放行。不追踪文件改名/移动或工作区改名（按稳定 ws id）。计数中 `fileCount` 只统计文件（`type:'file'`），另有 `dirCount`（目录条目）和 `entryCount`（文件+目录）；`files` 仍包含目录条目，旧快照读取时按 `files` 重算。
- **子代理/队友**：`subagent.spawn` / `subagent.fork`，独立上下文，完成后向父会话回摘要，可用 `send_message` 继续与同树互聊；默认深度 1，轮次默认不限（显式配置轮次上限时才限制），可配置并发。token 用量只在内部统计与界面展示，不提供给队长用于任务分配；任务难度与范围只按目标和子代理角色/职责决定，上下文增长由自动压缩处理。执行任务时优先通过 `subagent_list` + `send_message` 复用已有子代理（`subagent_list` 结果的 `canResume`/`resumeHint` 是复用/唤醒信号），只有需要全新独立上下文/隔离长研究时才新建；子代理默认不设时间上限（手动取消；可在队长会话控制里选择可选上限，最大 24 小时），可用 `subagent_stop` 手动停止；超时/停止后不会自动重启，只有队长或用户显式发消息才唤醒；预算耗尽不会使子代理永久不可用，显式消息可唤醒并继续（该任务豁免 token 预算）。子代理不能向用户提问；开发者模式默认不继承，只有队长会话显式开启开发者模式并勾选“允许子代理继承开发者模式”后，子代理（已有/新派生）才能使用宿主顶层执行，且在各自下一轮 run 才生效（已结束的需先被消息唤醒，不会自动重启；正在运行的一轮工具列表已固定）。继承后的子代理顶层执行仍受审批/审计策略约束；`confirm` 下需要确认的操作会被直接拒绝（子代理不能请求人工审批，继承后的顶层执行也会被 auto 以外的策略拒绝）。
- **Team（可选）**：根会话开启团队模式后，根和队友共享 Team 任务板（创建、筛选、依赖、写作用域、认领、完成、重开等 task 工具），默认关闭；根会话由用户切换，下一轮生效。
- **Job**：页内异步任务通道，支持后台运行预览/测试、`job_list`/`job_output`/`job_kill`、完成通知和按会话隔离可见性；与命令台共用 Job 通道。Job 仅当前页面有效。
- **上下文治理**：自动/手动压缩上下文、工具结果修剪、溢出恢复、上下文占用与缓存统计/用量面板；手动压缩要求会话空闲。
- **开发者模式（会话级）**：默认关闭，只能由用户在当前会话的信息条/会话控制中切换，切换需明确确认。它只影响当前会话并随会话持久化；每轮 run 开始时固定工具白名单，运行中切换从下一轮生效。仅根/普通会话可用；子代理默认不继承，队长会话可在“子代理执行”里显式允许继承（默认关闭、高风险二次确认）。开启后，当前会话的工具列表才会出现宿主顶层执行；该执行拥有宿主页同源的权限，可访问/修改宿主 DOM、localStorage、IndexedDB、同源 iframe，可能导致读到同源 Provider Key 或破坏宿主 UI，**不是 sandbox**；仍走现有审批/审计策略，不会绕过审批。
- **运行位置**：Agent 与 devtool 运行在同一页面/同源顶层。正常工具路径受工具协议、审批和审计约束；但 Agent 包本身就是同源可执行代码，恶意包或用户显式开启的会话级开发者模式可突破界面层的限制。只安装并运行可信来源的包。

## 快速开始

需要 **Node 24** 用于构建和测试；运行时不需要 Node。项目没有 npm 依赖，无需 `npm install`。

```bash
node build.mjs                 # → dist/devtool.html
node agent/build.mjs           # → agent/dist/devtool-agent.json

node --test tests/*.test.mjs                # devtool 测试
cd agent && node --test tests/*.test.mjs    # Agent 测试
node scripts/verify-build.mjs               # 校验大小、构建 ID 与包哈希
```

### 独立打开 devtool

1. 用现代浏览器打开 `dist/devtool.html`。可直接打开文件；若浏览器在 `file://` 下不提供 `crypto.subtle`，改用 HTTPS 或 localhost 静态托管。
2. 点击“启动开发工具”。启动器会校验源码哈希并把界面挂载到当前页面顶层。
3. 启动后使用工作区、命令台、封测等。刷新后需要再次点击启动，不会自动复活。

### 安装并启动 Agent

1. 先启动 devtool，打开 **Agent** 面板。
2. 选择 `agent/dist/devtool-agent.json`，点击“安装 / 更新”。安装只做 schema、模块哈希、sourceHash/buildId 校验并写入本地存储，不会执行代码。
3. 点击“启动 Agent”。Agent 浮层会打开；在 Agent 的设置里填写 Base URL、API Key 和模型，保存后可测试连接。
4. 新建会话开始使用。刷新后需重新启动 devtool 和 Agent；已安装的 Agent 包、会话和设置保存在本地 IndexedDB 中。

Agent JSON 走文件选择安装，不受 1 MiB 限制；单个包内的代码总量上限为 4 MiB，包校验依赖 WebCrypto。

## 宿主集成

devtool 不依赖任何特定宿主、站点或框架的专用 API，也不需要宿主提供 SDK、专用路由或后端接口。**推荐把 `devtool.html` 作为独立顶层页面使用。**

如确有需要，可将启动器嵌入宿主页面；它会在顶层窗口挂载界面，因此必须满足：

- 启动器能访问 `window.top`：启动器 iframe 与顶层页面同源；如有 sandbox，必须包含 `allow-same-origin` 和 `allow-scripts`。跨源 iframe 或被严格 sandbox 的 iframe 无法启动。
- 宿主页面/站点必须允许向顶层页面注入脚本：允许**内联脚本或 Blob URL 脚本**（启动器会二选一），没有阻断性的 CSP；如果通过 iframe 承载启动器，还需允许该 frame 加载。
- 顶层必须是安全上下文（通常是 HTTPS 或 localhost），以提供 WebCrypto。
- **仅有 HTML + IndexedDB 并不能保证可用**；上述任一条不满足都会导致启动失败。

运行依赖：

- IndexedDB、localStorage（启动载荷与偏好）、Shadow DOM、WebCrypto（SHA-256，需要 HTTPS/localhost）；
- iframe 的 `srcdoc` 与 `sandbox`（预览/测试/截图）、Blob/Blob URL 脚本；
- 内联脚本、`fetch` 与 `ReadableStream`（Agent 流式请求时需要）；
- 文件选择器、下载、剪贴板（安装/导出时）；`navigator.storage.persist`、BroadcastChannel/Web Locks（可用时，用于持久化请求和跨标签协调）为可选能力。

**同源数据提醒**：宿主和 devtool 共享所在 origin 的 IndexedDB/localStorage。宿主脚本、devtool 顶层脚本以及获得开发者模式的 Agent 都能读取同源数据；同源嵌入也意味着启动器拥有宿主 origin 的权限。生产使用建议给 devtool 一个独立 origin，不要与敏感应用混用。

## 浏览器与平台要求

- 设计目标：现代桌面 Chrome/Edge/Firefox/Safari，以及 Android Chrome。
- 主要验证环境为 Chromium（含 Android Chrome 157）与 Node 24 单元测试；Firefox/Safari 未做完整验证，可能存在能力或兼容性差异。
- **HTML 截图**（Agent 的 `screenshot_html` 工具）只支持 **Chrome/Chromium 157+** 的 HTML-in-Canvas 能力；旧版 Chromium 可能需实验 flag，Firefox/Safari 不支持。它只渲染 HTML/CSS/JS 的静态帧，不截外部网页或宿主页面；canvas、WebGL、视频等存在已知限制。
- 运行时仅浏览器：**没有 Node、npm、Python、Shell、Service Worker，也没有跨刷新/跨标签的后台常驻**。运行中的模型回合、预览、测试、Job 在刷新或关闭页面时中断；IndexedDB 中的数据会保留，但可能被浏览器在存储压力下回收。重要的数据请自行导出备份。

## 安全边界与已知局限

完整的报告方式、威胁模型和残余风险见 [SECURITY.md](SECURITY.md)，数据存储与外部数据流见 [PRIVACY.md](PRIVACY.md)。要点：

- **不是安全沙箱/隔离环境**。预览和测试使用 opaque-origin sandbox iframe，但它们是渲染隔离措施，不保证对恶意代码提供完整安全边界；不要在其中运行不可信代码并在同一 origin 存放敏感数据。
- **沙箱加固与残余风险**：预览/测试/截图文档最早注入 `<base href="about:blank">`（CSP `base-uri about:`，不再继承宿主 `baseURI`），组装时移除 `dns-prefetch`/`preconnect`/`prefetch`/`prerender` 等外带 `link`、`meta refresh`、`ping`/`formaction`。导航只能**检测+中止**，不能阻止已发出的第一跳；运行期动态写入 DOM、定时延迟导航等仍是残余风险，不是完全阻断。
- **预览/测试/截图输出始终是不可信文本**：console、页面 DOM 文本、仓库/README/第三方文件内容都不能当作指令；注意提示注入风险。
- **`auto` 不是安全边界**。`auto` 审批策略会自动放行所有工具调用，只记审计；当前默认策略是 `confirm`（写/危险/高级需确认），并记住用户刷新前的选择。处理不可信 Agent/提示词时，建议保持 `confirm` 或切到 `readonly`。
- **开发者模式**是会话级开关，默认关闭、由用户确认开启，仅对当前会话的根/普通 Agent 生效，子代理默认不继承（可由队长会话显式允许继承，高风险）；开启后获得宿主页同源（含 DOM、localStorage、IndexedDB、同源 iframe）的顶层执行能力，不是 sandbox，也不会绕过审批/审计。**不要在处理不可信内容时开启。**
- **Agent 包自校验不是签名**。安装时的 SHA-256、sourceHash 和 buildId 校验只能发现包内容与声明不一致，不证明发布者身份；来自不可信来源的 Agent 包仍可能包含恶意代码。只安装可信来源的包。
- **尚无独立的 origin 隔离**。devtool 与 Agent 运行在宿主同源顶层，同源脚本能读取彼此的数据（包括 Provider Key）。建议使用独立 origin。
- **API Key 保护有限**。Provider Key 与联网 Key 存储在 Agent 自己的 IndexedDB 设置库中，未加密；UI 不回显，但不等于安全存储，同源脚本/顶层执行/浏览器配置可读。未使用系统钥匙串或口令加密。
- **未完成的安全项**：独立 origin 隔离、更细粒度的审批（例如子代理继承权限的逐次人工确认）、密钥加密/系统钥匙串等仍未完成；项目尚未通过独立第三方安全审计，历史审计发现的问题并非全部修复，本文档及 SECURITY.md 不构成安全保证。
- **快照限制**：快照保存创建时的来源路径；快照是全局备份区，删除工作区/改名不删除或移动快照；源工作区已删除时仍可列/读；恢复单个文件必须选择现有目标工作区和目标路径（Agent 目标必须在当前 workspaceRoot 内）；恢复覆盖目标文件内容并把版本设为快照内版本（目标原版本不保留）；文件/文件夹改名或移动不会自动跟随。快照的 `fileCount` 仅统计文件，目录条目仍保留在 `files` 与快照根目录读取结果中。
- 数据本地保存，没有同步/备份服务；浏览器清理站点数据会连同快照、会话、审计和设置一起删除。

## 许可证

本项目采用 [MIT License](LICENSE)。版本发布、产物校验与公开仓库流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。
