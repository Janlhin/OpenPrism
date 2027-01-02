"""缝 B conformance 套件与 24h 验收脚本测试。

- 用本地 mock HTTP 服务驱动 checks.py 全链路（含故障注入与 24h 报告）；
- 验证 runner.py 的脚本发现、进程栈与可靠回收；
- 真实 rtc_http.py 存在时额外跑一次真实缝 B 的 C01–C06 冒烟验收。
"""

from __future__ import annotations

import copy
import datetime as dt
import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any

from gateway.conformance import checks, runner
from gateway.tests.helpers import MockRtcServer

CONTRACT = "1.0"
TZDB = "2026.6"


class FakeSeamB:
    """仅实现缝 B HTTP/JSON 契约的有状态假服务，供 checks.py 快速回归。"""

    def __init__(self, *, drop_fire: bool = False, inject_sentence: bool = False, omit_tzdb: bool = False) -> None:
        self.states: dict[str, dict[str, Any]] = {}
        self.cache: dict[tuple[str, str, str], tuple[int, dict[str, Any]]] = {}
        self.drop_fire = drop_fire
        self.inject_sentence = inject_sentence
        self.omit_tzdb = omit_tzdb
        self.requests: list[dict[str, Any]] = []

    def _state(self, ws: str) -> dict[str, Any]:
        return self.states.setdefault(ws, {"windows": [], "events": [], "rev": 0})

    @staticmethod
    def _ok(code: str, params: dict[str, Any], rev: int, *, tzdb: str = TZDB) -> dict[str, Any]:
        body: dict[str, Any] = {
            "contractVersion": CONTRACT,
            "code": code,
            "params": params,
            "rev": rev,
            "seq": rev,
        }
        if tzdb:
            body["tzdbVersion"] = tzdb
        return body

    @staticmethod
    def _err(code: str, message: str, status: int) -> tuple[int, dict[str, Any]]:
        return status, {"contractVersion": CONTRACT, "isError": True, "code": code, "message": message}

    def _append(self, state: dict[str, Any], target: str) -> None:
        state["rev"] += 1
        state["events"].append({"attributes": {"target": target, "actor": "user"}})

    def _windows_for(self, state: dict[str, Any], date: str) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for w in state["windows"]:
            start = dt.datetime.fromisoformat(f"{date}T{w['start']}:00+08:00")
            end = dt.datetime.fromisoformat(f"{date}T{w['end']}:00+08:00")
            interval = int(w["interval"])
            duration = int((end - start).total_seconds() // 60)
            expect = duration // interval + 1
            out.append({
                "id": w["id"],
                "label": w["label"],
                "start": start.isoformat(),
                "end": end.isoformat(),
                "intervalMin": interval,
                "expectFires": expect,
            })
        return sorted(out, key=lambda x: x["start"])

    def handle(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        self.requests.append(body)
        if body.get("contractVersion") != CONTRACT:
            return self._err("E_CONTRACT_VERSION", "unsupported version", 400)
        cmd = body.get("command")
        ws = str(body.get("workspace") or "")
        params = dict(body.get("params") or {})
        key = body.get("idempotencyKey")
        state = self._state(ws)
        cache_key = (ws, str(cmd), str(key)) if key else None
        if cache_key is not None and cache_key in self.cache:
            return copy.deepcopy(self.cache[cache_key])
        tzdb = "" if self.omit_tzdb else TZDB

        result = self._dispatch(cmd, ws, params, state, tzdb)
        if cache_key is not None and cmd in {
            "create", "add-window", "edit", "ack", "postpone", "cancel", "plan", "due"
        } and not (result[0] >= 400):
            self.cache[cache_key] = copy.deepcopy(result)
        return result

    def _dispatch(
        self, cmd: str, ws: str, params: dict[str, Any], state: dict[str, Any], tzdb: str
    ) -> tuple[int, dict[str, Any]]:
        result: tuple[int, dict[str, Any]]
        if cmd == "status":
            result = 200, self._ok("STATUS", {"events": [], "data": {"date": "2027-01-01"}}, state["rev"], tzdb=tzdb)
        elif cmd == "schedule":
            windows = self._windows_for(state, str(params.get("date") or "2027-01-01"))
            result = 200, self._ok("SCHEDULE_OK", {"events": [], "data": {"windows": windows}}, state["rev"], tzdb=tzdb)
        elif cmd == "history":
            result = 200, self._ok("HISTORY_OK", {"events": [], "data": []}, state["rev"], tzdb=tzdb)
        elif cmd == "due":
            if "now" in params and not params.get("dry_run"):
                return self._err("E_INVALID_PARAMS", "写命令禁止 now 参数", 400)
            day = str(params.get("now") or "2027-01-01T00:00:00+08:00")[:10]
            windows = self._windows_for(state, day)
            slots: set[str] = set()
            for w in windows:
                slots.update(checks.expected_fire_slots([w], int(w.get("intervalMin") or 30)))
            has_fire = bool(slots) and str(params.get("now")) in slots and not self.drop_fire
            result = 200, self._ok(
                "PREVIEW" if params.get("dry_run") else "DUE_SILENT",
                {"events": [], "dryRun": bool(params.get("dry_run")), "silent": not has_fire, "hasFire": has_fire},
                state["rev"], tzdb=tzdb,
            )
        elif cmd == "plan":
            if "now" in params:
                return self._err("E_INVALID_PARAMS", "写命令禁止 now 参数", 400)
            result = 200, self._ok("PLAN_OK", {"events": []}, state["rev"], tzdb=tzdb)
        elif cmd == "overview":
            return self._err("E_UNKNOWN_COMMAND", "不支持的 command：'overview'", 400)
        elif cmd == "create":
            target = f"{len(state['events']) + 1}@rtc-kit"
            self._append(state, target)
            result = 200, self._ok("CREATED", {"events": state["events"][-1:], "title": params.get("title")}, state["rev"], tzdb=tzdb)
        elif cmd == "add-window":
            if not params.get("id") or str(params.get("start")) == "99:99":
                return self._err("E_VALIDATION", "add-window: 窗口不合法", 422)
            w = {k: params[k] for k in ("id", "label", "start", "end", "interval") if k in params}
            w.setdefault("label", "窗口")
            w.setdefault("interval", 15)
            state["windows"] = [x for x in state["windows"] if x["id"] != w["id"]] + [w]
            self._append(state, w["id"])
            event = copy.deepcopy(state["events"][-1])
            if self.inject_sentence:
                event["message"] = "这是 RTC 生成的成品句子"
            result = 200, self._ok("WINDOW_ADDED", {"events": [event]}, state["rev"], tzdb=tzdb)
        elif cmd == "edit":
            target = str(params.get("uid") or "conf-commands@rtc-kit")
            if "no-such" in target:
                return self._err("E_NO_MATCH", "edit: 找不到对应事件", 404)
            result = 200, self._ok("EDIT_OK", {"events": []}, state["rev"], tzdb=tzdb)
        elif cmd == "ack":
            return self._err("E_NO_MATCH", "ack: 现在没有在响的提醒", 404)
        elif cmd == "postpone":
            result = 200, self._ok("POSTPONED", {"events": []}, state["rev"], tzdb=tzdb)
        elif cmd == "cancel":
            if not (params.get("window") or params.get("uid")):
                return self._err("E_CONFLICT", "cancel: 需要 --window 或 --uid", 409)
            result = 200, self._ok("CANCELLED", {"events": []}, state["rev"], tzdb=tzdb)
        elif cmd == "simulate":
            windows = self._windows_for(state, str(params.get("date") or "2027-01-01"))
            data = {"date": params.get("date"), "windows": windows, "totalFires": sum(w["expectFires"] for w in windows)}
            result = 200, self._ok("SIMULATE_OK", {"events": [], "data": data}, state["rev"], tzdb=tzdb)
        elif cmd == "events":
            result = 200, self._ok("EVENTS_OK", {"events": [], "data": state["events"]}, state["rev"], tzdb=tzdb)
        else:
            return self._err("E_UNKNOWN_COMMAND", f"不支持的 command：{cmd!r}", 400)
        return result


class RunnerDiscoveryTest(unittest.TestCase):
    def test_explicit_env_script(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / "rtc_http.py"
            script.write_text("# stub\n", encoding="utf-8")
            self.assertEqual(runner.discover_rtc_script({"RTC_HTTP_SCRIPT": str(script)}), script.resolve())

    def test_explicit_env_missing_raises_skip_error(self) -> None:
        with self.assertRaises(runner.ConformanceUnavailable) as ctx:
            runner.discover_rtc_script({"RTC_HTTP_SCRIPT": "/nonexistent/rtc_http.py"})
        self.assertIn("RTC_HTTP_SCRIPT", str(ctx.exception))
        self.assertIn("RTC_HTTP_SCRIPT", runner.skip_message())

    def test_no_script_skips_gracefully(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            empty = Path(tmp)
            self.assertIsNone(
                runner.discover_rtc_script({}, cwd=empty, repo_root=empty / "repo")
            )

    def test_pick_free_port(self) -> None:
        a, b = runner.pick_free_port(), runner.pick_free_port()
        self.assertTrue(1 <= a <= 65535)
        self.assertTrue(1 <= b <= 65535)


class SeamBProtocolTest(unittest.TestCase):
    def test_request_shape_and_error_normalization(self) -> None:
        fake = FakeSeamB()
        with MockRtcServer(fake.handle) as server:
            seam = checks.SeamB(server.url)
            payload = seam.call(Path("/tmp/op/rtc/u1"), "status", {"context": True}, idempotency_key="k1")
            self.assertEqual(fake.requests[-1]["contractVersion"], CONTRACT)
            self.assertEqual(fake.requests[-1]["idempotencyKey"], "k1")
            self.assertEqual(fake.requests[-1]["client"], "system")
            self.assertFalse(checks._validate_success_payload(payload))
            with self.assertRaises(checks.SeamBError) as ctx:
                seam.call(Path("/tmp/op/rtc/u1"), "cancel", {})
            self.assertEqual(ctx.exception.code, "E_CONFLICT")
            self.assertFalse(checks._validate_error_payload(ctx.exception.payload))


class ConformanceChecksTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"
        self.data.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _run_all(self, fake: FakeSeamB, *, step_minutes: int = 60, report_path: Path | None = None) -> dict[str, Any]:
        with MockRtcServer(fake.handle) as server:
            return checks.run_all(
                seam=checks.SeamB(server.url),
                gateway_url=None,
                data_dir=self.data,
                step_minutes=step_minutes,
                date="2027-01-01",
                report_path=report_path,
            )

    def test_full_checklist_and_24h_report(self) -> None:
        report_path = self.data / "report.json"
        report = self._run_all(FakeSeamB(), step_minutes=30, report_path=report_path)
        self.assertTrue(report["pass"], report["checks"])
        self.assertEqual(report["summary"]["passed"], 7)
        self.assertEqual([c["id"] for c in report["checks"]], ["C01", "C02", "C03", "C04", "C05", "C06", "C07"])
        c01 = report["checks"][0]
        self.assertEqual(len(c01["details"]["commands"]), 12)
        self.assertIn("overview", c01["details"]["degradations"][0])
        written = json.loads(report_path.read_text(encoding="utf-8"))
        self.assertEqual(written["summary"]["silentMisses"], 0)
        self.assertEqual(written["summary"]["duplicateDeliveries"], 0)
        self.assertTrue(written["summary"]["noSilentMiss"])
        self.assertTrue(written["summary"]["noDuplicate"])
        self.assertEqual(len(written["expectedFires"]), 8)
        self.assertEqual(written["expectedFires"], written["observedFires"])
        self.assertEqual(written["reconciliation"]["sections"], [f"S{i}" for i in range(4, 16)])
        self.assertEqual(written["reconciliation"]["issue250"], "Janlhin/OpenPrism#250")
        self.assertEqual(written["reconciliation"]["issue184"], "Janlhin/Rules_Todo_Cron#184")

    def test_detects_missing_tzdb_and_sentence_leak(self) -> None:
        report = self._run_all(FakeSeamB(omit_tzdb=True, inject_sentence=True))
        c01 = next(c for c in report["checks"] if c["id"] == "C01")
        self.assertFalse(c01["ok"])
        self.assertTrue(any("tzdbVersion" in f for f in c01["failures"]))
        self.assertTrue(any("成品句子" in f for f in c01["failures"]))

    def test_detects_silent_miss_in_24h(self) -> None:
        report = self._run_all(FakeSeamB(drop_fire=True), step_minutes=60)
        c07 = next(c for c in report["checks"] if c["id"] == "C07")
        self.assertFalse(c07["ok"])
        self.assertEqual(len(c07["details"]["silentMisses"]), 8)
        self.assertFalse(c07["details"]["summary"]["noSilentMiss"])

    def test_expected_fire_slots(self) -> None:
        windows = [{"start": "2027-01-01T08:00:00+08:00", "expectFires": 3}]
        self.assertEqual(
            checks.expected_fire_slots(windows, 15),
            ["2027-01-01T08:00:00+08:00", "2027-01-01T08:15:00+08:00", "2027-01-01T08:30:00+08:00"],
        )

    def test_i18n_error_codes_zh_en(self) -> None:
        result = checks.check_error_rendering()
        self.assertTrue(result.ok, result.failures)
        for code in checks.ERROR_CODES:
            self.assertNotEqual(result.details["catalog"][code]["zh"], result.details["catalog"][code]["en"])


@unittest.skipUnless(runner.discover_rtc_script() is not None, "真实 rtc_http.py 不可用，跳过真实缝 B 冒烟")
class RealRtcConformanceTest(unittest.TestCase):
    def test_live_stack_and_c01_to_c06(self) -> None:
        with runner.start_stack() as stack:
            self.assertTrue(stack.rtc_script.is_file())
            self.assertTrue(stack.rtc_process.poll() is None)
            self.assertTrue(stack.gateway_process.poll() is None)
            seam = checks.SeamB(stack.rtc_url)
            results = [
                checks.check_contract_and_commands(seam, stack.data_dir),
                checks.check_i18n_alignment([]),
                checks.check_error_rendering(seam, stack.data_dir),
                checks.check_workspace_isolation(seam, stack.data_dir, gateway_url=stack.gateway_url),
                checks.check_idempotency(seam, stack.data_dir, gateway_url=stack.gateway_url),
                checks.check_forbidden_now_and_raw_iso(seam, stack.data_dir),
            ]
            for res in results:
                with self.subTest(check=res.id):
                    self.assertTrue(res.ok, res.failures)
        self.assertIsNotNone(stack.rtc_process.poll())
        self.assertIsNotNone(stack.gateway_process.poll())


if __name__ == "__main__":
    unittest.main()
