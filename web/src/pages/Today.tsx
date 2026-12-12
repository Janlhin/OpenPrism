import { useCallback, useEffect, useState } from "react";
import {
  api,
  apiW,
  type NotePayloadLoose,
  type PlanStatusLoose,
  type ProgressPayloadLoose,
  type TodayView,
  type WidgetLoose,
} from "../api";
import { catColor } from "../catcolor";
import { FlowBoard } from "./Flow";

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// 计划四态标签（与 PlanRow.tsx 同口径）；plan 卡只读展示，状态切换走计划本身的状态接口
const PLAN_STATUS_LABELS: Record<PlanStatusLoose, string> = {
  todo: "待办",
  in_progress: "进行中",
  testing: "测试中",
  done: "完成",
};

/** 我的卡片（2026-10-12 工作台化一期）：Agent/对话里建的配置驱动小卡——note 便签 | progress 进度 | plan 引用。
 *  note/progress 就地编辑/删除（Agent 工具之外的另一更新通道，手机 web 上不必开对话就能推进度）；
 *  plan 只展示实时引用面，状态切换走计划本身的状态接口。 */
function WidgetCard({ widget, onChanged }: { widget: WidgetLoose; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
      onChanged();
    } catch (e) {
      window.alert(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  const actions = (
    <div className="flex shrink-0 items-center gap-2 text-xs text-ink3">
      {widget.kind !== "plan" && (
        <button className="transition hover:text-accent" onClick={() => setEditing(!editing)}>
          {editing ? "收起" : "编辑"}
        </button>
      )}
      <button
        className="transition hover:text-warm"
        onClick={() => {
          if (window.confirm(`删除卡片「${widget.title}」？`)) void run(() => apiW.deleteWidget(widget.id));
        }}
      >
        删除
      </button>
    </div>
  );

  if (widget.kind === "plan") {
    // 引用型卡片：只显示卡片标题与实时解析出的计划标题/状态/截止日；不就地改状态、不存任务副本
    const ref = widget.ref ?? null;
    return (
      <div className="rounded-xl border border-line bg-surface px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 truncate text-sm font-medium text-ink">{widget.title}</div>
          {actions}
        </div>
        {ref ? (
          <div className="mt-1.5">
            <div className="truncate text-[15px] text-ink2">{ref.title}</div>
            <div className="text-xs text-ink3">
              {PLAN_STATUS_LABELS[ref.status]}
              {ref.dropped ? " · 已放弃" : ""}
              {ref.dueDate ? ` · 截止 ${ref.dueDate}` : ""}
            </div>
          </div>
        ) : (
          <p className="mt-1.5 text-sm text-ink3">引用的计划不存在或已被删除</p>
        )}
      </div>
    );
  }

  if (widget.kind === "note") {
    const payload = widget.payload as NotePayloadLoose;
    return (
      <div className="rounded-xl border border-line bg-surface px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 truncate text-sm font-medium text-ink">{widget.title}</div>
          {actions}
        </div>
        {editing ? (
          <NoteEdit
            initial={payload.text}
            busy={busy}
            onSave={(text) =>
              void run(async () => {
                await apiW.updateWidget(widget.id, { payload: { text } });
                setEditing(false);
              })
            }
          />
        ) : (
          <p className="mt-1.5 whitespace-pre-wrap break-words text-[15px] text-ink2">{payload.text}</p>
        )}
      </div>
    );
  }

  const payload = widget.payload as ProgressPayloadLoose;
  const pct = Math.max(0, Math.min(100, Math.round((payload.value / payload.target) * 100)));
  // 大目标给大步长（300 页的书 ±1 太磨人）；改具体数值走编辑
  const step = payload.target >= 100 ? 5 : 1;
  return (
    <div className="rounded-xl border border-line bg-surface px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 truncate text-sm font-medium text-ink">{widget.title}</div>
        {actions}
      </div>
      <div className="mt-2 flex items-center gap-3">
        <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-surface2">
          <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${pct}%` }} />
        </div>
        <span className="num shrink-0 text-sm font-medium text-ink">
          {payload.value}
          <span className="text-ink3">
            /{payload.target}
            {payload.unit ?? ""}
          </span>
        </span>
      </div>
      {!editing && (
        <div className="mt-2 flex items-center gap-2">
          <button
            disabled={busy}
            className="num h-7 w-7 rounded-full border border-line text-sm text-ink transition hover:border-accent hover:text-accent disabled:opacity-50"
            onClick={() =>
              void run(() => apiW.updateWidget(widget.id, { payload: { value: Math.max(0, payload.value - step) } }))
            }
          >
            −
          </button>
          <button
            disabled={busy}
            className="num h-7 w-7 rounded-full border border-line text-sm text-ink transition hover:border-accent hover:text-accent disabled:opacity-50"
            onClick={() => void run(() => apiW.updateWidget(widget.id, { payload: { value: payload.value + step } }))}
          >
            ＋
          </button>
          <span className="num text-xs text-ink3">{pct}%</span>
        </div>
      )}
      {editing && (
        <ProgressEdit
          initial={payload}
          busy={busy}
          onSave={(patch) =>
            void run(async () => {
              await apiW.updateWidget(widget.id, { payload: patch });
              setEditing(false);
            })
          }
        />
      )}
    </div>
  );
}

function NoteEdit({ initial, busy, onSave }: { initial: string; busy: boolean; onSave: (text: string) => void }) {
  const [text, setText] = useState(initial);
  return (
    <div className="mt-2">
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={3}
        maxLength={2000}
        className="w-full rounded-lg border border-line bg-surface2 px-3 py-2 text-sm text-ink outline-none focus:border-accent"
      />
      <button
        disabled={busy || text.trim() === ""}
        className="mt-1.5 rounded-md bg-accent px-3 py-1.5 text-xs text-white transition hover:bg-accent2 disabled:opacity-50"
        onClick={() => onSave(text.trim())}
      >
        保存
      </button>
    </div>
  );
}

function ProgressEdit({
  initial,
  busy,
  onSave,
}: {
  initial: ProgressPayloadLoose;
  busy: boolean;
  onSave: (patch: { value?: number; target?: number; unit?: string }) => void;
}) {
  const [value, setValue] = useState(String(initial.value));
  const [target, setTarget] = useState(String(initial.target));
  const [unit, setUnit] = useState(initial.unit ?? "");
  const valid =
    Number.isFinite(Number(value)) && Number(value) >= 0 && Number.isFinite(Number(target)) && Number(target) > 0;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="num w-20 rounded-md border border-line bg-surface2 px-2 py-1 text-sm text-ink outline-none focus:border-accent"
      />
      <span className="text-sm text-ink3">/</span>
      <input
        value={target}
        onChange={(e) => setTarget(e.target.value)}
        className="num w-20 rounded-md border border-line bg-surface2 px-2 py-1 text-sm text-ink outline-none focus:border-accent"
      />
      <input
        value={unit}
        onChange={(e) => setUnit(e.target.value)}
        placeholder="单位"
        maxLength={20}
        className="w-16 rounded-md border border-line bg-surface2 px-2 py-1 text-sm text-ink outline-none focus:border-accent"
      />
      <button
        disabled={busy || !valid}
        className="rounded-md bg-accent px-3 py-1.5 text-xs text-white transition hover:bg-accent2 disabled:opacity-50"
        onClick={() => onSave({ value: Number(value), target: Number(target), unit: unit.trim() })}
      >
        保存
      </button>
    </div>
  );
}

/** 今天页（2026-12-08 与任务流合并）：上半是做事区（现在做 + 四段分组 + 习惯 + 已完成），下半是记录面（快速记录 + 三统计卡 + 我的卡片 + 今日流水）。计划列表只有一处，不再分 tab。 */
export function Today() {
  const [view, setView] = useState<TodayView | null>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [category, setCategory] = useState("");
  const [note, setNote] = useState("");
  const [value, setValue] = useState("");
  const [unit, setUnit] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [widgets, setWidgets] = useState<WidgetLoose[]>([]);
  const [widgetsError, setWidgetsError] = useState(false);

  // 返回 Promise（2026-10-01 打卡即显）：行内乐观翻转后要等新数据落地再解锁，避免解锁瞬间仍在旧 props 上吃到二击
  const reload = useCallback(async () => {
    try {
      setView(await api.today());
    } catch (e) {
      setError(String((e as Error).message));
    }
  }, []);

  const reloadWidgets = useCallback(() => {
    // 失败不覆盖已有卡片、也不伪装成空态引导（评审 P2）：单独的失败行，下次挂载/操作自然重试
    void apiW
      .listWidgets()
      .then((list) => {
        setWidgets(list);
        setWidgetsError(false);
      })
      .catch(() => setWidgetsError(true));
  }, []);

  useEffect(() => void reload(), [reload]);
  useEffect(reloadWidgets, [reloadWidgets]);

  const quickRecord = async () => {
    if (category.trim() === "") {
      setError("分类必填（如：餐饮 / 运动 / 心情）");
      return;
    }
    setError(null);
    await api.quickFlow({
      category: category.trim(),
      ...(note.trim() !== "" ? { note: note.trim() } : {}),
      ...(value.trim() !== "" ? { value: Number(value) } : {}),
      ...(unit.trim() !== "" ? { unit: unit.trim() } : {}),
    });
    setCategory("");
    setNote("");
    setValue("");
    setUnit("");
    setQuickOpen(false);
    void reload();
  };

  if (!view) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-6">
        <p className="text-sm text-ink3">{error ?? "加载中…"}</p>
      </div>
    );
  }

  const weekday = ["日", "一", "二", "三", "四", "五", "六"][new Date().getDay()];

  // 统计卡口径 = 今天这一摊（逾期 / 今天截止 / 覆盖今天的未完成 + 今天完成的）
  const ymd = (ts: number): string => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const projection = view.plans.some((p) => p.status !== undefined);
  const todayPlans = projection
    ? view.plans.filter((p) => p.dropped !== true)
    : view.plans.filter(
        (p) =>
          (p.state !== "upcoming" && p.state !== "done") || (p.doneAt !== undefined && ymd(p.doneAt) === view.date),
      );
  const doneCount = todayPlans.filter((p) => p.done).length;

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      {/* 头部 */}
      <header className="mb-5 flex items-end justify-between">
        <div>
          <div className="text-xs text-ink3">
            {new Date().getFullYear()} 年 {new Date().getMonth() + 1} 月 {new Date().getDate()} 日 · 星期{weekday}
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">今天</h1>
        </div>
        <button
          className="rounded-lg bg-accent2 px-3.5 py-2 text-sm font-semibold text-white transition hover:opacity-90 active:scale-[0.98]"
          onClick={() => setQuickOpen(!quickOpen)}
        >
          ＋ 快速记录
        </button>
      </header>

      {/* 快速记录（按钮展开；不经模型直接落账） */}
      {quickOpen && (
        <div className="mb-5 rounded-xl border border-line bg-surface p-4">
          <div className="mb-2 text-sm text-ink2">快速记录 · 不经模型，直接落账</div>
          <div className="grid grid-cols-2 gap-2">
            <input
              className="rounded-lg border border-line bg-surface px-3 py-2.5 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
              placeholder="分类（必填，如：餐饮）"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            />
            <input
              className="rounded-lg border border-line bg-surface px-3 py-2.5 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
              placeholder="备注（如：午餐）"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            <input
              className="rounded-lg border border-line bg-surface px-3 py-2.5 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
              placeholder="数值"
              inputMode="decimal"
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            <input
              className="rounded-lg border border-line bg-surface px-3 py-2.5 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
              placeholder="单位（¥/分钟…）"
              value={unit}
              onChange={(e) => setUnit(e.target.value)}
            />
          </div>
          <div className="mt-3 flex items-center gap-3">
            <button
              className="rounded-lg bg-accent2 px-4 py-2 text-sm font-semibold text-white transition hover:opacity-90"
              onClick={() => void quickRecord()}
            >
              记一笔
            </button>
            <button className="text-sm text-ink3 transition hover:text-ink" onClick={() => setQuickOpen(false)}>
              收起
            </button>
            {error && <span className="text-sm text-warm">{error}</span>}
          </div>
        </div>
      )}

      {/* 做事区（任务流面板）：现在做 + 逾期/今天/本周/以后 + 习惯打卡 + 已完成 */}
      <FlowBoard view={view} reload={reload} />

      {/* 下面不再是待办，是"今天的账" */}
      <div className="mb-4 mt-1 flex items-center gap-3">
        <span className="text-[13px] font-semibold text-ink2">今天的账</span>
        <span className="h-px flex-1 bg-line" />
      </div>

      {/* 三统计卡（窄屏两列，第三张跨满行） */}
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3">
        <div className="rounded-xl border border-line bg-surface px-4 py-3">
          <div className="text-xs text-ink2">今日笔数</div>
          <div className="num mt-1 text-xl font-semibold text-ink">{view.flows.length}</div>
        </div>
        <div className="rounded-xl border border-line bg-surface px-4 py-3">
          <div className="text-xs text-ink2">计划完成</div>
          <div className="num mt-1 text-xl font-semibold text-ink">
            {doneCount}
            <span className="text-sm font-normal text-ink3">/{todayPlans.length}</span>
          </div>
        </div>
        <div className="col-span-2 rounded-xl border border-line bg-surface px-4 py-3 md:col-span-1">
          <div className="text-xs text-ink2">连续打卡</div>
          <div className="num mt-1 text-xl font-semibold text-warm">{view.streakDays} 天</div>
        </div>
      </div>

      {/* 我的卡片（2026-10-12 工作台化一期）：Agent/对话里建的配置驱动卡片——note 便签 | progress 进度；
          空态给一行行动引导（空态行动入口原则） */}
      {widgetsError ? (
        <div className="mb-5 rounded-xl border border-line bg-surface px-4 py-3 text-sm text-ink3">
          卡片加载失败，稍后重试
        </div>
      ) : widgets.length > 0 ? (
        <section className="mb-5">
          <h2 className="mb-2 text-sm font-semibold text-ink">我的卡片</h2>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {widgets.map((w) => (
              <WidgetCard key={w.id} widget={w} onChanged={reloadWidgets} />
            ))}
          </div>
        </section>
      ) : (
        <div className="mb-5 rounded-xl border border-dashed border-line bg-surface px-4 py-3 text-sm text-ink3">
          还没有自定义卡片——在对话里说一句（如「帮我建张读书进度卡，目标 300 页」），它就会出现在这里
        </div>
      )}

      {/* 今日记录 */}
      <section>
        <h2 className="mb-2 text-sm font-semibold text-ink">今日记录</h2>
        <div className="divide-y divide-line rounded-xl border border-line bg-surface">
          {view.flows.length === 0 && (
            <button
              className="w-full px-4 py-3.5 text-left text-sm text-accent transition hover:text-accent2"
              onClick={() => setQuickOpen(true)}
            >
              今天还没有记录——记第一笔，哪怕只是一句心情
            </button>
          )}
          {view.flows.map((flow) => (
            <div key={flow.seq} className="group flex items-center gap-3 px-4 py-3">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ background: catColor(flow.category) }}
                title={flow.category}
              />
              <div className="min-w-0 flex-1">
                <div className="whitespace-pre-wrap break-words text-[15px] text-ink">{flow.note ?? flow.category}</div>
                <div className="text-xs text-ink3">
                  {flow.category} · {hhmm(flow.time)}
                </div>
              </div>
              {flow.value !== undefined && (
                <span className="num text-[15px] font-medium text-ink">
                  {flow.value}
                  {flow.unit ?? ""}
                </span>
              )}
              <button
                className="shrink-0 text-xs text-ink3 opacity-0 transition group-hover:opacity-100 hover:text-warm"
                title="作废这一笔（留痕可审计）"
                onClick={async () => {
                  await api.voidRecord(flow.seq);
                  await reload();
                }}
              >
                作废
              </button>
            </div>
          ))}
        </div>
        {view.totalByCategory.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2 text-xs text-ink3">
            {view.totalByCategory.map((c) => (
              <span key={c.category} className="rounded-md bg-surface2 px-2 py-1">
                {c.category} 合计 <b className="num">{c.total}</b> · {c.count} 笔
              </span>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
