# OpenPrism

**OpenPrism 是 [RTC（Rules_Todo_Cron）](https://github.com/Janlhin/Rules_Todo_Cron) 的软件版。** 你可以在浏览器或 Windows 桌面上安排计划、整理清单、查看项目进度。想先试用，可以直接[启动 Web 版](#快速开始)，新建一个项目，无需模型 API Key。

RTC 仓库提供规则包和行为规格。OpenPrism 在本仓库用 TypeScript 实现提醒内核，配有 Node 服务、SQLite 数据库和 React 界面。两边的功能进度见 [RTC 软件版跟踪单](https://github.com/Janlhin/Rules_Todo_Cron/issues/184)。OpenPrism 使用 [MIT](./LICENSE) 许可证，RTC 使用 [AGPL-3.0](https://github.com/Janlhin/Rules_Todo_Cron/blob/main/LICENSE) 许可证。

## 现在能做什么

| 功能       | 使用方式与范围                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 计划和项目 | 在「项目」页新建清单，把计划归入清单。项目卡片会根据计划计算进度、档期和状态。                                                                    |
| 周期提醒   | 提醒内核按日期类型和时区生成当天的提醒窗口，判断何时响铃，记录确认、漏响和跨日处理结果。可通过只读接口查看总览和预演。                            |
| 时间与时区 | [时间核](./src/app/rtc/jscalendar-core.ts) 以 JSCalendar 对象保存本地时间和 IANA 时区名，单向生成 RFC 9557 字符串。带方括号的时区注解只用于输出。 |
| 设备同步   | 每台设备用独立的追加式日志记录计划变更。合并日志后重建计划视图。提醒确认状态只保存在本机。                                                        |
| 对话与消息 | 配置模型后可通过对话记录事项。「IM 通道」页提供微信扫码绑定和 Telegram、Discord、WhatsApp 的配置入口。                                            |
| 桌面版     | Tauri 3 外壳可以启动本地 Node 服务，也可以连接已有的 OpenPrism 部署。                                                                             |

**提醒默认关闭。** 这里指 [RTC 内核](./src/app/rtc/engine.ts) 的调度开关。未配置 `rtc_mode` 时按 `off` 处理。`shadow` 模式生成计划并处理跨日，但不投递提醒。只有 `on` 模式进入投递流程。服务启动时检查一次，此后每分钟检查一次。登录后可访问 `GET /api/rtc/overview` 查看总览，或用 `GET /api/rtc/simulate?date=2027-01-15` 预演指定日期。

## 快速开始

### 1. 安装依赖并构建界面

准备 Git、[Node.js 22](./.nvmrc)（Windows 实测 22.24.0）和 [pnpm 12.26.0](./package.json)。Web 和桌面版共用同一套前端。`web/` 有独立的依赖和锁文件，两处都要安装。

```powershell
git clone https://github.com/Janlhin/OpenPrism.git
cd OpenPrism
pnpm install --frozen-lockfile
pnpm --dir web install --frozen-lockfile
pnpm build:web
```

以下两种启动方式任选一种。默认情况下，Node 服务监听 `0.0.0.0`，局域网内的其他设备也可能访问该端口。请在可信网络中试用，部署前阅读[部署指南](./docs/deployment.md)。

### 2A. Web

在仓库根目录启动服务。

```powershell
pnpm start
```

打开 <http://127.0.0.1:8787>，注册并登录。进入「项目」页，输入清单名称并按回车。刷新后仍能看到项目卡片，说明界面、服务和本地存储已连通。

默认数据库是 `./data/openprism.db`。可用 `OP_PORT` 指定端口、`OP_DATA` 指定数据目录、`OP_DB` 覆盖数据库路径。`OP_MAX_USERS` 默认允许注册 50 个账号，设为 0 表示不设上限。

### 2B. Windows 桌面

另需 Rust 1.95+（MSVC）、Visual Studio 的「使用 C++ 的桌面开发」工作负载和 WebView2 运行时。外壳会启动自己的 Node 服务，无需先运行 `pnpm start`。

```powershell
cargo install tauri-cli --version "=3.0.0-alpha.6" --locked  # 首次安装
pnpm desktop:check
pnpm desktop:dev
```

窗口打开后，可用同样的方法创建清单并重新打开应用检查。桌面版默认使用独立的数据目录。运行 `pnpm desktop:build` 可生成安装包。安装包不含 Node、项目依赖和 `web/dist`。安装后的运行条件、日志位置、退出检查及 `OPENPRISM_REMOTE_URL` 用法见[桌面指南](./docs/tauri-desktop.md)。

## 代码结构

Web 浏览器和桌面窗口都加载 React 界面，通过 HTTP 和 SSE 与 Node 服务通信。服务负责读写 SQLite，按需调用提醒内核和对话引擎。

| 位置                                       | 职责                                                                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| [web/](./web/)                             | React 18、Vite 6。页面入口见 [App.tsx](./web/src/App.tsx)，项目总览见 [Projects.tsx](./web/src/pages/Projects.tsx)。 |
| [src-tauri/](./src-tauri/)                 | Rust、Tauri 3 alpha。准备服务地址、启动窗口、管理本地子进程。                                                        |
| [src/app/](./src/app/)                     | Node.js 应用层。服务入口、HTTP 路由、用户、计划、设备日志和 SQLite 存储。                                            |
| [src/app/rtc/](./src/app/rtc/)             | 周期规则、窗口判定、跨日处理、预演、时区和只追加的审计事件。                                                         |
| [src/harness/](./src/harness/)             | 纯 TypeScript 对话引擎。负责模型调用、工具执行、上下文压缩和会话日志。                                               |
| [test/](./test/) 和 [scripts/](./scripts/) | Vitest 测试、工程检查与验收脚本。                                                                                    |

## 开发与验证

在两个终端分别运行 `pnpm dev:server` 和 `pnpm dev:web`，即可调试后端与前端。提交前请阅读[工程约定](./AGENTS.md)和[术语表](./CONTEXT.md)。

验收使用 PowerShell 7.4+。要运行与 CI 相同的时间核黄金样本测试，请将 Rules_Todo_Cron 克隆到 OpenPrism 的同级目录，或将 `RTC_GOLDEN_FIXTURES` 指向该仓库的 `contract/golden/fixtures.jsonl`。安装两处依赖后，在 OpenPrism 根目录运行验收脚本。

```powershell
pnpm run verify
```

[验收脚本](./scripts/verify.ps1) 依次执行十项检查，覆盖脚本基线、根目录布局、工程约定、格式、代码和样式检查、前后端类型检查、测试及前端构建。退出码 0 表示通过。

## 已知限制

- 常规测试通过模拟 Docker 客户端检查技能安装与执行。真实容器链路的验证进度见 [#14](https://github.com/Janlhin/OpenPrism/issues/14)。
- 常规验收不包含浏览器端到端测试、桌面安装包运行测试或需要真实模型密钥的厂商测试。
- [界面截图](./docs/screenshots/)：`today` / `panels` / `progress` / `chat` / `tasks` 为 2027-01 设计系统改版后的 1440px 截图，`*-mobile.png` 为对应的 390px 视图（今天 / 盘面 / 成长 / 对话）；`wechat-bind.png` 仍是旧版 IM 页，当前网关尚未提供 IM 绑定状态接口，待补齐后重拍。设计规范见 [UI 设计系统](./docs/design/2027-01-ui-design-system.md)。

## 致谢

微信机器人通道、记忆管理和会话命名等设计参考了 [WeKnora](https://github.com/Tencent/WeKnora)。对话引擎的循环、日志投影和工具管线参考了 dsh（DeepSeek Harness）。
