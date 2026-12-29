import { useCallback, useEffect, useState } from "react";
import { apiJ, type JobLoose } from "../api";
import { Toggle } from "../ui";

/** 运行终态的中文短标（原始枚举原样兜底） */
const STATUS_LABEL: Record<string, string> = {
  running: "执行中",
  ok: "已完成",
  partial: "部分成功",
  failed: "失败",
  pending_review: "待确认",
};

/** 定时简报页（最小版）：任务列表 + 启用开关 + 手动跑一次；沿用 accent/warm 主题，不暴露时区。 */
export function Jobs() {
  const [jobs, setJobs] = useState<JobLoose[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setJobs(await apiJ.listJobs());
  }, []);

  useEffect(() => {
    void reload().catch(() => undefined);
  }, [reload]);

  const toggle = async (job: JobLoose) => {
    try {
      await apiJ.setEnabled(job.jobId, !job.enabled);
      await reload();
    } catch (e) {
      setMessage(`切换失败：${(e as Error).message}`);
    }
  };

  const runOnce = async (job: JobLoose) => {
    if (busyId) return;
    setBusyId(job.jobId);
    setMessage(null);
    try {
      const finished = await apiJ.runJob(job.jobId);
      const status = STATUS_LABEL[finished.status] ?? finished.status;
      setMessage(`已跑完：${status}${finished.errorCode ? `（${finished.errorCode}）` : ""}`);
      await reload();
    } catch (e) {
      setMessage(`执行失败：${(e as Error).message}`);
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

      {message && <p className="mb-4 text-sm text-ink3">{message}</p>}

      {jobs.length === 0 && <p className="text-sm text-ink3">（还没有定时简报任务）</p>}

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
              disabled={busyId !== null}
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
    </div>
  );
}
