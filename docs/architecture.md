# OpenPrism 架构图

> 2027-01-02 按 Node→Python 迁移后的现行代码更新（D-22/D-23）。仓库已无 `src/`；运行时由 React 前端 `web/`、Python 网关 `gateway/`、可选 Tauri 桌面壳 `src-tauri/` 与外部 RTC 核（缝 B）组成。

## 总体架构

```mermaid
flowchart TB
    subgraph WEB["web/ 前端（React 18 + Vite + Tailwind CSS）"]
        SHELL["App.tsx 应用壳<br/>登录门 + 视图切换 + 未读徽标轮询"]
        PAGES["Chat · Today · Panels · Progress · Agents<br/>Tasks · Skills · Memory · Settings · SyncPanel<br/>NotifyChannels · Profile · Login"]
        APIC["api.ts API 客户端<br/>fetch（cookie 同源鉴权）+ EventSource SSE"]
        SHELL --> PAGES --> APIC
    end

    subgraph DESKTOP["src-tauri/ 桌面壳（Tauri 3 / Rust）"]
        SH["lib.rs：prepare() → 启动本地 Python 网关<br/>等待端口就绪 → Webview 加载本地地址<br/>ServerGuard 在 RunEvent::Exit 时 stop()"]
    end

    subgraph GW["gateway/ 网关（Python 3.11+ 标准库）"]
        APP["app.py：ThreadingHTTPServer 每请求一线程<br/>登录门 + 路由分发 + 静态托管 + SSE"]
        SCHED["scheduler.py：守护线程 tick 30s<br/>tasks 离线回合 + jobs 简报（24h 补跑窗口）"]
        HANDLERS["routes/：handlers.py · growth.py · sync.py<br/>skills.py · mcps.py · store.py · crypto.py"]
        ENGINE["conversation/：engine.py · llm.py · log.py · memory.py<br/>JSONL 会话日志 + BYOK OpenAI 兼容流式客户端"]
        IM["im/：五通道适配器 + 绑定码 + 频控<br/>registry.py · base.py · channels.py · persist.py"]
        DB["db.py：GatewayDB（SQLite WAL，synchronous=NORMAL）<br/>users · sessions · ledger · plans · containers<br/>tasks · gw_job_runs · gw_notifications<br/>memory_items · conversations · gw_sync_*"]
    end

    RTC["RTC 核（缝 B，默认 http://127.0.0.1:8788）<br/>日期/提醒窗口权威 · rtc_* 受控工具面"]
    LLM["外部 LLM 供应商（BYOK：用户自己的 baseURL + Key）"]
    IMEXT["微信 / QQ / Telegram / Discord / WhatsApp"]

    APIC -- "HTTP + SSE（同源 cookie）" --> APP
    SH -- "python -m gateway" --> APP
    APP --> HANDLERS & ENGINE & IM & SCHED & DB
    HANDLERS --> DB
    ENGINE --> LLM
    ENGINE -- "rtc_* 工具" --> RTC
    IM <--> IMEXT
    SCHED --> DB
```

## 线程与进程模型

- **桌面壳进程**：`prepare()` 先启动单个 `python -m gateway` 子进程并轮询端口，最长 `STARTUP_TIMEOUT = 60s`；就绪后创建 Webview。`ServerGuard` 在 `RunEvent::Exit` 时 `kill()` + `wait()`。配置 `OPENPRISM_REMOTE_URL` 时不启动本地网关。
- **网关进程**：`GatewayApp.make_server()` 创建 `ThreadingHTTPServer`（`daemon_threads = True`），每个 HTTP 请求独占一个线程；`Scheduler` 是独立守护线程，30 秒 tick，支持 `OP_SCHEDULER_DISABLED=1` 关闭后台线程（测试确定性用）。
- **写并发**：`GatewayDB.write_transaction` 用 `BEGIN IMMEDIATE` 抢写锁并对 transient 锁错误做有界退避；`gateway/im` 的 poll 按通道单飞；技能安装队列独立于请求线程。
- **端口与地址复用**：默认 `127.0.0.1:8787`；Windows 上关闭 `SO_REUSEADDR` 防止双实例绑定同一端口。

## 数据与日志目录

| 路径 | 内容 |
| --- | --- |
| `OP_DATA`（默认 `./data`） | `gateway.db`、`secret.key`、`conversations/*.jsonl`、`sync/ledger/<uid>/*.jsonl`、`jobs/` |
| 桌面数据目录 | Windows `%LOCALAPPDATA%\com.janlhin.openprism.desktop\`；macOS `~/Library/Application Support/com.janlhin.openprism.desktop/`；Linux `~/.local/share/com.janlhin.openprism.desktop/`，由 `OPENPRISM_DATA_DIR` 覆盖 |
| `desktop-server.log` | 桌面壳日志，记录网关 stdout/stderr 与 `[shell]` 启动事件 |
| `web/dist` | 前端生产构建产物，由网关静态托管（`OP_STATIC_DIR` 可覆盖） |

## 环境变量

| 变量 | 位置 | 作用 |
| --- | --- | --- |
| `OP_HOST` / `OP_PORT` | `gateway/config.py` | 监听地址与端口（默认 `127.0.0.1:8787`） |
| `OP_DATA` | `gateway/config.py` | 网关数据目录 |
| `OP_STATIC_DIR` | `gateway/config.py` | 静态资源目录（默认 `web/dist`） |
| `OP_SESSION_TTL` | `gateway/config.py` | 会话 cookie 有效秒数 |
| `OP_RTC_TIMEOUT` | `gateway/config.py` | 缝 B 请求超时秒数 |
| `OP_CONTRACT_VERSION` | `gateway/config.py` | 缝 B 契约版本 |
| `RTC_HTTP_URL` | `gateway/config.py` / `src-tauri/src/lib.rs` | RTC 核地址（默认 `http://127.0.0.1:8788`） |
| `OP_SECRET_KEY` | `gateway/routes/crypto.py` | 覆盖 `secret.key` 的主密钥来源 |
| `OP_SCHEDULER_DISABLED` | `gateway/app.py` | 关闭后台调度线程 |
| `OP_IM_CHANNELS` | `gateway/app.py` | 启动时登记的 IM 通道逗号列表 |
| `OPENPRISM_DIR` | `src-tauri/src/lib.rs` | 桌面壳指定仓库根目录 |
| `OPENPRISM_PYTHON` | `src-tauri/src/lib.rs` | 桌面壳指定 Python 解释器 |
| `OPENPRISM_DATA_DIR` | `src-tauri/src/lib.rs` | 覆盖桌面数据目录 |
| `OPENPRISM_PORT` | `src-tauri/src/lib.rs` | 固定桌面壳本地端口 |
| `OPENPRISM_REMOTE_URL` | `src-tauri/src/lib.rs` | 直接打开已有服务，不启本地网关 |

## 一条对话消息的运行时链路

1. 前端 POST `/api/chat/turn`（已登录，cookie 同源）→ `GatewayHandler._route` 取 uid 并调 `app._build_engine(uid)` 装配 BYOK `LLMClient` 与 `MemoryStore`。
2. `ConversationEngine.run_turn` 构造 system prompt（含记忆块），读写 `conversations/<cid>.jsonl` 的 `EventLog`（`message.add` / `tool.call` / `tool.result` / `turn.end`）。
3. 每步把投影后的消息发给外部 LLM；可重试错误按 `Retry-After` 或指数退避重试，失败归一为稳定 code。
4. 工具调用经 `ToolRegistry` 调受控 `rtc_*` 工具写缝 B；结果先落日志，再由模型继续生成。
5. 前端通过 GET `/api/conversations/:cid/stream`（SSE）接收增量与 `status` 事件；断线按指数退避重连。

## 性能观测与已知限制

- 唯一验收入口 `pnpm run verify`（转发 `scripts/verify.ps1`）：前端格式/lint/stylelint/单测/类型/构建 + 网关编译与全量单测。
- 启动与请求日志在 `desktop-server.log`；诊断时配合 `OPENPRISM_DATA_DIR` 与 `OP_PORT` 定位本次实例。
- 已知限制：全局搜索使用 `MAX_SEARCH_SCAN` 扫描预算而非 FTS5；SQLite 每事务新建连接（#331 已降 `synchronous=NORMAL`）；出站请求暂未做长连接池（#343 已补退避）。
