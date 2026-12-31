"""workspace 映射测试：一用户一 workspace，目录隔离与越界拦截。"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from gateway.rtc_client import RtcClient, workspace_for_uid


class WorkspaceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_one_user_one_workspace(self) -> None:
        client = RtcClient("http://127.0.0.1:8788", data_dir=self.data)
        u1 = client.workspace("uid-aaa")
        u2 = client.workspace("uid-bbb")
        self.assertEqual(u1, (self.data.resolve() / "rtc" / "uid-aaa"))
        self.assertEqual(u2, (self.data.resolve() / "rtc" / "uid-bbb"))
        self.assertTrue(u1.is_dir() and u2.is_dir())
        self.assertNotEqual(u1, u2)
        # 重复解析幂等
        self.assertEqual(client.workspace("uid-aaa"), u1)
        self.assertEqual(workspace_for_uid("uid-aaa", self.data), u1)

    def test_invalid_uid_rejected(self) -> None:
        for bad in ("../escape", "a/b", "a\\b", "", "u" * 129, "uid with space"):
            with self.assertRaises(ValueError, msg=bad):
                workspace_for_uid(bad, self.data)


if __name__ == "__main__":
    unittest.main()
