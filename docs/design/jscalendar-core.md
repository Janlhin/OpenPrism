# JSCalendar 时间核（对象层 + RFC 9557 单向字符串层）

> 状态：已落地（#221，M1-2）
> 适用范围：`src/app/rtc/jscalendar-core.ts`、`test/app-jscalendar-core.test.ts`
> 契约口径：Rules_Todo_Cron `docs/time-model.md`（§3 单向生成、§5 偏移-时区冲突、§6 DST 空档/重复、§7 默认值不写回）

## 0. 一句话

**一个计算核心：偏移、墙钟、IANA 名、DST 拒绝、9557 拼装都从这里出；对外只暴露版本化契约，返回 JSCalendar 对象和它的 RFC 9557 字符串。** 偏移永远不是身份；存时间只存「本地时间 + 时区名」，不把偏移烤进存的值。

## 1. 三层分工

| 层 | 职责 | 纪律 |
|---|---|---|
| 对象层 | `start` 本地时间与 `timeZone` IANA 名分离存放；身份与时区分开 | 不读宿主时钟，不做隐式换算 |
| 字符串层 | 由对象单向生成 `2026-12-07T20:19:00+08:00[Asia/Shanghai]` | **没有反向解析入口**；要读字符串先拿到对象 |
| 交换层 | ICS 出口不在本片 | 本模块不做 `to_ics` / `from_ics` |

## 2. 公开契约

- `CONTRACT_VERSION`：契约版本号，调用方可读；字段语义随版本固化。
- `runtimeTzdbVersion()`：运行时 tzdb 版本（Node 自带 ICU 时区数据，`process.versions.tz`）。
- `TZDB_SOURCE`：`node-icu`。
- 对象：`JSCalendarEvent`（RFC 8984 Event 子集；`x-rtc:*` 扩展键以索引签名承载）。
- 函数：`validateEvent` / `stripDefaults` / `serializeEvent` / `loadEvent` / `formatRfc9557` / `toJSCalendar`。

## 3. 稳定拒绝码

冲突与歧义必须显式失败，禁止静默兜底；测试按码钉住，不按自然语言消息文本匹配。

| 码 | 含义 | 触发场景 |
|---|---|---|
| `E_UNKNOWN_ZONE` | IANA 名加载不到 | 名字拼错、缺 tzdata；不回落固定偏移 |
| `E_OFFSET_SECONDS` | 偏移含秒 | RFC 9557 的 offset 只到分钟，拒绝静默截断 |
| `E_GAP` | 春切空档 | 该墙钟不存在，不向前/向后平移 |
| `E_OVERLAP` | 秋切重复 | 同一墙钟出现两次，不按 fold=0 取第一次 |
| `E_OFFSET_ZONE_MISMATCH` | 偏移与时区名冲突 | 输入偏移 ≠ 时区名在该墙钟上的偏移；不取一侧、不静默换算 |

形状类错误（缺字段、枚举非法等）`code` 为 `null`。

## 4. 黄金样本：单一真相源在主仓

- 样本唯一来源：Rules_Todo_Cron 仓 `contract/golden/fixtures.jsonl`（#220，M1-1）。
- 本仓**不复制第二份**：测试先读环境变量 `RTC_GOLDEN_FIXTURES`，缺省找兄弟目录 `../Rules_Todo_Cron/contract/golden/fixtures.jsonl`；干净克隆且未挂主仓时跳过黄金套件。
- CI 里在 Verify 前浅克隆主仓，并把 fixture 路径注入环境变量。
- 比对口径：render 用例逐字节比对 canonical 对象 + 精确 9557 串，二次渲染必须逐字符相同；reject 用例必须抛出钉住的稳定码。
- tzdb 版本体系不同（pip tzdata 日历版本 vs Node/ICU tz 版本），版本偏差只作为建议项打印，不算样本失败。

## 5. 运行时依赖

零新增运行时依赖：只用内置 `Intl.DateTimeFormat` / `formatToParts`，不引入第三方时区库；不使用 Temporal（Node 22 未默认开启，避免新运行时依赖）。

## 6. 不做什么

- 不提供 `parseRfc9557` / `fromRfc9557` 等任何反向解析入口；测试扫描导出键名钉住这一点。
- 客户端代码不做时间换算；换算只在本核心内按明确输入发生。
- 默认值（`duration` = `PT0S`）不写回；序列化 → 加载 → 序列化幂等。
