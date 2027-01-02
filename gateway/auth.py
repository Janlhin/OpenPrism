"""账号与会话：scrypt 慢哈希 + 随机令牌 + 过期/撤消 + 同源 cookie 鉴权。"""

from __future__ import annotations

import hashlib
import hmac
import os
import re
import secrets
import sqlite3
from http.cookies import SimpleCookie
from typing import Mapping

from .db import GatewayDB, now_ms

TIMEZONE_RE = re.compile(r"^[A-Za-z0-9_+\-/]{1,64}(/[A-Za-z0-9_+\-]{1,64}){1,3}$|^(UTC|GMT|Etc/UTC|Etc/GMT)$")

COOKIE_NAME = "op_session"
SCRYPT_N = 16384
SCRYPT_R = 8
SCRYPT_P = 1
KEY_LENGTH = 64
SALT_LENGTH = 16
SESSION_TTL_SECONDS = 30 * 24 * 60 * 60
USERNAME_RE = re.compile(r"^[^\s]{2,32}$")


class AuthError(Exception):
    def __init__(self, message: str, status: int = 400, code: str = "AUTH_ERROR") -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code


def hash_password(password: str, salt: str | None = None) -> tuple[str, str]:
    """返回 (salt_hex, hash_hex)。"""
    salt_hex = salt if salt is not None else secrets.token_hex(SALT_LENGTH)
    key = hashlib.scrypt(
        password.encode("utf-8"),
        salt=bytes.fromhex(salt_hex),
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
        dklen=KEY_LENGTH,
    )
    return salt_hex, key.hex()


def verify_password(password: str, salt: str, expected_hash: str) -> bool:
    _, derived = hash_password(password, salt)
    return hmac.compare_digest(derived, expected_hash)


def validate_username(username: str) -> str:
    if not USERNAME_RE.match(username):
        raise AuthError("username 需要 2-32 个字符且不含空白", 400, "INVALID_USERNAME")
    return username


def validate_password(password: str) -> str:
    if len(password) < 6:
        raise AuthError("password 至少 6 位", 400, "INVALID_PASSWORD")
    return password


def validate_timezone(value: str) -> str:
    """IANA 时区名校验（S6，Rules_Todo_Cron#184）：拒绝偏移量写法（如 +08:00）静默引导。

    ZoneInfo 加载校验尽力而为：环境装了 tzdata 就强校验；纯正则合法但加载环境不支持时放行，
    由 RTC 侧 install.py / ZoneInfo 兜底拒绝。
    """
    tz = value.strip()
    if not TIMEZONE_RE.match(tz):
        raise AuthError("timezone 需为 IANA 名（如 Asia/Shanghai），不接受 +08:00 这类偏移写法", 400, "INVALID_TZ")
    try:
        from zoneinfo import ZoneInfo

        ZoneInfo(tz)
    except Exception as exc:  # noqa: BLE001 - 尽力而为强校验，见下
        # 环境完全无 tz 数据（如裸 Windows）时 UTC 也加载不了 → 放行，交 RTC install.py 校验；
        # 只有「UTC 能加载而目标名加载不了」才判定为非法 IANA 名。
        try:
            from zoneinfo import ZoneInfo as _Z

            _Z("UTC")
        except Exception:  # noqa: BLE001
            return tz
        raise AuthError(f"timezone 不是可加载的 IANA 名: {tz}", 400, "INVALID_TZ") from exc
    return tz


def cookie_token(headers: Mapping[str, str]) -> str | None:
    raw = headers.get("Cookie") or headers.get("cookie")
    if not raw:
        return None
    jar: SimpleCookie = SimpleCookie()
    try:
        jar.load(raw)
    except Exception:
        return None
    morsel = jar.get(COOKIE_NAME)
    return morsel.value if morsel else None


def session_cookie(token: str, max_age: int = SESSION_TTL_SECONDS) -> str:
    return f"{COOKIE_NAME}={token}; HttpOnly; Path=/; SameSite=Lax; Max-Age={max_age}"


def clear_cookie() -> str:
    return f"{COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0"


def same_origin_ok(headers: Mapping[str, str]) -> bool:
    """cookie 同源校验：浏览器带 Origin 时，仅允许与 Host 同主机同源的写请求。"""
    origin = headers.get("Origin") or headers.get("origin")
    if not origin:
        return True
    host = headers.get("Host") or headers.get("host")
    if not host:
        return False
    try:
        from urllib.parse import urlsplit

        parts = urlsplit(origin)
        origin_host = parts.netloc
        scheme = parts.scheme
    except ValueError:
        return False
    if scheme not in ("http", "https") or not origin_host:
        return False
    # 同源（端口也需一致）；本地桌面壳 webview 可能用 file:// 打开，但 fetch 会带 Host，此时 Origin 为 null
    return origin_host.lower() == host.lower()


class SessionStore:
    def __init__(self, db: GatewayDB, ttl_seconds: int = SESSION_TTL_SECONDS) -> None:
        self.db = db
        self.ttl_seconds = ttl_seconds

    def issue(self, uid: str) -> str:
        token = secrets.token_hex(24)
        issued = now_ms()
        expires = issued + self.ttl_seconds * 1000
        self.db.insert_session(token, uid, issued, expires)
        return token

    def verify(self, token: str | None) -> str | None:
        if not token:
            return None
        return self.db.session_uid(token, now_ms())

    def revoke(self, token: str | None) -> None:
        if token:
            self.db.revoke_session(token)


def register_user(db: GatewayDB, username: str, password: str) -> tuple[str, str]:
    username = validate_username(username.strip())
    validate_password(password)
    if db.get_user_by_name(username) is not None:
        raise AuthError("username already taken", 409, "USERNAME_TAKEN")
    uid = uuid_hex()
    salt, pwd_hash = hash_password(password)
    try:
        # #59：唯一约束是并发注册的最终守卫，撞约束归一为 409 而非未捕获 500
        db.insert_user(uid, username, salt, pwd_hash, now_ms())
    except sqlite3.IntegrityError as exc:
        raise AuthError("username already taken", 409, "USERNAME_TAKEN") from exc
    return uid, username


def authenticate(db: GatewayDB, username: str, password: str) -> tuple[str, str]:
    row = db.get_user_by_name(username)
    if row is None or not verify_password(password, row["salt"], row["pwd_hash"]):
        raise AuthError("用户名或密码错误", 401, "INVALID_CREDENTIALS")
    return row["uid"], row["username"]


def user_me(db: GatewayDB, uid: str) -> dict[str, object]:
    row = db.get_user_by_uid(uid)
    if row is None:
        raise AuthError("unauthorized", 401, "UNAUTHORIZED")
    view: dict[str, object] = {
        "uid": uid,
        "username": row["username"],
        "face": {"avatar": row["avatar"] or "", "emoji": row["emoji"] or "", "color": row["color"] or ""},
    }
    if row["tz_offset_minutes"] is not None:
        view["tzOffsetMinutes"] = row["tz_offset_minutes"]
    # S6/S7（Rules_Todo_Cron#184）：档案 IANA 时区与「用户已确认过时区」标记
    if row["timezone"] is not None:
        view["timezone"] = row["timezone"]
    view["tzConfirmed"] = bool(row["tz_confirmed"])
    return view


def update_profile(db: GatewayDB, uid: str, patch: Mapping[str, object]) -> dict[str, object]:
    allowed: dict[str, object] = {}
    for key in ("avatar", "emoji", "color"):
        if key in patch and patch[key] is not None:
            value = str(patch[key])
            if len(value) > 4096:
                raise AuthError(f"{key} 过长", 400, "INVALID_PROFILE")
            allowed[key] = value if value != "" else None
    if "tzOffsetMinutes" in patch and patch["tzOffsetMinutes"] is not None:
        raw = patch["tzOffsetMinutes"]
        if isinstance(raw, bool) or not isinstance(raw, int) or abs(raw) > 840:
            raise AuthError("tzOffsetMinutes 需为不超过 ±840 的整数（分钟）", 400, "INVALID_TZ")
        allowed["tz_offset_minutes"] = raw
    if patch.get("timezone") is not None:
        allowed["timezone"] = validate_timezone(str(patch["timezone"]))
    if "tzConfirmed" in patch and patch["tzConfirmed"] is not None:
        raw_confirm = patch["tzConfirmed"]
        if not isinstance(raw_confirm, bool):
            raise AuthError("tzConfirmed 需为布尔值", 400, "INVALID_PROFILE")
        allowed["tz_confirmed"] = 1 if raw_confirm else 0
    col_map = {
        "avatar": "avatar",
        "emoji": "emoji",
        "color": "color",
        "timezone": "timezone",
        "tz_confirmed": "tz_confirmed",
    }
    db_fields = {col_map.get(k, k): v for k, v in allowed.items()}
    row = db.update_user_profile(uid, db_fields)
    if row is None:
        raise AuthError("unauthorized", 401, "UNAUTHORIZED")
    return user_me(db, uid)


def uuid_hex() -> str:
    return os.urandom(16).hex()
