"""出站网络安全守卫（netguard）：全仓共享的 SSRF 防御（#238 范式收敛）。

契约：**任何由服务器代发请求的用户可控 URL（MCP 注册/调用、技能来源下载、任务源抓取等）
必须先过 `validate_url`**：
- 仅允许 http(s) scheme、拒绝内嵌凭据、拒绝 fragment、拒绝 localhost/.localhost/.local 主机；
- IP 直写目标与 DNS 解析后的每个结果 IP 都要过 `assert_public_ip`
  （拒环回/链路本地/私网/保留/组播/未指定地址，防 rebinding 初探）；
- 实际发起请求必须使用本模块的 `opener`（禁重定向）：重定向会把校验过的目标
  换成任意地址，一律抛 `RedirectBlocked`。

MCPS 域错误码语义（RouteError 400 / MCP_REDIRECT_REJECTED）与 #238 原实现保持一致。
"""

from __future__ import annotations

import ipaddress
import socket
import urllib.parse
import urllib.request
from typing import Any, Callable

from .handlers import RouteError


class RedirectBlocked(Exception):
    """目标返回重定向：netguard 一律拒绝（校验过的目标不允许被替换）。"""


# ── DNS 解析与 IP 校验 ───────────────────────────────────────
def _resolve_host(host: str) -> list[str]:
    """DNS 解析（可被测试替换）；失败视为不可达。"""
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError as exc:
        raise RouteError(400, f"无法解析主机：{host}", "INVALID_ARGUMENT") from exc
    return [info[4][0] for info in infos]


def assert_public_ip(ip_text: str) -> None:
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
        raise RouteError(400, f"目标地址指向内网/保留地址（{ip}），已拒绝", "INVALID_ARGUMENT")


# 兼容旧名（mcps.py 原实现名）
_assert_public_ip = assert_public_ip


def validate_url(url: str, *, resolve_host: Callable[[str], list[str]] | None = None) -> str:
    """校验出站 URL：通过原样返回，不通过抛 RouteError(400)。"""
    resolver = _resolve_host if resolve_host is None else resolve_host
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
        raise RouteError(400, "目标地址指向本机，已拒绝", "INVALID_ARGUMENT")
    if urllib.parse.urlsplit(url).fragment:
        raise RouteError(400, "url 不允许 fragment", "INVALID_ARGUMENT")
    try:
        ipaddress.ip_address(host)
        ip_literal = True
    except ValueError:
        ip_literal = False
    if ip_literal:
        assert_public_ip(host)
    else:
        for resolved in resolver(host):
            assert_public_ip(resolved)  # DNS 解析后再校验（防 rebinding 初探）
    return url


# 兼容旧名（mcps.py 原实现名）
validate_mcp_url = validate_url


# ── 禁重定向 opener ──────────────────────────────────────────
class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:  # noqa: ARG002
        raise RedirectBlocked("目标返回重定向，已拒绝")


OPENER = urllib.request.build_opener(_NoRedirect)
