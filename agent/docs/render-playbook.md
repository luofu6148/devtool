# 渲染 playbook（轻量，按需参考）

> 给 AI 的一页决策表：多文件前端怎么组织、用哪个工具查看/展示/截图。它不是 skill、协议或 manifest，不替代用户选择入口。

## 1. 多文件模型：一个入口 + classic 资源
- 文件树就是普通静态文件：推荐 HTML 入口 + classic `<script src>` + `<link rel=stylesheet>` + `<img>` / CSS `url()` 相对资源；纯 JS 入口用 `#app` harness + 可选 `scripts`。
- classic scripts 按顺序加载，入口放最后；不要解析 ESM `import`/`export`/`type=module`、`require`/`module`，也没有 Node/npm/后端/SSR/相对 `fetch`。
- 没有 `render.json`、`package.json` 入口、manifest 或自动发现；不启动服务器。入口不明（多个候选、无 `index.html`）先问用户，不要猜，也不要新建 manifest。
- 多文件的唯一形式：一个入口 + 可选 classic scripts + HTML 静态相对资源。**只有单文件 demo 才全部内联**；真实项目优先拆文件。

## 2. “模拟文件树里的 JS + HTML 混合渲染”
优先让 `index.html` 作为用户可见入口，文件树里的 `.js` 用相对 `<script src>` 引入：

```text
/project
  index.html
  styles.css
  helper.js
  app.js
  logo.png
```

```html
<!doctype html>
<meta charset="utf-8">
<link rel="stylesheet" href="styles.css">
<div id="app"></div>
<img src="logo.png" alt="">
<script src="helper.js"></script>
<script src="app.js"></script>
```

```js
// helper.js：先加载，提供共享对象
window.DemoHelper = { greet: function (name) { return 'Hello ' + name; } };
```

```js
// app.js：后加载，使用 helper.js
document.getElementById('app').textContent = window.DemoHelper.greet('文件树');
```

纯 JS-only 多文件（没有 HTML 入口）用 `#app` harness，`scripts` 只列 classic 辅助脚本，入口会被放到最后：

```text
preview_show({ path: "/app.js", scripts: ["/helper.js"] })
preview_run({ path: "/app.js", scripts: ["/helper.js"] })
screenshot_html({ path: "/app.js", scripts: ["/helper.js"] })
```

不要在 `.js` 里写 `import`/`require` 来加载同目录文件；不要假设会自动发现入口或模块图。

## 3. 工具取舍
- `preview_run`：隐藏 headless iframe，只返回 console/错误（配合 `preview_console_read`），不打开面板、不抢屏；给 AI 自查，**不是**展示给用户。
- `preview_show`：用户可见的独立预览 host（body 顶层、可关闭、非 modal）。AI 看不到用户在预览里的点击/输入/状态；需要用户反馈时先 `preview_show`，再用 `ask_user` 请用户回报或选择。`ask_user` 不是审批门。`preview_show` 本身不截图；结果里的 screenshotAvailable/screenshotVia 只说明可用 `screenshot_html` 重新渲染同一工作区/agent-files HTML/JS 入口再截图（不是当前预览窗口像素），外部 URL/文本/图片/native 仍为 false。
- `screenshot_html`：隐藏 iframe 出 PNG，只保证截 HTML/JS 入口的 DOM/CSS/SVG/img。canvas 用 `canvasMode:"convert"` 把可读的 2D canvas 转成 img（F1；WebGL/tainted 可能跳过并给 warning）。不能截 PDF、video、跨源 URL/iframe；展示工具不做截图。
- 外部网页 URL：只能用 `preview_show({url})`，每次先请用户确认；很多站点因 `X-Frame-Options`/CSP `frame-ancestors` 拒绝嵌入而空白，AI 不能读/截外页，用户可点新标签打开。
- native PDF/video：只在编辑器里由用户原生查看（是否可用以浏览器为准）；AI 的 `preview_run`/`preview_show` 不支持，`screenshot_html` 不可截。
- 自定义 renderer：写 HTML/JS 自己画 DOM，数据内联或作为静态相对资源；同样没有 fetch/Node/ESM。

## 4. 输出与禁止项
- 代码/命令/配置/JSON 用带语言标记的 ``` 围栏（如 ```js、```html、```powershell、```json）；不要只用缩进/行内代码。复制按钮是给用户的 UI，AI 不需要也不能点击。
- 不新增 manifest/`render.json`/启动器/渲染协议；不靠自动发现。
- 不打包 base64、压缩包或运行时解压来绕过限制；不把多文件塞成一个巨型内联文件。
- 不用开发者模式/topEval、克隆 DOM 或自写捕获脚本绕过预览/截图限制；不声称能跑 Node/npm/后端，不写“npm start/打开 localhost”。


## 5. 静态内联范围与不误伤
- 只有**静态 HTML/CSS 文本**里的相对资源会被内联：`<link rel=stylesheet>`、`<style>`、`style` 属性、`<img src>`、`<img>/<source srcset>`、CSS `url()`、`@import`；SVG 按 `UTF-8 读入文本 → base64 → data:image/svg+xml;base64,...`（不是百分号编码）。字体 `font/*` 的 data URL 也按 CSS url 内联（是否可渲染取决于文件本身/浏览器）。
- **运行时 JS 创建/插入的相对资源不会改写**：JS `innerHTML`、`createElement('img')`、`el.style.backgroundImage='url(...)'` 等落回宿主 origin，会失败；请用 data URL、内联 SVG 或静态 HTML 资源。
- `url(#fragment)` 这类 SVG/CSS 片段引用（`filter:url(#blur)`、`fill="url(#g)"`）保持原样，不会被误内联。
- **当前不保证的资源属性**：`<video poster>`、`<video><source src>`、`<link rel=icon>`、`<link rel=preload>`、`<use href>`/`<image href>`、`<input type=image src>`、`<table background>`、`<object>`/`<embed>`/`<iframe src>` 不内联；`%20` 路径不自动解码；如需它们，用普通 `<img src>`/CSS `url()`/data URL，或等后续支持。
- **`<link rel=stylesheet>` 会被替换为 `<style>` 并从 DOM 移除**：JS 里 `querySelector('link[href="..."]')` 找不到原元素；依赖 link 元素/load 事件的脚本要改成检测样式生效。
- `@import` 支持 `layer(...)` / `supports(...)` / media 修饰符，分别包装成 `@layer` / `@supports` / `@media`；`layer` 裸写法按匿名层处理。
- 字体仅验证到 `data:font/...` 已内联；真实字形渲染取决于文件与浏览器；测试占位 woff2 的 `document.fonts` 可能仍是 unloaded。
- 绝对 `https://` 外链不抓取、不内联，CSP 也会阻断；需要相对路径/data URL。

## 6. 多架构边界速查（给 AI）
- **支持多文件**：HTML 入口 + classic `<script src>` + 相对 CSS/图片/字体（资源内联）；JS-only `.js` + 可选 `scripts`（`#app` harness）。这不是 ESM/打包器/Node 工程。
- **单目标显示**：CSS、Markdown（只按原文 pre，不渲染）、SVG、JSON、文本、图片/GIF；自定义 HTML/JS renderer（显式标记、数据内联/静态）。
- **外部 URL**：只能 `preview_show({url})` 并经用户确认；受 X-Frame-Options/CSP 限制；AI 不读/不截。
- **仅编辑器 native**：PDF/视频；AI preview/preview_show/screenshot 都不支持。
- **截图范围**：HTML/JS 入口的 DOM/CSS/SVG/img；canvas 2D 可 `canvasMode:convert`，WebGL/tainted/PDF/video/外部 URL/跨源 iframe 不能保证。
- **不支持**：ESM `type=module`/import、require/CommonJS、Node/npm/后端/SSR、TS/TSX/JSX 编译、相对 fetch、多页自动路由、manifest/自动入口发现、worker；`poster`/`source src`/icon/`use href`/object/embed/iframe 见 §5。
- **相对资源内联**：`<link rel=stylesheet>`、`<style>`、`style` 属性、`<img src>`、`img/source srcset`、CSS `url()`、`@import`、字体 data URL；SVG 按 UTF-8 读入后 base64 成 `data:image/svg+xml;base64,...`。绝对 `https://` 外链不会被抓取/内联（CSP 也会阻断）。

## 7. 运行时约束（opaque sandbox；不是内联问题）
- 预览文档是 `about:srcdoc`，`location.origin=null`；沙箱文档注入 `<base href='about:blank'>` 且 CSP `base-uri about:`，`baseURI`/未内联相对地址不再指向宿主；未内联资源按 about: 解析失败。
- 存储/历史：localStorage/sessionStorage/document.cookie/indexedDB 全部 SecurityError；history.pushState/replaceState SecurityError；hash/hashchange 可用。
- 渲染调度：rAF 在隐藏/受限预览里会被严重节流（实测 500ms 约 1 帧）；setTimeout 也会延迟；`transitionend`/`animationend` 不触发，CSS transition/animation 会直接到终值；`IntersectionObserver` 的 `isIntersecting` 可能恒 false（滚动显现/懒加载不可信）；WAAPI 正常。不要用 rAF/过渡结束/IO 做核心状态，用 waitMs/`__screenshotSeek` 或显式状态。
- 媒体查询：视口 390×844、dpr 3.5；`prefers-color-scheme` 通常为 light、`prefers-reduced-motion` 为 no-preference；深色模式媒体查询不要作为唯一主题来源。
- 隔离：`top!==self`，`parent.location`/`parent.document` SecurityError；Worker（Blob）不可用；`alert()` 不阻塞；`dialog.showModal()` 可用；`onclick` 内联事件可执行，`javascript:` 链接不执行。
- 这些限制来自安全沙箱，**不应通过关闭 sandbox/开发者模式来绕过**；需要用户输入用 `ask_user`，需要真实交互/宿主用用户明确操作。

## 8. 沙箱加固与 console/文件树边界（2.6.0）
- WebRTC：预览/截图/sandbox 在页面脚本前移除 `RTCPeerConnection`、`webkitRTCPeerConnection`、`RTCDataChannel`，并对嵌套 srcdoc 重注守卫。Chrome 159 不执行 CSP `webrtc 'block'`，所以 API 移除是主防线；`<iframe allow="camera 'none'; microphone 'none'">`。**残余风险**：DOM 注入路径未穷举；导航只能检测+中止（首跳不可阻止）、DNS 仍有残余风险；不要宣称绝对堵死。
- headless 预览：每次 `preview_run` 新建独立 iframe；结果带 `runId`；`preview_console_read` 可传 `runId` 读旧 run（默认当前/最近）；并发/后台 run 的 console 不混。
- console 条目：`source` 由宿主标记为 `page`/`resource`/`harness`；页面文本可伪造，只作数据；资源拦截/运行标记由 harness 标记，不应仅凭文本判断来源。
- 内联 MIME：`script src` 只内联 `.js`（classic；非 module），`link rel=stylesheet` 只 `.css`，`img/srcset` 只图片，CSS `url()` 只图片/字体，`@import` 只 `.css`；不匹配保留原引用（CSP 阻断）并给 warning。
- 文件树：坏/畸形条目（缺 mime/encoding、非法 dataurl、非字符串 content、坏 path/根记录）在 core 读取层隔离/降级，不再让整棵树失败；未知二进制 BIN；`Workspace.diagnose()` 只读报告 corrupt/skipped/issueCounts。**顶层执行/下载不得直接 raw 写 IDB entries**；统一走 workspace API（utf8/dataurl + mime），否则坏记录虽被隔离仍会存在。
