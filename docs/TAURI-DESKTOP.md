# Desktop MCP Bridge

桌面版把 Rust Bridge 和 Tauri v2 控制面板放在同一个进程里。Rust Bridge 负责 Chrome WebSocket 连接和 MCP Streamable HTTP，Tauri 负责托盘、窗口和本机设置。控制面板使用静态 HTML、CSS 和 ES 模块，无需安装前端依赖。

## 安装

GitHub 提供带 `tauri-vX.Y.Z` 标签的[桌面正式版](https://github.com/Erhao/AgentBridgeLens/releases?q=%22Desktop+MCP+Bridge%22)。下载开发预览包时，登录 [Gitea 软件包页面](https://gitea.xinyu1997.tech/xinyu/AgentBridgeLens/packages)，选择 `agentbridgelens-tauri` 下需要的提交归档。Windows x64 推荐 EXE，集中部署可选 MSI；macOS 目前提供 Apple 芯片 DMG；Ubuntu x64 提供 DEB 与支持自动更新的 AppImage。

旧 Tauri 预览版和旧 macOS 个人版内置的 GitHub 更新入口已下架。原安装仍可使用。升级到新 Tauri 客户端时，请手动安装一次桌面正式版，或选择支持新更新地址的 Gitea 构建。查找兼容的预览包时，先在 `agentbridgelens-tauri-dev` 中选择最新的应用版本，再按其 `updater.json` 中的提交归档地址下载对应安装包。同一归档中的 `BUILD-MANIFEST.json` 列出所有安装文件。旧 macOS 个人版的历史 DMG 在 Gitea 的 `agentbridgelens` 包中，版本为 `macos-0.5.1`。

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

在控制面板的 **Settings → Updates** 选择更新通道，再点 **Save & Apply**。首次安装或旧设置未指定通道时使用 **Stable**，显式保存的通道会保留。可在启动时自动检查，也可点 **Check Now** 或托盘的 **Check for Updates**。

- **Stable (releases)** 从[公开版本文件](https://raw.githubusercontent.com/Erhao/AgentBridgeLens/desktop-updates/stable.json)读取最新桌面正式版，再使用对应 GitHub Release 的签名更新包。0.6.0 使用旧的 GitHub API 检查方式；遇到 403 限流时，可从桌面正式版页面手动安装 0.6.1 或更高版本。Chrome 扩展继续独占仓库的 Latest。
- **Dev (main builds)** 从 Gitea 获取已校验的 `X.Y.Z-dev.<运行编号>`。手动安装使用已登录的 Gitea 软件包页面。使用应用内 Dev 更新时，需要能访问项目的 Gitea，并在启动应用的环境中设置个人的只读软件包令牌 `ABL_GITEA_PACKAGES_TOKEN`（`read:package`）。Stable 通道无需令牌。

有新版时，控制面板会显示版本、通道和 **Update & Restart**。应用会验证签名及其对应版本，在重启前停止 Bridge。Linux 自动更新使用 AppImage，使用 DEB 的用户从对应通道下载新 DEB 手动安装。

### macOS 首次启动

从 DMG 将 AgentBridgeLens 拖入 **应用程序**。如果 Gatekeeper 阻止从项目 Release 下载的应用首次启动，核对该安装包的 `SHA256SUMS` 后，在终端运行：

```sh
xattr -dr com.apple.quarantine "/Applications/AgentBridgeLens.app"
```

然后重新打开应用。

## 发布三平台安装包

[构建工作流](../.gitea/workflows/tauri-desktop.yml) 在 Gitea Actions 运行。将 `apps/desktop/**`、该工作流或 Tauri 发布脚本与测试的改动推送到 Gitea 的 `main`，即可触发 Gitea 开发构建。也可以在 Gitea Actions 中选择 `main` 或匹配版本的 `tauri-vX.Y.Z` 标签手动运行。

1. 校验 `Cargo.toml` 和 `tauri.conf.json` 的版本，计算应用构建版本，并运行发布脚本测试。
2. 三端运行 `cargo test --locked`，使用 Gitea 仓库密钥 `TAURI_SIGNING_PRIVATE_KEY`（空密码）生成签名更新制品。Windows MSI 的 WiX 产品版本使用纯数字 `X.Y.Z`，应用和 NSIS 保留完整应用版本。Ubuntu 使用 `ubuntu-latest`，macOS 使用 `macos-arm64`。Windows 由 M5-PLUS 的 `docker-builder` 启动 `typenomor-windows` VM 和 `M5GlobalWindowsRunner` 计划任务，再交给 `m5-windows-x64` 构建。
3. Windows 构建结束后，清理任务释放 VM。其他 Tauri 构建仍需使用时，VM 继续运行，单次运行的计划任务会在空闲后重新启动。若 TypeNoMor 任务还在排队或运行，现有队列服务会在空闲后关机。已有的人工开机保留状态会继续生效。
4. 安装包、macOS 更新归档、各平台签名、`updater.json`、`BUILD-MANIFEST.json` 和 `SHA256SUMS` 进入 Gitea Generic 包 `agentbridgelens-tauri`，逐个回下载验证。更新清单指向本通道的固定版本文件。
5. `main` 核验完成后，把清单按应用版本写入 Gitea 的轻量索引包 `agentbridgelens-tauri-dev`。Dev 客户端按数值选择最新版本，即便较早的构建稍晚完成，也能拿到正确版本。
6. 正式标签把同一批已验证的文件上传 GitHub 草稿，回下载核验全部附件后才公开。每个正式桌面版本只有一页，更新清单是该页的一个附件。 公开成功后，发布器才在 GitHub 的 `desktop-updates` 分支推进 `stable.json`，补发旧版本会保留更高版本。

### 发布版本

| Gitea 触发来源 | 应用版本 | Gitea 制品版本 | GitHub Release |
| --- | --- | --- | --- |
| `main` | `X.Y.Z-dev.<Gitea 运行编号>` | `<版本>-dev.<12 位提交哈希>` | 无，仅归档到 Gitea |
| `tauri-vX.Y.Z` 标签 | `X.Y.Z` | `X.Y.Z` | `tauri-vX.Y.Z`（正式版） |

正式发布前，同步更新 `apps/desktop/src-tauri/Cargo.toml` 和 `tauri.conf.json` 的版本，并提交对应的 `Cargo.lock`。在待发布的提交上创建标签并推送到 Gitea。

```bash
git tag tauri-v0.6.0
git push gitea tauri-v0.6.0
```

GitHub Release 提供 Windows MSI 和 NSIS（`.exe`）、macOS DMG、Ubuntu DEB 和 AppImage，以及构建清单与校验文件。所有 Tauri Release 都使用 `--latest=false`，Chrome 扩展更新器可以继续使用原有的 Latest Release。

若三端构建已经成功、仅 GitHub 交付失败，在 Gitea 原运行中重跑失败的 `publish` 作业，以复用同一运行编号、签名和构建附件。发布器先核对 Gitea 原件和已上传的 GitHub 文件，再补齐缺少的附件。若报不可变制品冲突，按清单中的完整提交和 SHA256 排查。重新发起一次 main 构建会分配新的应用运行编号，而相同提交仍对应同一 Gitea 归档。

推送后在 Gitea Actions 确认三端构建、制品入库和 Windows 清理状态；正式标签还需核对 GitHub Release 附件。若强制取消导致 Gitea 跳过清理任务，先确认没有 Tauri Windows 构建在排队或运行，再在 M5-PLUS 上检查 `ci/tauri-runs`，清除已取消运行的标记。确认 VM 没有被人工保留后，通过 `windows-vm stop` 关机，该命令会保护仍在排队或运行的 TypeNoMor 任务。
