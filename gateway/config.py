"""网关运行时配置：全部来自环境变量，标准库实现，无第三方依赖。"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8787
DEFAULT_DATA_DIR = "./data"
DEFAULT_RTC_HTTP_URL = "http://127.0.0.1:8788"
DEFAULT_CONTRACT_VERSION = "1.0"
DEFAULT_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60
DEFAULT_RTC_TIMEOUT_SECONDS = 10.0


@dataclass(frozen=True)
class GatewayConfig:
    host: str = DEFAULT_HOST
    port: int = DEFAULT_PORT
    data_dir: Path = Path(DEFAULT_DATA_DIR)
    rtc_http_url: str = DEFAULT_RTC_HTTP_URL
    contract_version: str = DEFAULT_CONTRACT_VERSION
    session_ttl_seconds: int = DEFAULT_SESSION_TTL_SECONDS
    static_dir: Path | None = None
    rtc_timeout_seconds: float = DEFAULT_RTC_TIMEOUT_SECONDS
    startup_token: str | None = None

    @classmethod
    def from_env(cls, environ: Mapping[str, str] | None = None) -> "GatewayConfig":
        env = os.environ if environ is None else environ
        port = int(env.get("OP_PORT", DEFAULT_PORT))
        if not 1 <= port <= 65535:
            raise ValueError(f"OP_PORT 越界: {port}")
        ttl = int(env.get("OP_SESSION_TTL", DEFAULT_SESSION_TTL_SECONDS))
        if ttl < 1:
            raise ValueError(f"OP_SESSION_TTL 必须为正整数: {ttl}")
        timeout = float(env.get("OP_RTC_TIMEOUT", DEFAULT_RTC_TIMEOUT_SECONDS))
        if timeout <= 0:
            raise ValueError(f"OP_RTC_TIMEOUT 必须为正数: {timeout}")
        rtc_url = env.get("RTC_HTTP_URL", DEFAULT_RTC_HTTP_URL).rstrip("/")
        if not (rtc_url.startswith("http://") or rtc_url.startswith("https://")):
            raise ValueError(f"RTC_HTTP_URL 需为 http(s) 地址: {rtc_url}")
        static_raw = env.get("OP_STATIC_DIR")
        if static_raw is not None:
            static_dir: Path | None = Path(static_raw).expanduser().resolve()
        else:
            candidate = Path(__file__).resolve().parent.parent / "web" / "dist"
            static_dir = candidate if candidate.is_dir() else None
        return cls(
            host=env.get("OP_HOST", DEFAULT_HOST),
            port=port,
            data_dir=Path(env.get("OP_DATA", DEFAULT_DATA_DIR)).expanduser().resolve(),
            rtc_http_url=rtc_url,
            contract_version=env.get("OP_CONTRACT_VERSION", DEFAULT_CONTRACT_VERSION),
            session_ttl_seconds=ttl,
            static_dir=static_dir,
            rtc_timeout_seconds=timeout,
            startup_token=env.get("OP_STARTUP_TOKEN") or None,
        )

    @property
    def db_path(self) -> Path:
        return self.data_dir / "gateway.db"

    @property
    def rtc_root(self) -> Path:
        return self.data_dir / "rtc"
