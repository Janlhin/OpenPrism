"""网关 HTTP 服务（缝 A）：标准库 http.server 独立进程，与前端现有 API 对齐。

网关不自己算日期与时间：所有带时间/提醒的创建与确认都经缝 B 交给 RTC 核。
"""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import mimetypes
import os
import re
import select
import shutil
import socket
import sys
import threading
import uuid
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Mapping
from urllib.parse import parse_qs, unquote, urlsplit

from . import auth, i18n
from .conversation.engine import ConversationEngine
from .conversation.llm import LLMClient, LLMConfig
from .conversation.memory import MemoryStore
from .im.persist import BoundedSeenKeyStore, DbReceiptLedger, PersistentBindingStore
from .im.registry import ImRegistry
from .routes import crypto as route_crypto, dispatch
from .routes import skills as route_skills
from .routes.handlers import RouteError
from .routes import Download, crypto as route_crypto, dispatch
from .routes.store import RouteStore
from .config import GatewayConfig
from .db import GatewayDB, now_ms
from .rtc_client import RtcClient, RtcCommand, RtcContractError
from .scheduler import Scheduler
from .tools import ToolRegistry

BODY_LIMIT = 1024 * 1024
SUPPORTED_SCOPES = frozenset({"day", "week", "month", "year", "ndays", "deadline"})
STATIC_CHUNK = 64 * 1024
STATIC_CACHE_LIMIT = 8 * 1024 * 1024  # 压缩结果缓存上限，避免常驻内存随资源数增长（#349）
STATIC_COMPRESS_LOCK = threading.Lock()  # 同一资源并发首次请求只压缩一次
HASHED_ASSET = re.compile(r"-[A-Za-z0-9_-]{8,}\.[^.]+$")
COMPRESSIBLE_SUFFIXES = frozenset({
    ".js", ".mjs", ".css", ".html", ".json", ".svg", ".txt", ".xml", ".webmanifest", ".map",
})


class StaticCache:
    """按 (路径, mtime, 大小) 缓存 gzip 结果，LRU 淘汰且限制总字节数（#349）。"""

    def __init__(self, limit: int = STATIC_CACHE_LIMIT) -> None:
        self.limit = limit
        self.size = 0
        self.lock = threading.Lock()
        self.entries: OrderedDict[tuple[str, int, int], bytes] = OrderedDict()

    def get(self, key: tuple[str, int, int]) -> bytes | None:
        with self.lock:
            data = self.entries.get(key)
            if data is not None:
                self.entries.move_to_end(key)
            return data

    def put(self, key: tuple[str, int, int], data: bytes) -> None:
        if len(data) > self.limit:
            return
        with self.lock:
            self.entries[key] = data
            self.entries.move_to_end(key)
            self.size += len(data)
            while self.size > self.limit and self.entries:
                _, old = self.entries.popitem(last=False)
                self.size -= len(old)


class ApiError(Exception):
    def __init__(self, status: int, message: str, code: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.message = message
        self.code = code


class SseCompleted(Exception):
    """SSE 流已直接写完响应；_dispatch 捕获后不再补发 JSON。"""


class GatewayApp:
    def __init__(self, config: GatewayConfig) -> None:
        self.config = config
        self.static_cache = StaticCache()
        self.config.data_dir.mkdir(parents=True, exist_ok=True)
        self.config.rtc_root.mkdir(parents=True, exist_ok=True)
        self.db = GatewayDB(config.db_path)
        self.rtc = RtcClient(
            config.rtc_http_url,
            contract_version=config.contract_version,
            timeout=config.rtc_timeout_seconds,
            data_dir=config.data_dir,
        )
        self.sessions = auth.SessionStore(self.db, config.session_ttl_seconds)
        self.tools = ToolRegistry(self.rtc)
        self.route_store = RouteStore(self.db)
        # #247 剩余项①：回执账 / 绑定存储落 gateway.db，重启不丢
        self.im = ImRegistry(ledger=DbReceiptLedger(self.db), bindings=PersistentBindingStore(self.db))
        self.log_dir = config.data_dir / "conversations"
        self.log_dir.mkdir(parents=True, exist_ok=True)
        # 安装停滞自愈：进程重启后把卡在 installing 的技能标记失败
        route_skills.cleanup_stale_installs(self.db)
        # 仅在 OP_IM_CHANNELS 显式配置时登记通道适配器，避免默认发起外呼
        for name in str(os.environ.get("OP_IM_CHANNELS") or "").split(","):
            name = name.strip().lower()
            if name:
                try:
                    # #158/#247：入站去重键经公开构造参数注入持久化 store，不写适配器私有属性
                    self.im.register_default(name, seen_store=BoundedSeenKeyStore(self.db, channel=name))
                except KeyError:
                    pass
        # 定时任务（离线回合）与定时简报由网关调度（#248：不再依赖 OP 的 JobTrigger）；
        # OP_SCHEDULER_DISABLED=1 时跳过后台线程（测试确定性用，tick 仍可手动驱动）
        self.scheduler = Scheduler(self.db)
        if os.environ.get("OP_SCHEDULER_DISABLED") != "1":
            self.scheduler.start()

    def make_server(self) -> ThreadingHTTPServer:
        app = self

        class Handler(GatewayHandler):
            gateway = app

        server = ThreadingHTTPServer((self.config.host, self.config.port), Handler)
        server.daemon_threads = True
        return server

    # ── 缝 B 异常归一 ───────────────────────────────────────
    @staticmethod
    def rtc_error(exc: RtcContractError) -> ApiError:
        return ApiError(502, i18n.render_error(exc.code, exc.message), exc.code)

    # ── 路由实现 ─────────────────────────────────────────────
    def health(self, query: Mapping[str, list[str]]) -> dict[str, Any]:
        result: dict[str, Any] = {
            "ok": True,
            "service": "op-gateway",
            "contractVersion": self.config.contract_version,
            "dataDir": str(self.config.data_dir),
            "rtc": {"url": self.config.rtc_http_url, "reachable": False},
        }
        if query.get("checkRtc", [""])[0] in ("1", "true", "yes"):
            try:
                resp = self.rtc.call(self.config.rtc_root, RtcCommand.STATUS, {}, idempotency_key=None)
                result["rtc"] = {
                    "url": self.config.rtc_http_url,
                    "reachable": True,
                    "contractVersion": resp.contract_version,
                    "tzdbVersion": resp.tzdb_version,
                }
            except RtcContractError as exc:
                result["rtc"]["error"] = exc.code
        return result

    def today(self, uid: str, query: Mapping[str, list[str]]) -> dict[str, Any]:
        raw_tz = query.get("tz", ["0"])[0]
        try:
            tz = int(raw_tz)
        except ValueError as exc:
            raise ApiError(400, "tz 需为整数分钟", "INVALID_TZ") from exc
        if abs(tz) > 840:
            raise ApiError(400, "tz 需为不超过 ±840 的整数（分钟）", "INVALID_TZ")
        try:
            # 日期由 RTC 权威给出；网关不自己算日期时间。
            resp = self.rtc.call_for_uid(uid, RtcCommand.NOW)
        except RtcContractError as exc:
            raise self.rtc_error(exc) from exc
        data = resp.params.get("data") or {}
        date = str(resp.params.get("date") or (data.get("date") if isinstance(data, dict) else "") or "")
        plans = [
            {
                "planId": p["planId"],
                "title": p["title"],
                "scope": p["scope"],
                "due": p["due"],
                "done": p["done"],
                "checkinTs": p["checkinTs"],
                "status": p["status"],
                "details": p["details"],
            }
            for p in self.db.list_plans(uid)
        ]
        flows: list[dict[str, Any]] = []
        totals: dict[str, dict[str, Any]] = {}
        for entry in self.db.list_ledger(uid):
            if entry["voided"] or entry["kind"] != "event":
                continue
            payload = entry["payload"]
            category = str(payload.get("category") or "")
            if not category:
                continue
            flows.append(
                {
                    "seq": entry["seq"],
                    "time": entry["ts"],
                    "category": category,
                    **({"note": payload["note"]} if payload.get("note") is not None else {}),
                    **({"value": payload["value"]} if payload.get("value") is not None else {}),
                    **({"unit": payload["unit"]} if payload.get("unit") is not None else {}),
                }
            )
            bucket = totals.setdefault(category, {"category": category, "total": 0, "count": 0})
            bucket["count"] += 1
            if isinstance(payload.get("value"), (int, float)) and not isinstance(payload["value"], bool):
                bucket["total"] += payload["value"]
        flows.reverse()
        return {
            "date": date,
            # S4/S5 客户端零换算（RTC#184 / 本仓 #250）：前端 today 只认这里的 date/today，
            # tzOffsetMinutes 回显服务端校验后的用户时区（客户端只上报、不换算）。
            "today": date,
            "tzOffsetMinutes": tz,
            "flows": flows,
            "plans": plans,
            "totalByCategory": list(totals.values()),
            "streakDays": 0,
            "checkinStreakDays": 0,
            "top3": [],
            "plansSource": "projection",
            "rtc": {"code": resp.code, "rev": resp.rev, "seq": resp.seq},
        }

    def create_plan(self, uid: str, body: Mapping[str, Any]) -> dict[str, Any]:
        title = str(body.get("title") or "").strip()
        if not title:
            raise ApiError(400, "title 必填", "INVALID_ARGUMENT")
        scope = body.get("scope", "day")
        if scope not in SUPPORTED_SCOPES:
            raise ApiError(400, f"scope 必须是 {' | '.join(sorted(SUPPORTED_SCOPES))}", "INVALID_ARGUMENT")
        if scope == "deadline":
            due = body.get("due")
            if not isinstance(due, str) or len(due) != 10 or not due[4:5] == "-" or not due[7:8] == "-":
                raise ApiError(400, "scope=deadline 需要 due（YYYY-MM-DD）", "INVALID_ARGUMENT")
        if scope == "ndays" and (not isinstance(body.get("ndays"), int) or body["ndays"] < 1):
            raise ApiError(400, "scope=ndays 需要 ndays ≥ 1", "INVALID_ARGUMENT")
        params = {k: v for k, v in body.items() if v is not None}
        params["title"] = title
        params["scope"] = scope
        key = uuid.uuid4().hex
        try:
            # 创建入口收口：带时间/提醒的计划一律经缝 B create，网关不自行算日期时间。
            resp = self.rtc.call_for_uid(uid, RtcCommand.CREATE, params, idempotency_key=key)
        except RtcContractError as exc:
            raise self.rtc_error(exc) from exc
        plan_id = str(resp.params.get("planId") or resp.params.get("uid") or key)
        self.db.upsert_plan(
            uid,
            plan_id,
            {
                "title": title,
                "scope": scope,
                "due": body.get("due"),
                "details": body.get("details"),
                "meta": {
                    "idempotencyKey": key,
                    "rtcRev": resp.rev,
                    "rtcSeq": resp.seq,
                    "weekdays": body.get("weekdays"),
                    "ndays": body.get("ndays"),
                    "timesPerPeriod": body.get("timesPerPeriod"),
                },
            },
        )
        self.db.append_ledger(uid, "plan", {"planId": plan_id, "title": title, "scope": scope})
        return {"planId": plan_id, "ts": now_ms(), "code": resp.code, "rev": resp.rev}

    def update_plan(self, uid: str, plan_id: str, body: Mapping[str, Any]) -> dict[str, Any]:
        existing = self.db.get_plan(uid, plan_id)
        if existing is None:
            raise ApiError(404, "planId 不存在", "NOT_FOUND")
        allowed = {"title", "scope", "due", "ndays", "details", "weekdays"}
        patch = {k: v for k, v in body.items() if k in allowed and v is not None}
        key = uuid.uuid4().hex
        rtc_params = {"planId": plan_id, **patch}
        try:
            resp = self.rtc.call_for_uid(uid, RtcCommand.EDIT, rtc_params, idempotency_key=key)
        except RtcContractError as exc:
            if exc.code not in ("UNKNOWN_COMMAND", "UNKNOWN_CMD", "COMMAND_NOT_FOUND"):
                raise self.rtc_error(exc) from exc
            if any(k in patch for k in ("due", "ndays", "scope")):
                raise self.rtc_error(exc) from exc
            resp = None
        fields = dict(patch)
        if resp is not None:
            fields["meta"] = {**existing.get("meta", {}), "editKey": key, "rtcRev": resp.rev}
        self.db.upsert_plan(uid, plan_id, fields)
        self.db.append_ledger(uid, "plan_update", {"planId": plan_id, "patch": patch})
        title = str(fields.get("title", existing["title"]))
        return {"ok": True, "planId": plan_id, "title": title}

    def checkin(self, uid: str, body: Mapping[str, Any]) -> dict[str, Any]:
        plan_id = str(body.get("planId") or "").strip()
        if not plan_id:
            raise ApiError(400, "planId 必填", "INVALID_ARGUMENT")
        plan = self.db.get_plan(uid, plan_id)
        if plan is None:
            raise ApiError(404, "planId 不存在", "NOT_FOUND")
        done = bool(body.get("done", True))
        payload: dict[str, Any] = {"planId": plan_id, "done": done}
        resp = None
        if done:
            rtc_params: dict[str, Any] = {"planId": plan_id, "done": True}
            if body.get("date") is not None:
                rtc_params["date"] = body["date"]
            key = uuid.uuid4().hex
            try:
                resp = self.rtc.call_for_uid(uid, RtcCommand.ACK, rtc_params, idempotency_key=key)
            except RtcContractError as exc:
                raise self.rtc_error(exc) from exc
            payload["rtcCode"] = resp.code
            payload["rtcRev"] = resp.rev
        else:
            if body.get("voidSeq") is not None:
                self.db.void_ledger(uid, int(body["voidSeq"]))
        self.db.upsert_plan(uid, plan_id, {"done": done})
        entry = self.db.append_ledger(uid, "checkin", payload)
        result: dict[str, Any] = {"ok": True, "seq": entry["seq"], "ts": entry["ts"]}
        if resp is not None:
            result["code"] = resp.code
            result["params"] = resp.params
        return result

    def rtc_overview(self, uid: str) -> dict[str, Any]:
        try:
            return self.rtc.overview(uid).raw
        except RtcContractError as exc:
            raise self.rtc_error(exc) from exc


    def _build_engine(self, uid: str) -> ConversationEngine | None:
        """按用户当前激活的 BYOK 模型装配对话引擎；未配置模型返回 None。"""
        active_id = self.route_store.get_active_model(uid)
        if not active_id:
            return None
        row = self.route_store.get_model(uid, active_id)
        if not row or not row.get("api_key_enc"):
            return None
        try:
            api_key = route_crypto.decrypt(row["api_key_enc"], route_crypto.master_key(self.config.data_dir, None))
        except (ValueError, OSError):
            return None
        llm = LLMClient(LLMConfig(base_url=row["base_url"], api_key=api_key, model=row["model"]))
        return ConversationEngine(
            tools=self.tools,
            llm=llm,
            memory=MemoryStore(self.db),
            log_dir=self.log_dir,
        )

    def _on_im_message(self, msg: Any) -> str:
        """IM 入站 → 对话引擎（受控 rtc_* 工具）→ 同一渠道投递。"""
        uid = getattr(msg, "uid", None) or f"im:{msg.channel}:{getattr(msg, 'bind_key', '')}"
        engine = self._build_engine(uid)
        if engine is None:
            return i18n.render("RTC_ERROR", locale="zh")
        result = engine.run_turn(uid, f"im:{msg.channel}:{uid}", str(getattr(msg, "text", "") or ""))
        return result.text

class GatewayHandler(BaseHTTPRequestHandler):
    gateway: GatewayApp
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stderr.write("[gateway] " + (fmt % args) + "\n")

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_PUT(self) -> None:
        self._dispatch("PUT")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")

    def do_PATCH(self) -> None:
        self._dispatch("PATCH")

    def _send_json(self, status: int, payload: Any, set_cookie: str | None = None) -> None:
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        headers = {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": str(len(raw)),
            "Cache-Control": "no-store",
        }
        if set_cookie:
            headers["Set-Cookie"] = set_cookie
        self.send_response(status)
        for k, v in headers.items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(raw)

    def _read_raw_bounded(self, limit: int) -> bytes:
        length = int(self.headers.get("Content-Length") or 0)
        if length > limit:
            raise ApiError(413, "请求体过大", "BODY_TOO_LARGE")
        return self.rfile.read(length) if length > 0 else b""

    def _read_raw(self) -> bytes:
        return self._read_raw_bounded(BODY_LIMIT)
    def _send_download(self, download: Download) -> None:
        raw = download.text.encode("utf-8")
        self.send_response(download.status)
        self.send_header("Content-Type", download.content_type)
        self.send_header("Content-Disposition", f'attachment; filename="{download.filename}"')
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if length > BODY_LIMIT:
            raise ApiError(413, "请求体过大", "BODY_TOO_LARGE")
        raw = self.rfile.read(length) if length > 0 else b""
        if not raw:
            return {}
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            raise ApiError(400, "请求体不是合法 JSON", "INVALID_JSON") from exc
        if not isinstance(parsed, dict):
            raise ApiError(400, "请求体必须是 JSON 对象", "INVALID_JSON")
        return parsed

    def _locale(self, query: Mapping[str, list[str]]) -> str:
        lang = query.get("lang", [None])[0]
        if lang:
            return lang
        accept = self.headers.get("Accept-Language", "")
        return "en" if accept.lower().startswith("en") else i18n.DEFAULT_LOCALE

    def _dispatch(self, method: str) -> None:
        split = urlsplit(self.path)
        path = unquote(split.path).rstrip("/") or "/"
        query = parse_qs(split.query, keep_blank_values=True)
        try:
            if method in ("POST", "PUT", "DELETE", "PATCH") and path.startswith("/api"):
                if not auth.same_origin_ok(self.headers):
                    raise ApiError(403, "cross-origin request rejected", "CROSS_ORIGIN")
            if not path.startswith("/api"):
                self._serve_static(method, path)
                return
            result = self._route(method, path, query)
            if isinstance(result, Download):
                self._send_download(result)
                return
            if isinstance(result, tuple):
                if len(result) == 3:
                    status, body, cookie = result
                else:  # 预分发处理器可直接返回 (status, body)
                    status, body = result
                    cookie = None
            else:
                status, body, cookie = 200, result, None
            self._send_json(status, body, cookie)
        except auth.AuthError as exc:
            self._send_json(exc.status, {"error": exc.message, "code": exc.code})
        except ApiError as exc:
            self._send_json(exc.status, {"error": exc.message, "code": exc.code})
        except RouteError as exc:  # 预分发端点（install-zip 等）直接抛 RouteError：归一状态码
            self._send_json(exc.status, {"error": exc.message, "code": exc.code})
        except SseCompleted:
            pass  # SSE 已写完并关闭
        except Exception as exc:  # noqa: BLE001 - 兜底不泄漏栈
            sys.stderr.write(f"[gateway] unhandled error: {exc!r}\n")
            self._send_json(500, {"error": "internal server error", "code": "INTERNAL_ERROR"})

    def _route(
        self, method: str, path: str, query: Mapping[str, list[str]]
    ) -> tuple[int, Any, str | None] | Any:
        app = self.gateway

        # ── 免鉴权 ───────────────────────────────────────────
        if method == "GET" and path == "/api/health":
            return app.health(query)
        if method == "POST" and path == "/api/auth/register":
            body = self._read_json()
            uid, username = auth.register_user(app.db, str(body.get("username") or ""), str(body.get("password") or ""))
            app.rtc.workspace(uid)  # 一用户一 workspace，注册即建立
            token = app.sessions.issue(uid)
            return 200, {"uid": uid, "username": username}, auth.session_cookie(token, app.config.session_ttl_seconds)
        if method == "POST" and path == "/api/auth/login":
            body = self._read_json()
            uid, username = auth.authenticate(app.db, str(body.get("username") or ""), str(body.get("password") or ""))
            app.rtc.workspace(uid)
            token = app.sessions.issue(uid)
            return 200, {"uid": uid, "username": username}, auth.session_cookie(token, app.config.session_ttl_seconds)
        if method == "POST" and path == "/api/auth/logout":
            app.sessions.revoke(auth.cookie_token(self.headers))
            return 200, {"ok": True}, auth.clear_cookie()

        # ── 登录门：cookie 同源鉴权 ───────────────────────────
        uid = app.sessions.verify(auth.cookie_token(self.headers))
        if uid is None or app.db.get_user_by_uid(uid) is None:
            raise auth.AuthError("unauthorized", 401, "UNAUTHORIZED")

        if method == "GET" and path == "/api/auth/me":
            return auth.user_me(app.db, uid)
        if method == "PUT" and path == "/api/auth/profile":
            return auth.update_profile(app.db, uid, self._read_json())

        if method == "GET" and path == "/api/today":
            return app.today(uid, query)

        if method == "POST" and path == "/api/checkin":
            return app.checkin(uid, self._read_json())

        if method == "POST" and path == "/api/plans":
            return app.create_plan(uid, self._read_json())
        if path.startswith("/api/plans/"):
            plan_id = unquote(path[len("/api/plans/"):])
            if "/" not in plan_id and method == "PUT":
                return app.update_plan(uid, plan_id, self._read_json())

        if method == "GET" and path == "/api/rtc/overview":
            return app.rtc_overview(uid)
        if method == "GET" and path == "/api/tools":
            return {"tools": app.tools.schemas()}
        if path.startswith("/api/tools/") and method == "POST":
            name = unquote(path[len("/api/tools/"):])
            if "/" not in name:
                return app.tools.call(name, self._read_json(), uid=uid, locale=self._locale(query))

        # 基础清单 / 对话入口（与 gateway.db 表对齐）
        if method == "GET" and path == "/api/plan-containers":
            return app.db.list_containers(uid)
        if method == "POST" and path == "/api/plan-containers":
            body = self._read_json()
            name = str(body.get("name") or "").strip()
            if not name:
                raise ApiError(400, "name 必填", "INVALID_ARGUMENT")
            cid = uuid.uuid4().hex
            app.db.insert_container(uid, cid, name)
            return {"containerId": cid}
        if method == "GET" and path == "/api/conversations":
            return app.db.list_conversations(uid)
        if method == "POST" and path == "/api/conversations":
            body = self._read_json()
            title = str(body.get("title") or "").strip()
            return app.db.insert_conversation(uid, uuid.uuid4().hex, title)

        # IM 通道与对话轮次（#247 / #248）
        if method == "GET" and path == "/api/im/channels":
            return {"channels": sorted(app.im.channels())}
        if method == "POST" and path.startswith("/api/im/") and path.endswith("/callback"):
            channel = path[len("/api/im/"):-len("/callback")]
            raw = self._read_raw()
            try:
                body = json.loads(raw.decode("utf-8")) if raw else {}
            except (ValueError, UnicodeDecodeError) as exc:
                raise ApiError(400, "请求体不是合法 JSON", "INVALID_JSON") from exc
            res = app.im.dispatch_callback(
                channel, body, headers=self.headers, raw_body=raw,
                on_message=app._on_im_message, locale=app._locale(query),
            )
            return 200, res
        if method == "POST" and path.startswith("/api/im/") and path.endswith("/poll"):
            channel = path[len("/api/im/"):-len("/poll")]
            return 200, {"processed": app.im.poll_once(
                channel, on_message=app._on_im_message, locale=app._locale(query)
            )}
        if method == "POST" and path == "/api/chat/turn":
            body = self._read_json()
            cid = str(body.get("conversationId") or "").strip()
            text = str(body.get("text") or "").strip()
            if not cid or not text:
                raise ApiError(400, "conversationId 与 text 必填", "INVALID_ARGUMENT")
            engine = app._build_engine(uid)
            if engine is None:
                raise ApiError(400, "请先配置并激活 BYOK 模型", "MODEL_NOT_CONFIGURED")
            result = engine.run_turn(uid, cid, text, locale=app._locale(query))
            return 200, {
                "conversationId": result.conversation_id,
                "turnId": result.turn_id,
                "status": result.status,
                "text": result.text,
                "steps": result.steps,
            }

        # 技能 ZIP 上传（multipart 原始字节）与安装进度 SSE：不走 JSON dispatch，预分发
        if method == "POST" and path == "/api/skills/install-zip":
            raw = self._read_raw_bounded(route_skills.MAX_ZIP_BYTES + (1 << 20))
            ctx_like = self._skills_ctx(uid)
            return route_skills.install_zip_upload(uid, raw, self.headers.get("Content-Type", ""), ctx_like)
        if method == "GET" and path.startswith("/api/skills/") and path.endswith("/install-events"):
            sid = path[len("/api/skills/"):-len("/install-events")]
            return self._stream_skill_events(uid, sid)

        # 扩展路由（缝 A）：命中返回 (status, body)，未命中返回 None
        # 扩展路由（缝 A）：命中返回 (status, body) 或 Download，未命中返回 None
        ext = dispatch(method, path, query, self._read_json(), uid, {"db": app.db, "rtc": app.rtc, "config": app.config})
        if ext is not None:
            if isinstance(ext, Download):
                return ext
            status, body = ext
            return status, body, None

        raise ApiError(404, "not found", "NOT_FOUND")

    def _skills_ctx(self, uid: str) -> Any:
        """为 ZIP 上传构造 skills 模块可用的 Context（复用 dispatch 的依赖装配）。"""
        from gateway.routes import handlers as H

        app = self.gateway
        resolved = H.Deps.resolve({"db": app.db, "rtc": app.rtc, "config": app.config})
        store = RouteStore(app.db)
        return H.Context(
            uid=uid, method="POST", path="/api/skills/install-zip",
            params={}, query={}, body={}, deps=resolved, store=store,
        )

    def _stream_skill_events(self, uid: str, sid: str) -> None:
        """SSE 安装进度：断连立即终止推送并注销订阅者（#205），带心跳。"""
        app = self.gateway
        conn = self.connection

        def client_alive() -> bool:
            try:
                readable, _, _ = select.select([conn], [], [], 0)
                if not readable:
                    return True
                return conn.recv(1, socket.MSG_PEEK) != b""
            except OSError:
                return False

        gen = route_skills.progress_stream(uid, sid, app.db, client_alive=client_alive)
        if gen is None:
            raise ApiError(404, "技能不存在", "NOT_FOUND")
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            for chunk in gen:
                self.wfile.write(chunk.encode("utf-8"))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass  # 客户端断连：生成器 finally 会注销订阅者
        finally:
            close = getattr(gen, "close", None)
            if close is not None:
                close()
        raise SseCompleted()

    def _accepts_gzip(self) -> bool:
        for part in self.headers.get("Accept-Encoding", "").split(","):
            pieces = [p.strip().lower() for p in part.split(";")]
            if pieces[0] == "gzip":
                q = next((p[2:] for p in pieces[1:] if p.startswith("q=")), "1")
                try:
                    return float(q) > 0
                except ValueError:
                    return False
        return False

    @staticmethod
    def _etag_matches(etag: str, header: str) -> bool:
        tokens = {t.strip() for t in header.split(",")}
        return "*" in tokens or etag in tokens

    def _serve_static(self, method: str, path: str) -> None:
        static = self.gateway.config.static_dir
        if method != "GET" or static is None or not static.is_dir():
            raise ApiError(404, "not found", "NOT_FOUND")
        rel = path.lstrip("/") or "index.html"
        target = (static / rel).resolve()
        try:
            target.relative_to(static.resolve())
        except ValueError as exc:
            raise ApiError(403, "forbidden", "FORBIDDEN") from exc
        if not target.is_file():
            target = static / "index.html"  # SPA 回退
        if not target.is_file():
            raise ApiError(404, "not found", "NOT_FOUND")
        st = target.stat()
        etag = '"' + hashlib.sha256(f"{st.st_mtime_ns}:{st.st_size}:{st.st_ino}".encode()).hexdigest()[:16] + '"'
        immutable = rel.startswith("assets/") and bool(HASHED_ASSET.search(target.name))
        headers = {
            "Cache-Control": "public, max-age=31536000, immutable" if immutable else "no-cache",
            "ETag": etag,
        }
        compressible = target.suffix.lower() in COMPRESSIBLE_SUFFIXES
        if compressible:
            headers["Vary"] = "Accept-Encoding"
        if self._etag_matches(etag, self.headers.get("If-None-Match", "")):
            self.send_response(304)
            for k, v in headers.items():
                self.send_header(k, v)
            self.end_headers()
            return
        ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        headers["Content-Type"] = ctype
        cache = self.gateway.static_cache
        cache_key = (str(target), st.st_mtime_ns, st.st_size)
        payload: bytes | None = None
        if compressible and self._accepts_gzip():
            payload = cache.get(cache_key)
            if payload is None and st.st_size <= cache.limit:
                with STATIC_COMPRESS_LOCK:
                    payload = cache.get(cache_key)
                    if payload is None:
                        buf = io.BytesIO()
                        with target.open("rb") as src, gzip.GzipFile(filename="", mode="wb", fileobj=buf, mtime=0) as gz:
                            shutil.copyfileobj(src, gz, STATIC_CHUNK)
                        payload = buf.getvalue()
                        cache.put(cache_key, payload)
        if payload is not None:
            headers["Content-Encoding"] = "gzip"
        headers["Content-Length"] = str(len(payload) if payload is not None else st.st_size)
        self.send_response(200)
        for k, v in headers.items():
            self.send_header(k, v)
        self.end_headers()
        if payload is not None:
            for offset in range(0, len(payload), STATIC_CHUNK):
                self.wfile.write(payload[offset:offset + STATIC_CHUNK])
        else:
            with target.open("rb") as src:
                shutil.copyfileobj(src, self.wfile, STATIC_CHUNK)
