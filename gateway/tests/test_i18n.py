"""i18n 测试：code+params → zh/en 文案，网关唯一渲染层。"""

from __future__ import annotations

import unittest

from gateway import i18n


class I18nTest(unittest.TestCase):
    def test_zh_and_en(self) -> None:
        self.assertEqual(i18n.render("CREATED", {"title": "交报表"}, locale="zh"), "已创建「交报表」")
        self.assertEqual(i18n.render("CREATED", {"title": "交报表"}, locale="en"), 'Created "交报表"')
        self.assertEqual(i18n.render("REMINDER_DUE", {"title": "开会"}), "提醒：开会")
        self.assertEqual(i18n.render("postponed", {"title": "开会", "when": "明天"}), "「开会」已推迟至 明天")
        self.assertEqual(i18n.render("WINDOW_ADDED", {"title": "打卡", "start": "09:00", "end": "09:30"}, locale="en"),
                         'Added reminder window (09:00–09:30) for "打卡"')

    def test_aliases_and_unknown_code(self) -> None:
        self.assertEqual(i18n.normalize_code("ack"), "ACKED")
        self.assertEqual(i18n.normalize_code("cancel"), "CANCELLED")
        self.assertEqual(i18n.render("ACK", {"title": "A"}), "已确认「A」")
        unknown = i18n.render("SOME_FUTURE_CODE", {"title": "A", "reason": "x"}, locale="zh")
        self.assertIn("SOME_FUTURE_CODE", unknown)
        self.assertIn("title=A", unknown)
        self.assertIn("reason=x", unknown)

    def test_error_never_leaks_rtc_message(self) -> None:
        text = i18n.render_error("RTC_ERROR", "Sentence written by RTC", locale="en")
        self.assertNotIn("Sentence written by RTC", text)
        self.assertEqual(text, "Reminder operation failed; please try again later")

    def test_seam_b_error_codes_and_neutral_ok(self) -> None:
        self.assertEqual(i18n.render_error("E_CONFLICT", "raw prose"), "提醒窗口与现有安排冲突，请调整时间")
        self.assertIn("参数不合法", i18n.render_error("E_VALIDATION", "raw prose"))
        self.assertIn("未找到对应的提醒", i18n.render_error("E_NO_MATCH", "raw prose"))
        self.assertIn("状态已变更", i18n.render_error("E_PARTIAL_APPLY", "raw prose"))
        self.assertEqual(i18n.render("PLAN_OK"), "已完成")
        self.assertEqual(i18n.render("DUE_OK", locale="en"), "Done")


if __name__ == "__main__":
    unittest.main()
