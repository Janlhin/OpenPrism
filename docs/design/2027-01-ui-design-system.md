# UI 设计系统（2027-01）

> 对应 issue [#21](https://github.com/Janlhin/OpenPrism/issues/21)：在不改业务功能、不引 UI 组件库的前提下，把「深林墨绿 · 森林夜色 / 暖米底」从原型级提升到产品级。
> token 唯一出处是 [`web/src/theme.scss`](../../web/src/theme.scss)，Tailwind 映射在 [`web/tailwind.config.ts`](../../web/tailwind.config.ts)，组件实现在 [`web/src/components/ui/`](../../web/src/components/ui/)。
> 术语见 [CONTEXT.md](../../CONTEXT.md)；本文件只约束界面层，不涉及业务语义。

## 一句话结论

界面分三层：**token → 基础组件 → 页面组合**。页面不再自己拼按钮 / 卡片 / 输入框 / 弹窗 / 提示；颜色、圆角、阴影、字号、焦点环与触控下限全部来自 token，明暗两套主题共用同一套组件与语义。

## 1. 设计原则

1. **森林夜色不换向**：墨绿主色 + 暖金强调 + 暖米底（亮）/ 墨绿黑底（暗）；不做蓝紫渐变、不做玻璃拟态堆叠。
2. **层级靠表面与发丝线**：`bg`（页面底）→ `surface`（卡片）→ `surface-2`（下沉/控件底）→ `surface-3`（悬停嵌入），边框统一 1px `line`，强分隔用 `line2`。
3. **状态必须可见**：hover / active / focus-visible / disabled / busy 五态在组件层写死；键盘焦点统一 2px accent 描边。
4. **文字最小 12px，小字必须 AA**：说明、坐标轴、徽标全部 ≥12px；`ink-3` 只用于 ≥12px 的辅助信息，且对 bg / surface / surface-2 对比度均 ≥4.5:1。
5. **桌面用栅格，不用居中窄列**：宽屏页面最大 1280px（`max-w-7xl`）内做主栏 + 320px 侧栏；窄屏按 DOM 顺序退回单列，不隐藏功能。
6. **图表一种语言**：轴、网格、基线、hover 读数、键盘可聚焦走同一套规范（见 §5）。

## 2. 颜色 token

### 2.1 原始 token（`web/src/theme.scss`）

| token            | 亮色（暖米底） | 暗色（森林夜色） | 用途                                                       |
| ---------------- | -------------- | ---------------- | ---------------------------------------------------------- |
| `--bg`           | `#f6f4ee`      | `#0e1410`        | 页面底色                                                   |
| `--surface`      | `#ffffff`      | `#171e18`        | 卡片 / 弹窗 / 输入框                                       |
| `--surface-2`    | `#eceae2`      | `#1e2620`        | 侧栏底、分段控件槽、下沉块                                 |
| `--surface-3`    | `#f1efe7`      | `#232c25`        | 卡片内嵌悬停块（新增）                                     |
| `--line`         | `#e4e1d7`      | `#2a332c`        | 发丝边框 / 分隔线                                          |
| `--line-strong`  | `#d5d1c4`      | `#3a463d`        | 输入框 hover、图表网格强调（新增，Tailwind `line2`）       |
| `--ink`          | `#2b2a26`      | `#e7ebe5`        | 正文 / 标题                                                |
| `--ink-2`        | `#57534a`      | `#a4ada2`        | 次要正文 / 标签                                            |
| `--ink-3`        | `#6a6559`      | `#8f988b`        | 辅助说明 / 占位 / 坐标轴（≥12px 才允许使用）               |
| `--accent`       | `#2f6b4f`      | `#7fb08f`        | 墨绿主色：链接、选中、图表主序列                           |
| `--accent-2`     | `#24523c`      | `#3d6b52`        | 主按钮底色                                                 |
| `--accent-3`     | `#e4efe9`      | `#1c2a20`        | 主色浅底：soft 按钮、选中行、徽标                          |
| `--warm`         | `#8a6020`      | `#c99a5b`        | 暖金强调：连续记录、提醒、对照图中的「上周」/下降          |
| `--warm-2`       | `#f3ead8`      | `#2b231a`        | 暖金浅底                                                   |
| `--danger`       | `#a8442e`      | `#e08570`        | 危险 / 错误文案（新增）                                    |
| `--danger-2`     | `#f7e6e0`      | `#3a211a`        | 危险浅底（新增）                                           |

> 本轮只调了一个既有色值：亮色 `--warm` 由 `#b98a3e` 加深到 `#8a6020`，让暖金小字与实底徽标在暖米底上达到 AA（见 §2.3）；暗色 `--warm` 不变。

### 2.2 语义映射

| 语义       | token                                    | Tailwind                                   |
| ---------- | ---------------------------------------- | ------------------------------------------ |
| 页面底     | `--bg`                                   | `bg-bg`                                    |
| 卡片       | `--surface` + `--line` + `--shadow-card` | `bg-surface border-line shadow-card`       |
| 主操作     | `--accent-2` 底 + 白字                   | `Button variant="primary"`                 |
| 次操作     | `--surface` + `--line`                   | `Button variant="secondary"`               |
| 轻量操作   | 无底 / `--accent-3`                      | `Button variant="ghost" / "soft"`          |
| 提醒 / 警告 | `--warm` / `--warm-2`                    | `Button variant="warn"`、`Badge tone="warm"` |
| 危险操作   | `--danger` / `--danger-2`                | `Button variant="danger"`、`Badge tone="danger"` |
| 表单输入   | `--surface` + `--line`，focus 变 accent  | `Input` / `Textarea` / `Select`            |

### 2.3 对比度实测（WCAG 2.x，相对亮度法）

| 文字            | 亮色 bg / surface / surface-2 | 暗色 bg / surface / surface-2 |
| --------------- | ----------------------------- | ----------------------------- |
| `--ink`         | 13.06 / 14.36 / 11.93         | 15.46 / 14.10 / 12.87         |
| `--ink-2`       | 6.96 / 7.66 / 6.36            | 8.06 / 7.35 / 6.71            |
| `--ink-3`       | 5.28 / 5.80 / 4.82            | 6.24 / 5.69 / 5.20            |
| `--accent`      | 5.72 / 6.29 / 5.22            | 7.56 / 6.89 / 6.29            |
| `--warm`        | 5.06 / 5.56 / 4.62            | 7.33 / 6.68 / 6.10            |
| `--danger`      | 5.41 / 5.95 / 4.94            | 6.89 / 6.28 / 5.73            |
| 白字 on `--accent-2` | 8.95                     | 6.13                          |

> 说明：主按钮白字 on `--accent-2` 亮色 8.95:1、暗色 6.13:1，均达标。实底暖金徽标（未读数等）文字统一改为 `text-bg`：亮色 `#f6f4ee` on `#8a6020` = 5.06:1，暗色 `#0e1410` on `#c99a5b` = 7.33:1。

### 2.4 圆角 / 阴影

| token                | 值                                             | 用法                               |
| -------------------- | ---------------------------------------------- | ---------------------------------- |
| `rounded-control`    | 10px                                           | 按钮、输入框、分段控件、小图标按钮 |
| `rounded-card`       | 14px                                           | 卡片、弹窗、Toast                  |
| `rounded-full`       | 999px                                          | 胶囊 chip、徽标、进度条            |
| `rounded-md`         | 6px                                            | 分段控件内项、密集行内小标签       |
| `shadow-card`        | `0 1px 2px … , 0 10px 28px -22px …`（明暗各一份） | 卡片轻浮起                         |
| `shadow-pop`         | `0 20px 50px -16px …`                          | 弹窗、Toast、下拉浮层              |

### 2.5 间距与字号阶梯

- 间距基数 4px：`1=4 / 2=8 / 3=12 / 4=16 / 5=20 / 6=24 / 8=32`。页面容器：窄屏 `px-4 py-6`，桌面 `md:px-8 md:py-8`；卡片内边距 `p-4 md:p-5`；栅格间距 `gap-5 lg:gap-8`。
- 字号阶梯（Tailwind 默认档，不再使用任意像素值）：

| 档位       | 字号 | 用途                                  |
| ---------- | ---- | ------------------------------------- |
| `text-xs`  | 12px | 说明、辅助、徽标、坐标轴、图表刻度    |
| `text-sm`  | 14px | 标签、按钮、紧凑正文、表格行          |
| `text-base`| 16px | 正文、输入框、对话消息                |
| `text-lg`  | 18px | 品牌字、次级标题                      |
| `text-xl`  | 20px | 指标数值                              |
| `text-2xl` | 24px | 页面标题（`PageHeader`）              |

> 清理前 `web/src` 有 9/10/11/13/15/16/17px 共 9 种任意字号；本轮统一收敛到上表（`text-[10px]`/`text-[11px]` 等全部替换为 `text-xs`，图表 SVG 刻度由 10px 提到 12px）。

## 3. 交互状态与无障碍

| 状态       | 规范                                                                 |
| ---------- | -------------------------------------------------------------------- |
| hover      | 按钮：primary 降透明度、secondary 边框/文字转 accent、ghost/soft 换浅底；卡片内可点行换 `surface2/60` |
| active     | 主要按钮 `scale-[0.98]`                                              |
| focus-visible | 全局 2px `--accent` 实线、offset 2px；输入类 offset -1px 贴边；lightbox 内用白色。页面与组件禁止 `outline-none` |
| disabled   | `opacity-50` + `cursor-not-allowed`；提交中为 `aria-busy` + disabled   |
| 触控目标   | 粗指针设备（`@media (pointer: coarse)`）下 `.ui-tap` 保证 ≥44×44px；底部标签栏项高 48px |
| 键盘       | 弹窗焦点圈定 / Esc 关闭 / 关闭还原焦点（`useDialogA11y`）；图表每列可 Tab 聚焦、Enter/Space 选中、Esc 取消 |
| 读屏       | 纯图标按钮必须用 `IconButton`（`label` 必填 = `aria-label` + `title`）；切换用 `aria-pressed` / `aria-selected` / `aria-checked`；错误态 `role="alert"` |

## 4. 组件清单（`web/src/components/ui/`）

| 组件                          | 文件                | 变体 / 尺寸                                          | 关键约束                                                   |
| ----------------------------- | ------------------- | ---------------------------------------------------- | ---------------------------------------------------------- |
| `Button`                      | `Button.tsx`        | variant: primary / secondary / ghost / soft / warn / danger；size: sm(32) / md(40)；`busy` | 默认 `type="button"`；`.ui-tap`                            |
| `IconButton`                  | `IconButton.tsx`    | variant: ghost / secondary / danger；size: sm(28) / md(36) | `label` 必填，输出 `aria-label` + `title`              |
| `Input` / `Textarea` / `Select` | `Input.tsx`       | `compact`（紧凑行内）                                | 统一边框、圆角、placeholder `ink3`、focus 边框 accent      |
| `Card` / `CardHeader`         | `Card.tsx`          | tone: default / subtle / warm；`padded`              | 唯一卡片外观：`rounded-card border shadow-card`            |
| `Segmented`                   | `Segmented.tsx`     | size: sm / md；`role="tablist"`                      | 周期、范围、计划 tab 切换；等宽铺满                         |
| `Chip`                        | `Chip.tsx`          | `active`、`color`（分类色）                          | 分类 / 场景 / 标签过滤胶囊，`aria-pressed`                 |
| `Badge`                       | `Badge.tsx`         | tone: neutral / accent / warm / danger               | 12px、胶囊、leading-none                                   |
| `Modal`                       | `Modal.tsx`         | size: sm / md / lg                                   | 走 `useDialogA11y`，标题 + 关闭 IconButton                 |
| `ConfirmDialog`               | `ConfirmDialog.tsx` | `danger`                                             | 替代 `window.confirm`，Promise 化由 `FeedbackProvider` 驱动 |
| `PromptDialog`                | `PromptDialog.tsx`  | `required`、`defaultValue`                           | 替代 `window.prompt`（放弃原因、实验结论）                 |
| `Toast` / `ToastViewport`     | `Toast.tsx`         | tone: info / success / error                         | 桌面右下、窄屏底部居中；error 用 `role="alert"`；4.5s/6.5s 自动消失 |
| `FeedbackProvider` / `useFeedback` | `Feedback.tsx` | `toast(msg, tone)` / `confirm(opts)` / `prompt(opts)` | 全局唯一宿主，挂在 `App` 内；页面不再调用浏览器原生弹窗   |
| `EmptyState`                  | `EmptyState.tsx`    | tone: neutral / error；`action`                      | 空态 / 错误态统一版式：标题 + 一句下一步 + 可选动作按钮     |
| `Skeleton` / `SkeletonLines`  | `Skeleton.tsx`      | —                                                    | 首次加载占位，外层 `aria-busy`                             |
| `Page` / `PageGrid` / `PageHeader` | `PageHeader.tsx` | `wide`（1280）/ 读宽（768）；栅格 `1fr + 320px`      | 页面容器与标题区；窄屏按 DOM 顺序单列                      |
| `Toggle`                      | `../ui.tsx`         | —                                                    | 保留原位，`role="switch"` + `aria-checked`                 |

组合规则：

- 页面只组合上述组件；专用控件（分类胶囊用 `Chip`、周期切换用 `Segmented`）不再各页重抄 class。
- 业务组件（`WidgetCard`、`Attachments`、`FaceEditor`、`GlobalSearch`、`MobileNav` 等）保留在 `web/src/components/`，内部控件按需换成基础组件。
- 一页内同一语义只允许一种控件：切范围用 `Segmented`、切筛选标签用 `Chip`、提交用 `Button`。

## 5. 图表语言（`web/src/charts/`）

零第三方依赖的纯 SVG 图表，共用 `utils.ts` 的 `niceTicks` / `fmtValue` / `useContainerWidth`。

| 图表                | 文件                    | 规范要点                                                                 |
| ------------------- | ----------------------- | ------------------------------------------------------------------------ |
| 14 天趋势柱图       | `TrendBarChart.tsx`     | 逐日画柱（零值日画 2px 基线短柱，14 天全在画布上）；纵轴刻度 + 虚线网格；30 日均线虚线 + 读数；hover 顶部读数条 + 柱顶气泡；点击选中（暖金高亮）联动下方明细；每列可 Tab/Enter/Esc |
| 周对周对照图        | `WeekCompareChart.tsx`  | 每分类两条横条（本周 accent / 上周 surface-2 + 边框）；横轴刻度 + 虚线网格；hover / 聚焦顶部读数给出本周、上周与变化率 |
| 90 天双层日历热力图 | `CalendarHeatmap.tsx`   | 周一对齐、月份/星期轴、图层切换（沿用）                                  |
| 信号趋势 / 节奏等   | `SignalTrendChart.tsx` 等 | 与上面同一套轴（12px `ink-3`）、`line` 网格、`accent`/`warm` 语义        |

- 刻度文字 12px（`--ink-3`），轴网格 1px `--line`（非零刻度虚线 `3 4`），零基线实线。
- 主序列用 `--accent`（分类色 `--cat`），「选中/特殊/下降」用 `--warm`，对比不做红绿双色。
- 数据口径：盘面「近 14 天」由全部流水按本地日折叠成 30 天桶再取最后 14 天，不再被当前周期切片截断；无记录日 `hasValue=false`，仍画基线短柱。

## 6. 桌面布局约定

| 页面 | 布局                                                                 |
| ---- | -------------------------------------------------------------------- |
| 今天 | `Page(max-w-7xl)`：标题与新建/快速记录表单全宽；`PageGrid` 主栏 = 7 天实验、30 秒整理箱、今日必做、我的卡片、计划、今日记录；右侧栏 = 今日简报/下一提醒、三统计卡、往日回声 |
| 盘面 | 工具栏（分类 `Chip` + 周期 `Segmented`）→ `PageGrid`：主栏 = 汇总卡、14 天趋势、30 天热力图（常显，不再折叠）、记录明细；右侧栏 = 单位分组汇总、分类管理 |
| 成长 | `PageGrid`：主栏 = AI 洞察、本周 vs 上周图表；右侧栏 = 本周计划完成率 |
| 对话 | 全高 `flex`；消息流与输入区同一阅读宽度（`max-w-3xl` 居中），桌面不再被左右拉散，窄屏铺满 |
| 其余页 | 保持现有单列（窄屏优先），后续按同一 `Page` / `PageHeader` / `PageGrid` 逐步迁移 |

## 7. 反馈原语

- `window.alert` / `window.confirm` / `window.prompt` 在 `web/src` 归零；`FeedbackProvider` 挂在 `App` 根部（`LightboxHost` 内）。
- 错误 → `toast(message, "error")`；普通提示 → `toast(message)`；危险/不可逆操作 → `await confirm({ message, danger: true, title? })`；需要一行输入 → `await prompt({ message, required? })`。
- 确认框支持 Esc / 遮罩关闭并还原焦点；Toast 最多同时显示 3 条（新条挤掉最旧）。
- 首屏加载用 `Skeleton` / `SkeletonLines`（今天、盘面、成长已接）；列表空与加载失败用 `EmptyState` + 下一步动作（如「重试」「新建计划」「快速记录」）。

## 8. 验收对照

| 判据                                           | 落点                                                                 |
| ---------------------------------------------- | -------------------------------------------------------------------- |
| `docs/design/` 有 token 与组件清单              | 本文件 §2–§4                                                         |
| `web/src/components/ui/` 基础组件层             | 17 个文件（15 个组件 + `cx` + barrel）；今天 / 盘面 / 成长 / 对话 / 壳层已改用 |
| alert / confirm 归零，有 Toast 与 ConfirmDialog | 全仓 grep 为 0；`Feedback.tsx` + `Toast.tsx` + `ConfirmDialog.tsx`   |
| 焦点环 / `--ink-3` AA / 说明文字 ≥12px          | 全局 `:focus-visible`；`outline-none` 已清；任意字号清零；对比度见 §2.3 |
| 四页桌面重排 + 两套截图                         | §6；`docs/screenshots/` 的 today / panels / progress / chat（1440px + `*-mobile.png` 390px）已更新；`wechat-bind.png` 待网关 IM 绑定接口补齐后重拍 |
| 近 14 天趋势补零 + 轴 + hover                   | `TrendBarChart.tsx` + `Panels.tsx` 接入                              |
| 截图更新与 `pnpm run verify` 退出码 0           | 见 PR 验证证据                                                        |
