import { useEffect, useRef, useState } from "react";
import { apiSync, type SyncOverview, type SyncRemoteView } from "../api";

const inputCls =
  "w-full rounded-lg border border-line bg-surface px-3 py-2.5 font-mono text-[15px] text-ink outline-none transition focus:border-accent focus:ring-2 focus:ring-accent3";

/** 错误 / URL 之外的长文案截断：后端回的错误串照样可能很长，超过就加省略号 */
const MAX_ERR = 120;
function clip(text: string | null | undefined, max = MAX_ERR): string {
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function fmtTs(ts: number | null): string {
  return ts === null ? "从未同步" : new Date(ts).toLocaleString();
}

/** Token 只展示末四位掩码；完整值前端任何地方都不落、不打印 */
function maskedToken(last4: string): string {
  return last4 ? `****${last4}` : "未配置";
}

interface SettingsForm {
  repoDir: string;
  branch: string;
  authorName: string;
  authorEmail: string;
  enabled: boolean;
}

interface RemoteForm {
  open: boolean;
  editingId: string | null;
  name: string;
  url: string;
  branch: string;
  authUser: string;
  token: string;
  enabled: boolean;
}

const EMPTY_REMOTE: RemoteForm = {
  open: false,
  editingId: null,
  name: "",
  url: "",
  branch: "",
  authUser: "",
  token: "",
  enabled: true,
};

type PushState = "pending" | "running" | "ok" | "fail";
type DangerKind = "force" | "pull" | "apply";

/**
 * Git 同步面板（2026-12-08）：挂在「模型接入」设置页里，不另开页面。
 * 顺序固定：概览（只读结论）→ 仓库设置 → 远端编辑 → 一键同步 → 危险动作。
 * 推送按远端各自独立状态机，不用一个全局 busy 把整页锁到最后。
 */
export function SyncPanel() {
  const [overview, setOverview] = useState<SyncOverview | null>(null);
  const [settings, setSettings] = useState<SettingsForm>({
    repoDir: "",
    branch: "",
    authorName: "",
    authorEmail: "",
    enabled: false,
  });
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsMsg, setSettingsMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [remoteForm, setRemoteForm] = useState<RemoteForm>(EMPTY_REMOTE);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteMsg, setRemoteMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);

  const [pushStates, setPushStates] = useState<Record<string, { state: PushState; error?: string }>>({});
  const [commitPhase, setCommitPhase] = useState<"idle" | "committing" | "pushing" | "done">("idle");
  const [commitMsg, setCommitMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [arming, setArming] = useState<DangerKind | null>(null);
  const [dangerBusy, setDangerBusy] = useState<DangerKind | null>(null);
  const [dangerMsg, setDangerMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // 仓库设置表单只在首次概览回来时播种一次；之后以用户填的为准，避免刷新覆盖正在编辑的内容
  const settingsSeeded = useRef(false);

  const reload = () => {
    apiSync
      .syncOverview()
      .then((o) => {
        setOverview(o);
        if (!settingsSeeded.current) {
          settingsSeeded.current = true;
          setSettings({
            repoDir: o.repoDir,
            branch: o.branch,
            authorName: o.authorName,
            authorEmail: o.authorEmail,
            enabled: o.enabled,
          });
        }
      })
      .catch(() => undefined);
  };

  useEffect(reload, []);

  const enabledRemotes = overview?.remotes.filter((r) => r.enabled) ?? [];

  const saveSettings = async () => {
    setSettingsBusy(true);
    setSettingsMsg(null);
    try {
      await apiSync.saveSyncSettings({
        repoDir: settings.repoDir.trim(),
        branch: settings.branch.trim(),
        authorName: settings.authorName.trim(),
        authorEmail: settings.authorEmail.trim(),
        enabled: settings.enabled,
      });
      setSettingsMsg({ ok: true, text: "仓库设置已保存" });
      reload();
    } catch (e) {
      setSettingsMsg({ ok: false, text: `保存失败：${clip((e as Error).message)}` });
    } finally {
      setSettingsBusy(false);
    }
  };

  const openCreateRemote = () => setRemoteForm({ ...EMPTY_REMOTE, open: true });
  const openEditRemote = (r: SyncRemoteView) =>
    setRemoteForm({
      open: true,
      editingId: r.id,
      name: r.name,
      url: r.url,
      branch: r.branch,
      authUser: r.authUser,
      token: "",
      enabled: r.enabled,
    });
  const closeRemoteForm = () => setRemoteForm(EMPTY_REMOTE);

  const saveRemote = async () => {
    setRemoteBusy(true);
    setRemoteMsg(null);
    try {
      await apiSync.saveSyncRemote({
        ...(remoteForm.editingId !== null ? { id: remoteForm.editingId } : {}),
        name: remoteForm.name.trim(),
        url: remoteForm.url.trim(),
        branch: remoteForm.branch.trim(),
        authUser: remoteForm.authUser.trim(),
        // Token 留空 = 不修改已存 Token；非空才随表单提交
        ...(remoteForm.token.trim() !== "" ? { token: remoteForm.token.trim() } : {}),
        enabled: remoteForm.enabled,
      });
      setRemoteMsg({ ok: true, text: remoteForm.editingId !== null ? "远端已更新" : "远端已新增" });
      closeRemoteForm();
      reload();
    } catch (e) {
      setRemoteMsg({ ok: false, text: `保存失败：${clip((e as Error).message)}` });
    } finally {
      setRemoteBusy(false);
    }
  };

  const testRemote = async (r: SyncRemoteView) => {
    setTestingId(r.id);
    setRemoteMsg(null);
    try {
      const res = await apiSync.testSyncRemote(r.id);
      setRemoteMsg(
        res.ok
          ? { ok: true, text: `${r.name} 连接成功` }
          : { ok: false, text: `${r.name} 连接失败：${clip(res.error)}` },
      );
    } catch (e) {
      setRemoteMsg({ ok: false, text: `${r.name} 连接失败：${clip((e as Error).message)}` });
    } finally {
      setTestingId(null);
    }
  };

  const removeRemote = async (r: SyncRemoteView) => {
    if (!window.confirm(`删除远端 ${r.name}？删除后不再向它推送。`)) return;
    try {
      await apiSync.deleteSyncRemote(r.id);
      reload();
    } catch (e) {
      setRemoteMsg({ ok: false, text: `删除失败：${clip((e as Error).message)}` });
    }
  };

  /** 一键同步：先本机提交，再对所有启用远端并行 push；每端独立状态，最后整体刷一次概览 */
  const runOneClick = async () => {
    if (overview === null) return;
    setCommitPhase("committing");
    setCommitMsg(null);
    try {
      const committed = await apiSync.syncCommit();
      setCommitMsg(
        committed.noChanges
          ? { ok: true, text: "没有需要提交的改动，直接推送。" }
          : { ok: true, text: committed.sha ? `已提交 ${committed.sha.slice(0, 7)}` : "已提交。" },
      );
    } catch (e) {
      setCommitPhase("idle");
      setCommitMsg({ ok: false, text: `提交失败：${clip((e as Error).message)}` });
      return;
    }

    setCommitPhase("pushing");
    const initial: Record<string, { state: PushState }> = {};
    for (const r of enabledRemotes) initial[r.id] = { state: "pending" };
    setPushStates(initial);

    await Promise.allSettled(
      enabledRemotes.map(async (r) => {
        setPushStates((prev) => ({ ...prev, [r.id]: { state: "running" } }));
        try {
          const res = await apiSync.syncPush(r.id, {});
          if (res.ok) {
            setPushStates((prev) => ({ ...prev, [r.id]: { state: "ok" } }));
          } else {
            setPushStates((prev) => ({ ...prev, [r.id]: { state: "fail", error: clip(res.error) } }));
          }
        } catch (e) {
          setPushStates((prev) => ({ ...prev, [r.id]: { state: "fail", error: clip((e as Error).message) } }));
        }
      }),
    );

    setCommitPhase("done");
    reload();
  };

  /** 危险动作 1：强制推送（force）到全部启用远端，覆盖远端历史 */
  const runForcePush = async () => {
    if (enabledRemotes.length === 0) {
      setDangerMsg({ ok: false, text: "没有启用的远端，无处强制推送。" });
      return;
    }
    setDangerBusy("force");
    setDangerMsg(null);
    const initial: Record<string, { state: PushState }> = {};
    for (const r of enabledRemotes) initial[r.id] = { state: "pending" };
    setPushStates(initial);

    await Promise.allSettled(
      enabledRemotes.map(async (r) => {
        setPushStates((prev) => ({ ...prev, [r.id]: { state: "running" } }));
        try {
          const res = await apiSync.syncPush(r.id, { force: true, confirm: true });
          if (res.ok) {
            setPushStates((prev) => ({ ...prev, [r.id]: { state: "ok" } }));
          } else {
            setPushStates((prev) => ({ ...prev, [r.id]: { state: "fail", error: clip(res.error) } }));
          }
        } catch (e) {
          setPushStates((prev) => ({ ...prev, [r.id]: { state: "fail", error: clip((e as Error).message) } }));
        }
      }),
    );

    setArming(null);
    setDangerBusy(null);
    reload();
  };

  /** 危险动作 2：拉取远端；可能覆盖本机未提交改动 */
  const runPull = async () => {
    setDangerBusy("pull");
    setDangerMsg(null);
    try {
      const res = await apiSync.syncPull({ confirm: true });
      setDangerMsg(res.ok ? { ok: true, text: "拉取完成。" } : { ok: false, text: `拉取失败：${clip(res.error)}` });
    } catch (e) {
      setDangerMsg({ ok: false, text: `拉取失败：${clip((e as Error).message)}` });
    } finally {
      setArming(null);
      setDangerBusy(null);
      reload();
    }
  };

  /** 危险动作 3：把远端数据整份应用回本机，本机未提交改动会被覆盖 */
  const runApply = async () => {
    setDangerBusy("apply");
    setDangerMsg(null);
    try {
      const res = await apiSync.syncApply();
      if (res.ok) {
        const imp = res.imported;
        const summary = imp
          ? `导入：会话 ${imp.conversations} · 任务 ${imp.tasks} · 任务运行 ${imp.taskRuns} · 记忆条目 ${imp.memoryItems} · 主题 ${imp.topics}`
          : "";
        setDangerMsg({ ok: true, text: `远端数据已应用到本机。${summary ? ` ${summary}。` : ""}` });
      } else {
        setDangerMsg({ ok: false, text: `应用失败：${clip(res.error)}` });
      }
    } catch (e) {
      setDangerMsg({ ok: false, text: `应用失败：${clip((e as Error).message)}` });
    } finally {
      setArming(null);
      setDangerBusy(null);
      reload();
    }
  };

  const pushStateOf = (id: string): { state: PushState; error?: string } | undefined => pushStates[id];

  const pushStatusText = (id: string, name: string): string => {
    const s = pushStateOf(id);
    if (!s) return "";
    switch (s.state) {
      case "pending":
        return "待推送";
      case "running":
        return "推送中…";
      case "ok":
        return `${name} 推送成功`;
      case "fail":
        return `${name} 推送失败：${s.error ?? "未知错误"}`;
    }
  };

  return (
    <section className="mt-6 space-y-4">
      {/* 1. 同步概览（只读，先给结论） */}
      <div className="rounded-xl border border-line bg-surface p-4">
        <div className="text-sm font-semibold text-ink">Git 同步 · 概览</div>
        <p className="mt-1 text-xs leading-relaxed text-ink3">
          仓库在哪、干不干净、各远端最近一次跑得怎么样；下面的设置和列表在卡片后方。
        </p>
        {overview === null ? (
          <p className="mt-3 text-xs text-ink3">加载中…</p>
        ) : (
          <>
            <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-xs text-ink3">仓库路径</dt>
                <dd className="mt-0.5 truncate font-mono text-ink">{overview.repoDir || "未设置"}</dd>
              </div>
              <div>
                <dt className="text-xs text-ink3">分支</dt>
                <dd className="mt-0.5 text-ink">{overview.branch || "—"}</dd>
              </div>
              <div>
                <dt className="text-xs text-ink3">未提交改动</dt>
                <dd className={`mt-0.5 ${overview.dirty ? "text-warm" : "text-ink"}`}>
                  {overview.dirty ? "有未提交改动" : "工作区干净"}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-ink3">上次同步</dt>
                <dd className="mt-0.5 text-ink">{fmtTs(overview.lastSyncTs)}</dd>
              </div>
            </dl>

            <div className="mt-3 space-y-2">
              {overview.remotes.map((r) => (
                <div key={r.id} className="rounded-xl border border-line bg-surface2 px-3.5 py-3">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-semibold text-ink">{r.name}</span>
                    <span
                      className={`shrink-0 rounded-full px-1.5 py-0.5 text-[11px] ${
                        r.enabled ? "bg-accent3 text-accent" : "bg-surface text-ink3"
                      }`}
                    >
                      {r.enabled ? "启用" : "停用"}
                    </span>
                  </div>
                  <div className="mt-0.5 truncate font-mono text-xs text-ink3" title={r.url}>
                    {r.url}
                  </div>
                  <div className="mt-1 text-xs text-ink2">
                    {r.lastOk === null ? "尚未跑过" : r.lastOk ? "最近一次成功" : `最近失败：${clip(r.lastError)}`}
                    {r.lastTs !== null && ` · ${fmtTs(r.lastTs)}`}
                  </div>
                  <div className="mt-0.5 text-xs text-ink3">
                    {r.ahead !== null && `领先 ${r.ahead} 个提交`}
                    {r.ahead !== null && r.behind !== null && " · "}
                    {r.behind !== null && `落后 ${r.behind} 个提交`}
                    {r.hasUnpushed && (r.ahead !== null || r.behind !== null) && " · "}
                    {r.hasUnpushed && "有未推送的本地提交"}
                  </div>
                </div>
              ))}
              {overview.remotes.length === 0 && (
                <div className="rounded-xl border border-dashed border-line px-4 py-3 text-center text-xs text-ink3">
                  还没有配置远端，先在下方「远端列表」新增一个。
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* 2. 仓库设置表单 */}
      <form
        className="space-y-4 rounded-xl border border-line bg-surface p-4"
        onSubmit={(e) => {
          e.preventDefault();
          void saveSettings();
        }}
      >
        <div className="text-sm font-semibold text-ink">仓库设置</div>
        <div>
          <label className="mb-1.5 block text-sm font-medium text-ink" htmlFor="sync-repo-dir">
            仓库目录
          </label>
          <input
            id="sync-repo-dir"
            className={inputCls}
            placeholder="本机数据仓库所在目录"
            value={settings.repoDir}
            onChange={(e) => setSettings({ ...settings, repoDir: e.target.value })}
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1.5 block text-sm font-medium text-ink" htmlFor="sync-branch">
              分支
            </label>
            <input
              id="sync-branch"
              className={inputCls}
              placeholder="main"
              value={settings.branch}
              onChange={(e) => setSettings({ ...settings, branch: e.target.value })}
            />
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-medium text-ink" htmlFor="sync-author-name">
              提交作者名
            </label>
            <input
              id="sync-author-name"
              className={inputCls}
              placeholder="cjl"
              value={settings.authorName}
              onChange={(e) => setSettings({ ...settings, authorName: e.target.value })}
            />
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-medium text-ink" htmlFor="sync-author-email">
              提交作者邮箱
            </label>
            <input
              id="sync-author-email"
              className={inputCls}
              placeholder="you@example.com"
              value={settings.authorEmail}
              onChange={(e) => setSettings({ ...settings, authorEmail: e.target.value })}
            />
          </div>
          <label className="flex cursor-pointer items-end gap-2.5 pb-2.5">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent2)]"
              checked={settings.enabled}
              onChange={(e) => setSettings({ ...settings, enabled: e.target.checked })}
            />
            <span className="text-sm font-medium text-ink">启用 Git 同步</span>
          </label>
        </div>
        <div className="flex gap-2">
          <button
            type="submit"
            disabled={settingsBusy}
            className="rounded-lg bg-accent2 px-4 py-2.5 text-[15px] font-semibold text-white transition hover:opacity-90 active:scale-[0.99] disabled:opacity-60"
          >
            {settingsBusy ? "保存中…" : "保存仓库设置"}
          </button>
        </div>
        {settingsMsg && <p className={`text-sm ${settingsMsg.ok ? "text-accent" : "text-warm"}`}>{settingsMsg.text}</p>}
      </form>

      {/* 3. 远端编辑 */}
      <div className="rounded-xl border border-line bg-surface p-4">
        <div className="text-sm font-semibold text-ink">远端列表</div>
        <div className="mt-3 space-y-2">
          {(overview?.remotes ?? []).map((r) => (
            <div
              key={r.id}
              className="flex items-center justify-between gap-3 rounded-xl border border-line bg-surface2 p-3.5"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-semibold text-ink">{r.name}</span>
                  <span className="shrink-0 font-mono text-xs text-ink3">{maskedToken(r.tokenLast4)}</span>
                </div>
                <div className="mt-0.5 truncate font-mono text-xs text-ink3" title={r.url}>
                  {r.url}
                  {r.branch && ` · ${r.branch}`}
                  {r.authUser && ` · ${r.authUser}`}
                </div>
              </div>
              <div className="flex shrink-0 gap-1.5">
                <button
                  type="button"
                  disabled={testingId !== null}
                  className="rounded-lg border border-accent px-2.5 py-1.5 text-xs font-medium text-accent transition hover:bg-accent3 disabled:opacity-60"
                  onClick={() => void testRemote(r)}
                >
                  {testingId === r.id ? "测试中…" : "测试连通"}
                </button>
                <button
                  type="button"
                  disabled={remoteBusy}
                  className="rounded-lg border border-line px-2.5 py-1.5 text-xs text-ink2 transition hover:text-ink disabled:opacity-60"
                  onClick={() => openEditRemote(r)}
                >
                  编辑
                </button>
                <button
                  type="button"
                  disabled={remoteBusy}
                  className="rounded-lg border border-line px-2.5 py-1.5 text-xs text-warm transition hover:bg-warm/10 disabled:opacity-60"
                  onClick={() => void removeRemote(r)}
                >
                  删除
                </button>
              </div>
            </div>
          ))}
          {(overview?.remotes ?? []).length === 0 && (
            <div className="rounded-xl border border-dashed border-line px-4 py-3 text-center text-xs text-ink3">
              还没有远端。
            </div>
          )}
        </div>

        {!remoteForm.open && (
          <button
            type="button"
            disabled={remoteBusy}
            className="mt-3 w-full rounded-xl border border-dashed border-line px-4 py-3 text-sm font-medium text-ink2 transition hover:border-accent hover:text-ink disabled:opacity-60"
            onClick={openCreateRemote}
          >
            ＋ 新增远端
          </button>
        )}

        {remoteForm.open && (
          <form
            className="mt-3 space-y-4 rounded-xl border border-line bg-surface2 p-4"
            onSubmit={(e) => {
              e.preventDefault();
              void saveRemote();
            }}
          >
            <div className="text-sm font-semibold text-ink">
              {remoteForm.editingId !== null ? "编辑远端" : "新增远端"}
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium text-ink" htmlFor="remote-name">
                名称
              </label>
              <input
                id="remote-name"
                className={inputCls}
                placeholder="origin"
                value={remoteForm.name}
                onChange={(e) => setRemoteForm({ ...remoteForm, name: e.target.value })}
              />
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium text-ink" htmlFor="remote-url">
                URL
              </label>
              <input
                id="remote-url"
                className={inputCls}
                placeholder="https://github.com/you/repo.git"
                value={remoteForm.url}
                onChange={(e) => setRemoteForm({ ...remoteForm, url: e.target.value })}
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-sm font-medium text-ink" htmlFor="remote-branch">
                  分支（可空）
                </label>
                <input
                  id="remote-branch"
                  className={inputCls}
                  placeholder="留空 = 跟随远端默认分支"
                  value={remoteForm.branch}
                  onChange={(e) => setRemoteForm({ ...remoteForm, branch: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-medium text-ink" htmlFor="remote-auth-user">
                  认证用户名
                </label>
                <input
                  id="remote-auth-user"
                  className={inputCls}
                  placeholder="留空 = 不填用户名"
                  value={remoteForm.authUser}
                  onChange={(e) => setRemoteForm({ ...remoteForm, authUser: e.target.value })}
                />
              </div>
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium text-ink" htmlFor="remote-token">
                Token{" "}
                {remoteForm.editingId !== null && <span className="font-normal text-ink3">（留空 = 不修改）</span>}
              </label>
              <input
                id="remote-token"
                type="password"
                autoComplete="off"
                className={inputCls}
                placeholder={
                  overview?.remotes.find((r) => r.id === remoteForm.editingId)?.tokenLast4
                    ? `****${overview.remotes.find((r) => r.id === remoteForm.editingId)?.tokenLast4}`
                    : "ghp_…"
                }
                value={remoteForm.token}
                onChange={(e) => setRemoteForm({ ...remoteForm, token: e.target.value })}
              />
            </div>
            <label className="flex cursor-pointer items-center gap-2.5">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent2)]"
                checked={remoteForm.enabled}
                onChange={(e) => setRemoteForm({ ...remoteForm, enabled: e.target.checked })}
              />
              <span className="text-sm font-medium text-ink">启用该远端</span>
            </label>
            <div className="flex gap-2">
              <button
                type="submit"
                disabled={remoteBusy}
                className="rounded-lg bg-accent2 px-4 py-2.5 text-[15px] font-semibold text-white transition hover:opacity-90 active:scale-[0.99] disabled:opacity-60"
              >
                {remoteBusy ? "保存中…" : "保存远端"}
              </button>
              <button
                type="button"
                disabled={remoteBusy}
                className="rounded-lg border border-line bg-surface px-4 py-2.5 text-[15px] font-medium text-ink transition hover:bg-surface2 disabled:opacity-60"
                onClick={closeRemoteForm}
              >
                取消
              </button>
            </div>
          </form>
        )}
        {remoteMsg && <p className={`mt-3 text-sm ${remoteMsg.ok ? "text-accent" : "text-warm"}`}>{remoteMsg.text}</p>}
      </div>

      {/* 4. 一键同步：先 commit，再逐端并行 push，每端独立状态 */}
      <div className="rounded-xl border border-line bg-surface p-4">
        <div className="text-sm font-semibold text-ink">一键同步</div>
        <p className="mt-1 text-xs leading-relaxed text-ink3">
          先把本机改动提交成一个 commit，再并行推到所有启用的远端；每端单独显示成功或失败，一端卡住不会堵住其他端。
        </p>
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            disabled={overview === null || commitPhase === "committing" || commitPhase === "pushing"}
            className="rounded-lg bg-accent2 px-4 py-2.5 text-[15px] font-semibold text-white transition hover:opacity-90 active:scale-[0.99] disabled:opacity-60"
            onClick={() => void runOneClick()}
          >
            {commitPhase === "committing"
              ? "提交中…"
              : commitPhase === "pushing"
                ? "推送中…"
                : "提交并推送全部启用远端"}
          </button>
        </div>
        {commitMsg && <p className={`mt-2 text-sm ${commitMsg.ok ? "text-accent" : "text-warm"}`}>{commitMsg.text}</p>}
        {enabledRemotes.length > 0 && (
          <div className="mt-3 space-y-1.5">
            {enabledRemotes.map((r) => {
              const s = pushStateOf(r.id);
              const cls =
                s?.state === "fail"
                  ? "text-warm"
                  : s?.state === "ok"
                    ? "text-accent"
                    : s?.state === "running"
                      ? "text-ink2"
                      : "text-ink3";
              return (
                <div key={r.id} className={`text-xs ${cls}`}>
                  {pushStatusText(r.id, r.name)}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 5. 危险动作：三个都要就地二次确认，确认文案写清后果 */}
      <div className="rounded-xl border border-line bg-surface p-4">
        <div className="text-sm font-semibold text-ink">危险动作</div>
        <p className="mt-1 text-xs leading-relaxed text-ink3">
          下面三个动作都可能覆盖或冲掉已有内容，点一次只是进入确认状态，第二次才真正执行。
        </p>

        <div className="mt-3 space-y-3">
          {/* 强制推送 */}
          <div className="rounded-xl border border-line bg-surface2 p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-sm font-medium text-ink">强制推送</div>
                <p className="mt-0.5 text-xs leading-relaxed text-ink3">
                  用本机分支覆盖远端历史；其他设备或协作者推上去的提交可能被冲掉。
                </p>
              </div>
              {arming !== "force" ? (
                <button
                  type="button"
                  disabled={dangerBusy !== null}
                  className="shrink-0 rounded-lg border border-warm px-3 py-1.5 text-xs font-medium text-warm transition hover:bg-warm/10 disabled:opacity-60"
                  onClick={() => setArming("force")}
                >
                  强制推送
                </button>
              ) : (
                <button
                  type="button"
                  disabled={dangerBusy !== null}
                  className="shrink-0 rounded-lg bg-warm px-3 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
                  onClick={() => void runForcePush()}
                >
                  {dangerBusy === "force" ? "执行中…" : "确认覆盖远端历史"}
                </button>
              )}
            </div>
            {arming === "force" && (
              <div className="mt-2 flex items-center gap-2">
                <p className="flex-1 text-xs leading-relaxed text-warm">
                  确认要强制推送到全部 {enabledRemotes.length}{" "}
                  个启用远端？远端历史会被本机版本覆盖，被冲掉的提交不容易找回。
                </p>
                <button
                  type="button"
                  disabled={dangerBusy !== null}
                  className="shrink-0 rounded-lg border border-line px-2.5 py-1.5 text-xs text-ink2 transition hover:text-ink disabled:opacity-60"
                  onClick={() => setArming(null)}
                >
                  取消
                </button>
              </div>
            )}
          </div>

          {/* 拉取 */}
          <div className="rounded-xl border border-line bg-surface2 p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-sm font-medium text-ink">拉取远端</div>
                <p className="mt-0.5 text-xs leading-relaxed text-ink3">
                  从远端拉取最新内容；本机有未提交改动时，可能被覆盖或产生冲突。
                </p>
              </div>
              {arming !== "pull" ? (
                <button
                  type="button"
                  disabled={dangerBusy !== null}
                  className="shrink-0 rounded-lg border border-warm px-3 py-1.5 text-xs font-medium text-warm transition hover:bg-warm/10 disabled:opacity-60"
                  onClick={() => setArming("pull")}
                >
                  拉取
                </button>
              ) : (
                <button
                  type="button"
                  disabled={dangerBusy !== null}
                  className="shrink-0 rounded-lg bg-warm px-3 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
                  onClick={() => void runPull()}
                >
                  {dangerBusy === "pull" ? "执行中…" : "确认覆盖本地未提交改动"}
                </button>
              )}
            </div>
            {arming === "pull" && (
              <div className="mt-2 flex items-center gap-2">
                <p className="flex-1 text-xs leading-relaxed text-warm">
                  确认拉取？本机还没提交的改动可能被远端内容覆盖，建议先在上方一键同步里提交保存。
                </p>
                <button
                  type="button"
                  disabled={dangerBusy !== null}
                  className="shrink-0 rounded-lg border border-line px-2.5 py-1.5 text-xs text-ink2 transition hover:text-ink disabled:opacity-60"
                  onClick={() => setArming(null)}
                >
                  取消
                </button>
              </div>
            )}
          </div>

          {/* 应用远端到本机 */}
          <div className="rounded-xl border border-line bg-surface2 p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-sm font-medium text-ink">远端数据应用回本机</div>
                <p className="mt-0.5 text-xs leading-relaxed text-ink3">
                  把远端版本整份铺回本机；与本机不一致的未提交改动会被直接覆盖。
                </p>
              </div>
              {arming !== "apply" ? (
                <button
                  type="button"
                  disabled={dangerBusy !== null}
                  className="shrink-0 rounded-lg border border-warm px-3 py-1.5 text-xs font-medium text-warm transition hover:bg-warm/10 disabled:opacity-60"
                  onClick={() => setArming("apply")}
                >
                  应用回本机
                </button>
              ) : (
                <button
                  type="button"
                  disabled={dangerBusy !== null}
                  className="shrink-0 rounded-lg bg-warm px-3 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
                  onClick={() => void runApply()}
                >
                  {dangerBusy === "apply" ? "执行中…" : "确认覆盖本机数据"}
                </button>
              )}
            </div>
            {arming === "apply" && (
              <div className="mt-2 flex items-center gap-2">
                <p className="flex-1 text-xs leading-relaxed text-warm">
                  确认把远端数据应用到本机？本机未提交的改动会被覆盖且无法找回，这一步不可撤销。
                </p>
                <button
                  type="button"
                  disabled={dangerBusy !== null}
                  className="shrink-0 rounded-lg border border-line px-2.5 py-1.5 text-xs text-ink2 transition hover:text-ink disabled:opacity-60"
                  onClick={() => setArming(null)}
                >
                  取消
                </button>
              </div>
            )}
          </div>
        </div>

        {dangerMsg && <p className={`mt-3 text-sm ${dangerMsg.ok ? "text-accent" : "text-warm"}`}>{dangerMsg.text}</p>}
      </div>
    </section>
  );
}
