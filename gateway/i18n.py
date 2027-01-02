"""文案渲染：RTC 只回 code+params，网关是唯一用户文案渲染层。

支持 zh / en；未知 code 走确定性兜底模板，绝不直接透出 RTC 的成品句子。
"""

from __future__ import annotations

import re
from typing import Any, Mapping

DEFAULT_LOCALE = "zh"

# code -> {locale: template}；模板占位符取自结构化 params。
_CATALOG: dict[str, dict[str, str]] = {
    "CREATED": {
        "zh": "已创建「{title}」",
        "en": "Created \"{title}\"",
    },
    "TASK_CREATED": {
        "zh": "已创建「{title}」",
        "en": "Created \"{title}\"",
    },
    "WINDOW_ADDED": {
        "zh": "已为「{title}」添加提醒窗口（{start}–{end}）",
        "en": "Added reminder window ({start}–{end}) for \"{title}\"",
    },
    "ACKED": {
        "zh": "已确认「{title}」",
        "en": "Acknowledged \"{title}\"",
    },
    "REMINDER_ACKED": {
        "zh": "已确认「{title}」",
        "en": "Acknowledged \"{title}\"",
    },
    "POSTPONED": {
        "zh": "「{title}」已推迟至 {when}",
        "en": "\"{title}\" postponed to {when}",
    },
    "REMINDER_POSTPONED": {
        "zh": "「{title}」已推迟至 {when}",
        "en": "\"{title}\" postponed to {when}",
    },
    "CANCELLED": {
        "zh": "已取消「{title}」",
        "en": "Cancelled \"{title}\"",
    },
    "CANCELED": {
        "zh": "已取消「{title}」",
        "en": "Cancelled \"{title}\"",
    },
    "DUE": {
        "zh": "提醒：{title}",
        "en": "Reminder: {title}",
    },
    "REMINDER_DUE": {
        "zh": "提醒：{title}",
        "en": "Reminder: {title}",
    },
    "RING": {
        "zh": "提醒：{title}",
        "en": "Reminder: {title}",
    },
    "MISSED": {
        "zh": "漏响：{title}",
        "en": "Missed reminder: {title}",
    },
    "REMINDER_MISSED": {
        "zh": "漏响：{title}",
        "en": "Missed reminder: {title}",
    },
    "STATUS": {
        "zh": "当前共有 {count} 个提醒窗口",
        "en": "There are {count} reminder window(s)",
    },
    "OVERVIEW": {
        "zh": "当前共有 {count} 个提醒窗口",
        "en": "There are {count} reminder window(s)",
    },
    "PREVIEW": {
        "zh": "候选提醒窗口：{windows}",
        "en": "Candidate reminder windows: {windows}",
    },
    "EMPTY_SCHEDULE": {
        "zh": "当前没有待触发的提醒",
        "en": "No pending reminders",
    },
    "TIME_AMBIGUOUS": {
        "zh": "时间表述有歧义，请明确具体日期与时间",
        "en": "The time is ambiguous; please specify a concrete date and time",
    },
    "AMBIGUOUS_TIME": {
        "zh": "时间表述有歧义，请明确具体日期与时间",
        "en": "The time is ambiguous; please specify a concrete date and time",
    },
    "TIME_UNPARSEABLE": {
        "zh": "无法识别时间，请换个说法",
        "en": "Could not understand the time; please rephrase",
    },
    "UNPARSEABLE_TIME": {
        "zh": "无法识别时间，请换个说法",
        "en": "Could not understand the time; please rephrase",
    },
    "INVALID_TIME": {
        "zh": "时间不合法：{reason}",
        "en": "Invalid time: {reason}",
    },
    "INVALID_WINDOW": {
        "zh": "提醒窗口不合法：{reason}",
        "en": "Invalid reminder window: {reason}",
    },
    "WINDOW_CONFLICT": {
        "zh": "提醒窗口与现有安排冲突，请调整时间",
        "en": "The reminder window conflicts with an existing one; please adjust the time",
    },
    "CONFLICT": {
        "zh": "提醒窗口与现有安排冲突，请调整时间",
        "en": "The reminder window conflicts with an existing one; please adjust the time",
    },
    "NOT_FOUND": {
        "zh": "未找到对应的提醒「{title}」",
        "en": "Reminder \"{title}\" was not found",
    },
    "TASK_NOT_FOUND": {
        "zh": "未找到对应的提醒「{title}」",
        "en": "Reminder \"{title}\" was not found",
    },
    "REV_CONFLICT": {
        "zh": "状态已变更，请重试该操作",
        "en": "State changed; please retry the operation",
    },
    "CAS_CONFLICT": {
        "zh": "状态已变更，请重试该操作",
        "en": "State changed; please retry the operation",
    },
    "DUPLICATE_ACTION": {
        "zh": "该操作已处理，未重复执行",
        "en": "This action was already processed; no duplicate executed",
    },
    "RAW_ISO_NOT_ALLOWED": {
        "zh": "请直接用自然语言描述提醒时间，不要传裸 ISO 时间",
        "en": "Please describe the reminder time in natural language instead of a raw ISO timestamp",
    },
    "FORBIDDEN_PARAM": {
        "zh": "不允许的参数：{name}",
        "en": "Forbidden parameter: {name}",
    },
    "UNKNOWN_TOOL": {
        "zh": "未知的受控工具：{name}",
        "en": "Unknown controlled tool: {name}",
    },
    "INVALID_ARGUMENT": {
        "zh": "参数不合法：{reason}",
        "en": "Invalid argument: {reason}",
    },
    "RTC_UNREACHABLE": {
        "zh": "提醒服务暂时不可用，请稍后重试",
        "en": "Reminder service is temporarily unavailable; please try again later",
    },
    "RTC_TIMEOUT": {
        "zh": "提醒服务响应超时，请稍后重试",
        "en": "Reminder service timed out; please try again later",
    },
    "CONTRACT_VERSION_MISMATCH": {
        "zh": "提醒服务契约版本不匹配，请升级后重试",
        "en": "Reminder service contract version mismatch; please upgrade and retry",
    },
    "INVALID_RTC_RESPONSE": {
        "zh": "提醒服务返回格式异常",
        "en": "Reminder service returned a malformed response",
    },
    "RTC_ERROR": {
        "zh": "提醒操作失败，请稍后重试",
        "en": "Reminder operation failed; please try again later",
    },
    "OK": {
        "zh": "已完成",
        "en": "Done",
    },
}

_CODE_ALIASES: dict[str, str] = {
    # 缝 B（code/rtc_http.py）稳定错误码别名
    "E_CONFLICT": "WINDOW_CONFLICT",
    "E_VALIDATION": "INVALID_ARGUMENT",
    "E_NO_MATCH": "NOT_FOUND",
    "E_PARTIAL_APPLY": "REV_CONFLICT",
    "E_REV_CONFLICT": "REV_CONFLICT",
    "E_BAD_REQUEST": "INVALID_ARGUMENT",
    "E_NOT_FOUND": "NOT_FOUND",
    "E_INTERNAL": "RTC_ERROR",
    "ACK": "ACKED",
    "CANCEL": "CANCELLED",
    "POSTPONE": "POSTPONED",
    "CREATE_TASK": "CREATED",
    "ADD_WINDOW": "WINDOW_ADDED",
    "AMBIGUOUS": "TIME_AMBIGUOUS",
    "UNPARSEABLE": "TIME_UNPARSEABLE",
    "NOT_FOUND_ERROR": "NOT_FOUND",
    "CONFLICT_WINDOW": "WINDOW_CONFLICT",
    "CANNOT_PARSE_TIME": "TIME_UNPARSEABLE",
}

_SAFE_PARAMS = ("title", "label", "when", "date", "start", "end", "reason", "count", "windows")
_PLACEHOLDER_RE = re.compile(r"\{([a-zA-Z0-9_]+)\}")


def normalize_code(code: str) -> str:
    raw = re.sub(r"[^A-Za-z0-9]+", "_", str(code or "")).strip("_").upper()
    mapped = _CODE_ALIASES.get(raw, raw) or "RTC_ERROR"
    if mapped not in _CATALOG and mapped.endswith("_OK"):
        return "OK"
    return mapped


def _param_text(params: Mapping[str, Any], key: str) -> str:
    value = params.get(key)
    if value is None:
        return ""
    if isinstance(value, (list, tuple)):
        return ", ".join(str(v) for v in value if v is not None)
    return str(value)


def _fallback_params(params: Mapping[str, Any]) -> str:
    return ", ".join(
        f"{k}={_param_text(params, k)}" for k in _SAFE_PARAMS if params.get(k) is not None
    )


def render(code: str, params: Mapping[str, Any] | None = None, *, locale: str = DEFAULT_LOCALE) -> str:
    """把结构化事件 code+params 渲染成用户文案；网关是唯一渲染层。"""
    key = normalize_code(code)
    safe_params = dict(params or {})
    lang = "en" if str(locale).lower().startswith("en") else "zh"
    entry = _CATALOG.get(key)
    if entry is not None:
        template = entry.get(lang, entry["zh"])
        context = {k: _param_text(safe_params, k) for k in _PLACEHOLDER_RE.findall(template)}
        # 模板占位符缺失时给出中性缺省，避免出现裸 {title}
        formatted = template.format(
            **{k: (v if v != "" else ("0" if k == "count" else ("—" if lang == "zh" else "—")))
               for k, v in context.items()}
        )
        return formatted
    detail = _fallback_params(safe_params)
    if lang == "en":
        return f"Reminder event {key}" + (f" ({detail})" if detail else "")
    return f"提醒事件 {key}" + (f"（{detail}）" if detail else "")


def render_error(code: str, message: str | None = None, *, locale: str = DEFAULT_LOCALE) -> str:
    """缝 B 错误码渲染；忽略 RTC message 中的成品句子，只按 code 渲染。"""
    return render(code, {}, locale=locale)
