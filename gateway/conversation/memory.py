"""长期记忆读写与 system prompt 注入。

复用 ``gateway.db`` 迁移 1 中已有的 ``memory_items`` 表（无需新表、不改 gateway/db.py）：
常驻块 = ``kind == 'resident'`` 的 active 条目；情境召回 = 其余 active 条目按
话题关键词（topic + content）确定性打分。只注入真实存储的 content，绝不编造事实。
"""

from __future__ import annotations

import re
import threading
from collections import OrderedDict
from typing import Any

from ..db import GatewayDB, now_ms

RESIDENT_KIND = "resident"
_ACTIVE = "active"
_ASCII_WORD = re.compile(r"[a-z0-9_]+")
_CJK_RUN = re.compile(r"[\u4e00-\u9fff]+")
_STOPWORDS = frozenset({"the", "a", "an", "of", "to", "in", "is", "and", "for", "我", "的", "了", "请", "帮我"})


def keywords(text: str) -> frozenset[str]:
    """确定性关键词切分：ASCII 词 + 中文二元组/单字。"""
    low = str(text or "").lower()
    out: set[str] = set()
    for word in _ASCII_WORD.findall(low):
        if len(word) >= 2 and word not in _STOPWORDS:
            out.add(word)
    for run in _CJK_RUN.findall(low):
        if len(run) == 1:
            if run not in _STOPWORDS:
                out.add(run)
        else:
            for i in range(len(run) - 1):
                out.add(run[i : i + 2])
    return frozenset(out)


# #358：按 (id, updatedTs) 缓存条目分词，条目未变时重复轮次不重跑正则切词
_KEYWORD_CACHE: OrderedDict[tuple[str, int], tuple[frozenset[str], frozenset[str]]] = OrderedDict()
_KEYWORD_CACHE_LOCK = threading.Lock()
_KEYWORD_CACHE_MAX = 1000


def _item_keywords(item: dict[str, Any]) -> tuple[frozenset[str], frozenset[str]]:
    key = (str(item.get("id") or ""), int(item.get("updatedTs") or 0))
    with _KEYWORD_CACHE_LOCK:
        cached = _KEYWORD_CACHE.get(key)
        if cached is not None:
            _KEYWORD_CACHE.move_to_end(key)
            return cached
    pair = (keywords(item.get("topic")), keywords(item.get("content")))
    with _KEYWORD_CACHE_LOCK:
        _KEYWORD_CACHE[key] = pair
        _KEYWORD_CACHE.move_to_end(key)
        while len(_KEYWORD_CACHE) > _KEYWORD_CACHE_MAX:
            _KEYWORD_CACHE.popitem(last=False)
    return pair


class MemoryStore:
    """基于 GatewayDB 的记忆条目读写与注入构造。"""

    def __init__(self, db: GatewayDB) -> None:
        self.db = db

    def add(
        self,
        uid: str,
        content: str,
        *,
        kind: str = "fact",
        topic: str = "",
        importance: int = 0,
    ) -> dict[str, Any]:
        text = str(content or "").strip()
        if not text:
            raise ValueError("记忆内容不能为空")
        if not isinstance(importance, int) or isinstance(importance, bool):
            raise ValueError("importance 需为整数")
        return self.db.insert_memory_item(
            uid,
            str(kind or "fact"),
            text,
            topic=str(topic or "").strip(),
            importance=importance,
        )

    def list_items(self, uid: str, *, limit: int = 200) -> list[dict[str, Any]]:
        return [dict(item) for item in self.db.list_memory_items(uid, limit=limit)]

    def active_items(self, uid: str) -> list[dict[str, Any]]:
        return [item for item in self.list_items(uid) if item.get("status") == _ACTIVE]

    def set_status(self, uid: str, item_id: str, status: str) -> bool:
        """更新条目状态（active/archived）；不改 gateway/db.py。"""
        if status not in ("active", "archived"):
            raise ValueError("status 仅支持 active / archived")
        with self.db.transaction() as conn:
            cur = conn.execute(
                "UPDATE memory_items SET status = ?, updated_ts = ? WHERE id = ? AND uid = ?",
                (status, now_ms(), item_id, uid),
            )
            return cur.rowcount > 0

    @staticmethod
    def _resident_from_items(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        resident = [item for item in items if str(item.get("kind")) == RESIDENT_KIND]
        return sorted(resident, key=lambda i: (-int(i.get("importance") or 0), int(i.get("createdTs") or 0), str(i.get("id"))))

    @staticmethod
    def _recall_from_items(items: list[dict[str, Any]], query: str, *, limit: int = 5) -> list[dict[str, Any]]:
        """按话题关键词情境召回 active 的非 resident 条目。"""
        words = keywords(query)
        if not words or limit <= 0:
            return []
        scored: list[tuple[int, int, int, str, dict[str, Any]]] = []
        for item in items:
            if str(item.get("kind")) == RESIDENT_KIND:
                continue
            topic, content = _item_keywords(item)
            score = 3 * len(words & topic) + len(words & content)
            if score <= 0:
                continue
            scored.append(
                (
                    -score,
                    -int(item.get("importance") or 0),
                    -int(item.get("createdTs") or 0),
                    str(item.get("id")),
                    item,
                )
            )
        scored.sort(key=lambda row: row[:4])
        return [row[4] for row in scored[:limit]]

    def resident(self, uid: str) -> list[dict[str, Any]]:
        return self._resident_from_items(self.active_items(uid))

    def recall(self, uid: str, query: str, *, limit: int = 5) -> list[dict[str, Any]]:
        return self._recall_from_items(self.active_items(uid), query, limit=limit)

    def build_context(
        self,
        uid: str,
        query: str,
        *,
        max_recall: int = 5,
        max_chars: int = 2000,
    ) -> dict[str, Any]:
        """构造注入用上下文；content 逐字引用，不推断、不补写。"""
        # #358：一次查询 active 条目，常驻与召回共用；长度累计用单一变量
        active = [item for item in self.list_items(uid) if item.get("status") == _ACTIVE]
        resident = self._resident_from_items(active)
        recalled = self._recall_from_items(active, query, limit=max_recall)
        lines: list[str] = []
        used = 0
        chosen_resident: list[dict[str, Any]] = []
        chosen_recalled: list[dict[str, Any]] = []

        def section(title: str, items: list[dict[str, Any]], chosen: list[dict[str, Any]]) -> None:
            nonlocal used
            header = f"[{title}]"
            if used + len(header) > max_chars:
                return
            section_lines = [header]
            section_used = len(header) + 1
            for item in items:
                line = f"- id={item.get('id')} {item.get('content')}"
                if used + section_used + len(line) > max_chars:
                    break
                section_lines.append(line)
                section_used += len(line) + 1
                chosen.append(item)
            if len(section_lines) > 1:
                lines.extend(section_lines)
                used += section_used

        section("常驻记忆", resident, chosen_resident)
        section("情境记忆", recalled, chosen_recalled)
        return {
            "resident": chosen_resident,
            "recalled": chosen_recalled,
            "prompt": "\n".join(lines),
        }

    def build_system_prompt(self, uid: str, query: str, *, max_recall: int = 5, max_chars: int = 2000) -> str:
        return self.build_context(uid, query, max_recall=max_recall, max_chars=max_chars)["prompt"]
