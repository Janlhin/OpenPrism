# OpenPrism ↔ RTC 融合契约（2026-12-31 定案）

> 对应提案：[Rules_Todo_Cron#206](https://github.com/Janlhin/Rules_Todo_Cron/issues/206)、总账 [Rules_Todo_Cron#184](https://github.com/Janlhin/Rules_Todo_Cron/issues/184)、排程员愿景 [OpenPrism#26](https://github.com/Janlhin/OpenPrism/issues/26)。
> 本期范围：OP + RTC 融合。NextTodo 已不再作为独立层，其 todo 界面与任务图职责由 OP 宿主壳界面替代；网关不预留 NextTodo 适配器，只做 OP ↔ RTC 桥接。

## 1. 三层结构

```
Web / 桌面 / IM 渠道
        │
OpenPrism 宿主壳（已有，保留全部 todo / 账号 / 记忆 / IM / 对话 / UI）
        │  网关内部调用（stdio JSON-RPC）
┌───────▼──────────────────────────────────────────────┐
│ 网关（本期新建，Node/TS）                              │
│  身份映射 · 命令翻译 · 事件回流 · 文案渲染(i18n) · 回执幂等 │
│  ┌────────────────────────────────────────────────┐  │
│  │ RtcBridge：每 workspace 一个长驻 Python worker    │  │
│  └────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────┘
        │ 两库 · 写权不重叠（跨界经 RtcBridge）
RTC 提醒核（Python，唯一权威）：<workspace>/state/rtc.db
  events/tasks/alarm_slots/delivery_receipts/audit_events/history_*
```

| 层 | 归属 | 职责 | 不做 |
|---|---|---|---|
| RTC 提醒核 | Python，现成 | 唯一提醒判定、到期、ack、漏响、停摆恢复、审计、JSCalendar/ICS；`rtc.db` 为提醒/事件真相 | 不渲染用户文案、不做 OP 账号/记忆/IM |
| 网关 | **本期新建** | OP uid ↔ RTC workspace 映射、命令翻译、事件回流、按 `code+params` 渲染 i18n 文案、投递三态与幂等、模型受控工具面 | 不存任务/提醒业务状态、不做时间判定、不共享 DB 写权 |
| OP 宿主壳 | 本仓，已有 | 账号会话、记忆、对话引擎、IM 五通道、技能、定时任务、小组件、清单分组、任务图与依赖（前置/解锁/排序/项目/甘特图/日历）、Web/桌面 UI 与全部 todo 展示/编辑 | 不再有自研提醒定时器与提醒判定 |

### 1.1 核心裁决：Python 核（#18 选 B），TS 移植核退役

[OpenPrism#18](https://github.com/Janlhin/OpenPrism/issues/18) 正式裁决为 **B：提醒核心保留在 Python，OpenPrism 做宿主壳 + 网关调用**。OP 中的 TS 移植核 `src/app/rtc/*`（`jscalendar-core.ts`、`engine.ts`、`tz.ts`、`rules.ts` 等）**整体退役**，不作为运行时提醒引擎；此前对其提出的 13 条 RTC 域缺陷随退役关闭，不再修复。Python RTC 凭借 920 个测试、线上规则包与 `rtc.db` 成为唯一时间/提醒权威；TS 移植的黄金样本与契约层仅作为历史参照或 conformance 比对材料，不参与运行时。

### 1.2 实施形态：新网关独立实现 + OP 渐进改道

本期不推倒重写 OP，也不一次性并库，而是：

1. **网关按契约从零写成全新独立模块/进程**：身份映射、RtcBridge、事件码渲染、受控 `rtc_*` 工具、投递回执完全不继承 OP 的历史耦合（无 `rtcTimer`、`JobTrigger`、`openDb WAL` 等包袱）。
2. **OP 宿主壳保留并渐进改道**：账号、会话、记忆、对话引擎、IM 五通道、技能、定时任务、小组件、todo/项目/甘特图/日历界面原样继续跑；按模块逐块把提醒判定、读口与写入切到网关，退役 TS 移植核 `src/app/rtc/*`。
3. **存储采用薄壳接法（两库、写权不重叠）**：OP 45 张表留 `openprism.db` 只由 OP 写；RTC `rtc.db` 只由 RTC 写；跨界写经 RtcBridge，页面读 RTC 走结构化视图或只读连接，不直写。§3 的单库统一降级为**可选后续**，待 RTC 锁协议（#366/#368/#367、PR #19）收敛且壳跑稳后再评估，不作为本期前置。
4. **明确不做**：重写 OP 前端/记忆/技能/IM；一次性迁移 45 张表；为并库阻塞网关上线。

## 2. 边界契约（修订 #206 四条）

1. **只有一个提醒引擎**。退役 OP 中 TS 移植核 `src/app/rtc/*`（含 `jscalendar-core.ts`、`engine.ts`），停用 `main.ts` 的 `rtcTimer`；Python RTC 是唯一判定源。
2. **任务图与依赖归 OP 宿主壳**（替代原 #206「任务图只在 NextTodo」）。OP 的清单/项目/前置依赖/解锁/排序由 OP 界面与账本负责，是事项结构真相；RTC 只管提醒窗口、到期与确认状态，不承载依赖策略。跨界仅同步「提醒相关字段」（时钟、起止、重复、提醒策略、ack/漏响），通过 `plan_id` ↔ RTC JSCalendar `uid` 映射；若需把依赖带到 RTC 侧展示，走 `relatedTo` 扩展（`depends-on` 键型待决），不把依赖语义复制成第二真相。
3. **文案只在网关渲染**。RTC 与桥只返回结构化事件 `code + params`，任何一层不得返回成品句子。
4. **不共享数据库文件，跨边界走结构化协议**（恢复 #206 第 4 条）：OP 45 表留 `openprism.db`，RTC 独占 `rtc.db`；跨界写经 RtcBridge（stdio JSON-RPC），页面读 RTC 走结构化视图或只读连接，不直写。§3 单库统一为可选后续。
5. **一用户一 RTC workspace**：OP uid ↔ workspace 一一映射，与 RTC 的锁/CAS 域对齐，禁止多用户共库。

## 3. 单库规范（可选后续，非本期路径）

> 本期按 §1.1 采用两库、写权不重叠的薄壳接法；本节作为未来并库时的既定规范保留，不作为 F2/F3/F4/F5 的前置条件。

| 项 | 现状冲突 | 定案 |
|---|---|---|
| journal | OP `openDb` 强制 WAL + `synchronous=FULL`；RTC `rtc_db.py` 用默认 DELETE、明确不留 `-wal/-shm` | **统一 DELETE journal**；OP 新增 `openRtcDb()`，关闭 WAL 强推、不跑 DDL、不碰镜像指纹 |
| DDL | OP 每次打开跑 45 张表 DDL + `ensureColumn`（`SCHEMA_VERSION=2`）；RTC 自有 `SCHEMA_VERSION=1` + `legacy_mirrors` | **单一 DDL 所有权、单一版本迁移**：OP 45 张表并入 `rtc_db.py` 的 DDL 与版本链，禁止各跑各的迁移 |
| 并发写 | OP `busy_timeout=5000` + WAL；RTC `msvcrt`/`fcntl` 锁 + `rev` CAS + 原子写 | **唯一写者**：网关进程持有写连接，RTC worker 的写经同一把锁与 `rev` CAS；所有跨界写用 `BEGIN IMMEDIATE` + `busy_timeout`，禁止跨库事务 |
| 审计 | OP `ledger_entries` 与 RTC `audit_events` 各为只追加流 | 提醒/事件变更以 `audit_events` 为准，宿主壳变更以 `ledger_entries` 为准，网关命令带关联 id 便于对账 |
| 兼容镜像 | RTC 保留 alarms.json / history.db / tasks.db / audit.jsonl 等旧文件为镜像 | 保留 `legacy_mirrors` 指纹与收编机制，不改 RTC 兼容契约 |

**前置修复（并库前必须完成）**：RTC #366（兼容镜像全量重建无跨连接锁）、#368（冷备失败静默裸复制）、#367（审计轮转分片不入账与备份）、PR #19（OS 持久锁）。

## 4. 三入口集成面

```
RTC Python 核
  ├─ 页面（Web/桌面 React） → 网关结构化读（直查 rtc.db 只读视图 / RtcBridge）→ 高频低延迟
  ├─ 模型（OP harness/tools）→ 受控 rtc_* 工具（内部走 RtcBridge）→ schema / 预算 / 日志 / 审计
  └─ 宿主 / cron（Hermes 等）→ 原生 rtc.py CLI（现状不动）
```

**模型不得直接跑裸 CLI，不得直接写 SQLite。** 受控工具面读/写分离，落实 #26「先预览、确认后才写入」与「日期算术归代码」：

| 类别 | 工具 | 对应 RTC 命令 | 约束 |
|---|---|---|---|
| 只读 | `rtc_status` / `rtc_schedule` / `rtc_history` | `status --json` / `schedule` / `history` | 无副作用 |
| 预览 | `rtc_preview` | `due --dry-run` / `plan` 预演 | 只返回候选窗口 `code+params`，不写账本 |
| 写入 | `rtc_ack` / `rtc_postpone` / `rtc_cancel` / `rtc_create` | `ack` / `postpone` / `cancel` / `add-window` / `create --when` | 幂等键 + `rev` CAS；一次一动作；失败归一 `isError`；禁止 `--now` 写 |

### 4.1 IM 开 todo 端到端流程与创建入口收口规则

用户在微信 / Telegram / Discord / WhatsApp 说「明天下午三点提醒我交报表」时，完整链路如下（IM 入口与说话方式不变，变的是写入与判定归属）：

```
IM 入站
  → OP 宿主壳：IM 绑定解析出 uid → 网关映射到 RTC workspace
  → 模型（harness）：识别意图，选 rtc_create 工具（不自己算日期、不拼 CLI）
  → RtcBridge → RTC `create --when "明天下午三点..."`（rtc_nlu 确定性解析）
  → 写 rtc.db 的 events / tasks + audit_events，回 {code, params, rev}
  → 网关按 code+params 渲染 i18n 回执 → IM 投递 → delivery_receipts（sent/delivered/undelivered）

到点：
RTC due → 事件 {code, params} → 网关渲染 → 同一 IM 渠道投递
用户回「做完了 / 推迟半小时」→ IM 入站 → rtc_ack / rtc_postpone → 写回 rtc.db → audit_events
```

**创建入口收口规则（F4 硬约束，防止双真相）**：

1. **凡带时间或提醒的 todo，一律走 `rtc_*` 工具写入 RTC**。OP 现有的 `create_plan` / `update_plan` 写 `ledger_entries` + `plans` 投影，若不收口会出现「OP 页面有 todo、RTC 不响」或「RTC 响、OP 页面看不到」。二者须二选一：退役，或仅作为宿主壳展示域并同步 RTC，禁止成为独立写入真相。
2. **模型只传意图，不传裸 ISO、不拼 CLI、不直写 `rtc.db`**。自然语言时间由 RTC `rtc_nlu` / `add-window --when` 确定性解析；写命令禁带 `--now`（RTC 退出码 3 拒绝伪造时刻）；解析歧义按 RTC 拒绝码由网关渲染为澄清提问。
3. **「先预览、确认后才写入」只作用于排程建议与冲突协商**（超载、撞车、改期、主动规划），由 `rtc_preview` 返回候选窗口；用户明确说「开个 todo / 提醒我…」属于直接指令，走 `rtc_create` 直接执行并回执，避免 IM 每句话都追问确认。
4. **文案只在网关渲染**：RTC 返回 `code + params`，IM 回执、到点提醒、错误澄清文案均由网关按渠道 i18n 生成；三态回执落 `delivery_receipts`，是否补发按 #251 决策执行（当前契约 §8 为如实记账不补发）。

**IM 入口可靠性前置债（改道前必须修，否则「IM 开 todo」会丢消息或身份错乱）**：#140 六位绑定码可从任意文本数字子串提取且无频控（绑定劫持）、#121/#145 先推进游标再处理消息（异常丢同批消息）、#127 微信重绑未清 `last_context_token`（换号沿用旧上下文）。

## 5. RtcBridge 协议（网关 ↔ RTC worker）

- 每 workspace 一个长驻 Python worker（`rtc_bridge.py`），惰性启动、空闲回收；启动参数通过 `RTC_WORKSPACE` 一次性给定（适配 `rtc_core.py:63` 模块级全局）。
- stdin/stdout 逐行 JSON 分帧；**诊断信息全部走 stderr**，与 RTC「stdout 为空即静默」契约隔离。
- 请求：`{id, uid, command, params, idempotencyKey}`；响应：`{id, code, params, rev, seq}` 或 `{id, isError, code, message}`。
- 事件回流：`{code, params, seq, workspace}`；投递三态沿用 RTC 口径 `sent / delivered / undelivered`。
- 监管：worker 崩溃重启、超时与背压、锁释放、退出码 `0/2/3/4` 与 `3` 的两种语义映射。

## 6. 迁移与下线顺序

1. 新网关与 RtcBridge 独立实现并跑通最小闭环（身份映射 + 一条投递渠道 + 受控工具面）；并行修影响提醒可靠性的 RTC #366/#368。
2. OP 宿主壳渐进改道：退役 TS 移植核 `src/app/rtc/*` 并停 `rtcTimer`；**解耦 `main.ts` `onTickEnd` 上的 `JobTrigger`**（否则 job 执行器停摆）；`/api/rtc/*`、`/api/today`、甘特图、日历、项目进度、IM 入口按模块逐块切网关。
3. 存量计划/打卡导入 RTC `events`/`tasks`，建立 OP `plan_id` ↔ RTC JSCalendar `uid` 映射；收口创建入口（§4.1）。
4. 全渠道切换、下线自研提醒判定与冗余投影，24h 联调验收。
5. **可选后续**：RTC 锁协议（#366/#368/#367、PR #19）收敛且壳跑稳后，再按 §3 评估单库并库。

## 7. 验收标准

- 同一提醒在微信、Web、桌面三端文案与时区一致（文案仅由网关渲染）。
- 关闭 OP 自带调度后，端到端 24 小时无静默漏响、无重复提醒。
- 单库并发：多用户一用户一 workspace，无锁冲突与静默回退；冷备/审计轮转不丢历史。
- 网关不落任务/提醒业务状态；页面、模型工具、原生 CLI 三入口独立可停，停一条不产生错误提醒。
- 黄金样本 23 组全过；#184 S4–S15 收口；`pnpm run verify` 退出码 0。

## 8. 待决项与关联

- **已裁决**：[OpenPrism#18](https://github.com/Janlhin/OpenPrism/issues/18) 选 B（Python 核，OP 做宿主壳 + 网关），TS 移植核退役；NextTodo 退出架构，任务图归 OP 宿主壳。
- #206 待决：`relatedTo.depends-on` 键型（仅当依赖需同步到 RTC 展示时）、adoc 单/多文件、网关身份归属；原「NextTodo 同步协议兼容期」因 NextTodo 不再作为独立层而作废。
- RTC 侧：#251（投递失败补发）、#297（一次性提醒准点方案 A）、#212（剩余 3 项口径）、#184（S4–S15）。
- OP 侧：#33/#27 的处理随改道一并收口；190 条审查缺陷中 RTC 域 13 条转 RTC 侧，plan 域投影分叉类随代理化关闭，其余继续在宿主壳修。
