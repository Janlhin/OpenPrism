# 任务模型 v2（账本为真相、投影为查询、adoc 为快照）

> 状态：待实现（本文是设计口径，实现按文末「分片」推进）
> 适用范围：`src/app/ledger*`、`src/app/plans.ts`、`src/app/fold.ts`、`web/src/pages/*` 的计划相关部分
> 不涉及：`src/harness/`、RTC 提醒内核（那是另一条线）

## 0. 一句话

**账本（ledger）只追加，是真相；`plans` 表是它的当前态投影，负责查询与排序；导出的 adoc 是给人看的快照，不参与运行。**

现在的问题不是缺功能，是**一个表背了太多身份**：`ledger_entries` 一张表里塞了流水、计划、打卡、作废、目标五类记录，靠 `kind` 区分，30 多列大半是某一类专用的。计划本身只有 `scope` + `due` 两个时间概念，状态只有「没做 / 做了」。再往上加「开始、计划做、优先级、重复、依赖」，这张表会宽到没人敢碰。

## 1. 三层职责

| 层 | 是什么 | 能改吗 | 谁读 |
|---|---|---|---|
| `ledger_entries` | 追加式事件流（写入只 INSERT，撤销靠 `void` 引用 `target_seq`） | 只追加 | 审计、回放、撤销 |
| `plans` | 当前态投影（每个 plan_id 一行） | 可更新，但只能由账本派生 | 列表、排序、统计、导出 |
| adoc 导出 | 一次性快照 | 每次重算 | 人、git 历史 |

**投影与账本必须同事务写入**：写一条 plan 事件 → 同一事务里 upsert 投影。投影丢了可以从账本重建（重建脚本必须有，且要能跑通）。

## 2. 状态

四态 + 一个「放弃」标记：

```
todo → in_progress → testing → done
任意非终态 → dropped（带原因）
```

- 状态是 `plans.status` 字段，**不是目录**（软件里没有目录，这是跟文件方案最大的不同）。
- 每次迁移落一条 `plan_event`（`kind='status'`），带旧态、新态、时间、来源。终态不可回退，只能新建。
- 四态之外**不再加**。要表达「等别人」用依赖，不用状态。

## 3. 时间：三个，不是一个

| 字段 | 含义 | 对应 | 是否必填 |
|---|---|---|---|
| `wait_date` / `wait_time` | 这之前不出现（不该看见） | Taskwarrior `wait` | 否 |
| `scheduled_date` / `scheduled_time` | 打算哪天做 | Org `SCHEDULED` | 否 |
| `due_date` / `due_time` | 必须做完 | `DUE` | 否（但至少有一个，否则是「 someday 」） |
| `tz` | IANA 名，如 `Asia/Shanghai` | — | 是，缺省取用户档案时区 |

硬规矩：

1. **存「墙钟 + IANA 名」**，不存 UTC 瞬时，也不存固定偏移。换时区时，任务的「当地 18:00」跟着人走；这是任务和日程的根本区别。
2. `HH:mm` 只在有日期时才允许出现。只填日期 = 当天 23:59 截止，只填日期不填时间 = 「那天做完」。
3. **裸时间（无 tz）拒收**：任何写入路径缺 tz 就用用户默认，不允许落成空。
4. 旧的 `tz_offset_minutes` 保留为读取回退（存量行没有 `tz` 时用它算），但新写入一律写 IANA。

## 4. 重复

三个字段，缺一不可：

```
recur_every   INTEGER 1..365
recur_unit    day | week | month
recur_mode    fixed | catchup | after_done
recur_base    due | start | done
recur_days    位掩码（周一=1 … 周日=64），仅 unit=week
recur_monthdays 位掩码（1 号=1 … 31 号=2^30），仅 unit=month
recur_lunar   0/1，农历重复
recur_legal   0/1，法定工作日
recur_until   日期，可空 = 一直重复
```

语义：

- `fixed`：每次固定加一个间隔，欠几次都不补。
- `catchup`：加间隔直到不早于今天（欠两周不连开两次）。
- `after_done`：从**完成那天**算下一次。

校验（硬性，不满足直接拒）：

- `recur_base=done` ⇔ `recur_mode=after_done`，二者必须同时出现。
- `recur_base=start` 时必须有 `start_date`；`recur_base=due` 时必须有 `due_date`。
- **不写 `recur_base` 就报错，不给默认值。** 默认值是「从哪天算」这类错误最常见的来源。
- 已完成（`status='done'`）的任务不能带重复字段。

## 5. 重复实例与完成记录

**完成一个重复任务，不许原地把日期往前推。** 要：

1. 保留当前这一期，落一条完成记录；
2. 生成下一期（新 plan_id，`parent_id` 指回母任务）。

完成记录表：

```sql
CREATE TABLE plan_completions (
  plan_id   TEXT NOT NULL,
  due_date  TEXT NOT NULL,   -- 完成的是截止在哪一期
  again     INTEGER NOT NULL, -- 同一期重复完成第几回，首回 0
  done_on   TEXT NOT NULL,   -- 完成那天的本地日期
  PRIMARY KEY (plan_id, due_date, again)
);
```

有了它，「上周那一次到底做了没」才查得到。原地推进日期的写法，上一期的痕迹会被直接覆盖。

## 6. 依赖

```sql
CREATE TABLE plan_deps (
  before_id TEXT NOT NULL,   -- 前置
  after_id  TEXT NOT NULL,   -- 后续
  mode      TEXT NOT NULL CHECK (mode IN ('hard','soft')),
  created_ts INTEGER NOT NULL,
  PRIMARY KEY (before_id, after_id)
);
```

- `hard`：前置未完成时，后续**不进「可做」**（今天页、任务流的「现在做」都不出现）。
- `soft`：只提示，不拦。
- 禁止自指（`before_id <> after_id`）；写入时检测成环，有环拒收。

## 7. 优先级与排序

- `priority`：`critical | high | medium | low`，可空。
- `sort_key`：分数索引字符串（base62），同层内手动顺序；插到两项之间只生成新键，不动其他行。

## 8. 不变量清单（写进 `CHECK` 与单测）

1. `start_* <= due_*`（两者都有值时）。
2. `HH:mm` 只能伴随日期出现。
3. 已完成任务无重复字段、无 `dropped` 原因。
4. `recur_base=done` ⇔ `recur_mode=after_done`。
5. `recur_lunar=1` ⇒ `unit=month` 且 `recur_monthdays` 非空。
6. `recur_legal=1` ⇒ `unit=week` 且 `recur_days` 为工作日掩码。
7. `(plan_id, due_date, again)` 唯一。
8. 依赖不成环、不自指。
9. 投影可由账本全量重建，重建前后逐行相等。

## 9. 迁移

1. 存量 `ledger_entries` 中 `kind='plan'` 的有效版本（未被 `void` 的最新快照）→ 生成 `plans` 行：
   - `scope` 映射：`deadline` → `due_date`；`ndays` / `day` / `week` / `month` / `year` → `scheduled_date` 或 `due_date`（按折叠层判定口径，取「该周期最后一天」为 due）。
   - `times_per_period` 保留为习惯配额字段 `habit_times`，不强行翻译成重复规则。
2. 迁移脚本幂等：同库重跑两次不产生重复行。
3. 迁移后账本**一行不删**。旧路径保留一个开关，回退时能回到「只读账本」的旧行为。

## 10. 导出 adoc（只读快照）

命令形态：

```
openprism export adoc --out <dir>
```

输出：

```
<dir>/
├── index.adoc          # 自动生成：各状态计数 + 链接
├── todo/
├── in_progress/
├── testing/
└── done/
```

文件名 `{plan_id}-{slug}.adoc`；slug 只允许 `a-z 0-9 -`，最多 40 字符，可省略。

头部字段：

```adoc
= 把 Flow 页挪到手机上看一眼
:plan-id: 01JG8K...
:status: todo
:due: 2026-12-10T18:00[Asia/Shanghai]
:scheduled: 2026-12-09[Asia/Shanghai]
:wait: 2026-12-08[Asia/Shanghai]
:priority: high
:depends-on: 01JG7A...
:recur: fixed 1w
:recur-base: due
:parent: 01JG...
```

正文只放 `details`，机器不解析。

**四条硬要求**：

1. **幂等**：同一份库连跑两次，输出逐字节相同（单测断言）。
2. **不写导出时间**。`exported-at` 这类字段一律不许出现在文件里，时间交给 git 提交。
3. **排序稳定**：状态内按 `scheduled_date` → `due_date` → `priority`（critical 在前）→ `sort_key`。
4. **只读**：软件不读回导出目录。要改任务只能通过 UI / API / agent 工具。

## 11. 验收标准（可机器判定）

| 编号 | 判据 | 命令 |
|---|---|---|
| A1 | 投影与账本一致 | `pnpm test -- plan-projection` |
| A2 | 迁移幂等（重跑两次行数不变） | `pnpm test -- plan-migrate` |
| A3 | 三时间与 tz 校验（裸时间被拒） | `pnpm test -- plan-time` |
| A4 | 重复三模式与 `recur_base` 组合校验 | `pnpm test -- plan-recur` |
| A5 | 完成记录按「期」落，重复不原地推进 | `pnpm test -- plan-completions` |
| A6 | 依赖 hard 不进可做、成环被拒 | `pnpm test -- plan-deps` |
| A7 | 导出两次字节一致 | `pnpm test -- plan-export` |
| A8 | 全链路 | `pwsh ./scripts/verify.ps1` 退出码 0 |

## 12. 明确不做

- 不做 adoc **回写**（导出→改文件→导回库）。要做必须先有内容指纹与冲突拒绝，那是另一个阶段。
- 不做多人协作 / 共享文件夹（与 NextTodo 那套权限模型无关）。
- 不把 RTC 提醒窗口塞进任务：任务回答「什么时候该做」，窗口回答「什么时候响、响几次」，两者靠 `plan_id` 关联，不合并。
- 不动 `src/harness/`，不改模型调用链。

## 13. 分片（实现顺序，每片独立可验收）

1. **投影表 + 迁移**：`plans` DDL、账本→投影重建、同事务写入、A1/A2。
2. **时间与校验**：三时间 + `tz` + 五条不变量，A3。
3. **重复与完成记录**：三模式、`recur_base`、`plan_completions`，A4/A5。
4. **依赖与优先级**：`plan_deps`、环形检测、`priority`、`sort_key`，A6。
5. **导出**：纯函数 + CLI + 幂等单测，A7。
6. **界面适配**：任务流/今天页读投影、状态四态可迁移（第 1–5 片稳定后再动 UI）。
