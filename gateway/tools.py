"""受控工具面：模型只能通过 rtc_* 工具访问 RTC，禁裸 CLI、禁直写 rtc.db、写禁 --now。

读：rtc_status / rtc_schedule / rtc_history
预览：rtc_preview（due --dry-run，不写账本）
写：rtc_ack / rtc_postpone / rtc_cancel / rtc_create（幂等键 + rev CAS）
"""

from __future__ import annotations

import re
import uuid
from typing import Any, Mapping

from . import i18n
from .rtc_client import CLIENT_MODEL, RtcClient, RtcCommand, RtcContractError, RtcResponse

READ_TOOLS = frozenset({"rtc_status", "rtc_schedule", "rtc_history", "rtc_preview"})
WRITE_TOOLS = frozenset({"rtc_ack", "rtc_postpone", "rtc_cancel", "rtc_create"})

# 模型不得传时间快照/CLI/DB 路径；时间判定只在 RTC 核内完成。
FORBIDDEN_KEYS = frozenset(
    {
        "--now",
        "now",
        "now_ts",
        "nowTs",
        "force_now",
        "cli",
        "argv",
        "shell",
        "command",
        "workspace",
        "contractVersion",
        "db",
        "db_path",
        "dbPath",
        "rtc.db",
        "sql",
        "iso",
        "when_iso",
        "whenIso",
        "at_iso",
        "raw_iso",
    }
)
RAW_ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}")


def _schema(
    name: str,
    description: str,
    properties: dict[str, dict[str, Any]],
    required: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "name": name,
        "description": description,
        "readOnly": name in READ_TOOLS,
        "requiresIdempotencyKey": name in WRITE_TOOLS,
        "parameters": {
            "type": "object",
            "properties": properties,
            "required": required or [],
            "additionalProperties": False,
        },
    }


IDENTIFIER = {"type": "string", "minLength": 1, "maxLength": 128}
INTENT = {"type": "string", "minLength": 1, "maxLength": 512}

TOOL_SCHEMAS: dict[str, dict[str, Any]] = {
    "rtc_status": _schema(
        "rtc_status",
        "只读：查看当前提醒状态（无副作用）。",
        {"scope": {"type": "string", "enum": ["today", "all"]}, "taskId": IDENTIFIER},
    ),
    "rtc_schedule": _schema(
        "rtc_schedule",
        "只读：查看提醒时刻表；date 由调用方明确传入，模型不自行推算。",
        {"date": {"type": "string", "pattern": "^\\d{4}-\\d{2}-\\d{2}$"}, "limit": {"type": "integer", "minimum": 1, "maximum": 500}},
    ),
    "rtc_history": _schema(
        "rtc_history",
        "只读：查看提醒历史与审计事件。",
        {"limit": {"type": "integer", "minimum": 1, "maximum": 500}, "sinceSeq": {"type": "integer", "minimum": 0}},
    ),
    "rtc_preview": _schema(
        "rtc_preview",
        "预览：due --dry-run / plan 预演，只返回候选窗口 code+params，不写账本。",
        {"title": IDENTIFIER, "when": INTENT, "dryRun": {"type": "boolean"}},
    ),
    "rtc_ack": _schema(
        "rtc_ack",
        "写入：确认一条提醒；必须带幂等键，由 RTC 核做 rev CAS 与时间判定。",
        {"windowId": IDENTIFIER, "taskId": IDENTIFIER, "note": {"type": "string", "maxLength": 512}},
    ),
    "rtc_postpone": _schema(
        "rtc_postpone",
        "写入：推迟提醒；when 只传自然语言意图，不传裸 ISO。",
        {"windowId": IDENTIFIER, "taskId": IDENTIFIER, "when": INTENT},
    ),
    "rtc_cancel": _schema(
        "rtc_cancel",
        "写入：取消提醒；必须带幂等键。",
        {"windowId": IDENTIFIER, "taskId": IDENTIFIER, "reason": {"type": "string", "maxLength": 512}},
    ),
    "rtc_create": _schema(
        "rtc_create",
        "写入：创建提醒或提醒窗口；when 只传意图，由 RTC rtc_nlu 确定性解析；禁止 --now。",
        {
            "title": IDENTIFIER,
            "when": INTENT,
            "window": {"type": "object"},
            "note": {"type": "string", "maxLength": 512},
        },
        ["title"],
    ),
}

_TYPE_MAP: dict[str, tuple[type, ...]] = {
    "string": (str,),
    "integer": (int,),
    "boolean": (bool,),
    "object": (dict,),
    "array": (list,),
    "number": (int, float),
}


class ToolValidationError(Exception):
    def __init__(self, code: str, reason: str, params: dict[str, Any] | None = None) -> None:
        super().__init__(reason)
        self.code = code
        self.reason = reason
        self.params = params or {}


def validate_args(name: str, args: Mapping[str, Any]) -> dict[str, Any]:
    schema = TOOL_SCHEMAS.get(name)
    if schema is None:
        raise ToolValidationError("UNKNOWN_TOOL", name, {"name": name})
    values = dict(args)
    for key in values:
        if key in FORBIDDEN_KEYS or str(key).startswith("--"):
            raise ToolValidationError("FORBIDDEN_PARAM", str(key), {"name": str(key)})
    spec = schema["parameters"]
    for key in spec["required"]:
        if key not in values:
            raise ToolValidationError("INVALID_ARGUMENT", f"缺少必填参数 {key}", {"reason": f"缺少必填参数 {key}"})
    for key, value in values.items():
        prop = spec["properties"].get(key)
        if prop is None:
            raise ToolValidationError("INVALID_ARGUMENT", f"未知参数 {key}", {"reason": f"未知参数 {key}"})
        expected = _TYPE_MAP[prop["type"]]
        if prop["type"] == "integer" and isinstance(value, bool):
            raise ToolValidationError("INVALID_ARGUMENT", f"{key} 需为整数", {"reason": f"{key} 需为整数"})
        if not isinstance(value, expected):
            raise ToolValidationError("INVALID_ARGUMENT", f"{key} 类型不符", {"reason": f"{key} 类型不符"})
        if prop["type"] == "string":
            if len(value) < prop.get("minLength", 0) or len(value) > prop.get("maxLength", 10**9):
                raise ToolValidationError("INVALID_ARGUMENT", f"{key} 长度不符", {"reason": f"{key} 长度不符"})
            if "pattern" in prop and not re.match(prop["pattern"], value):
                raise ToolValidationError("INVALID_ARGUMENT", f"{key} 格式不符", {"reason": f"{key} 格式不符"})
            if name in ("rtc_create", "rtc_postpone", "rtc_preview") and key == "when" and RAW_ISO_RE.match(value):
                raise ToolValidationError("RAW_ISO_NOT_ALLOWED", "when 不接受裸 ISO 时间", {})
        if prop["type"] == "integer":
            if "minimum" in prop and value < prop["minimum"]:
                raise ToolValidationError("INVALID_ARGUMENT", f"{key} 小于下限", {"reason": f"{key} 小于下限"})
            if "maximum" in prop and value > prop["maximum"]:
                raise ToolValidationError("INVALID_ARGUMENT", f"{key} 超过上限", {"reason": f"{key} 超过上限"})
        if key == "window" and isinstance(value, dict):
            for wkey in value:
                if wkey in FORBIDDEN_KEYS or str(wkey).startswith("--"):
                    raise ToolValidationError("FORBIDDEN_PARAM", str(wkey), {"name": str(wkey)})
    if name in ("rtc_ack", "rtc_postpone", "rtc_cancel") and not ("windowId" in values or "taskId" in values):
        raise ToolValidationError(
            "INVALID_ARGUMENT", "需要 windowId 或 taskId", {"reason": "需要 windowId 或 taskId"}
        )
    return values


def _command_for(name: str, args: Mapping[str, Any]) -> tuple[str, dict[str, Any]]:
    if name == "rtc_status":
        return RtcCommand.STATUS, dict(args)
    if name == "rtc_schedule":
        return RtcCommand.SCHEDULE, dict(args)
    if name == "rtc_history":
        return RtcCommand.HISTORY, dict(args)
    if name == "rtc_preview":
        params = dict(args)
        params["dryRun"] = True  # 强制预览，禁止写账本
        return RtcCommand.DUE, params
    if name == "rtc_ack":
        return RtcCommand.ACK, dict(args)
    if name == "rtc_postpone":
        return RtcCommand.POSTPONE, dict(args)
    if name == "rtc_cancel":
        return RtcCommand.CANCEL, dict(args)
    if name == "rtc_create":
        params = dict(args)
        window = params.pop("window", None)
        if window is not None:
            # add-window 需要核的 UUIDv4@rtc-kit 身份；网关侧未指定时确定性生成，
            # 保证同一幂等键重放仍命中缝 B 幂等缓存。
            if isinstance(window, dict) and not window.get("id"):
                window = dict(window)
                window["id"] = f"{uuid.uuid4()}@rtc-kit"
            params["window"] = window
            return RtcCommand.ADD_WINDOW, params
        return RtcCommand.CREATE, params
    raise ToolValidationError("UNKNOWN_TOOL", name, {"name": name})


class ToolRegistry:
    """受控工具调用封装：所有 RTC 访问都经缝 B，写命令强制幂等键。"""

    def __init__(self, rtc: RtcClient, *, locale: str = i18n.DEFAULT_LOCALE) -> None:
        self.rtc = rtc
        self.locale = locale

    def schemas(self) -> list[dict[str, Any]]:
        return [TOOL_SCHEMAS[k] for k in sorted(TOOL_SCHEMAS)]

    def call(
        self,
        name: str,
        args: Mapping[str, Any] | None = None,
        *,
        uid: str,
        locale: str | None = None,
        idempotency_key: str | None = None,
        client: str = CLIENT_MODEL,
        actor_id: str | None = None,
    ) -> dict[str, Any]:
        lang = locale or self.locale
        try:
            raw_args = dict(args or {})
            caller_key = raw_args.pop("idempotencyKey", None)
            values = validate_args(name, raw_args)
            command, params = _command_for(name, values)
            key: str | None = None
            if name in WRITE_TOOLS:
                key = idempotency_key or (str(caller_key) if caller_key else None) or uuid.uuid4().hex
            resp: RtcResponse = self.rtc.call_for_uid(
                uid, command, params, idempotency_key=key, client=client, actor_id=actor_id
            )
        except ToolValidationError as exc:
            return {
                "ok": False,
                "tool": name,
                "error": {
                    "code": exc.code,
                    "message": i18n.render(exc.code, exc.params, locale=lang),
                },
            }
        except RtcContractError as exc:
            return {
                "ok": False,
                "tool": name,
                "error": {
                    "code": exc.code,
                    "message": i18n.render_error(exc.code, exc.message, locale=lang),
                },
            }
        result: dict[str, Any] = {
            "ok": True,
            "tool": name,
            "code": resp.code,
            "message": i18n.render(resp.code, resp.params, locale=lang),
            "params": resp.params,
            "rev": resp.rev,
            "seq": resp.seq,
            "contractVersion": resp.contract_version,
            "tzdbVersion": resp.tzdb_version,
        }
        if key is not None:
            result["idempotencyKey"] = key
        return result
