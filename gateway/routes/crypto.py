"""BYOK 密钥的网关侧加密（标准库实现，密钥永不回传）。

采用 encrypt-then-MAC：HMAC-SHA256 派生密钥流 + HMAC-SHA256 认证标签。
主密钥优先取 deps["secret"] / OP_SECRET_KEY，否则落在 <data_dir>/secret.key（0600）。
"""

from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import threading
from pathlib import Path

FORMAT_PREFIX = "v1"
_NONCE_LEN = 12
_TAG_LEN = 16


def derive_key(secret: str | bytes) -> bytes:
    raw = secret.encode("utf-8") if isinstance(secret, str) else secret
    return hashlib.sha256(raw).digest()


# #358：按 (目录, mtime_ns, size) 缓存主密钥，避免每轮对话读盘与 SHA-256
_MASTER_KEY_CACHE: dict[tuple[str, int, int], bytes] = {}
_MASTER_KEY_LOCK = threading.Lock()


def master_key(data_dir: Path | str | None, override: str | bytes | None = None) -> bytes:
    if override is not None:
        return derive_key(override)
    env = os.environ.get("OP_SECRET_KEY")
    if env:
        return derive_key(env)
    if data_dir is None:
        raise ValueError("BYOK 加密需要 data_dir 或 OP_SECRET_KEY")
    root = Path(data_dir).expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)
    key_file = root / "secret.key"
    if not key_file.exists():
        token = secrets.token_hex(32).encode("ascii")
        fd = os.open(str(key_file), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as fh:
            fh.write(token)
    stat = key_file.stat()
    cache_key = (str(root), int(stat.st_mtime_ns), int(stat.st_size))
    with _MASTER_KEY_LOCK:
        cached = _MASTER_KEY_CACHE.get(cache_key)
        if cached is not None:
            return cached
        key = derive_key(key_file.read_bytes().strip())
        _MASTER_KEY_CACHE[cache_key] = key
        return key


def _keystream(key: bytes, nonce: bytes, length: int) -> bytes:
    out = bytearray()
    counter = 0
    while len(out) < length:
        out.extend(hmac.new(key, nonce + counter.to_bytes(4, "big"), hashlib.sha256).digest())
        counter += 1
    return bytes(out[:length])


def encrypt(plaintext: str, key: bytes) -> str:
    nonce = secrets.token_bytes(_NONCE_LEN)
    raw = plaintext.encode("utf-8")
    cipher = bytes(a ^ b for a, b in zip(raw, _keystream(key, nonce, len(raw))))
    tag = hmac.new(key, b"tag" + nonce + cipher, hashlib.sha256).digest()[:_TAG_LEN]
    return f"{FORMAT_PREFIX}:{nonce.hex()}:{cipher.hex()}:{tag.hex()}"


def decrypt(blob: str, key: bytes) -> str:
    parts = blob.split(":")
    if len(parts) != 4 or parts[0] != FORMAT_PREFIX:
        raise ValueError("密文格式非法")
    nonce = bytes.fromhex(parts[1])
    cipher = bytes.fromhex(parts[2])
    tag = bytes.fromhex(parts[3])
    expected = hmac.new(key, b"tag" + nonce + cipher, hashlib.sha256).digest()[:_TAG_LEN]
    if not hmac.compare_digest(tag, expected):
        raise ValueError("密文认证失败")
    raw = bytes(a ^ b for a, b in zip(cipher, _keystream(key, nonce, len(cipher))))
    return raw.decode("utf-8")
