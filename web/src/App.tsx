import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { api, api2, api3, type ConversationEntry, type MeLoose } from "./api";
import { browserTzOffsetMinutes, formatTs } from "./days";
import { FaceAvatar } from "./components/FaceEditor";
import { LightboxHost } from "./lightbox";
import { VersionWatch } from "./version-watch";
import { Login } from "./pages/Login";
import { Chat } from "./pages/Chat";

// #327：首屏仅加载 Chat，其余页面按视图懒加载，Markdown 解析栈随之拆包
const Profile = lazy(() => import("./pages/Profile").then((m) => ({ default: m.Profile })));
const Today = lazy(() => import("./pages/Today").then((m) => ({ default: m.Today })));
const Widgets = lazy(() => import("./pages/Widgets").then((m) => ({ default: m.Widgets })));
const Calendar = lazy(() => import("./pages/Calendar").then((m) => ({ default: m.Calendar })));
const Gantt = lazy(() => import("./pages/Gantt").then((m) => ({ default: m.Gantt })));
const Settings = lazy(() => import("./pages/Settings").then((m) => ({ default: m.Settings })));
const Agents = lazy(() => import("./pages/Agents").then((m) => ({ default: m.Agents })));
const AgentEdit = lazy(() => import("./pages/Agents").then((m) => ({ default: m.AgentEdit })));
const Skills = lazy(() => import("./pages/Skills").then((m) => ({ default: m.Skills })));
const Memory = lazy(() => import("./pages/Memory").then((m) => ({ default: m.Memory })));
const Tasks = lazy(() => import("./pages/Tasks").then((m) => ({ default: m.Tasks })));
const Jobs = lazy(() => import("./pages/Jobs").then((m) => ({ default: m.Jobs })));
const Panels = lazy(() => import("./pages/Panels").then((m) => ({ default: m.Panels })));
const Progress = lazy(() => import("./pages/Progress").then((m) => ({ default: m.Progress })));
const Projects = lazy(() => import("./pages/Projects").then((m) => ({ default: m.Projects })));
const IM = lazy(() => import("./pages/IM").then((m) => ({ default: m.IM })));
import { BottomTabs, Drawer } from "./components/MobileNav";
import { RepoLinkBar } from "./components/RepoLink";
import { GlobalSearch } from "./components/GlobalSearch";
import { TzOnboarding } from "./components/TzOnboarding";
import type { InsightsTab } from "./pages/Insights";
import type { JournalTab } from "./pages/Journal";
const Insights = lazy(() => import("./pages/Insights").then((m) => ({ default: m.Insights })));
const Journal = lazy(() => import("./pages/Journal").then((m) => ({ default: m.Journal })));
import { useI18n, type MsgKey } from "./i18n";
import {
  AgentsIcon,
  CategoryIcon,
  ChatIcon,
  ChevronDownIcon,
  ImIcon,
  LogoutIcon,
  MemoryIcon,
  MenuIcon,
  ModelIcon,
  MoonIcon,
  Prism,
  ProgressIcon,
  ProjectsIcon,
  SkillsIcon,
  SunIcon,
  TaskIcon,
  TodayIcon,
  CalendarIcon,
  GanttIcon,
  ListIcon,
} from "./icons";

export type View =
  | "chat"
  | "today"
  | "projects"
  | "widgets"
  | "calendar"
  | "gantt"
  | "category"
  | "progress"
  | "journal"
  | "insights"
  | "agents"
  | "agent-edit"
  | "task"
  | "jobs"
  | "skills"
  | "memory"
  | "model"
  | "im"
  | "profile";

function toggleTheme(): void {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem("op-theme", next);
  } catch {
    /* 无 localStorage 也无妨 */
  }
}

/** 窄屏顶栏的当前页名（i18n：返回 key，由调用方翻译） */
function viewTitleKey(view: View): MsgKey {
  switch (view) {
    case "chat":
      return "nav.chat";
    case "today":
      return "nav.today";
    case "projects":
      return "nav.projects";
    case "widgets":
      return "nav.widgets";

    case "calendar":
      return "nav.calendar";
    case "gantt":
      return "nav.gantt";
    case "category":
      return "nav.panels";
    case "progress":
      return "nav.progress";
    case "journal":
      return "nav.journal";
    case "insights":
      return "nav.insights";
    case "agents":
      return "nav.agents";
    case "agent-edit":
      return "nav.agents";
    case "task":
      return "nav.tasks";
    case "jobs":
      return "nav.jobs";
    case "skills":
      return "nav.skills";
    case "memory":
      return "nav.memory";
    case "model":
      return "nav.model";
    case "im":
      return "nav.im";
    case "profile":
      return "nav.profile";
  }
}

/** 「更多」标签高亮条件：抽屉开着，或当前页是抽屉专属页 */
const MORE_VIEWS: View[] = [
  "projects",
  "calendar",
  "gantt",
  "category",
  "agents",
  "agent-edit",
  "task",
  "jobs",
  "skills",
  "memory",
  "model",
  "im",
  "profile",
]; // 2026-09-28 B3：盘面从底部栏下架，归入更多

interface SidebarProps {
  me: MeLoose;
  view: View;
  conversations: ConversationEntry[];
  activeConvId: string | null;
  unread: number;
  convQuery: string;
  setConvQuery: (query: string) => void;
  /** 场景过滤（2026-10-12 工作台化一期）："all" | "untagged" | 场景名 */
  sceneFilter: string;
  setSceneFilter: (scene: string) => void;
  onGo: (view: View) => void;
  onOpenConversation: (id: string) => void;
  onNewConversation: () => void;
  onRemoveConversation: (id: string) => void;
  /** 打标/改标/清标（null = 清除）后刷新会话列表 */
  onSetScene: (id: string, scene: string | null) => Promise<void>;
  onLogout: () => void;
}

/** 场景打标编辑器（2026-10-12 工作台化一期）：已有场景一键选 + 新场景输入 + 清除；点击内部不触发选会话 */
function SceneEditor({
  conv,
  scenes,
  onSet,
  onClose,
}: {
  conv: ConversationEntry;
  scenes: string[];
  onSet: (scene: string | null) => Promise<void>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(conv.scene ?? "");
  const [busy, setBusy] = useState(false);
  const { t } = useI18n();
  const apply = async (scene: string | null) => {
    if (busy) return;
    setBusy(true);
    try {
      await onSet(scene);
    } catch (e) {
      window.alert(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-1 rounded-lg border border-line bg-surface p-2" onClick={(e) => e.stopPropagation()}>
      {scenes.filter((s) => s !== conv.scene).length > 0 && (
        <div className="flex flex-wrap gap-1">
          {scenes
            .filter((s) => s !== conv.scene)
            .map((s) => (
              <button
                key={s}
                disabled={busy}
                onClick={() => void apply(s)}
                className="rounded-full bg-accent3 px-2 py-0.5 text-[11px] text-accent transition hover:bg-accent hover:text-white disabled:opacity-50"
              >
                {s}
              </button>
            ))}
        </div>
      )}
      <div className="mt-1.5 flex items-center gap-1">
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void apply(value.trim() === "" ? null : value.trim());
            if (e.key === "Escape") onClose();
          }}
          placeholder={t("scene.placeholder")}
          maxLength={32}
          className="min-w-0 flex-1 rounded-md border border-line bg-surface2 px-2 py-1 text-xs text-ink outline-none focus:border-accent"
        />
        <button
          disabled={busy}
          onClick={() => void apply(value.trim() === "" ? null : value.trim())}
          className="rounded-md bg-accent px-2 py-1 text-xs text-white transition hover:bg-accent2 disabled:opacity-50"
        >
          {value.trim() === "" ? t("scene.clear") : t("scene.set")}
        </button>
      </div>
    </div>
  );
}

/** 会话行内操作（2026-12-29）：桌面端悬停或键盘聚焦才露出；不用 display:none，否则 Tab 移不进来 */
const CONV_ACTION =
  "shrink-0 rounded p-0.5 text-ink3 transition md:sr-only md:group-hover:not-sr-only md:group-hover:p-0.5 md:focus-visible:not-sr-only md:focus-visible:p-0.5";

/**
 * 侧栏内容（2026-09-23 抽出成件）：桌面 = 固定左栏的内身，窄屏 = 抽屉内身，两处装同一份。
 * 头像下拉的开合状态自持——两处不会同时可见，各自持有互不串线。
 */
function SidebarContent({
  me,
  view,
  conversations,
  activeConvId,
  unread,
  convQuery,
  setConvQuery,
  sceneFilter,
  setSceneFilter,
  onGo,
  onOpenConversation,
  onNewConversation,
  onRemoveConversation,
  onSetScene,
  onLogout,
}: SidebarProps) {
  const username = me.username;
  const { t, locale, preference, toggleLocale } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const [tagEditingId, setTagEditingId] = useState<string | null>(null);
  const avatarRef = useRef<HTMLDivElement>(null);

  // 场景目录（零预设）：从已打标会话动态长出，最近打过的排前（列表本身置顶/时间倒序，这里保序去重）
  const scenes = [
    ...new Set(conversations.map((c) => c.scene).filter((s): s is string => typeof s === "string" && s !== "")),
  ];

  useEffect(() => {
    const onDoc = (event: MouseEvent) => {
      if (!avatarRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("click", onDoc);
    return () => document.removeEventListener("click", onDoc);
  }, []);

  const navItem = (key: View, label: string, Icon: (p: { className?: string }) => JSX.Element, badge?: number) => {
    const active = view === key || (key === "agents" && view === "agent-edit");
    return (
      <button
        onClick={() => onGo(key)}
        className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-[15px] transition hover:bg-surface ${active ? "bg-surface font-medium text-ink" : "text-ink2"}`}
      >
        <Icon className="h-5 w-5 shrink-0" />
        <span className="flex-1 text-left">{label}</span>
        {badge !== undefined && badge > 0 && (
          <span className="num rounded-full bg-warm px-2 py-0.5 text-[11px] font-semibold text-white">{badge}</span>
        )}
      </button>
    );
  };

  const menuItem = (key: View, label: string, Icon: (p: { className?: string }) => JSX.Element) => (
    <button
      onClick={() => onGo(key)}
      className="flex w-full items-center gap-2.5 px-3 py-2.5 text-[14px] text-ink transition hover:bg-surface2"
    >
      <Icon className="h-4 w-4 shrink-0" />
      {label}
    </button>
  );

  return (
    <>
      {/* 品牌 */}
      <div className="flex items-center gap-2 px-4 py-5">
        <Prism className="h-6 w-6" />
        <span className="text-lg font-semibold tracking-tight text-ink">OpenPrism</span>
      </div>

      {/* 主导航（2026-12-08 分组）：对话归对话；待办 / 任务流 / 日历 / 提醒 是同一件事——什么时候做什么 */}
      <nav className="space-y-1 px-3">
        {navItem("chat", t("nav.chat"), ChatIcon)}
        <div className="px-2 pb-1 pt-3 text-[10px] uppercase tracking-wide text-ink3">{t("nav.group.time")}</div>
        {navItem("today", t("nav.today"), TodayIcon)}
        {navItem("projects", t("nav.projects"), ProjectsIcon)}

        {navItem("calendar", t("nav.calendar"), CalendarIcon)}
        {navItem("gantt", t("nav.gantt"), GanttIcon)}
        {navItem("task", t("nav.tasks"), TaskIcon, unread)}
        {navItem("jobs", t("nav.jobs"), ListIcon)}
        <div className="mx-3 my-2 border-t border-line" />
        {navItem("insights", t("nav.insights"), ProgressIcon)}
        {navItem("journal", t("nav.journal"), CategoryIcon)}
        {navItem("progress", t("nav.progress"), ProgressIcon)}
        {navItem("category", t("nav.panels"), CategoryIcon)}
        {navItem("agents", t("nav.agents"), AgentsIcon)}
      </nav>

      {/* 会话记录（置顶在前，其余按时间倒序；支持搜索与删除） */}
      <div className="mx-3 my-2 border-t border-line" />
      <div className="flex min-h-0 flex-1 flex-col px-3">
        <div className="flex items-center justify-between px-2 pb-1">
          <span className="text-[10px] uppercase tracking-wide text-ink3">{t("sidebar.recent")}</span>
          <button
            onClick={onNewConversation}
            className="flex items-center gap-1 text-xs text-accent transition hover:text-accent2"
          >
            <svg
              className="h-3.5 w-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M5 12h14m-7-7v14" />
            </svg>
            {t("sidebar.newChat")}
          </button>
        </div>
        <input
          value={convQuery}
          onChange={(e) => setConvQuery(e.target.value)}
          placeholder={t("sidebar.searchPlaceholder")}
          className="mb-1.5 w-full rounded-lg border border-line bg-surface px-3 py-1.5 text-xs text-ink outline-none transition placeholder:text-ink3 focus:border-accent"
        />
        {/* 场景 chip 行（2026-10-12 工作台化一期）：全部/未打标/从会话动态长出的场景；横滑不换行（盘面同款） */}
        {scenes.length > 0 && (
          <div className="-mx-1 -mt-1 mb-1 flex gap-1 overflow-x-auto p-1">
            {(["all", "untagged", ...scenes] as const).map((scene) => {
              const active = sceneFilter === scene;
              return (
                <button
                  key={scene}
                  onClick={() => setSceneFilter(scene)}
                  className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] transition ${active ? "bg-accent text-white" : "bg-surface text-ink2 hover:bg-accent3 hover:text-accent"}`}
                >
                  {scene === "all" ? t("sidebar.all") : scene === "untagged" ? t("sidebar.untagged") : scene}
                </button>
              );
            })}
          </div>
        )}
        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pb-2">
          {conversations
            .filter((conv) => {
              const byScene =
                sceneFilter === "all" ? true : sceneFilter === "untagged" ? !conv.scene : conv.scene === sceneFilter;
              return byScene && conv.title.toLowerCase().includes(convQuery.trim().toLowerCase());
            })
            .map((conv) => {
              const active = conv.id === activeConvId && view === "chat";
              return (
                <div
                  key={conv.id}
                  onClick={() => onOpenConversation(conv.id)}
                  className={`group relative w-full cursor-pointer rounded-lg px-3 py-2.5 text-left transition hover:bg-surface ${active ? "bg-accent3" : ""}`}
                >
                  <div className="flex items-center gap-2">
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent3 text-[10px] font-semibold text-accent">
                      {conv.title.slice(0, 1)}
                    </span>
                    {/* 标题是键盘入口：点击冒泡到整行打开会话 */}
                    <button
                      type="button"
                      aria-current={active ? "true" : undefined}
                      className={`min-w-0 flex-1 truncate text-left text-[14px] ${active ? "font-medium text-ink" : "text-ink"}`}
                    >
                      {conv.title}
                    </button>
                    {conv.pinned && (
                      <span className="shrink-0 rounded bg-accent3 px-1 py-0.5 text-[10px] text-accent">
                        {t("sidebar.pinned")}
                      </span>
                    )}
                    {conv.scene && (
                      <span className="shrink-0 rounded bg-surface2 px-1.5 py-0.5 text-[10px] text-ink2">
                        {conv.scene}
                      </span>
                    )}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setTagEditingId(tagEditingId === conv.id ? null : conv.id);
                      }}
                      title={t("sidebar.sceneTitle")}
                      className={`${CONV_ACTION} hover:text-accent`}
                    >
                      <svg
                        className="h-3.5 w-3.5"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M7 7h.01M7 3h5a1.99 1.99 0 0 1 1.41.59l7 7a2 2 0 0 1 0 2.82l-7 7a2 2 0 0 1-2.82 0l-7-7A1.99 1.99 0 0 1 3 12V7a4 4 0 0 1 4-4z" />
                      </svg>
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemoveConversation(conv.id);
                      }}
                      title={t("sidebar.deleteConvTitle")}
                      className={`${CONV_ACTION} hover:text-warm`}
                    >
                      <svg
                        className="h-3.5 w-3.5"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                      >
                        <path d="M6 6l12 12M18 6L6 18" />
                      </svg>
                    </button>
                  </div>
                  <p className="mt-0.5 truncate text-xs text-ink2">{formatTs(conv.createdTs)}</p>
                  {/* 打标编辑器（2026-10-12）：已有场景一键选 + 新场景输入 + 清除 */}
                  {tagEditingId === conv.id && (
                    <SceneEditor
                      conv={conv}
                      scenes={scenes}
                      onSet={async (scene) => {
                        await onSetScene(conv.id, scene);
                        setTagEditingId(null);
                      }}
                      onClose={() => setTagEditingId(null)}
                    />
                  )}
                </div>
              );
            })}
          {conversations.length === 0 && <p className="px-2 py-1 text-xs text-ink3">{t("sidebar.empty")}</p>}
          {conversations.length > 0 &&
            conversations.every((conv) => {
              const byScene =
                sceneFilter === "all" ? true : sceneFilter === "untagged" ? !conv.scene : conv.scene === sceneFilter;
              return !byScene || !conv.title.toLowerCase().includes(convQuery.trim().toLowerCase());
            }) && <p className="px-2 py-1 text-xs text-ink3">{t("sidebar.noMatch")}</p>}
        </div>
      </div>

      {/* 左下角：GitHub 开源入口 + 个人头像下拉 */}
      <RepoLinkBar />
      <div className="relative px-3 pb-4" ref={avatarRef}>
        <button
          onClick={(e) => {
            e.stopPropagation();
            setMenuOpen(!menuOpen);
          }}
          className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition hover:bg-surface"
        >
          <FaceAvatar name={username} face={me.face} size={36} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[15px] font-medium text-ink">{username}</span>
            <span className="block text-xs text-ink3">{t("sidebar.localAccount")}</span>
          </span>
          <ChevronDownIcon className="h-4 w-4 shrink-0 text-ink3" />
        </button>

        {menuOpen && (
          <div className="absolute bottom-full left-3 right-3 mb-2 overflow-hidden rounded-xl border border-line bg-surface shadow-lg">
            <div className="px-3 py-2.5 text-xs text-ink3">{t("sidebar.settings")}</div>
            {menuItem("profile", t("nav.profile"), AgentsIcon)}
            {menuItem("task", t("nav.tasks"), TaskIcon)}
            {menuItem("skills", t("nav.skills"), SkillsIcon)}
            {menuItem("memory", t("nav.memory"), MemoryIcon)}
            {menuItem("model", t("nav.model"), ModelIcon)}
            {menuItem("im", t("nav.im"), ImIcon)}
            <div className="mx-3 my-1 border-t border-line" />
            {/* 语言切换（2026-12-06 界面 i18n）：与主题并列，点击即切，立即生效并记住 */}
            <button
              onClick={() => {
                toggleLocale();
                setMenuOpen(false);
              }}
              className="flex w-full items-center gap-2.5 px-3 py-2.5 text-[14px] text-ink transition hover:bg-surface2"
            >
              <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[11px] font-semibold text-ink3">
                文
              </span>
              {t("sidebar.language")}
              <span className="ml-auto rounded bg-surface2 px-1.5 py-0.5 text-[11px] text-ink2">
                {preference === "system"
                  ? `${t("sidebar.languageSystem")} · ${locale === "zh" ? "中文" : "EN"}`
                  : locale === "zh"
                    ? "中文"
                    : "EN"}
              </span>
            </button>
            <button
              onClick={() => {
                toggleTheme();
                setMenuOpen(false);
              }}
              className="flex w-full items-center gap-2.5 px-3 py-2.5 text-[14px] text-ink transition hover:bg-surface2"
            >
              <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                <MoonIcon className="icon-moon h-4 w-4" />
                <SunIcon className="icon-sun h-4 w-4" />
              </span>
              {t("sidebar.theme")}
            </button>
            <button
              onClick={onLogout}
              className="flex w-full items-center gap-2.5 px-3 py-2.5 text-[14px] text-warm transition hover:bg-surface2"
            >
              <LogoutIcon className="h-4 w-4 shrink-0" />
              {t("sidebar.logout")}
            </button>
          </div>
        )}
      </div>
    </>
  );
}

/**
 * 应用壳（2026-09-23 窄屏重排）：桌面 = 左侧固定菜单 + 内容区（原样）；
 * 窄屏 = 顶栏（菜单按钮 + 页名）+ 内容区 + 底部五项标签栏，菜单收进抽屉。
 */
function Shell({
  me,
  onFaceSaved,
  onLogout,
}: {
  me: MeLoose;
  onFaceSaved: (next: MeLoose) => void;
  onLogout: () => void;
}) {
  const { t } = useI18n();
  const [searchOpen, setSearchOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const [view, setView] = useState<View>("chat");
  const [conversations, setConversations] = useState<ConversationEntry[]>([]);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [unread, setUnread] = useState(0);
  const [convQuery, setConvQuery] = useState("");
  const [sceneFilter, setSceneFilter] = useState("all");
  const [drawerOpen, setDrawerOpen] = useState(false);

  const reloadConversations = useCallback(async () => {
    const list = await api.listConversations();
    setConversations(list);
    return list;
  }, []);

  // 技能卡片「使用」→ 预填 /技能名 并跳回对话（2026-10-21 技能系统）
  useEffect(() => {
    const goChat = (): void => setView("chat");
    window.addEventListener("op-go-chat", goChat);
    return () => window.removeEventListener("op-go-chat", goChat);
  }, []);

  useEffect(() => {
    // 确保至少一个会话并选中最近——集中在壳子做，避免页面各自挂载时竞态建空会话
    void (async () => {
      let list = await api.listConversations();
      if (list.length === 0) {
        await api.createConversation();
        list = await api.listConversations();
      }
      setConversations(list);
      setActiveConvId((cur) => cur ?? list[0]?.id ?? null);
    })().catch(() => undefined);
  }, []);

  // 未读数轮询：徽标挂在「提醒」导航项、窄屏顶栏与「更多」标签上
  useEffect(() => {
    const poll = () =>
      void api3
        .listNotifications(true)
        .then((n) => setUnread(n.length))
        .catch(() => undefined);
    poll();
    const timer = setInterval(poll, 15000);
    return () => clearInterval(timer);
  }, []);

  // 场景过滤兜底（2026-10-12）：过滤中的场景被清到最后一个会话后目录自然消失——过滤名失效时回落"全部"，
  // 否则侧栏卡在"没有匹配的对话"且 chip 行已隐藏、无可见出口（评审 P1）
  useEffect(() => {
    if (sceneFilter === "all" || sceneFilter === "untagged") return;
    const live = conversations.some((c) => c.scene === sceneFilter);
    if (!live) setSceneFilter("all");
  }, [conversations, sceneFilter]);

  // 窄屏抽屉的安卓返回键：打开时压一条历史，返回键只关抽屉，不退出页面
  useEffect(() => {
    if (!drawerOpen) return;
    const onPop = () => setDrawerOpen(false);
    window.addEventListener("popstate", onPop);
    history.pushState({ opDrawer: true }, "");
    return () => {
      window.removeEventListener("popstate", onPop);
      // 经遮罩/关闭按钮收起（而非返回键）时，弹掉本效果压入的那条历史
      if ((history.state as { opDrawer?: boolean } | null)?.opDrawer === true) history.back();
    };
  }, [drawerOpen]);

  const go = (next: View) => {
    setView(next);
    if (next === "agents") setEditingAgentId(null); // 从抽屉回伙伴列表时清掉编辑态
    setDrawerOpen(false);
  };

  const openConversation = (id: string) => {
    setActiveConvId(id);
    setView("chat");
    setDrawerOpen(false);
  };

  const newConversation = async () => {
    const entry = await api.createConversation();
    await reloadConversations();
    setActiveConvId(entry.id);
    setView("chat");
    setDrawerOpen(false);
  };

  const removeConversation = async (id: string) => {
    if (!window.confirm(t("confirm.deleteConversation"))) return;
    await api.deleteConversation(id);
    const list = await reloadConversations();
    setActiveConvId((cur) => (cur === id ? (list[0]?.id ?? null) : cur));
  };

  // 场景打标（2026-10-12 工作台化一期）：落库后刷新列表；当前过滤场景被清空到无人使用时目录自然消失
  const setConversationScene = async (id: string, scene: string | null) => {
    await api2.setConversationScene(id, scene);
    await reloadConversations();
  };

  const sidebarProps = {
    me,
    view,
    conversations,
    activeConvId,
    unread,
    convQuery,
    setConvQuery,
    sceneFilter,
    setSceneFilter,
    onGo: go,
    onOpenConversation: openConversation,
    onNewConversation: () => void newConversation(),
    onRemoveConversation: (id: string) => void removeConversation(id),
    onSetScene: setConversationScene,
    onLogout,
  };
  const moreActive = drawerOpen || MORE_VIEWS.includes(view);

  return (
    <div className="flex h-dvh overflow-hidden">
      {/* 桌面：左侧固定菜单（窄屏隐藏，内容进抽屉） */}
      <aside className="hidden w-60 shrink-0 flex-col border-r border-line bg-surface2 md:flex">
        <SidebarContent {...sidebarProps} />
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* 窄屏顶栏：菜单按钮 + 当前页名 */}
        <header className="flex items-center gap-2 border-b border-line bg-surface2 px-2 py-2 md:hidden">
          <button
            onClick={() => setDrawerOpen(true)}
            aria-label={t("nav.openMenu")}
            className="rounded-lg p-2 text-ink2 transition hover:bg-surface"
          >
            <MenuIcon className="h-5 w-5" />
          </button>
          <span className="flex-1 truncate text-[15px] font-semibold text-ink">{t(viewTitleKey(view))}</span>
          {unread > 0 && view !== "task" && (
            <span className="num rounded-full bg-warm px-2 py-0.5 text-[11px] font-semibold text-white">{unread}</span>
          )}
        </header>

        {/* 内容区：聊天页固定视口高内部滚动，其余页可滚动 */}
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          {view === "chat" && (
            <Chat
              conversations={conversations}
              reloadConversations={reloadConversations}
              activeConvId={activeConvId}
              setActiveConvId={setActiveConvId}
              username={me.username}
              userFace={me.face}
            />
          )}
          {view !== "chat" && (
            <Suspense fallback={<div className="p-6 text-sm text-ink-muted">加载中…</div>}>
              <div className="h-full overflow-y-auto">
                {view === "today" && <Today onOpenExperiments={() => go("widgets")} />}
                {view === "projects" && <Projects />}

                {view === "widgets" && <Widgets onBack={() => go("today")} />}

                {view === "calendar" && <Calendar />}
                {view === "gantt" && <Gantt />}
                {view === "category" && <Panels />}
                {view === "progress" && <Progress />}
                {view === "insights" && (
                  <Insights initialTab={"overview" as InsightsTab} onOpenMemory={() => go("memory")} />
                )}
                {view === "journal" && <Journal initialTab={"day" as JournalTab} />}
                {view === "agents" && (
                  <Agents
                    onEdit={(id) => {
                      setEditingAgentId(id);
                      setView("agent-edit");
                    }}
                    onCreated={(id) => {
                      setEditingAgentId(id);
                      setView("agent-edit");
                    }}
                  />
                )}
                {view === "agent-edit" && editingAgentId && (
                  <AgentEdit
                    agentId={editingAgentId}
                    onBack={() => {
                      setEditingAgentId(null);
                      setView("agents");
                    }}
                  />
                )}
                {view === "task" && <Tasks unread={unread} onUnreadChange={setUnread} />}
                {view === "jobs" && <Jobs />}
                {view === "skills" && <Skills />}
                {view === "memory" && <Memory />}
                {view === "model" && <Settings />}
                {view === "im" && <IM />}
                {view === "profile" && <Profile me={me} onSaved={onFaceSaved} />}
              </div>
            </Suspense>
          )}
        </main>

        {/* 窄屏底部标签栏：四主页面 + 更多（开抽屉） */}
        <BottomTabs
          view={view}
          moreActive={moreActive}
          unread={unread}
          onPick={go}
          onMore={() => setDrawerOpen(true)}
        />
      </div>

      {/* 窄屏抽屉：遮罩 + 左滑面板，装同一份侧栏内容 */}
      <Drawer open={drawerOpen} onClose={() => setDrawerOpen(false)}>
        <SidebarContent {...sidebarProps} />
      </Drawer>
      <GlobalSearch
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onNavigate={(url) => go((url.replace(/^\//, "").split("?")[0] || "today") as View)}
      />
      {/* S6 首启时区引导（Rules_Todo_Cron#184）：档案未确认过时区时弹一次确认 */}
      <TzOnboarding me={me} onMe={onFaceSaved} />
    </div>
  );
}

export function App() {
  const [me, setMe] = useState<MeLoose | null>(null);

  useEffect(() => {
    api
      .me()
      .then((loaded) => {
        setMe(loaded);
        // 时区静默上报（2026-09-29，幂等）：浏览器偏移 ≠ 档案值才写库——档案是 agent 工具层/微信/定时任务的统一钟面，DST 靠下次打开覆盖
        const browserTz = browserTzOffsetMinutes();
        if (loaded.tzOffsetMinutes !== browserTz) {
          void api.updateProfile({ tzOffsetMinutes: browserTz }).catch(() => undefined);
        }
      })
      .catch(() => setMe(null));
  }, []);

  if (me === null) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg px-4 py-12">
        <Login
          onLoggedIn={(username) => {
            // 先用用户名起壳，形象随后从 /api/auth/me 取（登录页不必等它）
            setMe({ username, face: { avatar: "", emoji: "", color: "" } });
            void api
              .me()
              .then(setMe)
              .catch(() => undefined);
          }}
        />
      </div>
    );
  }

  return (
    <LightboxHost>
      <VersionWatch />
      <Shell
        me={me}
        onFaceSaved={setMe}
        onLogout={() => {
          void api.logout().catch(() => undefined);
          setMe(null);
        }}
      />
    </LightboxHost>
  );
}
