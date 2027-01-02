"""只追加会话事件日志（JSONL，单行 JSON）。

铁律：**模型见过的内容必可日志重建**。
引擎构造给模型的每一条消息都必须先经 ``append_message`` 落入本日志，
每轮请求使用的消息列表由 ``project_surface()["messages"]`` 重建，
绝不在日志之外维护第二份模型上下文。

属性：
- seq 单调递增（从 1 起，按最后一条合法事件的 seq 续接，不复用、不回退）；
- 损坏尾行容忍：跳过非法/半截 JSON 行；下一次追加前仅截断损坏尾行，
  保证文件继续是合法单行 JSONL，合法历史永不改写；
- 重放投影：``project_surface()`` 从日志重建模型可见 message 列表与 turn 摘要。
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
import threading
from bisect import bisect_left
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator

from ..db import now_ms

LINE_LIMIT = 4 * 1024 * 1024


def log_path_for(log_dir: Path | str, conversation_id: str) -> Path:
    """会话 cid → JSONL 日志文件路径：非 [A-Za-z0-9_-] 字符替换为下划线并追加短哈希后缀。

    导出等只读场景与引擎写入共用同一映射，保证按 cid 能找到同一份日志。
    """
    raw = str(conversation_id)
    safe = re.sub(r"[^A-Za-z0-9_-]", "_", raw)[:64] or "conv"
    if safe != raw:
        safe += "_" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]
    return Path(log_dir) / f"{safe}.jsonl"


class EventLogError(Exception):
    """日志结构错误（例如单条事件超过行上限）。"""


def _valid_event(obj: Any, previous_seq: int) -> bool:
    if not isinstance(obj, dict):
        return False
    seq = obj.get("seq")
    if isinstance(seq, bool) or not isinstance(seq, int) or seq <= previous_seq:
        return False
    if not isinstance(obj.get("type"), str) or not obj["type"]:
        return False
    if not isinstance(obj.get("payload"), dict):
        return False
    return True


def _scan(path: Path) -> tuple[list[dict[str, Any]], int, int | None]:
    """返回 (合法事件, 损坏行数, 损坏尾行起始字节偏移)。"""
    if not path.exists():
        return [], 0, None
    raw = path.read_bytes()
    events: list[dict[str, Any]] = []
    dropped = 0
    tail_offset: int | None = None
    offset = 0
    previous_seq = 0
    for line in raw.splitlines(keepends=True):
        start = offset
        offset += len(line)
        body = line.rstrip(b"\r\n")
        if not body.strip():
            # 空行同样视为损坏，避免破坏单行 JSONL 语义
            dropped += 1
            if tail_offset is None:
                tail_offset = start
            continue
        try:
            obj = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            dropped += 1
            if tail_offset is None:
                tail_offset = start
            continue
        if not _valid_event(obj, previous_seq):
            dropped += 1
            if tail_offset is None:
                tail_offset = start
            continue
        previous_seq = int(obj["seq"])
        events.append(obj)
        tail_offset = None  # 其后出现合法事件：损坏不在尾部，只跳过不截断
    return events, dropped, tail_offset


def stream_events(path: Path | str, *, limit: int | None = None) -> Iterator[dict[str, Any]]:
    """逐行流式读取 JSONL 合法事件（导出只读场景使用，避免 EventLog._scan 全量驻留）。

    与 ``_scan`` 同一套损坏容忍口径：空行/非法 UTF-8/非法 JSON/seq 不单调递增均跳过；
    ``limit`` 限制最多产出的合法事件条数，防止超大体量日志无限读入。
    """
    file = Path(path)
    if not file.exists():
        return
    previous_seq = 0
    yielded = 0
    with file.open("rb") as handle:
        for line in handle:
            if limit is not None and yielded >= limit:
                return
            body = line.rstrip(b"\r\n")
            if not body.strip():
                continue
            try:
                obj = json.loads(body.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                continue
            if not _valid_event(obj, previous_seq):
                continue
            previous_seq = int(obj["seq"])
            yielded += 1
            yield obj


def _apply_event(
    event: dict[str, Any],
    messages: list[dict[str, Any]],
    turns: list[dict[str, Any]],
    by_turn: dict[str, dict[str, Any]],
) -> None:
    """把单条事件应用到投影状态；全量重放与增量追加共用同一口径。"""
    last_seq = int(event["seq"])
    etype = str(event["type"])
    payload = dict(event.get("payload") or {})
    if etype == "turn.start":
        turn = {
            "turnId": payload.get("turnId"),
            "startSeq": last_seq,
            "endSeq": None,
            "status": "running",
            "userText": payload.get("userText", ""),
            "errors": [],
        }
        turns.append(turn)
        if turn["turnId"] is not None:
            by_turn[str(turn["turnId"])] = turn
    elif etype == "turn.end":
        turn = by_turn.get(str(payload.get("turnId")))
        if turn is not None:
            turn["endSeq"] = last_seq
            turn["status"] = payload.get("status", "completed")
            turn["answer"] = payload.get("text", "")
    elif etype == "error":
        turn = by_turn.get(str(payload.get("turnId")))
        if turn is not None:
            turn["errors"].append({"code": payload.get("code"), "seq": last_seq})
    elif etype == "message.add":
        message = payload.get("message")
        if isinstance(message, dict):
            messages.append(copy.deepcopy(message))
            turn = by_turn.get(str(payload.get("turnId")))
            if turn is not None and message.get("role") == "user" and "userText" not in payload:
                turn.setdefault("userMessageSeq", last_seq)


def project_surface(
    events: Iterable[dict[str, Any]],
    *,
    seq: int | None = None,
    dropped: int = 0,
) -> dict[str, Any]:
    """从事件流重放模型可见上下文与 turn 摘要。

    ``messages`` 仅由 ``message.add`` 事件构成，是模型上下文的唯一真相；
    审计事件（delta / tool.call / tool.result / error）不改变 message 列表，
    但工具结果经 ``message.add``(role=tool) 进入模型可见面。
    """
    messages: list[dict[str, Any]] = []
    turns: list[dict[str, Any]] = []
    by_turn: dict[str, dict[str, Any]] = {}
    count = 0
    last_seq = 0
    for event in events:
        count += 1
        last_seq = int(event["seq"])
        _apply_event(event, messages, turns, by_turn)
    return {
        "messages": messages,
        "turns": turns,
        "seq": seq if seq is not None else last_seq,
        "dropped": dropped,
        "eventCount": count,
    }


class EventLog:
    """单个会话的只追加 JSONL 事件日志。"""

    def __init__(self, path: Path | str, *, clock: Callable[[], int] = now_ms) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._clock = clock
        self._lock = threading.Lock()
        self._events, self._dropped, self._tail_offset = _scan(self.path)
        self._seqs = [int(e["seq"]) for e in self._events]
        self._messages: list[dict[str, Any]] = []
        self._turns: list[dict[str, Any]] = []
        self._by_turn: dict[str, dict[str, Any]] = {}
        self._projected_index = 0
        self._projected_seq = 0
        self._sync_projection()

    def _sync_projection(self) -> None:
        """按 seq 增量推进投影；日志前缀变化时重放，保证与事件流一致。"""
        if self._projected_index > 0 and (
            self._projected_index > len(self._events)
            or self._events[self._projected_index - 1]["seq"] != self._projected_seq
        ):
            self._messages = []
            self._turns = []
            self._by_turn = {}
            self._projected_index = 0
            self._projected_seq = 0
        for event in self._events[self._projected_index:]:
            _apply_event(event, self._messages, self._turns, self._by_turn)
            self._projected_seq = int(event["seq"])
        self._projected_index = len(self._events)

    @property
    def last_seq(self) -> int:
        with self._lock:
            return int(self._events[-1]["seq"]) if self._events else 0

    @property
    def dropped(self) -> int:
        with self._lock:
            return self._dropped

    def iter_events(self, *, min_seq: int = 0) -> Iterator[dict[str, Any]]:
        """按 seq 过滤后再逐条深拷贝，避免拷贝历史事件。"""
        with self._lock:
            events = self._events[bisect_left(self._seqs, min_seq):]
        yield from (copy.deepcopy(e) for e in events)

    def append(self, event_type: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """追加一条事件；若存在损坏尾行，先截断尾行再追加。"""
        if not isinstance(event_type, str) or not event_type:
            raise ValueError("event_type 必须为非空字符串")
        data = dict(payload or {})
        with self._lock:
            # 每次追加前重扫，确保多进程/外部写入下 seq 仍单调且不覆盖合法事件
            self._events, self._dropped, self._tail_offset = _scan(self.path)
            self._seqs = [int(e["seq"]) for e in self._events]
            seq = (int(self._events[-1]["seq"]) if self._events else 0) + 1
            event = {"seq": seq, "ts": int(self._clock()), "type": event_type, "payload": data}
            line = json.dumps(event, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            if len(line) > LINE_LIMIT:
                raise EventLogError(f"事件超过单行上限: {len(line)} bytes")
            if self._tail_offset is not None:
                with self.path.open("r+b") as handle:
                    handle.truncate(self._tail_offset)
                self._events, self._dropped, self._tail_offset = _scan(self.path)
                self._seqs = [int(e["seq"]) for e in self._events]
                seq = (int(self._events[-1]["seq"]) if self._events else 0) + 1
                event["seq"] = seq
                line = json.dumps(event, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            with self.path.open("ab") as handle:
                handle.write(line + b"\n")
                handle.flush()
            self._events.append(event)
            self._seqs.append(seq)
            self._tail_offset = None
            self._sync_projection()
            return copy.deepcopy(event)

    def append_message(
        self,
        role: str,
        content: str | None = None,
        *,
        tool_calls: list[dict[str, Any]] | None = None,
        tool_call_id: str | None = None,
        name: str | None = None,
        source: str | None = None,
        turn_id: str | None = None,
    ) -> dict[str, Any]:
        """记录一条模型可见消息；消息内容即发送给 LLM 的内容。"""
        message: dict[str, Any] = {"role": role}
        if content is not None:
            message["content"] = content
        if tool_calls is not None:
            message["tool_calls"] = copy.deepcopy(tool_calls)
        if tool_call_id is not None:
            message["tool_call_id"] = tool_call_id
        if name is not None:
            message["name"] = name
        payload: dict[str, Any] = {"message": message, "source": source or role}
        if turn_id is not None:
            payload["turnId"] = turn_id
        return self.append("message.add", payload)

    def project_surface(self) -> dict[str, Any]:
        """增量投影：返回缓存的模型上下文、turn 摘要与日志状态（只读视图）。"""
        with self._lock:
            return {
                "messages": self._messages,
                "turns": self._turns,
                "seq": self._projected_seq,
                "dropped": self._dropped,
                "eventCount": self._projected_index,
            }
