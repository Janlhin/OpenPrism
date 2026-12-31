"""缝 A MCP 端点：注册/列表/删除 + 注册校验 + 有界调用。

内置旧审查防御：
- #238：注册只收 http(s)，拒绝环回/链路本地/私网/保留地址（IP 直写与 DNS 解析后都校验），
  重定向一律拒绝，防止网关被用作内网探测代理；
- #236：所有远端调用有界超时（探测 15s、tools/list 30s），超时收敛为 504，绝不无限期挂起；
  取消语义由超时兜底（网关侧无可取消回合管道）。
"""

from __future__ import annotations

import ipaddress
import json
import socket
import uuid
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from ..db import now_ms
from .handlers import Context, RouteError

PROBE_TIMEOUT_S = 15.0
CALL_TIMEOUT_S = 30.0


class McpCallError(Exception):
    def __init__(self, message: str, code: str = "MCP_CALL_FAILED") -> None:
        super().__init__(message)
        self.code = code


# ── SSRF 防御（#238） ────────────────────────────────────────
def _resolve_host(host: str) -> list[str]:
    """DNS 解析（可被测试替换）；失败视为不可注册。"""
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError as exc:
        raise RouteError(400, f"无法解析主机：{host}", "INVALID_ARGUMENT") from exc
    return [info[4][0] for info in infos]


def _assert_public_ip(ip_text: str) -> None:
    try:
        ip = ipaddress.ip_address(ip_text)
    except ValueError:
        return
    if (
        ip.is_loopback
        or ip.is_link_local
        or ip.is_private
        or ip.is_reserved
        or ip.is_multicast
        or ip.is_unspecified
    ):
        raise RouteError(400, f"MCP 地址指向内网/保留地址（{ip}），已拒绝", "INVALID_ARGUMENT")


def validate_mcp_url(url: str) -> str:
    if not isinstance(url, str) or len(url) > 2048:
        raise RouteError(400, "url 需为 http(s) 地址", "INVALID_ARGUMENT")
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise RouteError(400, "url 需为 http(s) 地址", "INVALID_ARGUMENT")
    if parsed.username or parsed.password:
        raise RouteError(400, "url 不允许内嵌凭据", "INVALID_ARGUMENT")
    host = parsed.hostname or ""
    if not host:
        raise RouteError(400, "url 缺少主机", "INVALID_ARGUMENT")
    host_lower = host.lower().rstrip(".")
    if host_lower == "localhost" or host_lower.endswith(".localhost") or host_lower.endswith(".local"):
        raise RouteError(400, "MCP 地址指向本机，已拒绝", "INVALID_ARGUMENT")
    if urllib.parse.urlsplit(url).fragment:
        raise RouteError(400, "url 不允许 fragment", "INVALID_ARGUMENT")
    try:
        ipaddress.ip_address(host)
        ip_literal = True
    except ValueError:
        ip_literal = False
    if ip_literal:
        _assert_public_ip(host)
    else:
        for resolved in _resolve_host(host):
            _assert_public_ip(resolved)  # DNS 解析后再校验（防 rebinding 初探）
    return url


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:  # noqa: ARG002
        raise McpCallError("MCP 服务端返回重定向，已拒绝", "MCP_REDIRECT_REJECTED")


_OPENER = urllib.request.build_opener(_NoRedirect)


def mcp_call(url: str, method: str, params: dict[str, Any] | None = None, *, timeout_s: float = CALL_TIMEOUT_S) -> Any:
    """JSON-RPC 调用：有界超时 + 禁重定向（#236/#238）。"""
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}).encode("utf-8")
    request = urllib.request.Request(
        url, data=body, method="POST",
        headers={"Content-Type": "application/json", "Accept": "application/json"},
    )
    try:
        with _OPENER.open(request, timeout=timeout_s) as resp:
            payload = json.loads(resp.read(4 << 20).decode("utf-8", errors="replace"))
    except McpCallError:
        raise
    except urllib.error.HTTPError as exc:
        raise McpCallError(f"MCP 服务端 HTTP {exc.code}", "MCP_HTTP_ERROR") from exc
    except socket.timeout as exc:
        raise McpCallError(f"MCP 调用超时（{timeout_s:g}s）", "MCP_TIMEOUT") from exc
    except (urllib.error.URLError, OSError, ValueError) as exc:
        raise McpCallError(f"MCP 调用失败：{exc}") from exc
    if not isinstance(payload, dict):
        raise McpCallError("MCP 响应不是 JSON 对象", "MCP_BAD_RESPONSE")
    if "error" in payload:
        raise McpCallError(f"MCP 错误：{payload['error']}", "MCP_REMOTE_ERROR")
    return payload.get("result")


# ── HTTP 处理器 ──────────────────────────────────────────────
def get_mcps(ctx: Context) -> tuple[int, dict[str, Any]]:
    with ctx.deps.db.transaction() as conn:
        rows = conn.execute("SELECT id, name, url, created_ts FROM gw_mcps WHERE uid = ? ORDER BY created_ts", (ctx.uid,)).fetchall()
    return 200, [{"id": r["id"], "name": r["name"], "url": r["url"], "createdTs": r["created_ts"]} for r in rows]


def post_mcps(ctx: Context) -> tuple[int, dict[str, Any]]:
    name = ctx.body.get("name")
    url = ctx.body.get("url")
    if not isinstance(name, str) or not name.strip():
        raise RouteError(400, "name 必填", "INVALID_ARGUMENT")
    if not isinstance(url, str) or not url.strip():
        raise RouteError(400, "url 必填", "INVALID_ARGUMENT")
    name = name.strip()[:200]
    url = validate_mcp_url(url.strip())  # #238：注册即拒绝内网目标
    mid = uuid.uuid4().hex
    with ctx.deps.db.transaction() as conn:
        conn.execute(
            "INSERT INTO gw_mcps (id, uid, name, url, created_ts) VALUES (?, ?, ?, ?, ?)",
            (mid, ctx.uid, name, url, now_ms()),
        )
    return 200, {"id": mid, "name": name, "url": url}


def _own_mcp(ctx: Context) -> dict[str, Any]:
    mid = ctx.params.get("id", "")
    with ctx.deps.db.transaction() as conn:
        row = conn.execute("SELECT id, name, url FROM gw_mcps WHERE id = ? AND uid = ?", (mid, ctx.uid)).fetchone()
    if row is None:
        raise RouteError(404, "MCP 不存在", "NOT_FOUND")
    return dict(row)


def delete_mcp(ctx: Context) -> tuple[int, dict[str, Any]]:
    row = _own_mcp(ctx)
    with ctx.deps.db.transaction() as conn:
        conn.execute("DELETE FROM gw_mcps WHERE id = ? AND uid = ?", (row["id"], ctx.uid))
    return 200, {"ok": True}


def post_mcp_tools(ctx: Context) -> tuple[int, dict[str, Any]]:
    row = _own_mcp(ctx)
    try:
        result = mcp_call(row["url"], "tools/list", {}, timeout_s=CALL_TIMEOUT_S)
    except McpCallError as exc:
        status = 504 if exc.code == "MCP_TIMEOUT" else 502
        raise RouteError(status, str(exc), exc.code) from exc
    tools: list[str] = []
    if isinstance(result, dict):
        for tool in result.get("tools") or []:
            if isinstance(tool, dict) and isinstance(tool.get("name"), str):
                tools.append(tool["name"])
    return 200, {"tools": tools[:200]}
