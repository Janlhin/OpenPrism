"""鉴权测试：scrypt、会话过期、cookie、同源校验。"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from gateway import auth
from gateway.db import GatewayDB, now_ms


class AuthTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = GatewayDB(Path(self.tmp.name) / "gateway.db")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_scrypt_hash_and_verify(self) -> None:
        salt, digest = auth.hash_password("secret123")
        self.assertEqual(len(salt), 32)
        self.assertEqual(len(digest), 128)
        self.assertTrue(auth.verify_password("secret123", salt, digest))
        self.assertFalse(auth.verify_password("wrong", salt, digest))
        _, digest2 = auth.hash_password("secret123", salt)
        self.assertEqual(digest, digest2)

    def test_register_login_logout_me(self) -> None:
        uid, username = auth.register_user(self.db, "alice", "password123")
        self.assertEqual(username, "alice")
        self.assertEqual(auth.authenticate(self.db, "alice", "password123")[0], uid)
        with self.assertRaises(auth.AuthError) as ctx:
            auth.register_user(self.db, "alice", "otherpassword")
        self.assertEqual(ctx.exception.status, 409)
        with self.assertRaises(auth.AuthError) as ctx:
            auth.authenticate(self.db, "alice", "bad")
        self.assertEqual(ctx.exception.status, 401)

        sessions = auth.SessionStore(self.db, ttl_seconds=3600)
        token = sessions.issue(uid)
        self.assertEqual(sessions.verify(token), uid)
        cookie = auth.session_cookie(token)
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Lax", cookie)
        self.assertEqual(auth.cookie_token({"Cookie": cookie.split(";")[0]}), token)
        sessions.revoke(token)
        self.assertIsNone(sessions.verify(token))

        me = auth.user_me(self.db, uid)
        self.assertEqual(me["uid"], uid)
        self.assertEqual(me["face"], {"avatar": "", "emoji": "", "color": ""})
        updated = auth.update_profile(
            self.db, uid, {"emoji": "🐱", "color": "#123456", "tzOffsetMinutes": 480}
        )
        self.assertEqual(updated["face"]["emoji"], "🐱")
        self.assertEqual(updated["tzOffsetMinutes"], 480)
        with self.assertRaises(auth.AuthError):
            auth.update_profile(self.db, uid, {"tzOffsetMinutes": 900})

    def test_session_expiry(self) -> None:
        uid, _ = auth.register_user(self.db, "bob", "password123")
        sessions = auth.SessionStore(self.db, ttl_seconds=1)
        token = sessions.issue(uid)
        self.assertEqual(sessions.verify(token), uid)
        with self.db.transaction() as conn:
            conn.execute("UPDATE sessions SET expires_at = ? WHERE token = ?", (now_ms() - 1, token))
        self.assertIsNone(sessions.verify(token))

    def test_same_origin(self) -> None:
        self.assertTrue(auth.same_origin_ok({}))
        self.assertTrue(auth.same_origin_ok({"Origin": "http://127.0.0.1:8787", "Host": "127.0.0.1:8787"}))
        self.assertFalse(auth.same_origin_ok({"Origin": "http://evil.example", "Host": "127.0.0.1:8787"}))
        self.assertFalse(auth.same_origin_ok({"Origin": "null", "Host": "127.0.0.1:8787"}))


if __name__ == "__main__":
    unittest.main()
