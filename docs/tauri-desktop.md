# Tauri 3 桌面外壳

`src-tauri/` 是 OpenPrism 的桌面外壳：它不重写业务逻辑，只在启动前拉起本地 Node 服务，就绪后创建窗口并加载 `http://127.0.0.1:<端口>/`；退出时终止服务进程。业务仍由 `src/app/`（Node）与 `web/dist/`（React）提供。

## 版本口径

- Tauri CLI：本机已验证 `tauri-cli 3.0.0-alpha.6`
- Rust crate：`tauri 3.0.0-alpha.6`（锁文件解析到 `3.0.0-alpha.7`）、`tauri-build 3.0.0-alpha.4`
- Rust 版本：`1.95` 及以上（Tauri 3 脚手架要求）

## 前置条件

```bash
pnpm install
pnpm --dir web install
pnpm build:web
```

`web/` 当前不在 pnpm workspace 的包列表内，需单独安装依赖。服务端通过 `web/dist` 提供静态资源，未构建前端时页面会 404。外壳启动 Node 子进程执行 `node_modules/tsx/dist/cli.mjs src/app/main.ts`，因此 `pnpm install` 不可省略。

## 运行与构建

```bash
pnpm desktop:check    # cargo check，只做类型与配置检查
pnpm desktop:dev      # cargo tauri dev，打开桌面窗口
pnpm desktop:build    # cargo tauri build，生成安装包
```

## 启动流程

1. 在创建窗口之前，外壳先完成服务准备（当前 Tauri 3 alpha 的 `setup` 钩子在本机不触发，因此不依赖它）。
2. 未设置 `OPENPRISM_REMOTE_URL` 时，分配空闲端口，设置 `OP_PORT`、`OP_DATA`，在仓库根目录启动 Node 服务。
3. 轮询 TCP 端口，最长等待 60 秒；就绪后把窗口 URL 设为本地地址并启动应用。失败则加载 `frontend/error.html` 并显示原因。
4. 服务进程通过 `Builder::manage` 托管，应用退出时由 `ServerGuard` 终止。

源码定位顺序：`OPENPRISM_DIR` → 可执行文件同级 `resources/openprism` → 当前目录逐级向上。

服务日志写在应用数据目录下的 `desktop-server.log`。Windows 上为 `%LOCALAPPDATA%\com.janlhin.openprism.desktop\`，数据目录为同级 `data/`。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `OPENPRISM_DIR` | 指定 OpenPrism 仓库根目录；源码不在默认位置时设置 |
| `OPENPRISM_NODE` | 指定 Node 可执行文件；PATH 中找不到 `node` 时使用 |
| `OPENPRISM_DATA_DIR` | 覆盖应用数据目录（日志与 `data/` 的父目录） |
| `OPENPRISM_PORT` | 固定本地端口；不设置则每次启动分配空闲端口 |
| `OPENPRISM_REMOTE_URL` | 直接打开已有服务（例如 `http://192.168.1.10:8787`），不启动本地 Node |

## 已知边界

- 安装包当前不内置 Node 运行时、`node_modules` 与前端产物；`desktop:build` 产物适合本机运行，其他机器需先准备仓库与依赖，或用 `OPENPRISM_REMOTE_URL` 连接已有部署。
- 服务在窗口创建前同步启动，首次打开需等待本地服务就绪（通常 1–3 秒）。
- 服务与窗口同生命周期；关闭窗口即停止本地服务，不保留后台常驻。
- 如需随包分发，可把 Node 运行时作为 `externalBin` sidecar，并将源码与依赖放进 `resources/openprism`；`find_app_root` 已预留该路径。
