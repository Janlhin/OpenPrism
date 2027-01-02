import { useEffect, useState } from "react";
import {
  apiW,
  type NotePayloadLoose,
  type PlanPayloadLoose,
  type PlanStatusLoose,
  type ProgressPayloadLoose,
  type WidgetLoose,
  type WidgetRefLoose,
} from "../api";
import { normalizeGatewayPlan, seamErrorText, seamFetch } from "../pages/PlanRow";
import { useFeedback } from "./ui";

// 计划四态标签（与 PlanRow.tsx 同口径）；plan 卡只读展示，状态切换走计划本身的状态接口
const PLAN_STATUS_LABELS: Record<PlanStatusLoose, string> = {
  todo: "待办",
  in_progress: "进行中",
  testing: "测试中",
  done: "完成",
};

/** 我的卡片（2026-10-12 工作台化一期）：Agent/对话里建的配置驱动小卡——note 便签 | progress 进度 | plan 引用。
 *  note/progress 就地编辑/删除（Agent 工具之外的另一更新通道，手机 web 上不必开对话就能推进度）；
 *  plan 只展示实时引用面，状态切换走计划本身的状态接口。
 *  2026-12-12（issue #13 收敛）：卡片本体从今天页挪到「我的卡片」二级页，卡片组件两处复用，抽出成件。 */
export function WidgetCard({ widget, onChanged }: { widget: WidgetLoose; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refFallback, setRefFallback] = useState<WidgetRefLoose | null>(null);
  const { toast, confirm } = useFeedback();
  // 网关 GET /api/widgets 不派生 plan 卡引用面，按 payload.planId 从 /api/today 的计划投影补全
  const planId = widget.kind === "plan" ? (widget.payload as PlanPayloadLoose).planId : undefined;
  useEffect(() => {
    if (widget.kind !== "plan" || widget.ref !== undefined || planId === undefined || planId === "") return;
    let alive = true;
    void seamFetch<{ date: string; plans: unknown[] }>("/api/today")
      .then((today) => {
        if (!alive) return;
        const found = (today.plans ?? [])
          .map((p) => normalizeGatewayPlan(p, today.date))
          .find((p) => p.planId === planId);
        setRefFallback(
          found !== undefined
            ? {
                planId: found.planId,
                title: found.title,
                status: (found.status ?? "todo") as PlanStatusLoose,
                dropped: found.dropped === true,
                ...(found.dueDate !== undefined ? { dueDate: found.dueDate } : {}),
              }
            : null,
        );
      })
      .catch(() => {
        /* 引用解析失败保持「不存在」提示，不弹窗打断 */
      });
    return () => {
      alive = false;
    };
  }, [widget.kind, widget.ref, planId]);

  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
      onChanged();
    } catch (e) {
      toast(seamErrorText(e), "error");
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
          void confirm({ message: `删除卡片「${widget.title}」？`, danger: true }).then((ok) => {
            if (ok) void run(() => apiW.deleteWidget(widget.id));
          });
        }}
      >
        删除
      </button>
    </div>
  );

  if (widget.kind === "plan") {
    // 引用型卡片：只显示卡片标题与实时解析出的计划标题/状态/截止日；不就地改状态、不存任务副本
    const ref = widget.ref ?? refFallback;
    return (
      <div className="rounded-xl border border-line bg-surface px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 truncate text-sm font-medium text-ink">{widget.title}</div>
          {actions}
        </div>
        {ref ? (
          <div className="mt-1.5">
            <div className="truncate text-base text-ink2">{ref.title}</div>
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
          <p className="mt-1.5 whitespace-pre-wrap break-words text-base text-ink2">{payload.text}</p>
        )}
      </div>
    );
  }

  const payload = widget.payload as ProgressPayloadLoose;
  const pct = payload.target > 0 ? Math.max(0, Math.min(100, Math.round((payload.value / payload.target) * 100))) : 0;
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
              void run(() =>
                apiW.updateWidget(widget.id, { payload: { ...payload, value: Math.max(0, payload.value - step) } }),
              )
            }
          >
            −
          </button>
          <button
            disabled={busy}
            className="num h-7 w-7 rounded-full border border-line text-sm text-ink transition hover:border-accent hover:text-accent disabled:opacity-50"
            onClick={() =>
              void run(() => apiW.updateWidget(widget.id, { payload: { ...payload, value: payload.value + step } }))
            }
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
        className="w-full rounded-lg border border-line bg-surface2 px-3 py-2 text-sm text-ink focus:border-accent"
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
        className="num w-20 rounded-md border border-line bg-surface2 px-2 py-1 text-sm text-ink focus:border-accent"
      />
      <span className="text-sm text-ink3">/</span>
      <input
        value={target}
        onChange={(e) => setTarget(e.target.value)}
        className="num w-20 rounded-md border border-line bg-surface2 px-2 py-1 text-sm text-ink focus:border-accent"
      />
      <input
        value={unit}
        onChange={(e) => setUnit(e.target.value)}
        placeholder="单位"
        maxLength={20}
        className="w-16 rounded-md border border-line bg-surface2 px-2 py-1 text-sm text-ink focus:border-accent"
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
