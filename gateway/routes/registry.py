"""缝 A 扩展路由分发表：method + path 正则 → handler。

app.py 一行接入（在登录门取得 uid 之后）：

    from .routes import dispatch
    result = dispatch(method, path, query, self._read_json(), uid,
                      {"db": app.db, "rtc": app.rtc, "config": app.config})
    if result is not None:
        return result

未命中返回 None；命中则返回 (status, body) 或 Download（附件下载），异常已归一，
不要求 app.py 追加 except 分支；Download 由 app.py 的 _send_download 以非 JSON 形态发送。
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Callable, Mapping
from urllib.parse import unquote

from ..db import GatewayDB
from ..rtc_client import RtcContractError
from . import calendar as CAL
from . import growth as G
from . import handlers as H
from . import mcps as MCP
from . import skills as SK
from . import sync as SYNC
from .store import RouteStore

Handler = Callable[[H.Context], tuple[int, dict[str, Any]]]


@dataclass(frozen=True)
class Route:
    method: str
    pattern: re.Pattern[str]
    handler: Handler
    name: str


def _route(method: str, pattern: str, handler: Handler, name: str) -> Route:
    return Route(method=method.upper(), pattern=re.compile(r"^" + pattern + r"$"), handler=handler, name=name)


_ID = r"(?P<id>[^/]+)"
_NAME = r"(?P<name>[^/]+)"

ROUTES: tuple[Route, ...] = (
    # flows / void
    _route("POST", r"/api/flows", H.post_flows, "flows.create"),
    _route("POST", r"/api/void", H.post_void, "flows.void"),

    # panels*
    _route("GET", r"/api/panels", H.get_panels, "panels.list"),
    _route("GET", r"/api/panels/overview", H.get_panels_overview, "panels.overview"),
    _route("GET", r"/api/panels/progress", H.get_panels_progress, "panels.progress"),
    _route("GET", r"/api/panels/category/" + _NAME, H.get_panels_category, "panels.category"),
    _route("POST", r"/api/panels/merge", H.post_panels_merge, "panels.merge"),
    _route("POST", r"/api/panels/archive", H.post_panels_archive, "panels.archive"),
    _route("POST", r"/api/panels/unarchive", H.post_panels_unarchive, "panels.unarchive"),

    # notifications
    _route("GET", r"/api/notifications", H.get_notifications, "notifications.list"),
    _route("POST", r"/api/notifications/read", H.post_notifications_read, "notifications.read"),

    # models*（BYOK；literal /test 必须先于 :id）
    _route("GET", r"/api/models", H.get_models, "models.list"),
    _route("POST", r"/api/models/test", H.post_model_test_draft, "models.testDraft"),
    _route("POST", r"/api/models", H.post_models, "models.create"),
    _route("PUT", r"/api/models/" + _ID + r"/active", H.put_model_active, "models.activate"),
    _route("POST", r"/api/models/" + _ID + r"/test", H.post_model_test, "models.test"),
    _route("PUT", r"/api/models/" + _ID, H.put_model, "models.update"),
    _route("DELETE", r"/api/models/" + _ID, H.delete_model, "models.delete"),

    # widgets*
    _route("GET", r"/api/widgets", H.get_widgets, "widgets.list"),
    _route("POST", r"/api/widgets", H.post_widgets, "widgets.create"),
    _route("PUT", r"/api/widgets/" + _ID, H.put_widget, "widgets.update"),
    _route("DELETE", r"/api/widgets/" + _ID, H.delete_widget, "widgets.delete"),

    # memory/items*
    _route("GET", r"/api/memory/items", H.get_memory_items, "memory.list"),
    _route("POST", r"/api/memory/items", H.post_memory_items, "memory.create"),
    _route("DELETE", r"/api/memory/items", H.delete_memory_items, "memory.clear"),
    _route("PUT", r"/api/memory/items/" + _ID, H.put_memory_item, "memory.update"),
    _route("DELETE", r"/api/memory/items/" + _ID, H.delete_memory_item, "memory.delete"),
    _route("POST", r"/api/memory/items/" + _ID + r"/confirm", H.post_memory_confirm, "memory.confirm"),
    _route("POST", r"/api/memory/items/" + _ID + r"/reject", H.post_memory_reject, "memory.reject"),

    # agents*
    _route("GET", r"/api/agents", H.get_agents, "agents.list"),
    _route("POST", r"/api/agents", H.post_agents, "agents.create"),
    _route("GET", r"/api/agents/" + _ID, H.get_agent, "agents.get"),
    _route("PUT", r"/api/agents/" + _ID + r"/identity", H.put_agent_identity, "agents.identity"),
    _route("PUT", r"/api/agents/" + _ID + r"/persona", H.put_agent_persona, "agents.persona"),
    _route("PUT", r"/api/agents/" + _ID + r"/binding", H.put_agent_binding, "agents.binding"),
    _route("DELETE", r"/api/agents/" + _ID, H.delete_agent, "agents.delete"),

    # plans: gantt 必须先于 :id；status/times/container 为扩展写口
    _route("GET", r"/api/plans/gantt", H.get_plans_gantt, "plans.gantt"),
    _route("PUT", r"/api/plans/" + _ID + r"/status", H.put_plan_status, "plans.status"),
    _route("PUT", r"/api/plans/" + _ID + r"/times", H.put_plan_times, "plans.times"),
    _route("POST", r"/api/plans/" + _ID + r"/container", H.post_plan_container, "plans.container"),

    # containers 扩展（app.py 仅实现 GET/POST 基础路径）
    _route("PUT", r"/api/plan-containers/" + _ID, H.put_container, "containers.update"),
    _route("DELETE", r"/api/plan-containers/" + _ID, H.delete_container, "containers.delete"),

    # export（仅本人数据）
    _route("GET", r"/api/export/data\.json", H.get_export_data, "export.dataJson"),
    _route("GET", r"/api/export/data\.md", H.get_export_data_md, "export.dataMd"),
    _route("GET", r"/api/memory/export", H.get_memory_export, "memory.export"),
    _route("GET", r"/api/export/calendar\.jsc", CAL.get_calendar_jsc, "export.calendarJsc"),
    _route("GET", r"/api/export/calendar\.ics", CAL.get_calendar_ics, "export.calendarIcs"),

    # tz 时区事实与确认（S6/S7/S8，Rules_Todo_Cron#184）
    _route("GET", r"/api/tzinfo", H.get_tzinfo, "tz.info"),
    _route("POST", r"/api/tzinfo/confirm", H.post_tz_confirm, "tz.confirm"),

    # skills*（缝 A 回填：/install-zip 与 /:id/install-events 在 app.py 预分发——
    # 前者是 multipart 原始字节，后者是 SSE 流，均不走 JSON dispatch）
    _route("GET", r"/api/skills", SK.get_skills, "skills.list"),
    _route("POST", r"/api/skills/install", SK.post_skills_install, "skills.installUrl"),
    _route("POST", r"/api/skills", SK.post_skills, "skills.paste"),
    _route("POST", r"/api/skills/" + _ID + r"/retry", SK.post_skill_retry, "skills.retry"),
    _route("POST", r"/api/skills/" + _ID + r"/enable", SK.post_skill_enable, "skills.enable"),
    _route("GET", r"/api/skills/" + _ID + r"/files", SK.get_skill_files, "skills.files"),
    _route("GET", r"/api/skills/" + _ID + r"/file", SK.get_skill_file, "skills.file"),
    _route("GET", r"/api/skills/" + _ID + r"/body", SK.get_skill_body, "skills.body"),
    _route("DELETE", r"/api/skills/" + _ID, SK.delete_skill, "skills.delete"),

    # mcps*（#238 注册校验 / #236 有界调用）
    _route("GET", r"/api/mcps", MCP.get_mcps, "mcps.list"),
    _route("POST", r"/api/mcps", MCP.post_mcps, "mcps.create"),
    _route("POST", r"/api/mcps/" + _ID + r"/tools", MCP.post_mcp_tools, "mcps.tools"),
    _route("DELETE", r"/api/mcps/" + _ID, MCP.delete_mcp, "mcps.delete"),

    # sync*（#186/#45/#46/#83/#55 设备日志；#36/#40 Git 回灌）
    _route("GET", r"/api/sync/overview", SYNC.get_sync_overview, "sync.overview"),
    _route("PUT", r"/api/sync/settings", SYNC.put_sync_settings, "sync.settings"),
    _route("GET", r"/api/sync/remotes", SYNC.list_sync_remotes, "sync.remotes.list"),
    _route("POST", r"/api/sync/remotes", SYNC.post_sync_remote, "sync.remotes.save"),
    _route("POST", r"/api/sync/remotes/" + _ID + r"/test", SYNC.post_sync_remote_test, "sync.remotes.test"),
    _route("POST", r"/api/sync/remotes/" + _ID + r"/push", SYNC.post_sync_remote_push, "sync.remotes.push"),
    _route("DELETE", r"/api/sync/remotes/" + _ID, SYNC.delete_sync_remote, "sync.remotes.delete"),
    _route("POST", r"/api/sync/commit", SYNC.post_sync_commit, "sync.commit"),
    _route("POST", r"/api/sync/pull", SYNC.post_sync_pull, "sync.pull"),
    _route("POST", r"/api/sync/apply", SYNC.post_sync_apply, "sync.apply"),
    _route("POST", r"/api/sync/ingest", SYNC.post_sync_ingest, "sync.ingest"),
    _route("GET", r"/api/sync/plans", SYNC.get_sync_plans, "sync.plans"),
    # journal 生活志（#246/#247 回填：日志域表 + 聚合 + 分页）
    _route("GET", r"/api/journal/index", G.get_journal_index, "journal.index"),
    _route("GET", r"/api/journal/day", G.get_journal_day, "journal.day"),
    _route("GET", r"/api/journal/edition", G.get_journal_edition, "journal.edition"),
    _route("GET", r"/api/journal/entries", G.get_journal_entries, "journal.entries.list"),
    _route("POST", r"/api/journal/entries", G.post_journal_entries, "journal.entries.create"),
    _route("PUT", r"/api/journal/entries/" + _ID, G.put_journal_entry, "journal.entries.update"),
    _route("DELETE", r"/api/journal/entries/" + _ID, G.delete_journal_entry, "journal.entries.delete"),

    # analytics 成长面板（服务端聚合，前端零换算；不动 web/src/days.ts）
    _route("GET", r"/api/analytics", G.get_analytics, "analytics.view"),

    # search 跨域服务端搜索（journal / 记忆 / 计划 / 对话 / 通知）
    _route("GET", r"/api/search", G.get_search, "search.query"),
    # tasks*（缝 A 回填：literal /templates、/recipes 必须先于 :id）
    _route("GET", r"/api/tasks", H.get_tasks, "tasks.list"),
    _route("POST", r"/api/tasks", H.post_tasks, "tasks.create"),
    _route("GET", r"/api/tasks/templates", H.get_task_templates, "tasks.templates"),
    _route("GET", r"/api/tasks/recipes", H.get_task_recipes, "tasks.recipes"),
    _route("PUT", r"/api/tasks/" + _ID, H.put_task, "tasks.update"),
    _route("DELETE", r"/api/tasks/" + _ID, H.delete_task, "tasks.delete"),
    _route("POST", r"/api/tasks/" + _ID + r"/run", H.post_task_run, "tasks.run"),
    _route("GET", r"/api/tasks/" + _ID + r"/runs", H.get_task_runs, "tasks.runs"),

    # jobs*（定时简报：启停 / 手动跑一次 / 运行记录；含离线回合调度域）
    _route("GET", r"/api/jobs", H.get_jobs, "jobs.list"),
    _route("POST", r"/api/jobs/" + _ID + r"/enable", H.post_job_enable, "jobs.enable"),
    _route("POST", r"/api/jobs/" + _ID + r"/run", H.post_job_run, "jobs.run"),
    _route("GET", r"/api/jobs/" + _ID + r"/runs", H.get_job_runs, "jobs.runs"),
    # ICS 导出对账（S10，Rules_Todo_Cron#184；缝 B 尚未提供对账命令，端点先透传不可用事实）
    _route("GET", r"/api/rtc/ics-reconcile", H.get_ics_reconcile, "rtc.icsReconcile"),
)


def match_route(method: str, path: str) -> tuple[Route, dict[str, str]] | None:
    """按声明顺序匹配；未命中返回 None。"""
    method = method.upper()
    normalized = path.rstrip("/") or "/"
    for route in ROUTES:
        if route.method != method:
            continue
        m = route.pattern.match(normalized)
        if m is not None:
            return route, {k: unquote(v) for k, v in m.groupdict().items()}
    return None


def dispatch(
    method: str,
    path: str,
    query: Mapping[str, list[str]] | None,
    body: Mapping[str, Any] | None,
    uid: str | None,
    deps: Any,
) -> tuple[int, dict[str, Any]] | H.Download | None:
    """命中扩展路由时统一返回 (status, body) 或 Download（附件下载）；未命中返回 None。"""
    matched = match_route(method, path)
    if matched is None:
        return None
    route, params = matched
    if not uid:
        return 401, {"error": "unauthorized", "code": "UNAUTHORIZED"}
    try:
        resolved = H.Deps.resolve(deps)
        if not isinstance(resolved.db, GatewayDB):
            return 500, {"error": "gateway db 未配置", "code": "INTERNAL_ERROR"}
        store = RouteStore(resolved.db)
        ctx = H.Context(
            uid=uid,
            method=method.upper(),
            path=path,
            params=params,
            query=query or {},
            body=body or {},
            deps=resolved,
            store=store,
        )
        return route.handler(ctx)
    except H.RouteError as exc:
        return exc.status, {"error": exc.message, "code": exc.code}
    except RtcContractError as exc:
        return 502, {"error": H.render_error(exc.code, locale=resolved.locale), "code": exc.code}
    except Exception:  # noqa: BLE001 - 兜底不泄漏栈
        return 500, {"error": "internal server error", "code": "INTERNAL_ERROR"}


def route_names() -> list[str]:
    return [f"{r.method} {r.pattern.pattern[1:-1]}" for r in ROUTES]
