"""CLI：python -m gateway.conformance。

真实 rtc_http.py 不可用时打印清晰跳过提示并以 0 退出，不使 CI 失败。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .checks import SeamB, run_all
from .runner import ConformanceUnavailable, discover_rtc_script, skip_message, start_stack


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="缝 B conformance 与 24h 无漏响/无重复验收")
    parser.add_argument("--report", help="24h 结构化验收报告 JSON 输出路径")
    parser.add_argument("--conformance-report", help="完整 conformance 清单 JSON 输出路径")
    parser.add_argument("--date", help="24h 模拟日期 YYYY-MM-DD（默认 2027-01-01）")
    parser.add_argument("--step-minutes", type=int, default=30, help="24h 加速步进分钟数（需整除 1440，默认 30）")
    parser.add_argument("--skip-24h", action="store_true", help="仅跑 C01–C06，跳过 24h 步进")
    parser.add_argument("--rtc-script", help="显式指定 rtc_http.py 路径（等同 RTC_HTTP_SCRIPT）")
    args = parser.parse_args(argv)

    environ = None
    if args.rtc_script:
        environ = {"RTC_HTTP_SCRIPT": args.rtc_script}
    try:
        script = discover_rtc_script(environ)
    except ConformanceUnavailable as exc:
        print(str(exc), file=sys.stderr)
        return 0
    if script is None:
        print(skip_message(), file=sys.stderr)
        return 0

    try:
        with start_stack(environ=environ) as stack:
            print(f"[conformance] rtc_http={stack.rtc_script} url={stack.rtc_url}", file=sys.stderr)
            print(f"[conformance] gateway={stack.gateway_url} data={stack.data_dir}", file=sys.stderr)
            report = run_all(
                seam=SeamB(stack.rtc_url),
                gateway_url=stack.gateway_url,
                data_dir=stack.data_dir,
                include_24h=not args.skip_24h,
                step_minutes=args.step_minutes,
                date=args.date,
                report_path=args.report,
            )
    except ConformanceUnavailable as exc:
        print(str(exc), file=sys.stderr)
        return 0

    if args.conformance_report:
        path = Path(args.conformance_report).expanduser().resolve()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    for check in report["checks"]:
        print(f"[conformance] {'PASS' if check['ok'] else 'FAIL'} {check['id']} {check['title']}")
        for failure in check["failures"]:
            print(f"    - {failure}")
    print(f"[conformance] {report['summary']['passed']}/{report['summary']['total']} passed")
    return 0 if report["pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
