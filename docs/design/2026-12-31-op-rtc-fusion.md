# OpenPrism ↔ RTC 融合契约（最终版，2026-12-31）

> 对应提案：[Rules_Todo_Cron#206](https://github.com/Janlhin/Rules_Todo_Cron/issues/206)、总账 [Rules_Todo_Cron#184](https://github.com/Janlhin/Rules_Todo_Cron/issues/184)、排程员愿景 [OpenPrism#26](https://github.com/Janlhin/OpenPrism/issues/26)、核心裁决 [OpenPrism#18](https://github.com/Janlhin/OpenPrism/issues/18)。
> 最终定型：**后端 = Python 网关 + Python RTC 核；OpenPrism 退为前端壳；不依赖 Node 后端**。NextTodo 退出架构。

## 1. 最终架构

```
前端壳（OP 现有 web/ React + Tauri 桌面，保留）
        │  缝 A：HTTP/JSON（版本化，鉴权）
后端 ────┼── 网关（新写，Python 3.11+ 标准库，独立进程）
        │      身份 · 会话 · 路由 · 记忆 · IM 五通道 · 对话与受控工具
        │      任务图/清单/项目/依赖 · 文案渲染(i18n) · 投递三态与幂等
        │  缝 B：HTTP/JSON（带版本号，与语言无关）
        └── RTC 提醒核（Python 3.11+ 标准库，独立进程，唯一提醒权威）
               <workspace>/state/rtc.db
               events/tasks/alarm_slots/delivery_receipts/audit_events/history_*
```

| 层 | 形态 | 职责 | 不做 |
|---|---|---|---|
| OP 前端壳 | 现有 `web/` + `src-tauri/`，保留 | 渲染界面、发起请求、桌面向导与窗口管理 | 不做任何时间换算（#184 S4/S5）、不直连 RTC |
| 网关 | **新写，Python 标准库，独立进程** | 账号与鉴权、会话、记忆、IM 五通道、对话引擎与受控 `rtc_*` 工具、任务图/清单/项目/依赖、按 `code+params` 渲染 i18n 文案、投递三态与幂等、存量数据迁移；自管任务/简报的固定偏移 cron 调度数学与按用户 tz 折算的业务日期（见 D-25，非权威调度域） | 不做**提醒时间判定权威**、不存提醒/事件业务状态、不共享 RTC 的 DB 文件；「今天」锚点与 ICS 对账仍以 RTC 为准 |
| RTC 提醒核 | 现成 Python 核 + 薄 HTTP 适配层 | 唯一提醒判定、到期、ack、漏响、停摆恢复、审计、JSCalendar/ICS；`rtc.db` 为提醒/事件真相 | 不渲染用户文案、不做账号/记忆/IM/任务图 |

### 1.1 已锁定的五项裁决

1. **Python 核为唯一提醒权威**（#18 选 B，已关闭）。OP 中的 TS 移植核 `src/app/rtc/*` 退役；其 13 条 RTC 域缺陷随退役关闭，不再修复。
2. **网关独立进程，用 Python 3.11+ 标准库重写，不依赖 Node**。OP 的 Node 服务端整体退役（见 §6）。
3. **两条缝均为版本化 HTTP/JSON**：缝 A（前端壳 ↔ 网关）、缝 B（网关 ↔ RTC）。缝 B 与语言无关，未来 RTC 核若用其他语言重写，只需重新实现缝 B，网关与前端不动。
4. **任务图与依赖归网关**：清单/项目/前置依赖/解锁/排序/甘特图/日历的数据与业务从 OP Node 后端迁到网关自有库；前端壳只渲染与编辑。RTC 只管提醒窗口、到期与确认，不承载依赖策略。
5. **NextTodo 退出架构**：todo 界面与任务图由 OP 前端壳 + 网关承担，无第三个外部任务系统。

## 2. 边界契约

1. **只有一个提醒引擎**。Python RTC 是唯一提醒判定源；OP 的 TS 核与 Node 调度器全部退役。网关自管任务/简报的固定偏移 cron 调度数学与按用户 tz 折算的 `run_date` 属非权威调度域（D-25），只决定本进程何时执行与留痕，不判定提醒到期、不产生提醒/事件业务状态。
2. **任务图与依赖不复制成第二真相**。网关存事项结构与依赖，RTC 存提醒窗口与确认状态；跨界仅同步提醒相关字段（时钟、起止、重复、提醒策略、ack/漏响），通过 `plan_id` ↔ RTC JSCalendar `uid` 映射。若需把依赖带到 RTC 展示，走 `relatedTo` 扩展（`depends-on` 键型待决），不把依赖语义搬进 RTC。
3. **文案只在网关渲染**。RTC 与缝 B 只返回结构化事件 `code + params`，任何一层不得返回成品句子。
4. **不共享数据库文件**。网关自有库（任务图/账号/记忆/IM/会话）只由网关写；RTC `rtc.db` 只由 RTC 写；跨界写经缝 B，网关读 RTC 走结构化视图或只读连接，不直写。
5. **一用户一 RTC workspace**。网关 uid ↔ RTC workspace 一一映射，与 RTC 锁/CAS 域对齐，禁止多用户共库。

## 3. 缝 B：网关 ↔ RTC（可替换的核心缝）

- RTC 侧补一层薄 HTTP 适配（`http.server`，仅标准库），把 `plan` / `due` / `ack` / `status` / `create` / `edit` / `postpone` / `cancel` / `history` 等暴露为版本化 JSON 接口；复用现有 `rev` CAS、`msvcrt`/`fcntl` 锁与原子写，不改判定逻辑。
- 响应统一 `{contractVersion, tzdbVersion, code, params, rev, seq}` 或 `{isError, code, message}`；不返回成品句子。
- **调用者身份（#283）**：请求体顶层增加 `client`（`gui` / `model` / `host` / `cron` / `system`）与可选 `actorId`（uid / agentId / cid），RTC 侧据此把「谁改的」写入 `audit_events`。网关按来源自动填：缝 A 已鉴权用户请求（含 `/api/tools/*`）→ `gui` + uid；对话引擎的受控 `rtc_*` 工具 → `model` + 会话 cid；网关定时器 → `cron`（当前网关自管调度域尚无经缝 B 的写路径，枚举先保留）；Hermes 等宿主 CLI → `host`（RTC 原生 CLI 侧等价参数）；健康检查/存量迁移/验收 → `system`（迁移带 uid）。网关只按契约发送身份字段，不落审计副本；RTC 侧落库、审计查询与 overview 的「最后修改者」字段由 Rules_Todo_Cron#418 跟进，GUI 只在 RTC 暴露后渲染。
- 保留原生 `rtc.py` CLI 给 Hermes 等外部宿主/cron；缝 B 与 CLI 共用同一套 Python 核函数。
- 契约版本与 tzdb 版本随响应返回（#18 acceptance、#184 S7）。
- **可替换性验收**：缝 B 的消费者（网关）只依赖 HTTP/JSON 契约与事件码表，不 import RTC 任何 Python 模块；未来换语言重写核时只替换缝 B 服务端。

## 4. 缝 A：前端壳 ↔ 网关 + 三入口集成面

- 缝 A 为版本化 HTTP/JSON，网关提供与现有 OP 前端兼容的 API 面（尽量保持 URL/字段不变，减少前端改动），并承担鉴权与会话。前端零时间换算，只渲染后端返回。
- **三入口共用 RTC 核**：
  ```
  OP 前端壳（Web/桌面）→ 缝 A → 网关结构化读 → 缝 B → RTC
  模型（网关对话引擎）→ 受控 rtc_* 工具 → 缝 B → RTC（schema / 预算 / 日志 / 审计）
  Hermes 等宿主 / cron → 原生 rtc.py CLI（现状不动）
  ```
- **模型不得直接跑裸 CLI，不得直写 `rtc.db`**。受控工具面读/写分离：

| 类别 | 工具 | 对应 RTC 命令 | 约束 |
|---|---|---|---|
| 只读 | `rtc_status` / `rtc_schedule` / `rtc_history` | `status --json` / `schedule` / `history` | 无副作用 |
| 预览 | `rtc_preview` | `due --dry-run` / `plan` 预演 | 只返回候选窗口 `code+params`，不写账本 |
| 写入 | `rtc_ack` / `rtc_postpone` / `rtc_cancel` / `rtc_create` | `ack` / `postpone` / `cancel` / `add-window` / `create --when` | 幂等键 + `rev` CAS；一次一动作；失败归一；禁止 `--now` 写 |

### 4.1 IM 开 todo 端到端流程与创建入口收口规则

用户在 IM 说「明天下午三点提醒我交报表」时：

```
IM 入站（网关 IM 通道）
  → 网关解析 uid → 映射到 RTC workspace
  → 模型选 rtc_create（不自己算日期、不拼 CLI）
  → 缝 B → RTC `create --when`（rtc_nlu 确定性解析）
  → 写 rtc.db events/tasks + audit_events，回 {code, params, rev}
  → 网关按 code+params 渲染 i18n 回执 → IM 投递 → delivery_receipts（sent/delivered/undelivered）
到点：RTC due → {code, params} → 网关渲染 → 同一 IM 渠道投递
用户回「做完了 / 推迟」→ rtc_ack / rtc_postpone → 写回 rtc.db
```

**创建入口收口（防双真相）**：
1. 凡带时间或提醒的 todo 一律经网关 `rtc_*` 写入 RTC；OP 原 `create_plan` / `update_plan` 随 Node 后端退役，不保留第二写入口。
2. 模型只传意图，不传裸 ISO、不拼 CLI、不直写 `rtc.db`；写禁 `--now`；歧义按 RTC 拒绝码由网关渲染澄清提问。
3. 「先预览、确认后才写入」只用于排程建议与冲突协商（`rtc_preview`）；用户明确说「开个 todo」走 `rtc_create` 直接执行并回执。
4. 三态回执落 `delivery_receipts`；是否补发按 #251 决策执行（当前契约 §8 为如实记账不补发）。

**IM 入口可靠性前置债**：#140 绑定码劫持、#121/#145 先推进游标丢消息、#127 微信重绑未清 `last_context_token`。

## 5. 存储与写权分区

| 库 | 归属 | 写者 | 内容 |
|---|---|---|---|
| `gateway.db`（新） | 网关 | 仅网关 | 账号/会话、记忆、IM 绑定、任务图/清单/项目/依赖/排序、小组件、技能配置、定时任务配置 |
| `<workspace>/state/rtc.db`（现成） | RTC | 仅 RTC | `events`/`tasks`/`alarm_slots`/`delivery_receipts`/`audit_events`/`history_*`/`metrics_*`/`calendar_*` |

两库不共享文件、不做跨库事务；跨界操作经缝 B 的幂等命令与关联 id 对账。网关 `ledger_entries` 与 RTC `audit_events` 各自只追加，提醒/事件变更以 `audit_events` 为准。

## 6. Node 后端退役与迁移顺序

1. **RTC 缝 B HTTP 适配 + 可靠性前置**：修 #366/#368（并发锁/冷备），补版本化 HTTP/JSON 接口与黄金样本回归。
2. **新 Python 网关核心**：账号/鉴权/会话、缝 A API、任务图与 `gateway.db`、存量 `openprism.db` 迁移。
3. **网关 IM 通道与文案渲染**：五通道入站/投递、i18n 渲染、三态回执、修 #140/#121/#145/#127。
4. **网关对话引擎与受控 `rtc_*` 工具**：LLM 流式、记忆、工具预算/审计、IM 开 todo 入口收口。
5. **前端壳与桌面壳改道 + Node 退役**：`web/` 请求改打缝 A；`src-tauri/src/lib.rs` 改启动 Python 网关单进程（消解 PR #27 的 tsx 孙进程残留）；退役 `src/app/*`（含 `src/app/rtc/*`）、`src/harness/*` 与 TS 后端测试；定时任务改由网关调度。
6. **CI 切换 + 端到端验收**：`verify.yml` 增加 Python 网关语法/测试门禁，保留前端构建与样式检查；24h 无漏响/无重复验收。

## 7. 验收标准

- 同一提醒在微信、Web、桌面三端文案与时区一致（文案仅由网关渲染）。
- 关闭 OP 全部 Node 调度后，端到端 24 小时无静默漏响、无重复提醒。
- 缝 B 可替换：网关不 import RTC 模块，仅依赖版本化 HTTP/JSON 契约与事件码表。
- 两库写权不重叠、不共享 DB 文件；多用户一用户一 workspace，无锁冲突与静默回退。
- 网关不落提醒/事件业务状态，也不充当提醒时间判定权威（网关自管 cron 调度数学与用户 tz 业务日期见 D-25）；前端、模型工具、原生 CLI 三入口独立可停。
- 黄金样本 23 组全过；#184 S4–S15 收口；CI 全绿。

## 8. 待决项与关联

- 已裁决：#18 选 B（Python 核）并关闭；网关独立进程用 Python 标准库重写；NextTodo 退出架构；单库并库不再纳入路线。
- #206 待决：`relatedTo.depends-on` 键型（仅当依赖需同步到 RTC 展示时）、adoc 单/多文件。
- RTC 侧：#251（投递失败补发）、#297（一次性提醒准点方案 A）、#212 剩余 3 项、#184（S4–S15）。
- OP 侧：190 条审查缺陷中，TS 域（含 RTC 13 条）随 Node 后端退役关闭；IM 入口债 #140/#121/#145/#127 在新网关中修复，其余按 P0→P1 在新网关或前端壳处理。
