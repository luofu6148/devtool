# 贡献指南

欢迎提交问题报告和改动。开始前请先读 [README.public.md](README.public.md)、[SECURITY.md](SECURITY.md) 和 [PRIVACY.md](PRIVACY.md)；涉及安全的问题请按 SECURITY.md 私下报告，不要先开公开 issue 贴细节。

## 许可证状态

本项目采用 **MIT License**，见根目录 `LICENSE`：

- 提交代码即表示同意按 MIT 许可证贡献；不要提交许可证不兼容的第三方代码或素材；
- 新增第三方依赖/素材必须确认许可证兼容并保留声明；
- 发布前检查 `LICENSE`、README 和 `package.json` 的许可证字段一致。

维护者会同步更新 `LICENSE`、`README.public.md` 和元数据。

## 环境

- **Node 24**（用于测试与构建；运行 devtool 只需要现代浏览器）。
- **没有 npm 依赖**，不需要 `npm install`；请保持运行时是纯 JS/CSS，不引入框架、CDN、外部字体或新的运行时依赖。

```bash
node --test tests/*.test.mjs                # devtool 测试
(cd agent && node --test tests/*.test.mjs)  # Agent 测试
node build.mjs                              # → dist/devtool.html
node agent/build.mjs                        # → agent/dist/devtool-agent.json
node scripts/verify-build.mjs               # 校验大小、buildId/sourceHash、包哈希
```

`dist/` 是构建输出（不进入 Git）；提交前不要在 PR 中附带旧构建产物。`node build.mjs --check` 只做构建校验、不写文件。

## 代码要求

- 新增 devtool 源文件必须加入 `src/manifest.json` 的 `appOrder` / `css` / `boot` 等对应列表；新增 Agent 模块必须加入 `agent/src/agent/manifest.json` 的 `order`。顺序有语义，不要无故重排。
- 保持浏览器端与 Agent 源码为无构建步骤的原生 JS；不要引入 Node API 到浏览器源码。Node 只用于构建、测试和校验脚本。
- 修改版本号时同步 `src/manifest.json`、`agent/src/agent/manifest.json`、`agent/package.json`（如适用）和相关文档，并检查 Agent 的 `requires.devtool`。
- 遵守现有约束：
  - `dist/devtool.html` 硬上限 **1,000,000 字节**；
  - Agent 包代码总量上限 4 MiB；
  - 单文件默认大小、快照配额、路径安全、HTML 启动回环校验和 Agent 包校验不能放宽；
  - 不引入未在 PRIVACY.md 说明的网络请求或数据收集。
- 改动工具、权限、沙箱、路径守卫、审批或密钥存储时，请补对应测试，并在 PR 中写明威胁模型影响；不要在没有证据的情况下声称“已修复所有安全问题”。
- 常规测试不得访问真实 Provider 或真实网络；使用注入的 fetch/mock。不要提交真实 Key、个人文件、设备标识或私有地址。
- 保持 `README.public.md` 面向公开用户；内部维护记录、私有路径和旧交付目录不要带入公开树。

## 文档与测试

- 行为变化请更新 `README.public.md`；安全边界变化更新 `SECURITY.md`；数据存储或外部数据流变化更新 `PRIVACY.md`。
- 修复 bug 请带回归测试。涉及快照、审批、路径、Agent 工具和 UI 的改动尤其重要。
- 当前测试套件是 Node 单元测试；浏览器级手工检查脚本位于 `tests/`、`agent/tests/` 下的 HTML/JS 文件，它们不代替 CI，也不是完整 E2E。需要浏览器验证时请在 PR 中注明浏览器版本与结果。

## 发布口径

维护者发布时请遵守以下口径，并在 PR/Release 中记录证据：

1. **重建而不是复用旧产物**：Release 必须从冻结的发布提交重新运行 `node build.mjs` 与 `node agent/build.mjs`，再运行 `node scripts/verify-build.mjs` 和 `sha256sum`。记录 `devtool.html` 与 `devtool-agent.json` 的 `buildId`、`sourceHash` 和 SHA-256。仓库中的旧 `dist/` 不能直接当作发布产物。
2. **只保留最新安装**：对外只保留/推荐当前最新版本的安装产物，清理旧的安装包、旧下载和旧交付目录；不要同时提供多个旧版本下载。注意：当前本地 Agent 安装器会在元数据中保留至多一份 `agent.package.previous` 供回滚使用，这不是对外保留旧版本下载；如果后续决定连这份回滚也移除，需要同步改实现和测试。
3. **快照计数口径**：快照元数据的 `fileCount` 只统计 `type === 'file'` 的文件；`dirCount` 统计目录条目（含根目录节点）；`entryCount` 是 `files` 数组长度（文件 + 目录）。`files` 本身仍包含目录条目。旧快照只要带 `files`，就按 `files` 重算计数，不应信任历史 `fileCount`。
4. **恢复保留快照版本**：单文件恢复和整空间恢复都会把目标文件的 `version` 设为快照条目中记录的版本（不递增，也不沿用恢复前目标文件的版本）。单文件恢复返回 `version` / `sourceVersion` / `snapshotVersion`；后续编辑用返回的 `version` 作为 `expectedVersion`。不要混用“快照内容的版本”和“当前文件的版本”：快照内版本是创建快照时的条目版本，恢复前目标文件的当前版本可能不同，恢复后才等于快照版本。
5. 所有 Node 测试、构建和校验必须在 CI 通过；没有实际执行的浏览器/手动验证要在 Release 说明中明确标为未验证。CI 不访问 Provider、不部署。

## PR 流程

- 尽量小而聚焦；一个 PR 解决一个问题，附上复现、修复说明和测试。
- 在 PR 描述中写明：改了什么、为什么、风险/安全边界是否变化、运行了哪些测试、是否更新了文档。
- 先在本地运行全部相关测试和构建校验；CI 会运行 devtool 与 Agent 测试、重建两个产物、校验 1,000,000 字节上限、Agent 包的模块哈希/sourceHash/buildId、devtool 启动回环，并生成 SHA-256。
- 项目所有者或维护者完成评审后合并；未经要求不要推送发布、部署或创建 Release。
- 提交前检查 `git status`，确认没有密钥、个人路径、内部文档或旧交付目录混入。
