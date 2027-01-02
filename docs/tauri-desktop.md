# Tauri 3 桌面外壳

`src-tauri/` 是 OpenPrism 的桌面外壳。本地模式启动 `python -m gateway`，就绪后创建窗口并加载 `http://127.0.0.1:<端口>/`；页面由 `web/dist/`（React）提供，业务由 `gateway/`（Python 标准库）承担。

## 版本口径

- Tauri CLI：本机已验证 `tauri-cli 3.0.0-alpha.6`
- Rust crate：`tauri 3.0.0-alpha.6`（锁文件解析到 `3.0.0-alpha.7`）、`tauri-build 3.0.0-alpha.4`
- Rust 版本：`1.95` 及以上（Tauri 3 脚手架要求）
- Python 运行时：`3.11+`，仅使用标准库；桌面壳按 `OPENPRISM_PYTHON` → `python`/`python3` 顺序查找

## 前置条件

在仓库根目录使用 Node.js 22 和 pnpm 12.26.0。Windows 还需要 Visual Studio C++ 桌面开发工具、Rust 1.95+（MSVC）和 WebView2。首次运行桌面版前，执行 `cargo install tauri-cli --version "=3.0.0-alpha.6" --locked` 安装已验证的 CLI。

```bash
pnpm install --frozen-lockfile
pnpm --dir web install --frozen-lockfile
pnpm build:web
```

`web/` 是独立 pnpm 包（根 workspace 无 packages 字段），需单独安装依赖；网关默认从 `web/dist` 托管静态资源，未构建前端时页面会 404。

## 运行与构建

```bash
pnpm desktop:check    # cargo check，只做类型与配置检查
pnpm desktop:dev      # cargo tauri dev，打开桌面窗口
pnpm desktop:build    # cargo tauri build，生成安装包
```

## 启动流程

1. 在创建窗口之前，外壳先完成服务准备（当前 Tauri 3 alpha 的 `setup` 钩子在本机不触发，因此不依赖它）。
2. 未设置 `OPENPRISM_REMOTE_URL` 时，分配空闲端口，设置 `OP_PORT`、`OP_DATA`、`OP_STATIC_DIR`、`RTC_HTTP_URL`，在仓库根目录启动 `python -m gateway`。环境变量 `PYTHONUNBUFFERED=1` 保证日志即时落盘。
3. 轮询 TCP 端口，最长等待 60 秒；就绪后把窗口 URL 设为本地地址并启动应用。失败则加载 `frontend/error.html` 并显示原因（`server-timeout` / `python-spawn-failed` / `bad-remote-url` 等）。
4. `ServerGuard` 通过 `Builder::manage` 托管网关子进程。使用远程地址时，外壳不启动也不停止外部服务。

源码定位顺序：`OPENPRISM_DIR` → 可执行文件同级 `resources/openprism` → 当前目录逐级向上，以存在 `gateway/__main__.py` 与 `package.json` 判定有效仓库根。

服务日志写在应用数据目录下的 `desktop-server.log`。Windows 上为 `%LOCALAPPDATA%\com.janlhin.openprism.desktop\`，数据目录为同级 `data/`。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `OPENPRISM_DIR` | 指定 OpenPrism 仓库根目录；源码不在默认位置时设置 |
| `OPENPRISM_PYTHON` | 指定 Python 解释器；PATH 中找不到 `python` 时使用 |
| `OPENPRISM_DATA_DIR` | 覆盖应用数据目录（日志与 `data/` 的父目录） |
| `OPENPRISM_PORT` | 固定本地端口；不设置则每次启动分配空闲端口 |
| `OPENPRISM_REMOTE_URL` | 直接打开已有服务（例如 `http://192.168.1.10:8787`），不启动本地网关 |
| `RTC_HTTP_URL` | 覆盖 RTC 核地址（默认 `http://127.0.0.1:8788`） |

网关侧环境变量见 [architecture.md](./architecture.md#环境变量)（`OP_PORT`、`OP_DATA`、`OP_SECRET_KEY`、`OP_SCHEDULER_DISABLED` 等）。

## Windows 退出检查

`RunEvent::Exit` 时 `ServerGuard::stop()` 会终止并 `wait()` 回收本地网关子进程；强制结束外壳进程时仍可能留下子进程。

使用本地模式时，从 `desktop-server.log` 中找到本次启动的 `[shell] server port` 记录。在 PowerShell 中运行下列命令并输入该端口号，记下进程 ID。正常退出应用后，用同一端口号再检查一次。

```powershell
$serverPort = [uint16](Read-Host '本次启动的端口号')
Get-NetTCPConnection -State Listen -ErrorAction Stop |
  Where-Object LocalPort -eq $serverPort |
  Select-Object LocalAddress, LocalPort, OwningProcess
```

如果命令执行成功且退出后没有输出，说明该端口已停止监听。如果仍有监听进程，请核对 `OwningProcess` 对应的命令行是否包含本次启动的仓库路径和 `python -m gateway`。不要仅凭进程名结束其他服务。使用 `OPENPRISM_REMOTE_URL` 时，外部服务应继续运行。

## 已知边界

- 安装包当前不内置 Python 运行时与前端产物。在本地模式下，目标电脑需要 Python 3.11+ 和已构建好前端的仓库。即使在构建电脑上，从开始菜单启动时也可能找不到源码。请将 `OPENPRISM_DIR` 指向该仓库根目录，或用 `OPENPRISM_REMOTE_URL` 连接已有部署。
- 服务在窗口创建前同步启动，首次打开需等待本地服务就绪（通常 1–3 秒）。
- 如需随包分发，可把 Python 运行时作为 `externalBin` sidecar，并将源码与前端产物放进 `resources/openprism`；`find_app_root` 已预留该路径。
