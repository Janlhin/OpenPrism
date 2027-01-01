"""桌面壳设置：落 <data_dir>/desktop-settings.json，由网关与桌面壳共用。"""

from __future__ import annotations

import json
import os
import tempfile
import threading
import uuid
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Mapping

SETTINGS_FILE = "desktop-settings.json"
_PATCH_LOCK = threading.Lock()


@dataclass(frozen=True)
class DesktopSettings:
    trayIcon: bool = True
    minimizeToTray: bool = False
    keepGatewayOnClose: bool = False
    # #279：开机启动默认关，开机只启动网关默认开
    autostart: bool = False
    gatewayOnlyOnAutostart: bool = True

    @classmethod
    def from_mapping(cls, raw: Mapping[str, Any]) -> "DesktopSettings":
        return cls(**{k: raw[k] for k in cls.fields() if k in raw})

    @classmethod
    def fields(cls) -> tuple[str, ...]:
        return tuple(cls.__dataclass_fields__)

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


def settings_path(data_dir: Path) -> Path:
    return data_dir / SETTINGS_FILE


def load(data_dir: Path) -> DesktopSettings:
    path = settings_path(data_dir)
    if not path.is_file():
        return DesktopSettings()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return DesktopSettings()
    if not isinstance(raw, dict):
        return DesktopSettings()
    return DesktopSettings.from_mapping({k: v for k, v in raw.items() if isinstance(v, bool)})


def save(data_dir: Path, settings: DesktopSettings) -> None:
    data_dir.mkdir(parents=True, exist_ok=True)
    path = settings_path(data_dir)
    # 唯一临时文件避免并发写互相覆盖或留下半文件
    with tempfile.NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        dir=data_dir,
        prefix=f".{SETTINGS_FILE}.",
        suffix=f".{uuid.uuid4().hex}.tmp",
        delete=False,
    ) as handle:
        temp = Path(handle.name)
        try:
            handle.write(json.dumps(settings.as_dict(), ensure_ascii=False, indent=2) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        except BaseException:
            temp.unlink(missing_ok=True)
            raise
    try:
        os.replace(temp, path)
    except BaseException:
        temp.unlink(missing_ok=True)
        raise


def patch(data_dir: Path, body: Mapping[str, Any]) -> DesktopSettings:
    """只接受已知布尔字段；未知字段或非法类型报 ValueError 由路由归一为 400。"""
    fields = DesktopSettings.fields()
    for key, value in body.items():
        if key not in fields or not isinstance(value, bool):
            raise ValueError(f"invalid desktop setting: {key}")
    # 串行化读改写，避免并发 PUT 丢失彼此的字段更新
    with _PATCH_LOCK:
        current = load(data_dir)
        updated = DesktopSettings.from_mapping({**current.as_dict(), **body})
        save(data_dir, updated)
    return updated


def is_desktop_shell() -> bool:
    return os.environ.get("OP_DESKTOP_SHELL") == "1"
