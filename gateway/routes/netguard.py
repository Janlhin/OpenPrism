"""出站网络安全守卫（netguard）：全仓共享的 SSRF 防御（#238 范式收敛）。

契约：**任何由服务器代发请求的用户可控 URL（MCP 注册/调用、技能来源下载、任务源抓取等）
必须先过 `validate_url`，且实际连接必须经 `OPENER`**：
- 仅允许 http(s) scheme、拒绝内嵌凭据、拒绝 fragment、拒绝 localhost/.localhost/.local 主机；
- IP 直写目标与 DNS 解析后的每个结果 IP 都要过 `assert_public_ip`
  （要求 `is_global`，并拒环回/链路本地/私网/保留/组播/未指定地址及 IANA 特殊用途段）；
- `OPENER` 在每次连接时重新解析并校验，**直接连接已验证 IP**（保留原始 Host 与 TLS SNI，
  从而消除「先校验 DNS、再由 urllib 二次解析」的 DNS rebinding TOCTOU）；
- 显式 `ProxyHandler` 禁用：代理会自行解析目标，使 IP pinning 失效；
- 拒绝重定向：重定向会把校验过的目标换成任意地址，一律抛 `RedirectBlocked`。

MCPS 域错误码语义（RouteError 400 / MCP_REDIRECT_REJECTED）与 #238 原实现保持一致。
"""

from __future__ import annotations

import http.client
import ipaddress
import socket
import ssl
import urllib.error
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


# IANA 特殊用途地址段：不同 Python 版本对 `is_global`/`is_private` 的分类存在差异
# （如 CGNAT 100.64.0.0/10、192.0.0.9/32、192.88.99.0/24），显式拒绝以免 SSRF 绕过。
_DENY_SPECIAL_NETWORKS = tuple(ipaddress.ip_network(cidr) for cidr in (
    "0.0.0.0/8",
    "100.64.0.0/10",      # CGNAT / 共享地址空间
    "169.254.0.0/16",     # 链路本地 / 云元数据
    "192.0.0.0/24",       # IETF 协议分配（含 192.0.0.9/10 任播）
    "192.0.2.0/24",       # TEST-NET-1
    "192.88.99.0/24",     # 6to4 中继任播（已弃用）
    "198.18.0.0/15",      # 基准测试
    "198.51.100.0/24",    # TEST-NET-2
    "203.0.113.0/24",     # TEST-NET-3
    "240.0.0.0/4",        # 保留
    "::/128",             # IPv6 未指定
    "fc00::/7",           # IPv6 唯一本地
    "fe80::/10",          # IPv6 链路本地
    "ff00::/8",           # IPv6 组播
    "2001:db8::/32",      # IPv6 文档
))


def assert_public_ip(ip_text: str) -> None:
    try:
        ip = ipaddress.ip_address(ip_text)
    except ValueError:
        return
    if (
        not ip.is_global
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_private
        or ip.is_reserved
        or ip.is_multicast
        or ip.is_unspecified
        or any(ip in net for net in _DENY_SPECIAL_NETWORKS)
    ):
        raise RouteError(400, f"目标地址指向内网/保留地址（{ip}），已拒绝", "INVALID_ARGUMENT")


# 兼容旧名（mcps.py 原实现名）
_assert_public_ip = assert_public_ip


def validate_url_with_ips(
    url: str, *, resolve_host: Callable[[str], list[str]] | None = None
) -> tuple[str, list[str]]:
    """校验出站 URL，返回 (原 URL, 已验证 IP 列表)；不通过抛 RouteError(400)。"""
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
    if parsed.fragment:
        raise RouteError(400, "url 不允许 fragment", "INVALID_ARGUMENT")
    try:
        ipaddress.ip_address(host)
        ip_literal = True
    except ValueError:
        ip_literal = False
    if ip_literal:
        assert_public_ip(host)
        return url, [host]
    ips = list(resolver(host))
    if not ips:
        raise RouteError(400, f"无法解析主机：{host}", "INVALID_ARGUMENT")
    for resolved in ips:
        assert_public_ip(resolved)  # DNS 解析后再校验（防 rebinding 初探）
    return url, ips


def validate_url(url: str, *, resolve_host: Callable[[str], list[str]] | None = None) -> str:
    """校验出站 URL：通过原样返回，不通过抛 RouteError(400)。"""
    return validate_url_with_ips(url, resolve_host=resolve_host)[0]


# 兼容旧名（mcps.py 原实现名）
validate_mcp_url = validate_url


# ── IP pinning 传输层（消除 DNS rebinding TOCTOU） ───────────
class _PinnedHTTPConnection(http.client.HTTPConnection):
    """Host 头仍为原始域名，socket 直连已校验 IP。"""

    def __init__(self, host: str, port: int, *, pinned_ip: str, timeout: float | None = None) -> None:
        super().__init__(host, port, timeout=timeout)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        self.sock = socket.create_connection((self._pinned_ip, self.port), self.timeout)


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """SNI 与证书校验均按原始域名，socket 直连已校验 IP。"""

    def __init__(
        self, host: str, port: int, *, pinned_ip: str, timeout: float | None = None,
        context: ssl.SSLContext | None = None,
    ) -> None:
        super().__init__(host, port, timeout=timeout, context=context)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        sock = socket.create_connection((self._pinned_ip, self.port), self.timeout)
        try:
            self.sock = self._context.wrap_socket(sock, server_hostname=self.host)
        except BaseException:
            sock.close()
            raise


class _GuardedResponse:
    """http.client.HTTPResponse 的最小上下文管理适配（兼容 urllib 用法）。"""

    def __init__(self, resp: http.client.HTTPResponse, conn: http.client.HTTPConnection) -> None:
        self._resp = resp
        self._conn = conn

    @property
    def status(self) -> int:
        return self._resp.status

    @property
    def headers(self) -> Any:
        return self._resp.headers

    def read(self, amt: int | None = None) -> bytes:
        return self._resp.read(amt)

    def close(self) -> None:
        self._resp.close()
        self._conn.close()

    def __enter__(self) -> _GuardedResponse:
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()


class GuardedOpener:
    """唯一出站通道：连接时解析+校验并 pin IP；禁代理、禁重定向。"""

    _REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})

    def open(
        self, req: urllib.request.Request | str, *, timeout: float | None = None, **kwargs: Any
    ) -> _GuardedResponse:
        request = req if isinstance(req, urllib.request.Request) else urllib.request.Request(str(req))
        url, ips = validate_url_with_ips(request.full_url)  # 连接前当次解析，pin 住结果
        parsed = urllib.parse.urlsplit(url)
        host = parsed.hostname or ""
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        method = str(kwargs.get("method") or request.get_method()).upper()
        body = kwargs.get("data", request.data)
        headers = {k: v for k, v in request.header_items()}
        headers.pop("Host", None)
        headers["Host"] = parsed.netloc  # 保留原始 Host（IP pinning 不能改写 Host）
        selector = urllib.parse.urlunsplit(("", "", parsed.path or "/", parsed.query, ""))
        path = urllib.parse.quote(selector, safe="/%:?@&=+$,;~!*()'")

        last_exc: Exception | None = None
        for ip in ips:
            conn: http.client.HTTPConnection
            if parsed.scheme == "https":
                conn = _PinnedHTTPSConnection(host, port, pinned_ip=ip, timeout=timeout)
            else:
                conn = _PinnedHTTPConnection(host, port, pinned_ip=ip, timeout=timeout)
            try:
                conn.request(method, path, body=body, headers=headers)
                resp = conn.getresponse()
                if resp.status in self._REDIRECT_STATUSES:
                    resp.close()
                    conn.close()
                    raise RedirectBlocked("目标返回重定向，已拒绝")
                guarded = _GuardedResponse(resp, conn)
                if resp.status >= 400:
                    # 保持 urllib 语义（HTTPError），供调用方按状态码分类
                    err = urllib.error.HTTPError(url, resp.status, resp.reason, resp.headers, None)
                    err.fp = guarded
                    raise err
                return guarded
            except urllib.error.HTTPError:
                raise
            except (OSError, http.client.HTTPException) as exc:
                last_exc = exc
                conn.close()
                if isinstance(exc, (TimeoutError, socket.timeout)):
                    raise  # 让调用方保持既有超时分类（如 MCP_TIMEOUT）
                continue
        raise urllib.error.URLError(f"连接已校验目标失败：{last_exc}") from last_exc


# 禁重定向 + 禁环境代理（默认 ProxyHandler 会自行解析目标，破坏 IP pinning）
OPENER = GuardedOpener()
