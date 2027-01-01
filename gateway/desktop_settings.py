"""桌面壳设置：落 <data_dir>/desktop-settings.json，由网关与桌面壳共用。"""

from __future__ import annotations

import json
import os
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Mapping

SETTINGS_FILE = "desktop-settings.json"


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
    temp = path.with_name(f".{SETTINGS_FILE}.tmp")
    temp.write_text(json.dumps(settings.as_dict(), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(temp, path)


def patch(data_dir: Path, body: Mapping[str, Any]) -> DesktopSettings:
    """只接受已知布尔字段；未知字段或非法类型报 ValueError 由路由归一为 400。"""
    fields = DesktopSettings.fields()
    for key, value in body.items():
        if key not in fields or not isinstance(value, bool):
            raise ValueError(f"invalid desktop setting: {key}")
    current = load(data_dir)
    updated = DesktopSettings.from_mapping({**current.as_dict(), **body})
    save(data_dir, updated)
    return updated


def is_desktop_shell() -> bool:
    return os.environ.get("OP_DESKTOP_SHELL") == "1"
