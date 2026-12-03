# AgentBridgeLens 发布与下载

用户从 [README 下载入口](../README.md#downloads) 按用途选择。GitHub 仓库只有一个 `/releases/latest` 地址，已安装的 Chrome 更新工具使用它查找扩展，因此 Latest 始终属于正式扩展。[GitHub 的 Release 链接说明](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases)

| 交付内容 | 触发条件 | Gitea Generic 包 | GitHub 和 npm |
| --- | --- | --- | --- |
| Chrome 扩展 | `main` 上影响扩展或更新工具的发布型提交 | `agentbridgelens-extension`，按扩展版本归档 | `extension-vX.Y.Z`，唯一使用 Latest |
| 桌面控制面板（Tauri） | 桌面应用相关的 `main` 构建 / `tauri-vX.Y.Z` | `agentbridgelens-tauri`，预览按提交、正式版按版本归档 | 一个固定[桌面预览页](https://github.com/Erhao/AgentBridgeLens/releases/tag/tauri-update-feed)；每个正式标签有独立 Release |
| Node.js MCP Bridge | `bridge-vX.Y.Z` | `agentbridgelens-npm` | 同名正式 Release；GitHub 用 OIDC 把相同的 TGZ 发布到 npm |
| 原生执行端与独立 Node.js Bridge | 原生相关的 `main` 构建 / `desktop-vX.Y.Z` | `agentbridgelens`，预览按提交、正式版按 Bridge 版本归档 | 日常构建留在 Gitea；正式标签自动交付，按需可手动交付指定归档 |

Windows、macOS 和 Linux 是同一桌面版本的附件。历史 `tauri-build-*`、`desktop-build-*` 和旧 macOS 的 `macos-update-feed` 有独立下载地址，应保留给已安装客户端和已有链接。禁止通过移动正式标签或覆盖同名制品修复失败的发布。

预览和稳定版分开提供入口的做法可参见 [VS Code 的安装与 Insiders 通道](https://code.visualstudio.com/docs/getstarted/overview)。Gitea 按包名和版本留存文件，GitHub 的版本页在草稿内收齐附件后公开。[Gitea Generic Registry](https://docs.gitea.com/usage/packages/generic/) · [GitHub 发布草稿](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository)

### 如何验收一次交付

- 扩展按 `extension-vX.Y.Z` 核对 ZIP 内的 manifest 版本、Generic 包、GitHub 附件及 Latest。仅文档或其他组件有改动时，发布作业应报告没有需要发布的扩展提交。
- Tauri 按完整提交号核对 Gitea 构建清单。再从固定桌面页点开对应平台下载，核对 `dev.json` 或 `stable.json` 中的版本、下载 URL、签名以及 Windows VM 清理任务。首个正式版发布前只有 Dev 清单。
- Node.js Bridge 分别核对 GitHub 的 TGZ、GitHub OIDC 作业和 npm registry 中同版本的完整性摘要。原生执行端的普通 main 构建则以 Gitea 归档及回下载校验成功为完成条件。

## 默认交付约定

按用户要求，本项目通过 Gitea Actions 构建和校验，完成后直接上传 GitHub Releases 发版和交付插件安装包；GitHub 不构建或重新打包；Bridge npm 的最终发布由 GitHub OIDC 工作流完成。只有用户专门要求本地构建安装包时，才在本地运行 `pnpm zip` 或插件打包脚本；不要默认生成本地 ZIP，也不要把本地打包当作发版完成。类型检查和单元测试可在本地执行；浏览器验证所需扩展产物优先下载对应提交的 Actions 构建制品。

发版前同步远端并整合已有更新；推送后跟踪 Actions，确认版本、Release 与附件实际生成，再提供 GitHub 下载链接。扩展与 Bridge 分别发版，需要更新 AI 工具入口时同时发布相应 Bridge。协作入口见 [AGENTS.md](../AGENTS.md)。

## Chrome 扩展自动发布

Gitea Actions 的 `.gitea/workflows/extension.yml` 在推送到 `main` 时运行类型检查、桥接服务测试和发布测试。
通过后，semantic-release 根据上次 `extension-v*` 标签之后的 Conventional Commits
计算版本并生成发布说明。在 Gitea 构建带版本的 ZIP 后，发布任务核对两份 ZIP 的校验文件，将下列文件写入 Generic Registry 并逐个回下载核验，再将相同文件交付 GitHub。

- `agentbridgelens-extension-X.Y.Z.zip`
- `agentbridgelens-extension-X.Y.Z.zip.sha256`
- `agentbridgelens-updater.zip`（固定目录更新工具，含 Windows / macOS / Linux 入口）
- `agentbridgelens-updater.zip.sha256`
- `BUILD-MANIFEST.json` 和 `SHA256SUMS`

下载地址：[GitHub Releases](https://github.com/Erhao/AgentBridgeLens/releases/latest)。
下载 ZIP 后解压，在 `chrome://extensions` 开启开发者模式，加载解压目录。
升级时推荐使用更新工具替换原目录。支持自动重载的扩展通过 `chrome.alarms` 每分钟读取自身目录的 `manifest.json`（禁用缓存），发现磁盘版本与运行版本不同且没有正在执行的任务时，调用 `chrome.runtime.reload()`；升级和回滚都适用，不依赖 Bridge，不刷新网页。Chrome 需保持开发者模式开启；关闭浏览器、电脑休眠或任务执行期间会延后，读取失败时保留当前运行版本，下一次重试。首次从不支持此功能的旧版升级仍需手动「重新加载」一次；若回滚到旧版，后续更新也需手动重载。自动生效失败时可以手动重载原插件。

更新工具通过 GitHub 最新正式版接口下载版本匹配的安装包与 SHA256；校验和结构检查通过后才切换目录，保留一个相邻的 `.abl-backup` 备份。首次应填写已安装插件的原目录，不更改扩展 ID，不读取或迁移 Chrome 存储。不要卸载后重装。

## 提交与版本

| 提交 | 版本变化 |
| --- | --- |
| `fix: ...`、`perf: ...` | 修订号，例如 1.0.0 → 1.0.1 |
| `feat: ...` | 次版本，例如 1.0.0 → 1.1.0 |
| 提交正文包含 `BREAKING CHANGE: ...` | 主版本，例如 1.0.0 → 2.0.0 |
| 仅 `docs:`、`chore:`、`test:`、`ci:` 等 | 不发布 |

使用默认 Angular 提交解析规则，破坏性变更请写明 `BREAKING CHANGE:` 正文。
Squash 合并时，最终提交标题和正文必须保留这些信息。
首次没有发布标签且存在应发布的提交时，版本从 `1.0.0` 开始。
版本计算和更新说明只读取影响扩展、其共享协议、构建依赖或更新工具的提交。`bridge`、`desktop`、`tauri` 等原生范围沿用独立发版规则；分开提交跨端改动，便于各端得到准确的版本和说明。

正式发布只允许 `main`。版本会在 CI 构建前同时写入扩展的 `package.json` 和
`src/manifest.json`，并校验产物 manifest。源码中的开发版本不自动回写提交；
正式版本以发布标签和安装包中的 manifest 为准。Chrome 的三段版本每段不得超过
65535，不支持预发布后缀，越界会阻止发布。

## CI 配置

使用 Node.js 24 和根目录 `packageManager` 指定的 pnpm。
制品归档使用现有 Gitea Secret `PACKAGES_TOKEN`。GitHub 交付使用 Gitea Secret `GH_RELEASE_TOKEN`，授予目标 GitHub 仓库 Contents 写权限。由 Gitea 中的 semantic-release 直接创建 GitHub 标签、Release 和附件，不会启动 GitHub CI/CD。无需 npm 或 GitLab 凭据。
CI 不向 issue 或 PR 发送发布通知。

更新工具的核心测试（包括 HTTP/SOCKS5 代理、HTTPS CONNECT 与发布附件重定向）在 Gitea Linux 和 Mac 运行器执行；Windows 原生运行器离线时，不声称完成 Windows 真机验证。

PR 只校验和上传普通构建制品；推送 `main` 或在 `main` 上手动运行 workflow 才发布。
没有需发布的提交时不创建新版本。正式安装包及校验文件长期保存在 Releases；
Actions 附件作为运行记录，确切期限以 Gitea 实例的保留设置为准。
普通构建使用源码开发版本，发布制品使用 semantic-release 计算的版本。
发布任务串行执行，不中断正在进行的发布。

本地验证：

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm --dir packages/bridge test
pnpm test:release
pnpm test:updater
pnpm release:dry-run
```

`release:dry-run` 需要具有仓库权限的 `GH_TOKEN`，会检查远程权限和计算版本，
不创建标签、不构建或上传正式安装包。不要在本地运行普通 `pnpm release`，
正式发布由 CI 完成。

可选的真实 Chrome 升级与回滚验证（将对应提交的 Gitea Actions 插件构建制品解压到 `packages/extension/dist/`；Playwright 可独立安装）：

```bash
ABL_PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node scripts/update/update-extension.browser.mjs
```

可用 `ABL_CHROMIUM_EXECUTABLE` 指定 Chromium。该验证使用独立 Chrome 配置，检查原目录更新、重新加载和回滚后扩展 ID、桥接服务、Token 及显示偏好保持不变。

自动重载的独立浏览器验证（约两分钟，无需构建正式扩展，直接使用当前检查逻辑源码）：

```bash
ABL_PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node packages/extension/test/local-update.browser.mjs
```

该测试用真实一分钟定时器验证 updater 更新及回滚自动生效、执行任务时延后、设置保留、另一安装目录不受影响，全程不连接 Bridge。
