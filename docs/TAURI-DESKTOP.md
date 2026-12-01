# AgentBridgeLens Tauri 桌面版

桌面版把 Rust Bridge 和 Tauri v2 控制面板放在同一个进程里。Rust Bridge 负责 Chrome WebSocket 连接和 MCP Streamable HTTP，Tauri 负责托盘、窗口和本机设置。控制面板使用静态 HTML、CSS 和 ES 模块，无需安装前端依赖。

## 本地开发

安装稳定版 Rust 和各平台的 Tauri 系统依赖。Linux 需要 WebKitGTK 4.1。Windows 需要 Visual Studio C++ Build Tools 和 WebView2。macOS 需要 Xcode 命令行工具。具体安装步骤见 [Tauri 官方指南](https://v2.tauri.app/start/prerequisites/)。

```bash
cargo install tauri-cli --version "^2" --locked
cd apps/desktop/src-tauri
cargo test --locked
cargo tauri dev
```

`cargo test` 默认仅测试 Rust Bridge，可在无桌面环境运行。`cargo tauri dev` 自动启用桌面功能。Bridge 首次启动时默认监听 `ws://127.0.0.1:19222` 和 `http://127.0.0.1:19223/mcp`。将 WebSocket 地址填入 Chrome 扩展，再从 **MCP Clients** 复制客户端配置。设置了 token 时，扩展需要填写同一个 token。

关闭窗口会把控制面板隐藏到托盘。从托盘选择 **Show Control Panel** 可以重新打开，选择 **Quit** 会先停止 Bridge，再退出应用。Linux 桌面需要支持 StatusNotifierItem 的系统托盘。已注册的浏览器断开后会在当前应用会话中显示为离线。

## 发布三平台安装包

### 1. 每次修改自动构建并同步到 GitHub Releases（默认）

只要涉及 `apps/desktop/**` 或 `.github/workflows/tauri-desktop-release.yml` 的提交推送到 `main`，GitHub Actions 的 **Tauri Desktop build and release** 会自动执行：

1. 校验 `apps/desktop/src-tauri/Cargo.toml` 与 `tauri.conf.json` 版本一致。
2. 在 Windows（`windows-latest`）、macOS（`macos-latest`）、Ubuntu（`ubuntu-latest`）三端并行运行 `cargo test --locked` 并打包安装包。
3. 汇总三端安装包并生成 `SHA256SUMS`，自动创建预发布 GitHub Release：`tauri-build-<版本>-dev.<12位短提交哈希>`（带 `--prerelease --latest=false`）。

协作流程要求：**每次修改 Tauri 桌面端后，必须提交并推送到 `origin/main`，跟踪 GitHub Actions 确认三端构建、GitHub Release 与全部安装包（含 `SHA256SUMS`）均已生成，再向用户提供下载链接。**

### 2. 正式版本发布

同步更新 `apps/desktop/src-tauri/Cargo.toml` 和 `tauri.conf.json` 的版本，并提交对应的 `Cargo.lock`。以 `0.6.0` 为例，在待发布提交上创建并推送标签：

```bash
git tag tauri-v0.6.0
git push origin tauri-v0.6.0
```

也可以在 GitHub Actions 手动运行 **Tauri Desktop build and release**，开启 `publish_release` 并选填同版本的 `release_tag`（留空时自动使用 `tauri-vX.Y.Z`）。PR 改动仅运行三端测试与构建验证，不创建 Release。

三个系统构建成功后，GitHub Release 会提供 Windows MSI 和 NSIS（`.exe`）、macOS DMG、Ubuntu DEB 和 AppImage，以及 `SHA256SUMS`。Tauri 发布使用独立的版本标签，创建或更新时均设置 `--latest=false`，保护 Chrome 扩展更新所用的 Latest Release。
