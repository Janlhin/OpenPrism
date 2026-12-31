"""缝 B conformance 套件与 24h 无漏响/无重复自动化验收（OpenPrism#250 / #184 S4–S15）。

本包只依赖版本化 HTTP/JSON 契约与 gateway/i18n.py 事件码目录，
不 import Rules_Todo_Cron 的任何 Python 模块（缝 B 可替换性验收）。

入口：
    python -m gateway.conformance [--report path.json] [--step-minutes 30]
"""

from __future__ import annotations

from .checks import CheckResult, SeamB, SeamBError, run_all, run_24h_acceptance
from .runner import ConformanceUnavailable, ServiceStack, discover_rtc_script, start_stack

__all__ = [
    "CheckResult",
    "ConformanceUnavailable",
    "SeamB",
    "SeamBError",
    "ServiceStack",
    "discover_rtc_script",
    "run_24h_acceptance",
    "run_all",
    "start_stack",
]
