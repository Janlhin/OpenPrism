# OpenPrism

**OpenPrism 是 [RTC（Rules_Todo_Cron）](https://github.com/Janlhin/Rules_Todo_Cron) 的软件版。** 你可以在浏览器或 Windows 桌面上安排计划、整理清单、查看项目进度。想先试用，可以直接[启动 Web 版](#快速开始)，新建一个项目，无需模型 API Key。

RTC 仓库提供规则包和行为规格。本仓库由 Python 3.11+ 标准库网关 `gateway/`、React 前端 `web/` 与 Tauri 3 桌面壳 `src-tauri/` 组成；日期与提醒窗口真相由外部 RTC 核（缝 B，默认 `http://127.0.0.1:8788`）提供。两边的功能进度见 [RTC 软件版跟踪单](https://github.com/Janlhin/Rules_Todo_Cron/issues/184)。OpenPrism 使用 [MIT](./LICENSE) 许可证，RTC 使用 [AGPL-3.0](https://github.com/Janlhin/Rules_Todo_Cron/blob/main/LICENSE) 许可证。

## 现在能做什么

| 功能       | 使用方式与范围                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------- |
| 计划和项目 | 在「项目」页新建清单，把计划归入清单。项目卡片会根据计划计算进度、档期和状态。                          |
| 周期提醒   | 由 RTC 核按规则和时区生成提醒窗口，网关通过受控 `rtc_*` 工具面读写；可通过只读接口查看总览和预演。      |
| 时间与时区 | 日期权威来自 RTC 核 `now` 响应，网关只做展示分桶与自管任务的固定偏移换算，不自行推算「今天」。          |
| 设备同步   | 每台设备用独立的追加式日志记录计划变更。合并日志后重建计划视图。                                        |
| 对话与消息 | 配置模型后可通过对话记录事项。「IM 通道」页提供微信、QQ、Telegram、Discord、WhatsApp 的绑定与配置入口。 |
| 桌面版     | Tauri 3 外壳可以启动本地 Python 网关，也可以连接已有的 OpenPrism 部署。                                 |

**提醒默认关闭。** RTC 核未配置 `rtc_mode` 时按 `off` 处理。`shadow` 模式生成计划并处理跨日，但不投递提醒；只有 `on` 模式进入投递流程。登录后可访问 `GET /api/rtc/overview` 查看总览，或用 `GET /api/rtc/simulate?date=2027-01-15` 预演指定日期。网关自管任务与定时简报由 `gateway/scheduler.py` 每 30 秒 tick 分发（补跑窗口 24 小时）。

## 快速开始

### 1. 安装依赖并构建界面

准备 Git、Python 3.11+（仅标准库）、[Node.js 22](./.nvmrc) 和 [pnpm 12.26.0](./package.json)。`web/` 是独立 pnpm 包，两处都要安装依赖。

```powershell
git clone https://github.com/Janlhin/OpenPrism.git
cd OpenPrism
pnpm install --frozen-lockfile
pnpm --dir web install --frozen-lockfile
pnpm build:web
```

以下两种启动方式任选一种。默认网关只监听 `127.0.0.1:8787`；部署前阅读[部署指南](./docs/deployment.md)与[架构文档](./docs/architecture.md)。

### 2A. Web

在仓库根目录启动 Python 网关。

```powershell
python -m gateway
```

打开 <http://127.0.0.1:8787>，注册并登录。进入「项目」页，输入清单名称并按回车。刷新后仍能看到项目卡片，说明界面、服务和本地存储已连通。

默认数据目录是 `./data`（含 `gateway.db`、`secret.key`、`conversations/*.jsonl`）。可用 `OP_PORT` 指定端口、`OP_DATA` 指定数据目录、`OP_STATIC_DIR` 覆盖静态资源目录、`OP_SECRET_KEY` 覆盖主密钥来源、`RTC_HTTP_URL` 指向 RTC 核；完整环境变量表见 [architecture.md](./docs/architecture.md#环境变量)。

### 2B. Windows 桌面

另需 Rust 1.95+（MSVC）、Visual Studio 的「使用 C++ 的桌面开发」工作负载、WebView2 运行时和 Python 3.11+。外壳会启动自己的 `python -m gateway` 子进程，无需先手动启动服务。

```powershell
cargo install tauri-cli --version "=3.0.0-alpha.6" --locked  # 首次安装
pnpm desktop:check
pnpm desktop:dev
```

窗口打开后，可用同样的方法创建清单并重新打开应用检查。桌面版默认使用独立的数据目录。运行 `pnpm desktop:build` 可生成安装包。安装包不含 Python 运行时与 `web/dist`。安装后的运行条件、日志位置、退出检查及 `OPENPRISM_REMOTE_URL` 用法见[桌面指南](./docs/tauri-desktop.md)。

## 代码结构

Web 浏览器和桌面窗口都加载 React 界面，通过 HTTP 与 SSE 与 Python 网关通信。网关负责读写 SQLite，按需调用 RTC 核与外部 BYOK 模型。

| 位置                                                         | 职责                                                                                                                 |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| [web/](./web/)                                               | React 18、Vite 6。页面入口见 [App.tsx](./web/src/App.tsx)，项目总览见 [Projects.tsx](./web/src/pages/Projects.tsx)。 |
| [src-tauri/](./src-tauri/)                                   | Rust、Tauri 3 alpha。准备服务地址、启动窗口、管理本地子进程。                                                        |
| [gateway/](./gateway/)                                       | Python 3.11+ 标准库网关：`app.py` HTTP 服务、`db.py` SQLite、`config.py` 环境变量、鉴权与五通道 IM。                 |
| [gateway/routes/](./gateway/routes/)                         | 缝 A 路由、store、加密、同步、技能与 MCP、成长分析。                                                                 |
| [gateway/conversation/](./gateway/conversation/)             | 对话引擎、BYOK LLM 客户端、JSONL 会话日志与记忆注入。                                                                |
| [gateway/tests/](./gateway/tests/) 与 [scripts/](./scripts/) | Python unittest、Vitest 单测与验收脚本。                                                                             |

## 开发与验证

在两个终端分别运行 `python -m gateway` 和 `pnpm dev:web`，即可调试后端与前端。提交前请阅读[工程约定](./AGENTS.md)和[术语表](./CONTEXT.md)。

验收使用 PowerShell 7.4+。要运行与 CI 相同的时间核黄金样本测试，请将 Rules_Todo_Cron 克隆到 OpenPrism 的同级目录，或将 `RTC_GOLDEN_FIXTURES` 指向该仓库的 `contract/golden/fixtures.jsonl`。安装两处依赖后，在 OpenPrism 根目录运行验收脚本。

```powershell
pnpm run verify
```

[验收脚本](./scripts/verify.ps1) 按快→慢执行：脚本基线、根目录布局、治理自检、格式、lint、stylelint、前端单测、前端类型检查、前端构建、Python 网关语法与全量单测，末尾 `cargo check` 为非阻断段。退出码 0 表示通过。

## 已知限制

- 全局搜索使用 `MAX_SEARCH_SCAN` 扫描预算而非 FTS5；预算之外的更早历史不会被搜索命中。
- SQLite 每事务新建连接（已设 WAL + `synchronous=NORMAL`）；出站请求暂未做长连接池，但 LLM 可重试错误已支持 `Retry-After` 与指数退避。
- 常规验收不包含浏览器端到端测试、桌面安装包运行测试或需要真实模型密钥的厂商测试。
- [历史截图](./docs/screenshots/) 展示的是旧版界面。当前界面以运行结果为准，设计更新见 [#21](https://github.com/Janlhin/OpenPrism/issues/21)。

## 致谢

微信机器人通道、记忆管理和会话命名等设计参考了 [WeKnora](https://github.com/Tencent/WeKnora)。对话引擎的循环、日志投影和工具管线参考了 dsh（DeepSeek Harness）。
