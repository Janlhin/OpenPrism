// Git 同步·真跑 git（2026-12-08）：系统 tmpdir 建临时仓库，init/commit/status/快进 pull 走真实 git；
// 远端 push/ls-remote 在 app-sync.test.ts 用注入 fake runner 断言参数。本文件不依赖网络（远端用本地 bare 仓库）。

import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionStore, type UserRecord } from "../src/app/auth";
import { GitSync, realGitRunner } from "../src/app/gitsync";
import { createAppServer, type ServerDeps } from "../src/app/server";
import { testDb } from "./helpers-db";

const db = testDb();
const masterKey = Buffer.alloc(32, 7);
let root: string;
const now = 1_700_000_000_000;

function makeSync(): GitSync {
  return new GitSync({
    db,
    masterKey,
    now: () => now,
    randomUUID: () => `uid-${Math.random().toString(36).slice(2, 8)}`,
    dataRoot: root,
    runner: realGitRunner,
  });
}

async function seedUser(uid: string, username: string): Promise<void> {
  db.prepare(
    "INSERT INTO users (uid, username, salt, pwd_hash, created_ts, emoji, color, tz_offset_minutes, builtins_seeded) VALUES (?, ?, 's', 'h', ?, '🐱', '#123456', 480, 1)",
  ).run(uid, username, now);
  db.prepare("INSERT INTO conversations (cid, uid, title, scene, created_ts) VALUES (?, ?, '话题', NULL, ?)").run(
    `c-real-${uid}`,
    uid,
    now,
  );
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "op-app-sync-git-"));
  await seedUser("ra", "alice");
  await seedUser("rb", "bob");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("真跑 git：init / commit / noChanges / overview", () => {
  it("启用后初始化仓库；首次提交出 sha，第二次无改动回 noChanges；overview 无远端也能出结果", async () => {
    const sync = makeSync();
    const saved = await sync.saveSettings("ra", {
      repoDir: join(root, "repo-a"),
      branch: "main",
      authorName: "Alice",
      authorEmail: "alice@example.com",
      enabled: true,
    });
    expect(saved.enabled).toBe(true);

    const first = await sync.commit("ra");
    expect(first.ok).toBe(true);
    if (!first.ok || first.noChanges) throw new Error("expected commit");
    expect(first.sha).toBeTruthy();
    expect(first.files.length).toBeGreaterThan(0);

    const second = await sync.commit("ra");
    expect(second.ok).toBe(true);
    if (!second.ok || !second.noChanges) throw new Error("expected noChanges");
    expect(second.noChanges).toBe(true);

    const overview = await sync.overview("ra");
    expect(overview.enabled).toBe(true);
    expect(overview.branch).toBe("main");
    expect(overview.authorName).toBe("Alice");
    expect(overview.authorEmail).toBe("alice@example.com");
    expect(overview.dirty).toBe(false);
    expect(overview.remotes).toHaveLength(3);

    const log = await realGitRunner.run(["log", "--oneline"], { cwd: join(root, "repo-a") });
    expect(log.code).toBe(0);
    expect(log.stdout.trim().split(/\r?\n/)).toHaveLength(1);
  }, 30_000);
});

describe("apply 回灌", () => {
  it("无 confirm 一律 400（抛错）；带 confirm 按稳定 id upsert 并回计数", async () => {
    const sync = makeSync();
    await sync.saveSettings("rb", { repoDir: join(root, "repo-b"), branch: "main", enabled: true });
    await sync.commit("rb");

    await expect(sync.apply("rb", false)).rejects.toThrow(/confirm/);
    const result = await sync.apply("rb", true);
    expect(result.ok).toBe(true);
    expect(result.imported.conversations).toBe(1);
    expect(result.imported.tasks).toBe(0);
  }, 20_000);
});

describe("快进 pull（本地 bare 远端，零网络）", () => {
  it("A 提交推送 → B 克隆 → A 再提交推送 → B ff-only 拉取成功", async () => {
    const barePath = join(root, "bare.git");
    const initBare = await realGitRunner.run(["init", "--bare", "-b", "main", barePath], { cwd: root });
    expect(initBare.code).toBe(0);

    const syncA = makeSync();
    await syncA.saveSettings("ra", { repoDir: join(root, "repo-c"), branch: "main", enabled: true });
    await syncA.commit("ra");
    db.prepare(
      "INSERT INTO sync_remotes (id, uid, name, url, branch, auth_user, token_sealed, token_last4, enabled, sort, created_ts) VALUES (?, ?, 'origin', ?, 'main', '', NULL, '****', 1, 0, ?)",
    ).run("origin-a", "ra", barePath, now);

    const pushed = await syncA.pushRemote("ra", "origin-a", { force: false, confirm: false });
    expect(pushed.ok).toBe(true);

    const clone = await realGitRunner.run(["clone", barePath, join(root, "repo-d")], { cwd: root });
    expect(clone.code).toBe(0);

    // A 再落一个标记文件并提交推送
    await writeFile(join(root, "repo-c", "marker.txt"), "v1\n", "utf8");
    await realGitRunner.run(["add", "-A"], { cwd: join(root, "repo-c") });
    await realGitRunner.run(["-c", "user.name=Alice", "-c", "user.email=alice@example.com", "commit", "-m", "marker"], {
      cwd: join(root, "repo-c"),
    });
    const pushed2 = await syncA.pushRemote("ra", "origin-a", { force: false, confirm: false });
    expect(pushed2.ok).toBe(true);

    const syncB = makeSync();
    await syncB.saveSettings("rb", { repoDir: join(root, "repo-d"), branch: "main", enabled: true });
    db.prepare(
      "INSERT INTO sync_remotes (id, uid, name, url, branch, auth_user, token_sealed, token_last4, enabled, sort, created_ts) VALUES (?, ?, 'origin', ?, 'main', '', NULL, '****', 1, 0, ?)",
    ).run("origin-b", "rb", barePath, now);

    const pulled = await syncB.pull("rb", { remoteId: "origin-b" });
    expect(pulled.ok).toBe(true);
    const marker = await readFile(join(root, "repo-d", "marker.txt"), "utf8");
    expect(marker.trim()).toBe("v1");
  }, 45_000);
});

describe("路由冒烟（登录门 + overview + apply 守卫）", () => {
  it("未登录 401；登录后 overview 200；apply 无 confirm 400", async () => {
    const sync = makeSync();
    const sessions = new SessionStore(db, () => now);
    db.prepare("INSERT INTO users (uid, username, salt, pwd_hash, created_ts) VALUES (?, 'carol', 's', 'h', ?)").run(
      "rc",
      now,
    );
    const user: UserRecord = {
      uid: "rc",
      username: "carol",
      password: { salt: "s", hash: "h" },
      createdTs: now,
    };
    const deps = {
      db,
      masterKey,
      users: new Map([["carol", user]]),
      usersByUid: new Map([["rc", user]]),
      sessions,
      sync,
    } as unknown as ServerDeps;
    const server = createAppServer(deps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const unauthorized = await fetch(`${baseUrl}/api/sync/overview`);
    expect(unauthorized.status).toBe(401);

    const token = sessions.issue("rc");
    const authed = await fetch(`${baseUrl}/api/sync/overview`, { headers: { cookie: `op_session=${token}` } });
    expect(authed.status).toBe(200);
    const body = (await authed.json()) as { enabled: boolean; remotes: unknown[] };
    expect(body.remotes).toHaveLength(3);

    const apply = await fetch(`${baseUrl}/api/sync/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: `op_session=${token}` },
      body: JSON.stringify({ confirm: false }),
    });
    expect(apply.status).toBe(400);

    await new Promise<void>((resolve) => server.close(() => resolve()));
  }, 15_000);
});
