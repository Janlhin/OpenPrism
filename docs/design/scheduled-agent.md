# 定时任务执行器（rtc 管何时、job 管何为）

> 状态：待实现（本文是设计口径，实现按文末「分片」推进）
> 适用范围：`src/app/job-*.ts`、`src/app/db.ts`、`src/app/server.ts`、`src/app/rtc/engine.ts`（只挂事件，不改内核）
> 不涉及：`src/harness/`、`plans` 任务模型、`web/` 的复杂编排界面

## 0. 一句话

**rtc 管「什么时候触发」，job 管「触发之后干什么」，两者靠 `job_id` 关联，不合并。**

现在的 rtc 只会到点响一声：写一条通知、`fire_count+1`、收口。但「早上七点给我出一份行业早报」这种事，响一声没有用，得有东西真的去干活。所以把「定时」和「干活」拆成两个东西：定时器只负责准点喊人，执行器负责听见了去干活。中间用 `jobs.routine_id` 挂上，一个 routine 可以挂一个 job，也可以什么都不挂（那就还是老老实实只响铃）。

这么拆的好处是两边的失败不会互相污染：定时器那边的问题是「漏响/重复响」，执行器那边的问题是「抓不到网页/模型超时」，两类问题的排查路径完全不同，混在一个模块里会互相拖累。

## 1. 与 rtc 的边界

**不改 rtc 内核。** 窗口、去重、漏响补偿、`rtc_mode`（`off`/`shadow`/`on`）这些既有口径一律照旧；job 只是挂在「窗口到点」这个既有事件上的执行体。

具体接法：

| 谁 | 干什么 | 不干什么 |
|---|---|---|
| `rtc/engine.ts` tick | 判到点 → 投递通知（既有 `deliverWindow`） | 不执行任务、不碰 `jobs` 表 |
| `job-trigger.ts` | 每次 tick 结束调用一次：挑出「今天该跑且还没跑」的 job，串行执行 | 不判窗口、不算下一次 due |

- 关联字段：`jobs.routine_id` → 被挂的 rtc routine。routine 到点即 job 触发；`routine_id` 为空表示「纯手动 job」，只能靠 CLI 或界面按钮跑。
- `job_id` 是关联键，不是替代键：一个 job 只能挂一个 routine，一个 routine 同一天最多触发一次对应 job（见 §7 门闩）。
- rtc 的 `shadow` 档**不触发** job（影子模式连通知都不发，自然也不该真去干活）；只有 `on` 档触发。

## 2. 搜索：只用订阅源，不引第三方搜索 API

第一步只做「订阅源」：用户维护一份源列表（RSS 地址，或新闻站首页 URL），执行时逐个抓、解析成「标题 + 链接 + 时间」，再交给模型挑重点。

理由（写在这里是为了以后别被「加个搜索 API 不是更好吗」反复说服）：

1. **要 API key**：通用搜索要注册、要计费、要处理配额与限流，一个本地小工具不该依赖外部账号才能跑。
2. **结果不稳定**：同一个 query 隔天跑出来的结果集可能完全不同，早报「今天怎么和昨天毫无关系」没法解释，也没法复现。
3. **易混入推广稿**：搜索引擎结果里塞推广/聚合站是常态，模型挑重点时会把广告当成新闻。
4. **固定源可复现、可审计、失败可定位**：源列表是用户自己写的，抓哪个站、抓到几条、哪条失败，全都能指到一个具体 URL 上；出问题不用猜「是不是搜索接口抽风了」。

代价也写清楚：覆盖面取决于用户选的源，模型看不到源以外的世界。这是有意的取舍，不是遗漏。

## 3. 数据表

### 3.1 `jobs`

| 列 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `job_id` | TEXT | PK | 任务 id |
| `uid` | TEXT | NOT NULL | 归属用户 |
| `title` | TEXT | NOT NULL | 任务名（通知与列表里显示） |
| `enabled` | INTEGER | NOT NULL DEFAULT 0 | 默认**关**；关着不参与 tick 触发 |
| `routine_id` | TEXT | NULL | 挂的 rtc routine；空 = 纯手动 |
| `prompt_template` | TEXT | NOT NULL DEFAULT '' | 给模型的指令模板，`{date}` `{sources}` 等占位符由执行器替换 |
| `tool_allowlist` | TEXT | NOT NULL DEFAULT '[]' | JSON 字符串数组，只允许 §5 三个工具名 |
| `output_dir` | TEXT | NOT NULL | 产出目录（相对数据根，写入前规范化并校验） |
| `require_review` | INTEGER | NOT NULL DEFAULT 1 | 默认**要人确认** |
| `created_ts` | INTEGER | NOT NULL | 创建时间 |
| `updated_ts` | INTEGER | NOT NULL | 最后修改时间 |

约束：`CHECK (enabled IN (0,1))`、`CHECK (require_review IN (0,1))`、`CHECK (length(trim(title)) > 0)`、`CHECK (output_dir <> '')`。

### 3.2 `job_sources`（源列表）

源列表不塞进 `jobs` 的 JSON 列，单独建表，为的是「加一个源」不用读改写整行、也便于逐源标失败。

| 列 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `source_id` | TEXT | PK | 源 id |
| `job_id` | TEXT | NOT NULL, FK → `jobs.job_id` | 属于哪个 job |
| `url` | TEXT | NOT NULL | RSS 地址或新闻站首页 |
| `kind` | TEXT | NOT NULL DEFAULT 'auto' | `rss` / `html` / `auto`（按 Content-Type 与正文嗅探） |
| `enabled` | INTEGER | NOT NULL DEFAULT 1 | 单源开关 |
| `created_ts` | INTEGER | NOT NULL | |

约束：`CHECK (kind IN ('rss','html','auto'))`、`CHECK (enabled IN (0,1))`、`UNIQUE (job_id, url)`。

### 3.3 `job_runs`

| 列 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `run_id` | TEXT | PK | 运行 id |
| `job_id` | TEXT | NOT NULL | 属于哪个 job |
| `run_date` | TEXT | NOT NULL | `YYYY-MM-DD`（按用户档案时区算），幂等键的一半 |
| `started_ts` | INTEGER | NOT NULL | 开始时间 |
| `finished_ts` | INTEGER | NULL | 结束时间；`running` 时为 NULL |
| `status` | TEXT | NOT NULL | `running` / `ok` / `partial` / `failed` / `pending_review` |
| `error_code` | TEXT | NULL | 见 §6 三类失败 |
| `output_path` | TEXT | NULL | 产出文件绝对路径；失败且无产出时为 NULL |
| `model` | TEXT | NULL | 本次用的模型标识 |
| `tool_calls` | INTEGER | NOT NULL DEFAULT 0 | 工具调用次数（用于超限判定与审计） |
| `tokens` | INTEGER | NOT NULL DEFAULT 0 | token 用量（拿不到就 0） |

约束：`CHECK (status IN ('running','ok','partial','failed','pending_review'))`、**`UNIQUE (job_id, run_date)`**。

`(job_id, run_date)` 唯一是硬口径：**同一天重跑是覆盖同一条 run 记录并重写产出文件，不追加新行。** 所以 `run_id` 在重跑时保持不变（用 `job_id + run_date` 派生即可），只更新其余列。

## 4. 一次执行的流程

```
tick 到点 ──► 选 job（enabled=1 且挂了该 routine）
           ──► 门闩：今天这条 job 已有 run 行？有则跳过（除非显式 --force）
           ──► 建/覆盖 run 行（status=running）
           ──► 逐个 fetch_url 抓源（失败记源级错误，不中断）
           ──► extract_feed 解析成条目（纯函数，解析不出记源级错误）
           ──► 拼 prompt（模板 + 日期 + 已抓到的条目摘要）→ 调既有模型接入
           ──► 模型按 tool_allowlist 可再调 fetch_url / write_file（受次数上限）
           ──► 产出写进 output_dir（文件名按日期）
           ──► require_review=1 → status=pending_review + 站内通知；否则 status=ok
```

串行执行：一个 tick 里多个 job 排队跑，`job_runs` 是分批落库的，不并发。首版不做并发调度（见 §9）。

## 5. 工具白名单（首版只三个，全用 Node 原生能力，不加依赖）

| 工具 | 签名 | 限制 |
|---|---|---|
| `fetch_url` | `(url, {timeoutMs, maxBytes}) → {status, contentType, body}` | 单次超时上限（默认 10s）、响应体大小上限（默认 512KB）、单次 run 总调用次数上限（默认 20） |
| `extract_feed` | `(body, contentType) → {kind, items[], warnings[]}` | 纯函数：RSS/Atom 用正则/状态机拆；HTML 只取标题+链接+时间；零 IO、零网络 |
| `write_file` | `(relPath, content) → {absPath, bytes}` | 只能写进该 job 的 `output_dir` 之内；先 `path.resolve` 再前缀校验，`..` 或多绕一层直接拒 |

**明确不给**：shell 执行、任意路径读写、外发消息（邮件/IM/HTTP POST）、删除文件。工具名不在 `tool_allowlist` 里时，执行器根本不注册该工具；模型即使请求也拿不到。

`fetch_url` 的安全底线：只允许 `http`/`https`，跳转次数上限 3，不允许访问 `file://`、`localhost` 与私网段（防 SSRF）。这条不因为「本地工具」而放松。

## 6. 失败分三类

不要笼统一句「失败了」。抓取阶段逐源记账，最后汇总成一个 `error_code`：

| 类别 | `error_code` | 典型原因 | 处理 |
|---|---|---|---|
| 抓不到 | `fetch_failed` | DNS/连接失败、超时、HTTP 4xx/5xx、响应体超限 | 该源标记失败，继续其它源 |
| 解析不出 | `parse_failed` | 结构变了、不是 RSS 也不是可解析 HTML、条目为空 | 该源标记失败，继续其它源 |
| 模型没回 | `model_failed` | 超时、限流（429）、返回空 | 整次 run 记 `failed`，不写产出 |

状态判定：

- 全部源成功 + 模型正常 → `ok`
- **有源失败但仍有条目** → `partial`：早报照常成型，只是缺条，产出文件必须照写，并在文件里标明「今日缺 N 条源」
- 一个条目都没有，或模型失败 → `failed`：不写产出（已写了一半的临时文件要删掉，不留半截）

`partial` 是**正常产出**，不是失败降级：用户第二天早上需要看到那份不完整的早报，而不是一个错误。

## 7. 幂等与稳定

- **同日只跑一次**：`job_runs(job_id, run_date)` 唯一约束 + tick 里的进程内门闩（同 rtc `planDay` 那套做法：同日 + 同 job 指纹跳过）。三 tick 只产生一次 run。
- **同日重跑=覆盖**：覆盖同一条 run 行、重写同一路径的产出文件，不新增行。
- **文件名按日期**：`<output_dir>/<job_id>/<YYYY-MM-DD>.md`，天然留历史，不做「latest.md」这种会被覆盖的软链。
- **逐字节一致的范围**：
  - **必须一致**：日期、源列表顺序、每条源的标题/链接/时间、缺源说明、文件头尾的空行与换行风格。同一份源列表 + 同一天（源内容与模型输出都不变的前提下）重跑，这些部分必须逐字节一致。
  - **允许不同**：模型生成的那段正文（摘要、挑选、措辞），因为模型本身不保证确定性；`tokens`、`tool_calls` 计数同理。
  - 文档里写明这一点，是为了验收时能判定「差异是不是合理的」：如果差异落在模板骨架里，那是 bug；落在模型正文里，那是正常。

## 8. 人确认（`require_review`）

- `require_review=1`（默认）时，run 结束写 `pending_review`，产出落到 `output_dir`，并发一条站内通知（`kind=job`），文案带「待确认」与产出路径。
- 用户点确认后，run 标记为 `ok`（已读/已发意由确认接口的 `action` 决定，首版只做「确认已读」）。
- **默认不许自动外发**：执行器自身没有任何外发通道，`require_review=0` 也只是把状态直接写 `ok`，不会替用户发出去。

## 9. 明确不做

1. 不做通用搜索（理由见 §2）。
2. 不做自动外发（无邮件/IM/Webhook 通道）。
3. 不做多任务并发调度（先串行，一个 tick 内排队）。
4. 不做网页 JS 渲染（只抓静态 HTML 与 RSS；需要 JS 的站点直接判 `parse_failed`）。
5. 不做可视化编排（界面只做「任务列表 + 开关 + 手动跑一次」）。
6. 不引第三方依赖（抓取/解析/写文件全部走 Node 原生）。

## 10. 验收（可机器判定）

| 编号 | 断言 |
|---|---|
| J-A | 到点只触发一次：同日三 tick → `job_runs` 里该 job 恰好 1 行 |
| J-B | 抓取失败可降级：一个源 500、另一个正常 → `status=partial`，产出文件存在且含「缺源」说明 |
| J-C | 路径穿越被拒：`../outside.md`、`..\\x.md`、绝对路径三种都抛错，且 `output_dir` 外无文件生成 |
| J-D | 工具超限即中止：`tool_calls` 达到上限后继续请求 → run 记 `failed`（`error_code=tool_limit`），不再执行后续工具 |
| J-E | `require_review=1` 时绝不外发：跑完只产生站内通知与 `pending_review`，无任何出站 HTTP（用假 fetch 断言零外发调用） |
| J-F | 同日重跑不新增行：跑两次同一天 → `job_runs` 行数不变，`run_id` 不变，产出文件内容被重写 |

## 11. 分片

| 片 | 内容 | 独立交付物 |
|---|---|---|
| 1 | `jobs` / `job_sources` / `job_runs` 表 + 源列表存储 + 到点触发一次的门闩（复用 rtc tick） | 表与 DDL、`job-store.ts`、`job-trigger.ts` 的纯判定与门闩、J-A/J-F 用例 |
| 2 | 抓取与解析：`fetch_url` / `extract_feed` 纯函数 + 三类失败归类 | `job-fetch.ts`（限超时/限大小/限次数/防 SSRF）、`job-parse.ts`（纯）、J-B/J-C 用例 |
| 3 | 执行会话：走既有「模型接入」配置，带工具白名单与次数上限 | `job-exec.ts`、工具注册表、J-D 用例 |
| 4 | 产出落地 + `pending_review` + 站内通知 + 确认接口 | `job-output.ts`、`POST /api/jobs/:id/runs/:runId/confirm`、J-E 用例 |
| 5 | CLI 手动触发：`openprism job run <job_id>` | `cli.ts` 子命令 + `scripts/openprism.mjs` 透传 |

每片独立跑 `pwsh ./scripts/verify.ps1`（退出码 0）后原子提交并 push。
