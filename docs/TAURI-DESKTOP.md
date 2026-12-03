# AgentBridgeLens Tauri 桌面版

桌面版把 Rust Bridge 和 Tauri v2 控制面板放在同一个进程里。Rust Bridge 负责 Chrome WebSocket 连接和 MCP Streamable HTTP，Tauri 负责托盘、窗口和本机设置。控制面板使用静态 HTML、CSS 和 ES 模块，无需安装前端依赖。

## 安装

打开[桌面下载页](https://github.com/Erhao/AgentBridgeLens/releases/tag/tauri-update-feed)选择对应系统的安装包。该页列出当前预览版，首个正式版发布后也会提供稳定版链接。Windows x64 推荐 EXE，集中部署可选 MSI；macOS 目前提供 Apple 芯片 DMG；Ubuntu x64 提供 DEB 与支持自动更新的 AppImage。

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

## 自动更新

在控制面板的 **Settings → Updates** 选择更新通道，再点 **Save & Apply**。已有设置文件会默认使用 **Dev**，并在启动约 5 秒后自动检查。也可以点 **Check Now**，或从托盘选择 **Check for Updates**。

- **Dev (main builds)** 接收 `main` 的预发布，应用版本为 `X.Y.Z-dev.<Gitea 运行编号>`。同一基础版本按运行编号递增。
- **Stable (releases)** 接收 `tauri-vX.Y.Z` 的正式版。首次正式发布前，控制面板会提示你等待或切换到 Dev。

有新版时，控制面板会显示版本、通道和 **Update & Restart**。应用会验证签名及其对应版本，在重启前停止 Bridge。Linux 自动更新使用 AppImage，使用 DEB 安装的用户可从对应 Release 下载新 DEB 后安装。

### macOS 首次启动

从 DMG 将 AgentBridgeLens 拖入 **应用程序**。如果 Gatekeeper 阻止从项目 Release 下载的应用首次启动，核对该安装包的 `SHA256SUMS` 后，在终端运行：

```sh
xattr -dr com.apple.quarantine "/Applications/AgentBridgeLens.app"
```

然后重新打开应用。

## 发布三平台安装包

[构建工作流](../.gitea/workflows/tauri-desktop.yml) 在 Gitea Actions 运行。将 `apps/desktop/**`、该工作流或 Tauri 发布脚本与测试的改动推送到 Gitea 的 `main`，即可触发预发布。也可以在 Gitea Actions 中选择 `main` 或匹配版本的 `tauri-vX.Y.Z` 标签手动运行。

1. 校验 `Cargo.toml` 和 `tauri.conf.json` 的版本，计算应用构建版本，并运行发布脚本测试。
2. 三端运行 `cargo test --locked`，使用 Gitea 仓库密钥 `TAURI_SIGNING_PRIVATE_KEY`（空密码）生成签名更新制品。Windows MSI 的 WiX 产品版本使用纯数字 `X.Y.Z`，应用和 NSIS 保留完整应用版本。Ubuntu 使用 `ubuntu-latest`，macOS 使用 `macos-arm64`。Windows 由 M5-PLUS 的 `docker-builder` 启动 `typenomor-windows` VM 和 `M5GlobalWindowsRunner` 计划任务，再交给 `m5-windows-x64` 构建。
3. Windows 构建结束后，清理任务释放 VM。其他 Tauri 构建仍需使用时，VM 继续运行，单次运行的计划任务会在空闲后重新启动。若 TypeNoMor 任务还在排队或运行，现有队列服务会在空闲后关机。已有的人工开机保留状态会继续生效。
4. 发布脚本将 5 类安装包、macOS 更新归档、更新签名、`BUILD-MANIFEST.json` 和 `SHA256SUMS` 写入 Gitea Generic 制品库 `agentbridgelens-tauri`，逐个回下载校验 SHA-256，再向 GitHub Releases 交付同一批文件。正式 Release 在草稿内收齐并回下载核验附件后公开。
5. `main` 把已核验的附件上传到固定的 `tauri-update-feed` 预发布，使用 `preview-<运行编号>-<短哈希>-` 前缀。文件内容与 Gitea 相同，按原文件名校验时先去掉前缀。所有附件回下载通过后才切换页面下载表和 `dev.json`。页面同时保留上一批已公布的附件，供刚读取旧清单的客户端下载。
6. 正式标签创建独立的 `tauri-vX.Y.Z` Release，并更新同一固定入口的 `stable.json` 和 `dev.json`。较早运行的补交不能回退较新的通道。两个 JSON 引用已核验的 GitHub 下载及 Minisign 签名。固定页需要允许更换通道清单；历史按提交发布的 Release、正式标签及原有客户端清单 URL 继续可用。


### 发布版本

| Gitea 触发来源 | 应用版本 | Gitea 制品版本 | GitHub Release |
| --- | --- | --- | --- |
| `main` | `X.Y.Z-dev.<Gitea 运行编号>` | `<版本>-dev.<12 位提交哈希>` | 固定的 `tauri-update-feed`（预发布） |
| `tauri-vX.Y.Z` 标签 | `X.Y.Z` | `X.Y.Z` | `tauri-vX.Y.Z`（正式版） |

正式发布前，同步更新 `apps/desktop/src-tauri/Cargo.toml` 和 `tauri.conf.json` 的版本，并提交对应的 `Cargo.lock`。在待发布的提交上创建标签并推送到 Gitea。

```bash
git tag tauri-v0.6.0
git push gitea tauri-v0.6.0
```

GitHub Release 提供 Windows MSI 和 NSIS（`.exe`）、macOS DMG、Ubuntu DEB 和 AppImage，以及构建清单与校验文件。所有 Tauri Release 都使用 `--latest=false`，Chrome 扩展更新器可以继续使用原有的 Latest Release。

若三端构建已经成功、仅 GitHub 交付失败，在 Gitea 原运行中重跑失败的 `publish` 作业，以复用同一运行编号、签名和构建附件。发布器先核对 Gitea 原件和已上传的 GitHub 文件，再补齐缺少的附件。若报不可变制品冲突，按清单中的完整提交和 SHA256 排查。重新发起一次 main 构建会分配新的应用运行编号，而相同提交仍对应同一 Gitea 归档。

推送后在 Gitea Actions 确认三端构建、制品入库、GitHub Release 附件与 Windows 清理状态。若强制取消导致 Gitea 跳过清理任务，先确认没有 Tauri Windows 构建在排队或运行，再在 M5-PLUS 上检查 `ci/tauri-runs`，清除已取消运行的标记。确认 VM 没有被人工保留后，通过 `windows-vm stop` 关机，该命令会保护仍在排队或运行的 TypeNoMor 任务。
