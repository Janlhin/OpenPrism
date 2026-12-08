// Git 同步·服务层单测（2026-12-08）：输入校验、凭据脱敏、token 加密落库只回末四位、
// fake runner 断言 git 参数为数组形式且认证走 extraHeader、导出幂等（无时间戳噪音）。
// 真跑 git 的 init/commit/pull 在 app-sync-git.test.ts。零网络。

import { mkdir, mkdtemp, readFile, rm, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { open } from "../src/app/secretbox";
import {
  GitSync,
  classifyGitError,
  realGitRunner,
  redactSecrets,
  validateBranch,
  validatePlatform,
  validateRemoteUrl,
  validateRepoDir,
  validateRepoType,
  validateSlug,
  type GitErrorKind,
  type GitRunner,
  type GitRunnerOptions,
} from "../src/app/gitsync";
import { testDb } from "./helpers-db";

const db = testDb();
const masterKey = Buffer.alloc(32, 7);
let root: string;
let now = 1_700_000_000_000;

function makeSync(runner?: GitRunner): GitSync {
  return new GitSync({
    db,
    masterKey,
    now: () => now,
    randomUUID: () => "uuid-abc-123",
    dataRoot: root,
    ...(runner !== undefined ? { runner } : {}),
  });
}

async function seedUser(uid: string, username: string): Promise<void> {
  db.prepare(
    "INSERT INTO users (uid, username, salt, pwd_hash, created_ts, emoji, color, tz_offset_minutes, builtins_seeded) VALUES (?, ?, 's', 'h', ?, '🐱', '#123456', 480, 1)",
  ).run(uid, username, now);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "op-app-sync-"));
  await seedUser("u1", "lathan");
  db.prepare("INSERT INTO conversations (cid, uid, title, scene, created_ts) VALUES (?, ?, '买菜单', '生活', ?)").run(
    "c1",
    "u1",
    now,
  );
  db.prepare(
    "INSERT INTO conversation_events (cid, seq, type, ts, role, event_json) VALUES (?, 0, 'user/message', ?, 'user', ?)",
  ).run(
    "c1",
    now,
    JSON.stringify({ seq: 0, type: "user/message", ts: now, message: { content: [{ type: "text", text: "买菜" }] } }),
  );
  db.prepare(
    "INSERT INTO tasks (id, uid, title, instruction, trigger_json, enabled, tz_offset_minutes, created_ts) VALUES (?, ?, '晨报', '写晨报', ?, 1, 480, ?)",
  ).run("t1", "u1", JSON.stringify({ kind: "daily" }), now);
  db.prepare("INSERT INTO task_runs (uid, task_id, ts, status, detail) VALUES (?, ?, ?, 'ran', NULL)").run(
    "u1",
    "t1",
    now,
  );
  db.prepare(
    "INSERT INTO memory_items (uid, id, kind, status, origin, topic, norm_key, content, importance, source_ref, valid_from, use_count) VALUES (?, 'm1', 'fact', 'active', 'explicit', '健身', '健身', '喜欢跑步', 3, NULL, ?, 0)",
  ).run("u1", now);
  db.prepare(
    "INSERT INTO memory_topic_stats (uid, normalized_key, topic, aliases_json, hits, last_seen_ts) VALUES (?, '健身', '健身', '[]', 2, ?)",
  ).run("u1", now);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("输入校验", () => {
  it("URL：http/https 放行；协议、长度、空白、主机 leading - 拒绝", () => {
    validateRemoteUrl("https://example.com/git/repo.git");
    validateRemoteUrl("http://127.0.0.1:8080/x.git");
    expect(() => validateRemoteUrl("ftp://example.com/x.git")).toThrow(/http/);
    expect(() => validateRemoteUrl("https://example.com/" + "a".repeat(2048))).toThrow(/过长/);
    expect(() => validateRemoteUrl("https://example.com/a b.git")).toThrow(/空白/);
    expect(() => validateRemoteUrl("https://-evil.com/x.git")).toThrow(/- 开头/);
    // 凭据不进 URL：内嵌 user:pass@ 直接拒，引导填 authUser/token 字段
    expect(() => validateRemoteUrl("https://alice:secret-1234@git.example.com/x.git")).toThrow(/凭据/);
  });

  it("分支：合法字符放行；leading -、尾 /、..、//、非法字符拒绝", () => {
    validateBranch("main");
    validateBranch("feature/x-1.0");
    expect(() => validateBranch("-main")).toThrow(/- 开头/);
    expect(() => validateBranch("main/")).toThrow(/\/ 结尾/);
    expect(() => validateBranch("a..b")).toThrow(/\.\./);
    expect(() => validateBranch("a//b")).toThrow(/\/\//);
    expect(() => validateBranch("分支名")).toThrow(/字母数字/);
  });

  it("slug：id/远端名只允许字母数字与 . _ -", () => {
    validateSlug("origin-1.2_x", "远端名");
    expect(() => validateSlug("bad name", "远端名")).toThrow(/字母数字/);
    expect(() => validateSlug("a/b", "远端名")).toThrow(/字母数字/);
  });

  it("仓库目录：相对路径、盘符根、与数据根重合拒绝；绝对路径放行", () => {
    expect(() => validateRepoDir("relative/dir", root)).toThrow(/绝对路径/);
    expect(() => validateRepoDir("C:\\", root)).toThrow(/盘符根/);
    expect(() => validateRepoDir(root, root)).toThrow(/重合/);
    expect(() => validateRepoDir(join(root, "sync"), root)).not.toThrow();
  });

  it("已有提交但无 openprism-sync.json 的目录被护栏拒绝（不误用他人源码仓库）", async () => {
    const foreign = join(root, "foreign-repo");
    await mkdir(foreign, { recursive: true });
    await realGitRunner.run(["init", "-b", "main"], { cwd: foreign });
    await writeFile(join(foreign, "source.txt"), "old code", "utf8");
    await realGitRunner.run(["add", "-A"], { cwd: foreign });
    await realGitRunner.run(["-c", "user.name=A", "-c", "user.email=a@x.example", "commit", "-m", "init"], {
      cwd: foreign,
    });
    const sync = makeSync();
    await expect(sync.saveSettings("u1", { repoDir: foreign, branch: "main", enabled: true })).rejects.toThrow(
      /其他用途的 git 仓库/,
    );
  });

  it("已有 .git 但 HEAD 未出生（空仓）直接接管并补写最小清单", async () => {
    const empty = join(root, "empty-repo");
    await mkdir(empty, { recursive: true });
    await realGitRunner.run(["init", "-b", "main"], { cwd: empty });
    const sync = makeSync();
    await sync.saveSettings("u1", { repoDir: empty, branch: "main", enabled: true });
    const manifest = JSON.parse(await readFile(join(empty, "openprism-sync.json"), "utf8")) as {
      schema: number;
      counts: Record<string, number>;
    };
    expect(manifest.schema).toBe(1);
    expect(manifest.counts).toEqual({ conversations: 0, tasks: 0, taskRuns: 0, memoryItems: 0, topics: 0 });
  });
});

describe("提交收窄范围", () => {
  it("commit 的 add 参数带 -- 且只含五个固定条目", async () => {
    const calls: { args: string[] }[] = [];
    const runner: GitRunner = {
      async run(args) {
        calls.push({ args: [...args] });
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    const sync = makeSync(runner);
    db.prepare("UPDATE sync_configs SET enabled = 1, repo_dir = ?, branch = 'main' WHERE uid = ?").run(
      join(root, "add-repo"),
      "u1",
    );
    await sync.commit("u1");
    const add = calls.find((c) => c.args[0] === "add")!;
    expect(add.args).toContain("--");
    expect(add.args).toEqual([
      "add",
      "-A",
      "--",
      "openprism-sync.json",
      "conversations",
      "tasks",
      "memory",
      "settings",
    ]);
  });
});

describe("脱敏 redactSecrets", () => {
  it("明文 token、Basic base64、URL 内嵌 user:pass 都替换成 ***", () => {
    const out = redactSecrets(
      "failed: Basic c2VjcmV0OjEyMzQ= and https://alice:secret-1234@git.example.com/x.git token=secret-1234",
      ["secret-1234"],
    );
    expect(out).not.toContain("secret-1234");
    expect(out).not.toContain("c2VjcmV0OjEyMzQ=");
    expect(out).not.toContain("alice:secret-1234");
    expect(out).toContain("***");
  });

  it("超过 300 字符截断", () => {
    const long = "x".repeat(500);
    expect(redactSecrets(long, [])).toHaveLength(300);
  });
});

describe("远端凭据加密", () => {
  it("token 密封落库，视图只回末四位；主密钥可还原明文；列表不含明文", () => {
    const sync = makeSync();
    const view = sync.upsertRemote("u1", {
      name: "origin",
      url: "https://git.example.com/u/r.git",
      authUser: "cjl",
      token: "ghp_secret-9876",
    });
    expect(view.tokenLast4).toBe("****9876");
    const row = db.prepare("SELECT token_sealed, token_last4 FROM sync_remotes WHERE id = ?").get(view.id) as {
      token_sealed: string;
      token_last4: string;
    };
    expect(open(masterKey, row.token_sealed)).toBe("ghp_secret-9876");
    const listed = sync.listRemotes("u1");
    expect(JSON.stringify(listed)).not.toContain("ghp_secret-9876");
    expect(listed.find((v) => v.id === view.id)!.tokenLast4).toBe("****9876");
  });

  it("更新时 token 留空 = 不修改旧密封与末四位", () => {
    const sync = makeSync();
    const first = sync.upsertRemote("u1", { name: "r2", url: "https://e.com/r.git", token: "token-abcd" });
    sync.upsertRemote("u1", { id: first.id, name: "r2-renamed", url: "https://e.com/r.git" });
    const row = db.prepare("SELECT token_sealed, token_last4 FROM sync_remotes WHERE id = ?").get(first.id) as {
      token_sealed: string;
      token_last4: string;
    };
    expect(open(masterKey, row.token_sealed)).toBe("token-abcd");
    expect(row.token_last4).toBe("****abcd");
  });

  it("按 uid 隔离：另一用户看不到该远端，只看到自己的三条占位", () => {
    void seedUser("u2", "second");
    const u1 = makeSync().listRemotes("u1");
    const u2 = makeSync().listRemotes("u2");
    expect(u2).toHaveLength(3);
    for (const v of u2) expect(u1.every((x) => x.id !== v.id)).toBe(true);
  });
});

describe("fake runner：git 参数走数组、认证走 extraHeader", () => {
  function recordingRunner(): { calls: { args: string[]; opts?: GitRunnerOptions }[]; runner: GitRunner } {
    const calls: { args: string[]; opts?: GitRunnerOptions }[] = [];
    const runner: GitRunner = {
      async run(args, opts) {
        calls.push({ args: [...args], opts });
        return { code: 0, stdout: "abc123\n", stderr: "" };
      },
    };
    return { calls, runner };
  }

  it("push：数组参数、extraHeader 带 Basic、URL 不含凭据", async () => {
    const { calls, runner } = recordingRunner();
    const sync = makeSync(runner);
    const remote = sync.upsertRemote("u1", {
      name: "origin",
      url: "https://git.example.com/u/r.git",
      authUser: "cjl",
      token: "ghp_abcdef",
    });
    // 直接塞一条本地配置，绕过启用/init（本用例只断言参数装配）
    db.prepare("UPDATE sync_configs SET enabled = 1, repo_dir = ?, branch = 'main' WHERE uid = ?").run(
      join(root, "fake"),
      "u1",
    );
    const result = await sync.pushRemote("u1", remote.id, { force: false, confirm: false });
    expect(result.ok).toBe(true);
    const push = calls.find((c) => c.args.includes("push"))!;
    expect(Array.isArray(push.args)).toBe(true);
    const header = push.args.find((a) => a.startsWith("http.extraHeader="))!;
    expect(header).toContain("Basic ");
    // 凭据不进 URL 参数：远端 URL 只出现在 remote add/set-url，push 用 remote 名
    expect(push.args).not.toContain("https://cjl:ghp_abcdef@git.example.com/u/r.git");
    expect(push.args).not.toContain("ghp_abcdef");
  });

  it("ls-remote 测试：带认证头；非法分支在进 runner 前被拒", async () => {
    const { calls, runner } = recordingRunner();
    const sync = makeSync(runner);
    const remote = sync.upsertRemote("u1", { name: "r3", url: "https://e.com/r.git", token: "tok-xyz" });
    db.prepare("UPDATE sync_configs SET enabled = 1, repo_dir = ?, branch = 'main' WHERE uid = ?").run(
      join(root, "fake"),
      "u1",
    );
    await sync.testRemote("u1", remote.id);
    const ls = calls.find((c) => c.args.includes("ls-remote"))!;
    expect(ls.args.some((a) => a.startsWith("-c") || a.startsWith("http.extraHeader="))).toBe(true);

    expect(() => sync.upsertRemote("u1", { name: "bad", url: "https://e.com/r.git", branch: "../x" })).toThrow(/分支/);
    expect(calls.some((c) => c.args.includes("../x"))).toBe(false);
  });
});

describe("导出幂等", () => {
  it("同一份数据导出两次，所有文件（含清单）字节一致；清单不含导出时刻", async () => {
    const sync = makeSync();
    const dirA = join(root, "a");
    const dirB = join(root, "b");
    await sync.exportSnapshot("u1", dirA);
    now += 1000;
    await sync.exportSnapshot("u1", dirB);

    async function walk(dir: string): Promise<Map<string, Buffer>> {
      const out = new Map<string, Buffer>();
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          const sub = await walk(full);
          for (const [k, v] of sub) out.set(`${entry.name}/${k}`, v);
        } else {
          out.set(entry.name, await readFile(full));
        }
      }
      return out;
    }

    const filesA = await walk(dirA);
    const filesB = await walk(dirB);
    expect([...filesA.keys()].sort()).toEqual([...filesB.keys()].sort());
    for (const key of filesA.keys()) {
      expect(filesB.get(key)!.equals(filesA.get(key)!), key).toBe(true);
    }
    const metaA = JSON.parse(await readFile(join(dirA, "openprism-sync.json"), "utf8")) as {
      counts: Record<string, number>;
      exportedAt?: number;
    };
    const metaB = JSON.parse(await readFile(join(dirB, "openprism-sync.json"), "utf8")) as {
      counts: Record<string, number>;
      exportedAt?: number;
    };
    expect(metaA.counts).toEqual(metaB.counts);
    expect(metaA.counts).toEqual({ conversations: 1, tasks: 1, taskRuns: 1, memoryItems: 1, topics: 1 });
    expect(metaA.exportedAt).toBeUndefined();
    expect(metaB.exportedAt).toBeUndefined();

    // 设置文件绝不落凭据
    const settings = await readFile(join(dirA, "settings", "settings.json"), "utf8");
    expect(settings).not.toMatch(/apiKey|token|secret|password/i);
  });
});

describe("平台与仓库类型校验", () => {
  it("platform 非法被拒；合法三端放行", () => {
    validatePlatform("github");
    validatePlatform("gitlab");
    validatePlatform("huggingface");
    expect(() => validatePlatform("bitbucket")).toThrow(/github \/ gitlab \/ huggingface/);
  });

  it("HF 传合法 repoType 放行；其它平台传 repoType 被拒", () => {
    validateRepoType("huggingface", "model");
    validateRepoType("huggingface", "dataset");
    validateRepoType("huggingface", "space");
    expect(() => validateRepoType("huggingface", "llama")).toThrow(/model \/ dataset \/ space/);
    expect(() => validateRepoType("github", "dataset")).toThrow(/其它平台请留空/);
    expect(() => validateRepoType("gitlab", "model")).toThrow(/其它平台请留空/);
    validateRepoType("github", "");
  });

  it("HF 非 huggingface.co 主机被拒；其它平台主机不限", () => {
    expect(() => validateRemoteUrl("https://hf.example.com/u/r", "huggingface")).toThrow(/huggingface\.co/);
    expect(() => validateRemoteUrl("https://huggingface.co/u/r", "huggingface")).not.toThrow();
    expect(() => validateRemoteUrl("https://gitlab.com/u/r", "gitlab")).not.toThrow();
  });
});

describe("HF 命名空间与 Basic 用户名回退", () => {
  it("GitHub authUser 为空时认证用 x-access-token；HF authUser 为空被拒", async () => {
    const calls: string[][] = [];
    const runner: GitRunner = {
      async run(args) {
        calls.push([...args]);
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    const sync = makeSync(runner);
    const gh = sync.upsertRemote("u1", {
      name: "gh-empty",
      url: "https://github.com/u/r.git",
      token: "ghp_1234",
    });
    db.prepare("UPDATE sync_configs SET enabled = 1, repo_dir = ?, branch = 'main' WHERE uid = ?").run(
      join(root, "fake-gh"),
      "u1",
    );
    await sync.pushRemote("u1", gh.id, { force: false, confirm: false });
    const push = calls.find((c) => c.includes("push"))!;
    const header = push.find((a) => a.startsWith("http.extraHeader="))!;
    const basic = header.split("Basic ")[1]!;
    const [user] = Buffer.from(basic, "base64").toString("utf8").split(":");
    expect(user).toBe("x-access-token");

    expect(() =>
      sync.upsertRemote("u1", {
        platform: "huggingface",
        name: "hf",
        url: "https://huggingface.co/u/r",
        token: "tok",
        repoType: "model",
      }),
    ).toThrow(/命名空间/);
  });
});

describe("预置三条占位（幂等）", () => {
  it("连调两次仍只有三行；改名后再进不复活旧名", () => {
    void seedUser("u3", "third");
    const sync = makeSync();
    const first = sync.listRemotes("u3");
    expect(first).toHaveLength(3);
    expect(first.map((v) => v.platform)).toEqual(["github", "gitlab", "huggingface"]);
    expect(sync.listRemotes("u3")).toHaveLength(3);

    const gh = first.find((v) => v.platform === "github")!;
    sync.upsertRemote("u3", { id: gh.id, name: "my-gh", url: "https://github.com/u/r.git" });
    const third = sync.listRemotes("u3");
    expect(third).toHaveLength(3);
    expect(third.find((v) => v.platform === "github")!.name).toBe("my-gh");
  });
});

describe("classifyGitError 错误归类", () => {
  const cases: [string, GitErrorKind, string][] = [
    ["! [rejected] main:non-fast-forward", "rejected", "先拉取"],
    ["remote: 403 Forbidden", "write", "缺少写权限"],
    ["Authentication failed", "auth", "用户名或 token 无效"],
    ["Repository not found", "notfound", "核对 URL 与命名空间"],
    ["Could not resolve host: github.com", "network", "检查网络或代理"],
    ["some unrelated git hiccup", "other", ""],
  ];
  for (const [raw, kind, snippet] of cases) {
    it(`${kind} 一例`, () => {
      const result = classifyGitError(raw, "push");
      expect(result.kind).toBe(kind);
      if (snippet) expect(result.message).toContain(snippet);
    });
  }

  it("rejected 优先于其它匹配（同时含认证字样仍判 rejected）", () => {
    const result = classifyGitError("! [rejected] Authentication failed", "push");
    expect(result.kind).toBe("rejected");
  });

  it("other 分支带脱敏截断后的原始串", () => {
    const result = classifyGitError("https://alice:secret@example.com/x " + "y".repeat(400), "commit");
    expect(result.kind).toBe("other");
    expect(result.message.length).toBeLessThanOrEqual(300);
    expect(result.message).not.toContain("secret");
  });
});

describe("commit 三态业务结果", () => {
  function makeFake(behavior: { cached?: string; commitCode?: number; throwOn?: string[] }) {
    const calls: string[][] = [];
    const runner: GitRunner = {
      async run(args) {
        calls.push([...args]);
        const head = args[0]!;
        if (behavior.throwOn?.includes(head)) throw new Error("git 未安装");
        if (head === "add") return { code: 0, stdout: "", stderr: "" };
        if (head === "diff") return { code: 0, stdout: behavior.cached ?? "", stderr: "" };
        if (head === "commit") return { code: behavior.commitCode ?? 0, stdout: "", stderr: "nothing" };
        if (head === "rev-parse") return { code: 0, stdout: "deadbeef\n", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    return { calls, runner };
  }

  it("本地无改动回 noChanges", async () => {
    void seedUser("u4", "four");
    const { runner } = makeFake({ cached: "" });
    const sync = makeSync(runner);
    await sync.saveSettings("u4", { repoDir: join(root, "repo-nc"), branch: "main", enabled: true });
    const res = await sync.commit("u4");
    expect(res.ok).toBe(true);
    if (!res.ok || !res.noChanges) throw new Error("expected noChanges");
    expect(res.noChanges).toBe(true);
  });

  it("提交成功回 sha 与文件清单", async () => {
    const { runner } = makeFake({ cached: "openprism-sync.json\n" });
    const sync = makeSync(runner);
    await sync.saveSettings("u4", { repoDir: join(root, "repo-ok"), branch: "main", enabled: true });
    const res = await sync.commit("u4");
    expect(res.ok).toBe(true);
    if (!res.ok || res.noChanges) throw new Error("expected commit");
    expect(res.sha).toBe("deadbeef");
    expect(res.files).toContain("openprism-sync.json");
  });

  it("commit 非零退出回 commit-failed", async () => {
    const { runner } = makeFake({ cached: "openprism-sync.json\n", commitCode: 128 });
    const sync = makeSync(runner);
    await sync.saveSettings("u4", { repoDir: join(root, "repo-fail"), branch: "main", enabled: true });
    const res = await sync.commit("u4");
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.reason).toBe("commit-failed");
    expect(res.error).toBeTruthy();
  });

  it("runner 抛错（git 缺失）回 git-missing", async () => {
    void seedUser("u5", "five");
    const { runner } = makeFake({ throwOn: ["add"] });
    const sync = makeSync(runner);
    await sync.saveSettings("u5", { repoDir: join(root, "repo-missing"), branch: "main", enabled: true });
    const res = await sync.commit("u5");
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.reason).toBe("git-missing");
    expect(res.error).toBeTruthy();
  });
});

describe("overview 上次同步时间", () => {
  it("无成功同步回 null；有成功取 MAX(last_ts)，失败行不计", async () => {
    void seedUser("u6", "six");
    const sync = makeSync();
    const empty = await sync.overview("u6");
    expect(empty.lastSyncTs).toBeNull();

    const insert = db.prepare(
      `INSERT INTO sync_remotes
         (id, uid, name, url, branch, auth_user, token_sealed, token_last4, enabled, sort,
          last_ok, last_ts, last_error, created_ts, platform, repo_type)
       VALUES (?, ?, ?, ?, ?, '', NULL, '****', 1, 0, ?, ?, NULL, ?, ?, '')`,
    );
    insert.run("rk-ok", "u6", "ok", "https://github.com/u/r", "main", 1, 12_345, now, "github");
    insert.run("rk-fail", "u6", "fail", "https://github.com/u/f", "main", 0, 999_999, now, "github");

    const withHistory = await sync.overview("u6");
    expect(withHistory.lastSyncTs).toBe(12_345);
  });
});

describe("入参 null 归一", () => {
  it("repoType / branch / authUser / token 为 null 时保存非 HF 远端不崩", () => {
    let seq = 0;
    const sync = new GitSync({
      db,
      masterKey,
      now: () => now,
      randomUUID: () => `ru-${seq++}`,
      dataRoot: root,
    });
    const view = sync.upsertRemote("u7", {
      name: "null-fields",
      url: "https://github.com/u/r.git",
      platform: "github",
      repoType: null,
      branch: null,
      authUser: null,
      token: null,
    });
    expect(view.repoType).toBe("");
    expect(view.authUser).toBe("");
    expect(view.branch).toBeNull();
    expect(view.url).toBe("https://github.com/u/r.git");
  });
});

describe("testRemote 前置校验（不碰仓库、不发网络请求）", () => {
  it("空 URL 回 other 中文文案，fake runner 一次都没被调用", async () => {
    let calls = 0;
    const runner: GitRunner = {
      async run() {
        calls += 1;
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    const sync = makeSync(runner);
    void seedUser("u8", "eight");
    const seeded = sync.listRemotes("u8").find((v) => v.platform === "github")!;
    const res = await sync.testRemote("u8", seeded.id);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("other");
    expect(res.error).toContain("还没填仓库地址");
    expect(calls).toBe(0);
  });

  it("HF 空命名空间回 other 中文文案，fake runner 一次都没被调用", async () => {
    let calls = 0;
    const runner: GitRunner = {
      async run() {
        calls += 1;
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    const sync = makeSync(runner);
    db.prepare(
      `INSERT INTO sync_remotes
         (id, uid, name, url, branch, auth_user, token_sealed, token_last4, enabled, sort,
          last_ok, last_ts, last_error, created_ts, platform, repo_type)
       VALUES (?, ?, ?, ?, ?, '', NULL, '****', 1, 0, NULL, NULL, NULL, ?, 'huggingface', '')`,
    ).run("hf-empty", "u8", "hf", "https://huggingface.co/u/r", "main", now);
    const res = await sync.testRemote("u8", "hf-empty");
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("other");
    expect(res.error).toContain("用户名/命名空间");
    expect(calls).toBe(0);
  });
});
