import { useCallback, useEffect, useState } from "react";
import { type JobLoose } from "../api";
import { useI18n } from "../i18n";
import { Toggle } from "../ui";
import { seamErrorText, seamFetch } from "./PlanRow";

/** 运行终态的中文短标（原始枚举原样兜底） */
const STATUS_LABEL: Record<string, string> = {
  running: "执行中",
  ok: "已完成",
  partial: "部分成功",
  failed: "失败",
  pending_review: "待确认",
};

/** 定时简报页：任务列表 + 启用开关 + 手动跑一次；网关未实现 /api/jobs 时明确提示并禁用操作。 */
export function Jobs() {
  const { t } = useI18n();
  const [jobs, setJobs] = useState<JobLoose[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [unready, setUnready] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const list = await seamFetch<JobLoose[]>("/api/jobs");
      setJobs(list);
      setUnready(null);
    } catch (e) {
      setJobs([]);
      setUnready(seamErrorText(e));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const toggle = async (job: JobLoose) => {
    if (unready !== null) return;
    try {
      await seamFetch<JobLoose>(`/api/jobs/${encodeURIComponent(job.jobId)}/enable`, {
        method: "POST",
        body: JSON.stringify({ enabled: !job.enabled }),
      });
      await reload();
    } catch (e) {
      setMessage(`切换失败：${seamErrorText(e)}`);
    }
  };

  const runOnce = async (job: JobLoose) => {
    if (busyId !== null || unready !== null) return;
    setBusyId(job.jobId);
    setMessage(null);
    try {
      const finished = await seamFetch<{ status: string; errorCode: string | null }>(
        `/api/jobs/${encodeURIComponent(job.jobId)}/run`,
        { method: "POST" },
      );
      const status = STATUS_LABEL[finished.status] ?? finished.status;
      setMessage(`已跑完：${status}${finished.errorCode ? `（${finished.errorCode}）` : ""}`);
      await reload();
    } catch (e) {
      setMessage(`执行失败：${seamErrorText(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      <header className="mb-5">
        <div className="text-xs text-ink3">到点自动整理简报，也可随时手动跑一次</div>
        <h1 className="text-2xl font-semibold tracking-tight text-ink">定时简报</h1>
      </header>

      {unready !== null && (
        <div className="mb-4 rounded-lg border border-warm bg-surface px-3 py-2 text-sm text-warm">
          {t("im.qq.gatewayDown")} · 后端未就绪：Python 网关尚未实现 /api/jobs（{unready}）。定时简报暂不可用。
        </div>
      )}

      {message && <p className="mb-4 text-sm text-ink3">{message}</p>}

      {unready === null && jobs.length === 0 && <p className="text-sm text-ink3">（还没有定时简报任务）</p>}

      <fieldset disabled={unready !== null} className="min-w-0">
        <div className="space-y-1.5">
          {jobs.map((job) => (
            <div
              key={job.jobId}
              className={`flex items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3 ${job.enabled ? "" : "opacity-70"}`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-[15px] text-ink">{job.title}</span>
                  {job.requireReview && (
                    <span
                      className="shrink-0 rounded bg-warm/10 px-1.5 py-0.5 text-[10px] font-medium text-warm"
                      title="产出需确认后才算定稿"
                    >
                      待确认
                    </span>
                  )}
                </div>
                <div className="mt-0.5 truncate text-xs text-ink3">产出目录：{job.outputDir}</div>
              </div>
              <button
                type="button"
                disabled={busyId !== null || unready !== null}
                onClick={() => void runOnce(job)}
                className="shrink-0 rounded-lg bg-accent2 px-3.5 py-2 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
              >
                {busyId === job.jobId ? "执行中…" : "手动跑一次"}
              </button>
              <Toggle
                checked={job.enabled}
                label={`启用「${job.title}」`}
                title={job.enabled ? "停用" : "启用"}
                onChange={() => void toggle(job)}
              />
            </div>
          ))}
        </div>
      </fieldset>
    </div>
  );
}
