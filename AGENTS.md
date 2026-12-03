# 项目协作约定

## 发布与插件安装包

- 默认通过 Gitea Actions 构建和校验；达到对应组件的发布条件后将同一份制品直接上传 GitHub Releases，GitHub 仅接收已验证制品并通过 OIDC 发布 npm，不在 GitHub 构建、测试或重新打包。用户说“发版”“发布”“给安装包”时，按此流程执行。
- 除非用户专门要求本地构建插件安装包，否则不要在本地运行 `pnpm zip`、插件打包脚本或正式发布构建，也不要把本地 ZIP 作为交付物。类型检查和单元测试可正常执行；浏览器验证需要扩展产物时，优先使用对应提交的 Gitea Actions 构建制品。
- 提交前同步远端，保留主分支已有功能；推送后跟踪 Gitea Actions，确认 Gitea 制品、GitHub Release、版本和附件均已生成，再向用户提供 GitHub 下载链接。
- 扩展和 Bridge 分别发版。改动涉及 AI 工具入口时，同时检查是否需要更新 Bridge；不要以扩展发布成功代替 Bridge 或 npm 发布成功。
- **Tauri 纯 Rust 桌面端（`apps/desktop/`）**：将改动提交并推送到 Gitea 的 `main`，由 [Tauri 工作流](.gitea/workflows/tauri-desktop.yml) 构建和测试 Windows、macOS、Ubuntu 三端。工作流按需启停 M5-PLUS 的 Windows VM，先将安装包、`BUILD-MANIFEST.json` 和 `SHA256SUMS` 上传至 Gitea Generic 制品库 `agentbridgelens-tauri`，回下载校验后交付 GitHub Releases。`main` 构建按提交归档到 Gitea，并更新唯一的 GitHub 桌面预览页 `tauri-update-feed`。保留现有 `dev.json` / `stable.json` 地址和历史下载。`tauri-vX.Y.Z` 标签生成独立正式版，两者均使用 `make_latest=false`。推送后跟踪 Gitea Actions，确认三端制品、GitHub Release 和 Windows VM 清理状态，再向用户提供下载链接。详见 [Tauri 桌面端文档](docs/TAURI-DESKTOP.md)。
- Node.js 原生执行端的日常 `main` 构建只自动归档到 Gitea，`desktop-vX.Y.Z` 标签自动交付 GitHub。GitHub Latest 专供 Chrome 扩展，npm 交付单独核对。
- 具体流程见 [扩展发布文档](docs/RELEASING.md) 与 [Bridge 发布文档](docs/BRIDGE-RELEASE.md)。

## 跨平台代码边界

- 公共协议在 `packages/protocol`，连接与请求生命周期在 `packages/runtime`，桌面适配在 `packages/desktop`；MCP 服务只在 `packages/bridge` 创建。
- 原生源码在 `platforms/{macos,windows,linux}`，不要将源文件重新放进 Bridge 的产物目录。`packages/bridge/linux-agent` 与 `windows-agent` 为构建或发布暂存目录。
- 内部 workspace 包保持 private，Bridge 构建必须内联它们；发布前在工作区外测试实际安装包。
- 安装包、Bridge 压缩包、构建清单和校验文件进入 Gitea Generic 制品库；Actions 附件用作构建记录。Bridge npm 与扩展的版本和发布流程保持独立；构建与 GitHub 交付均由 Gitea 执行。
- `platforms/` 原生执行端与 Node.js Bridge 统一使用 `packages/bridge/package.json` 的版本。改版后运行 `node scripts/release/desktop-version.mjs --write` 同步原生版本。每组原生制品包含半自动扩展 updater（Windows / macOS / Linux 入口）及 SHA256。`apps/desktop/` 的 Tauri 应用单独核对 `Cargo.toml` 与 `tauri.conf.json` 的版本，使用签名的桌面更新包。Chrome 扩展由 semantic-release 独立定版。
- 平台接口不支持的操作明确返回能力错误。原生权限、焦点和引用检查必须留在执行端，不能只依赖 Node 层。
