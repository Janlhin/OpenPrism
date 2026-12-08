// Git 同步（2026-12-08）：把本机某用户的数据导出到独立 git 工作树，提交/推送/拉取/回灌。
// 执行层只用 execFile 的数组参数形式（绝不拼 shell 字符串）；凭据走 http.extraHeader，
// 不进 URL、不进日志；返回前端与落库的 stdout/stderr 先脱敏再截断。
// 测试注入 fake runner（零网络），真跑 git 的用例在系统 tmpdir 建临时仓库。

import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { open, seal } from "./secretbox";

// ── git 执行层 ──────────────────────────────────────────────

export interface GitRunnerResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitRunnerOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface GitRunner {
  run(args: string[], opts?: GitRunnerOptions): Promise<GitRunnerResult>;
}

/** 非 push 类命令的默认超时；push 走单独的 60s 上限 */
const DEFAULT_TIMEOUT_MS = 20_000;
const PUSH_TIMEOUT_MS = 60_000;
const RUNNER_CAPTURE_MAX = 8 * 1024 * 1024;
/** 提交时只收窄这些固定条目，即便误复用了别的仓库也不碰无关文件 */
const TRACKED_ENTRIES = ["openprism-sync.json", "conversations", "tasks", "memory", "settings"];

/** 三端固定平台；repo_type 仅 Hugging Face 用 */
const PLATFORMS = ["github", "gitlab", "huggingface"] as const;
type Platform = (typeof PLATFORMS)[number];
const HF_REPO_TYPES = ["model", "dataset", "space"];
const HF_HOST = "huggingface.co";

/** 首次为用户预置的三条占位远端（顺序即 sort 0/1/2）；已有同平台行不重复插 */
const SEED_REMOTES: { name: string; platform: Platform; sort: number }[] = [
  { name: "github", platform: "github", sort: 0 },
  { name: "gitlab", platform: "gitlab", sort: 1 },
  { name: "huggingface", platform: "huggingface", sort: 2 },
];

/** 固定环境：禁止交互式提示卡死进程；统一 LC_ALL 让输出可比对 */
function fixedEnv(extra?: Record<string, string>): Record<string, string> {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    LC_ALL: "C",
    ...(extra ?? {}),
  };
}

/** 真实现：execFile 数组参数，windowsHide 不弹黑窗；超时杀进程后拒绝 */
export const realGitRunner: GitRunner = {
  run(args, opts) {
    return new Promise<GitRunnerResult>((resolve, reject) => {
      const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const child = execFile("git", args, {
        cwd: opts?.cwd,
        env: fixedEnv(opts?.env),
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: RUNNER_CAPTURE_MAX,
        encoding: "utf8",
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk.length > RUNNER_CAPTURE_MAX ? chunk.slice(0, RUNNER_CAPTURE_MAX) : chunk;
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk.length > RUNNER_CAPTURE_MAX ? chunk.slice(0, RUNNER_CAPTURE_MAX) : chunk;
      });
      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (timedOut) {
          reject(new Error(`git ${args[0] ?? ""} 超时（${timeoutMs}ms）已终止`));
          return;
        }
        resolve({ code: code ?? -1, stdout, stderr });
      });
    });
  },
};

// ── 输入校验 ─────────────────────────────────────────────────

const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/;
const SLUG_RE = /^[A-Za-z0-9._-]+$/;

/** 从 URL 取出小写主机名（去掉端口/路径/查询） */
function urlHost(url: string): string {
  const rest = url.slice(url.indexOf("://") + 3);
  return rest.split(/[/:?#]/)[0]!.toLowerCase();
}

/** 远端 URL：必须 http(s)://，≤2048，无空白与控制字符，不以 - 开头；authority 段禁止内嵌 user:pass；HF 主机固定 */
export function validateRemoteUrl(url: string, platform?: string): void {
  if (url.length > 2048) throw new Error("远端 URL 过长（≤2048）");
  if (!/^https?:\/\//.test(url)) throw new Error("远端 URL 需以 http:// 或 https:// 开头");
  if (/\s/.test(url) || /[\x00-\x1f\x7f]/.test(url)) throw new Error("远端 URL 含空白或控制字符"); // eslint-disable-line no-control-regex
  const hostPart = url.slice(url.indexOf("://") + 3);
  // 凭据不进 URL：内嵌 user:pass@ 会明文落库并写进 .git/config，长期留在磁盘上
  if (hostPart.includes("@")) throw new Error("URL 不能内嵌用户名/密码；凭据请填 authUser / token 字段，不要写进 URL");
  if (hostPart.startsWith("-")) throw new Error("远端主机名不能以 - 开头");
  if (platform === "huggingface" && urlHost(url) !== HF_HOST) {
    throw new Error("Hugging Face 远端 URL 主机名必须是 huggingface.co");
  }
}

/** 平台枚举：只允许 github / gitlab / huggingface */
export function validatePlatform(platform: string): asserts platform is Platform {
  if (!(PLATFORMS as readonly string[]).includes(platform)) {
    throw new Error("平台只允许 github / gitlab / huggingface");
  }
}

/** repo_type：仅 HF 允许 model|dataset|space；其它平台必须留空 */
export function validateRepoType(platform: string, repoType: string): void {
  if (platform === "huggingface") {
    if (!HF_REPO_TYPES.includes(repoType)) throw new Error("Hugging Face 仓库类型只允许 model / dataset / space");
  } else if (repoType !== "") {
    throw new Error("仅 Hugging Face 需要填仓库类型，其它平台请留空");
  }
}

/** 分支名：字符集 + 不以 - 开头 + 不以 / 结尾 + 不含 .. 与 // */
export function validateBranch(branch: string): void {
  if (!BRANCH_RE.test(branch)) throw new Error("分支名只允许字母数字与 . _ / -，长度 1-100");
  if (branch.startsWith("-")) throw new Error("分支名不能以 - 开头");
  if (branch.endsWith("/")) throw new Error("分支名不能以 / 结尾");
  if (branch.includes("..")) throw new Error("分支名不能包含 ..");
  if (branch.includes("//")) throw new Error("分支名不能包含 //");
}

/** id / 远端名：只允许字母数字与 . _ - */
export function validateSlug(value: string, label: string): void {
  if (!SLUG_RE.test(value)) throw new Error(`${label} 只允许字母数字与 . _ -`);
}

/** 仓库目录：绝对路径、不是盘符根、不与数据根（仓库自身目录）重合 */
export function validateRepoDir(dir: string, dataRoot: string): void {
  if (!isAbsolute(dir)) throw new Error("仓库目录需为绝对路径");
  const normalized = resolve(dir);
  const root = normalized.endsWith(sep) ? normalized : normalized + sep;
  if (root === sep || /^[A-Za-z]:[\\/]$/.test(normalized)) throw new Error("仓库目录不能是盘符根");
  if (resolve(normalized) === resolve(dataRoot)) throw new Error("仓库目录不能与数据根目录重合");
}

/** null 与 undefined 都视为「未提供」；避免对 null 调 .trim */
function provided<T>(value: T | null | undefined): T | undefined {
  return value === null || value === undefined ? undefined : value;
}

/** 字符串归一：非字符串（含 null）一律当空串 */
function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 可预期的输入校验错误：路由层可安全把文案回给前端；其余意外异常走中文兜底 */
export class SyncValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncValidationError";
  }
}

// ── 脱敏与截断 ───────────────────────────────────────────────

const ERROR_MAX = 300;

/**
 * 把可能外泄的凭据片段替换成 ***：明文 token、Basic 头里的 base64、URL 内嵌 user:pass。
 * 返回值再截断到 300 字符，任何回前端/落库的错误文本都走这里。
 */
export function redactSecrets(text: string, secrets: string[], max = ERROR_MAX): string {
  let out = text;
  for (const secret of secrets) {
    if (secret !== "") out = out.split(secret).join("***");
  }
  out = out.replace(/Basic\s+[A-Za-z0-9+/=]{8,}/g, "Basic ***");
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1***@");
  return out.length > max ? out.slice(0, max) : out;
}

// ── 错误归类 ─────────────────────────────────────────────────

export type GitErrorKind = "auth" | "notfound" | "write" | "rejected" | "network" | "other";
export type GitErrorPhase = "test" | "push" | "pull" | "commit";

export interface ClassifiedError {
  kind: GitErrorKind;
  message: string;
}

/** 提交结果三态：无改动 / 提交成功 / 提交真失败（git-missing 或 commit-failed） */
export type CommitResult =
  | { ok: true; noChanges: true }
  | { ok: true; noChanges: false; sha: string; files: string[] }
  | { ok: false; reason: "commit-failed" | "git-missing"; error: string };

/**
 * 把 git 原版英文报错归成前端可读的中文类别（顺序敏感，先匹配具体的）。
 * 只有 other 分支才把原始串脱敏截断后带出去；其余分支给固定中文文案。
 */
export function classifyGitError(raw: string, phase: GitErrorPhase): ClassifiedError {
  const text = raw;
  // 1. 非快进被拒（最具体，优先于写权限/认证等其它匹配）
  if (/!\s*\[rejected\]|non-fast-forward|fetch first|Updates were rejected/i.test(text)) {
    return { kind: "rejected", message: "远端有本机没有的提交（非快进），需要先拉取，或确认后强制推送" };
  }
  const is403 = /\b403\b/.test(text);
  const mentionsHf = /huggingface|hf\.co/i.test(text);
  // 2. 写权限：push 阶段 403、HF 403、或 Permission denied 伴随 write/push/deploy 字样
  if (
    (is403 && phase === "push") ||
    (is403 && mentionsHf) ||
    (/permission denied/i.test(text) && /write|push|deploy/i.test(text))
  ) {
    return { kind: "write", message: "无写权限：token 缺少写权限（HF 需要 write token）" };
  }
  // 3. 认证失败
  if (
    /authentication failed|could not read username|HTTP 401|invalid username or password|Permission denied \(publickey\)/i.test(
      text,
    )
  ) {
    return { kind: "auth", message: "认证失败：用户名或 token 无效或已过期" };
  }
  // 4. 仓库不存在
  if (/repository not found|project not found|HTTP 404|does not exist|not found/i.test(text)) {
    return { kind: "notfound", message: "仓库不存在：核对 URL 与命名空间" };
  }
  // 5. 网络连不上
  if (/could not resolve host|connection refused|timed out|failed to connect|unable to access/i.test(text)) {
    return { kind: "network", message: "连不上远端：检查网络或代理" };
  }
  return { kind: "other", message: redactSecrets(text, []) };
}

// ── 表行与视图 ───────────────────────────────────────────────

interface ConfigRow {
  uid: string;
  repo_dir: string;
  branch: string;
  author_name: string;
  author_email: string;
  enabled: number;
  updated_ts: number;
}

export interface SyncConfig {
  repoDir: string;
  branch: string;
  authorName: string;
  authorEmail: string;
  enabled: boolean;
  updatedTs: number;
}

interface RemoteRow {
  id: string;
  uid: string;
  name: string;
  url: string;
  branch: string | null;
  auth_user: string;
  token_sealed: string | null;
  token_last4: string;
  enabled: number;
  sort: number;
  last_ok: number | null;
  last_ts: number | null;
  last_error: string | null;
  created_ts: number;
  platform: string;
  repo_type: string;
}

export interface RemoteView {
  id: string;
  name: string;
  url: string;
  branch: string | null;
  authUser: string;
  tokenLast4: string;
  enabled: boolean;
  lastOk: boolean | null;
  lastTs: number | null;
  lastError: string | null;
  ahead: number | null;
  behind: number | null;
  hasUnpushed: boolean;
  platform: string;
  repoType: string;
}

interface RemoteInput {
  id?: string;
  name?: string | null;
  url?: string | null;
  branch?: string | null;
  authUser?: string | null;
  token?: string | null;
  enabled?: boolean;
  platform?: string | null;
  repoType?: string | null;
}

function configFromRow(row: ConfigRow | undefined, dataRoot: string): SyncConfig {
  return {
    repoDir: row?.repo_dir !== "" && row?.repo_dir !== undefined ? row.repo_dir : join(dataRoot, "sync"),
    branch: row?.branch ?? "main",
    authorName: row?.author_name ?? "",
    authorEmail: row?.author_email ?? "",
    enabled: row?.enabled === 1,
    updatedTs: row?.updated_ts ?? 0,
  };
}

function remoteView(row: RemoteRow, ahead: number | null, behind: number | null): RemoteView {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    branch: row.branch,
    authUser: row.auth_user,
    tokenLast4: row.token_last4,
    enabled: row.enabled === 1,
    lastOk: row.last_ok === null ? null : row.last_ok === 1,
    lastTs: row.last_ts,
    lastError: row.last_error,
    ahead,
    behind,
    hasUnpushed: ahead !== null && ahead > 0,
    platform: row.platform,
    repoType: row.repo_type,
  };
}

// ── 服务主体 ─────────────────────────────────────────────────

export interface GitSyncDeps {
  db: DatabaseSync;
  masterKey: Buffer;
  now(): number;
  randomUUID(): string;
  /** 数据根目录（OP_DATA）；缺省仓库 = <dataRoot>/sync */
  dataRoot: string;
  runner?: GitRunner;
}

export class GitSync {
  private runner: GitRunner;
  /** 本实例会话内刚 `git init` 出来的目录；豁免外来仓库护栏，避免误伤首启 */
  private initializedDirs = new Set<string>();

  constructor(private deps: GitSyncDeps) {
    this.runner = deps.runner ?? realGitRunner;
  }

  private get db(): DatabaseSync {
    return this.deps.db;
  }

  // ── 配置读写 ──

  getConfig(uid: string): SyncConfig {
    const row = this.db.prepare("SELECT * FROM sync_configs WHERE uid = ?").get(uid) as ConfigRow | undefined;
    return configFromRow(row, this.deps.dataRoot);
  }

  /** 保存设置；启用时确保仓库就绪（init 或复用）。入参校验在路由层已做，这里只兜底分支名 */
  async saveSettings(
    uid: string,
    patch: { repoDir?: string; branch?: string; authorName?: string; authorEmail?: string; enabled?: boolean },
  ): Promise<SyncConfig> {
    const current = this.getConfig(uid);
    const next: SyncConfig = {
      repoDir: patch.repoDir !== undefined && patch.repoDir !== "" ? patch.repoDir : current.repoDir,
      branch: patch.branch !== undefined && patch.branch !== "" ? patch.branch : current.branch,
      authorName: patch.authorName ?? current.authorName,
      authorEmail: patch.authorEmail ?? current.authorEmail,
      enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
      updatedTs: this.deps.now(),
    };
    validateBranch(next.branch);
    if (patch.repoDir !== undefined && patch.repoDir !== "") validateRepoDir(next.repoDir, this.deps.dataRoot);
    this.db
      .prepare(
        `INSERT INTO sync_configs (uid, repo_dir, branch, author_name, author_email, enabled, updated_ts)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET repo_dir=excluded.repo_dir, branch=excluded.branch,
           author_name=excluded.author_name, author_email=excluded.author_email,
           enabled=excluded.enabled, updated_ts=excluded.updated_ts`,
      )
      .run(uid, next.repoDir, next.branch, next.authorName, next.authorEmail, next.enabled ? 1 : 0, next.updatedTs);
    this.seedRemotes(uid);
    if (next.enabled) await this.ensureRepo(uid, next.repoDir, next.branch);
    return next;
  }

  // ── 远端 CRUD ──

  /** 预置三端占位远端（幂等）：已有同平台行不重复插；用户改名后再进不复活旧名 */
  private seedRemotes(uid: string): void {
    const existing = this.db.prepare("SELECT platform FROM sync_remotes WHERE uid = ?").all(uid) as {
      platform: string;
    }[];
    const have = new Set(existing.map((r) => r.platform));
    const now = this.deps.now();
    for (const seed of SEED_REMOTES) {
      if (have.has(seed.platform)) continue;
      const safeUid = uid.replace(/[^A-Za-z0-9]/g, "-");
      const id = `seed-${seed.platform}-${safeUid}`;
      this.db
        .prepare(
          `INSERT INTO sync_remotes
             (id, uid, name, url, branch, auth_user, token_sealed, token_last4, enabled, sort, last_ok, last_ts, last_error, created_ts, platform, repo_type)
           VALUES (?, ?, ?, '', NULL, '', NULL, '****', 0, ?, NULL, NULL, NULL, ?, ?, '')`,
        )
        .run(id, uid, seed.name, seed.sort, now, seed.platform);
    }
  }

  listRemoteRows(uid: string): RemoteRow[] {
    return this.db
      .prepare("SELECT * FROM sync_remotes WHERE uid = ? ORDER BY sort, created_ts, id")
      .all(uid) as unknown as RemoteRow[];
  }

  /** 远端列表视图（ahead/behind 由 overview 结合本地跟踪引用补充，列表这里给 null） */
  listRemotes(uid: string): RemoteView[] {
    this.seedRemotes(uid);
    return this.listRemoteRows(uid).map((row) => remoteView(row, null, null));
  }

  private findRemote(uid: string, id: string): RemoteRow | undefined {
    return this.db.prepare("SELECT * FROM sync_remotes WHERE id = ? AND uid = ?").get(id, uid) as RemoteRow | undefined;
  }

  /** 有 id 即更新（token 留空 = 不修改），无 id 即新建 */
  upsertRemote(uid: string, input: RemoteInput): RemoteView {
    const existing = input.id !== undefined ? this.findRemote(uid, input.id) : undefined;
    if (input.id !== undefined && !existing) throw new Error("远端不存在");

    const platform = provided(input.platform) ?? existing?.platform ?? "github";
    const repoType = provided(input.repoType) ?? existing?.repo_type ?? "";
    const name = asTrimmedString(input.name);
    const url = asTrimmedString(input.url);
    const rawBranch = provided(input.branch);
    const authUser = asTrimmedString(provided(input.authUser) ?? existing?.auth_user ?? "");

    try {
      validatePlatform(platform);
      validateRepoType(platform, repoType);
      validateRemoteUrl(url, platform);
      validateSlug(name, "远端名");
      if (rawBranch !== undefined && rawBranch !== "") validateBranch(rawBranch);
      // HF 的 authUser 就是命名空间，必填；GitHub/GitLab 可空（认证时回退 x-access-token）
      if (platform === "huggingface" && authUser === "") {
        throw new SyncValidationError("Hugging Face 需要填 Hugging Face 用户名/命名空间");
      }
    } catch (error) {
      throw error instanceof SyncValidationError ? error : new SyncValidationError((error as Error).message);
    }

    const plainToken = asTrimmedString(input.token);
    const sealed = existing?.token_sealed ?? null;
    const last4 = existing?.token_last4 ?? "";

    let nextSealed = sealed;
    let nextLast4 = last4;
    if (plainToken !== "") {
      nextSealed = seal(this.deps.masterKey, plainToken);
      nextLast4 = plainToken.length >= 4 ? `****${plainToken.slice(-4)}` : "****";
    }

    const now = this.deps.now();
    const id = existing?.id ?? input.id ?? this.deps.randomUUID();
    if (!existing) validateSlug(id, "远端 id");
    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing?.enabled ?? 1);
    const branch = rawBranch !== undefined ? (rawBranch ?? null) : (existing?.branch ?? null);

    this.db
      .prepare(
        `INSERT INTO sync_remotes
           (id, uid, name, url, branch, auth_user, token_sealed, token_last4, enabled, sort, last_ok, last_ts, last_error, created_ts, platform, repo_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, url=excluded.url, branch=excluded.branch,
           auth_user=excluded.auth_user, token_sealed=excluded.token_sealed, token_last4=excluded.token_last4,
           enabled=excluded.enabled, platform=excluded.platform, repo_type=excluded.repo_type`,
      )
      .run(
        id,
        uid,
        name,
        url,
        branch,
        authUser,
        nextSealed,
        nextLast4,
        enabled,
        existing?.sort ?? 0,
        now,
        platform,
        repoType,
      );

    const row = this.findRemote(uid, id)!;
    return remoteView(row, null, null);
  }

  removeRemote(uid: string, id: string): void {
    const result = this.db.prepare("DELETE FROM sync_remotes WHERE id = ? AND uid = ?").run(id, uid);
    if (result.changes === 0) throw new Error("远端不存在");
  }

  private plainToken(row: RemoteRow): string {
    if (!row.token_sealed) return "";
    return open(this.deps.masterKey, row.token_sealed);
  }

  /** Basic 用户名：HF 必填命名空间；GitHub/GitLab 留空时按惯用写法用 x-access-token */
  private basicUser(row: RemoteRow): string {
    if (row.auth_user !== "") return row.auth_user;
    return row.platform === "huggingface" ? "" : "x-access-token";
  }

  /** 构造带认证的 git 参数前缀（HTTPS 用 extraHeader；凭据不进 URL） */
  private authArgs(row: RemoteRow): string[] {
    const token = this.plainToken(row);
    if (token === "") return [];
    const basic = Buffer.from(`${this.basicUser(row)}:${token}`, "utf8").toString("base64");
    return ["-c", `http.extraHeader=Authorization: Basic ${basic}`];
  }

  private secretsFor(row: RemoteRow): string[] {
    const token = this.plainToken(row);
    return [token, Buffer.from(`${this.basicUser(row)}:${token}`, "utf8").toString("base64")].filter((s) => s !== "");
  }

  // ── 仓库就绪与远端跟踪配置 ──

  /** 写一份最小清单，让目录从出生就带身份；首次提交时 exportSnapshot 再用真实数据覆盖 */
  private async writeMinimalManifest(dir: string, uid: string): Promise<void> {
    await this.writeJson(join(dir, "openprism-sync.json"), {
      schema: 1,
      uid,
      userName: "",
      exportedAt: 0,
      counts: { conversations: 0, tasks: 0, taskRuns: 0, memoryItems: 0, topics: 0 },
    });
  }

  private async ensureRepo(uid: string, dir: string, branch: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    const resolved = resolve(dir);
    const manifest = join(dir, "openprism-sync.json");
    const hasGit = existsSync(join(dir, ".git"));
    if (hasGit) {
      if (existsSync(manifest)) return;
      // 无清单：先看 HEAD 是否未出生。空仓库（还没有任何 commit）没东西可丢，直接接管；
      // 只有「已有提交 + 没清单」才判为外来仓库拒绝，避免误杀首启后被重启卡住的自家空仓。
      const head = await this.runner.run(["rev-parse", "HEAD"], { cwd: dir });
      const headOutput = `${head.stderr} ${head.stdout}`;
      const unborn = head.code !== 0 || /unborn|ambiguous|does not exist|no commits|unknown revision/i.test(headOutput);
      if (!unborn) {
        throw new Error("该目录已是一个其他用途的 git 仓库，请换一个空目录或专用目录");
      }
      this.initializedDirs.add(resolved);
      await this.writeMinimalManifest(dir, uid);
      return;
    }
    const result = await this.runner.run(["init", "-b", branch], { cwd: dir });
    if (result.code !== 0) throw new Error(redactSecrets(result.stderr || result.stdout, []));
    this.initializedDirs.add(resolved);
    await this.writeMinimalManifest(dir, uid);
  }

  /** 把库里的远端落到本地 git remote（仅写配置，不发起网络请求） */
  private async syncGitRemotes(dir: string, rows: RemoteRow[]): Promise<void> {
    for (const row of rows) {
      const existing = await this.runner.run(["remote"], { cwd: dir });
      const names = existing.stdout.split(/\r?\n/).filter((n) => n !== "");
      if (names.includes(row.id)) {
        await this.runner.run(["remote", "set-url", row.id, row.url], { cwd: dir });
      } else {
        await this.runner.run(["remote", "add", row.id, row.url], { cwd: dir });
      }
    }
  }

  private async aheadBehind(
    dir: string,
    branch: string,
    row: RemoteRow,
  ): Promise<{ ahead: number | null; behind: number | null }> {
    if (!row.branch) return { ahead: null, behind: null };
    const ref = `${row.id}/${row.branch}`;
    const hasRef = await this.runner.run(["rev-parse", "--verify", ref], { cwd: dir });
    if (hasRef.code !== 0) return { ahead: null, behind: null };
    const count = await this.runner.run(["rev-list", "--left-right", "--count", `${branch}...${ref}`], { cwd: dir });
    if (count.code !== 0) return { ahead: null, behind: null };
    const [left, right] = count.stdout
      .trim()
      .split(/\s+/)
      .map((n) => Number(n));
    return { ahead: left ?? null, behind: right ?? null };
  }

  // ── 导出到工作树 ──

  private async writeJson(file: string, value: unknown): Promise<void> {
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, JSON.stringify(value, null, 2) + "\n", "utf8");
  }

  private async writeJsonl(file: string, rows: unknown[]): Promise<void> {
    await mkdir(join(file, ".."), { recursive: true });
    const body = rows.map((r) => JSON.stringify(r)).join("\n");
    await writeFile(file, body === "" ? "" : body + "\n", "utf8");
  }

  /** 读取本机库并按稳定布局写到工作树；两次导出同一份数据内容一致（无时间戳噪音） */
  async exportSnapshot(uid: string, dir: string): Promise<{ counts: Record<string, number> }> {
    await mkdir(dir, { recursive: true });
    // 清掉上一轮导出产物，被删条目不在工作树残留（否则反复提交出现幽灵 diff）
    for (const sub of ["conversations", "tasks", "memory", "settings"]) {
      await rm(join(dir, sub), { recursive: true, force: true });
      await mkdir(join(dir, sub), { recursive: true });
    }
    await rm(join(dir, "openprism-sync.json"), { force: true });

    const user = this.db
      .prepare("SELECT username, avatar, emoji, color, tz_offset_minutes, builtins_seeded FROM users WHERE uid = ?")
      .get(uid) as
      | {
          username: string;
          avatar: string | null;
          emoji: string;
          color: string;
          tz_offset_minutes: number | null;
          builtins_seeded: number;
        }
      | undefined;

    const convRows = this.db
      .prepare("SELECT cid, title, scene, created_ts FROM conversations WHERE uid = ? ORDER BY cid")
      .all(uid) as unknown as { cid: string; title: string; scene: string | null; created_ts: number }[];

    const tasks = this.db
      .prepare(
        "SELECT id, agent_id, title, instruction, trigger_json, enabled, notify_channel, builtin, customized, tz_offset_minutes, created_ts, last_run_ts FROM tasks WHERE uid = ? ORDER BY id",
      )
      .all(uid) as unknown as {
      id: string;
      agent_id: string | null;
      title: string;
      instruction: string;
      trigger_json: string;
      enabled: number;
      notify_channel: string | null;
      builtin: string | null;
      customized: number;
      tz_offset_minutes: number;
      created_ts: number;
      last_run_ts: number | null;
    }[];

    const runs = this.db
      .prepare("SELECT id, task_id, ts, status, detail FROM task_runs WHERE uid = ? ORDER BY ts, id")
      .all(uid) as unknown as { id: number; task_id: string; ts: number; status: string; detail: string | null }[];
    const taskRuns = runs.length;

    const memoryItems = this.db
      .prepare(
        "SELECT id, kind, status, origin, topic, norm_key, content, importance, source_ref, valid_from, invalid_at, superseded_by, expires_at, last_used_ts, use_count FROM memory_items WHERE uid = ? ORDER BY valid_from, id",
      )
      .all(uid) as unknown as {
      id: string;
      kind: string;
      status: string;
      origin: string;
      topic: string;
      norm_key: string;
      content: string;
      importance: number;
      source_ref: string | null;
      valid_from: number;
      invalid_at: number | null;
      superseded_by: string | null;
      expires_at: number | null;
      last_used_ts: number | null;
      use_count: number;
    }[];

    const topics = this.db
      .prepare(
        "SELECT normalized_key, topic, aliases_json, hits, last_seen_ts, promoted_ts, forgotten_ts FROM memory_topic_stats WHERE uid = ? ORDER BY normalized_key",
      )
      .all(uid) as unknown as {
      normalized_key: string;
      topic: string;
      aliases_json: string;
      hits: number;
      last_seen_ts: number;
      promoted_ts: number | null;
      forgotten_ts: number | null;
    }[];

    // 逐会话写事件（事件原文已在 event_json；拆出 seq/type/ts，其余进 payload）
    for (const conv of convRows) {
      const events = this.db
        .prepare("SELECT seq, type, ts, event_json FROM conversation_events WHERE cid = ? ORDER BY seq")
        .all(conv.cid) as unknown as { seq: number; type: string; ts: number; event_json: string }[];
      const payloadEvents = events.map((e) => {
        const parsed = JSON.parse(e.event_json) as Record<string, unknown>;
        const { seq: _seq, ts: _ts, type: _type, ...payload } = parsed;
        return { seq: e.seq, type: e.type, ts: e.ts, payload };
      });
      const updatedTs = events.length > 0 ? events[events.length - 1]!.ts : conv.created_ts;
      // cid 里 feed: 前缀含冒号（Windows 文件名非法）：文件名按安全字符编码，真实 cid 仍存在文件内
      const fileSafe = conv.cid.replace(/[^A-Za-z0-9._-]/g, "_");
      await this.writeJson(join(dir, "conversations", `${fileSafe}.json`), {
        cid: conv.cid,
        title: conv.title,
        scene: conv.scene,
        createdTs: conv.created_ts,
        updatedTs,
        events: payloadEvents,
      });
    }

    await this.writeJson(
      join(dir, "tasks", "tasks.json"),
      tasks.map((t) => ({
        id: t.id,
        ...(t.agent_id !== null ? { agentId: t.agent_id } : {}),
        title: t.title,
        instruction: t.instruction,
        trigger: JSON.parse(t.trigger_json) as unknown,
        enabled: t.enabled === 1,
        ...(t.notify_channel !== null ? { notifyChannel: t.notify_channel } : {}),
        ...(t.builtin !== null ? { builtin: t.builtin } : {}),
        ...(t.customized === 1 ? { customized: true } : {}),
        tzOffsetMinutes: t.tz_offset_minutes,
        createdTs: t.created_ts,
        ...(t.last_run_ts !== null ? { lastRunTs: t.last_run_ts } : {}),
      })),
    );

    await this.writeJsonl(
      join(dir, "tasks", "runs.jsonl"),
      runs.map((r) => ({
        id: r.id,
        taskId: r.task_id,
        ts: r.ts,
        status: r.status,
        ...(r.detail !== null ? { detail: r.detail } : {}),
      })),
    );

    await this.writeJsonl(
      join(dir, "memory", "items.jsonl"),
      memoryItems.map((m) => ({
        id: m.id,
        kind: m.kind,
        status: m.status,
        origin: m.origin,
        topic: m.topic,
        normKey: m.norm_key,
        content: m.content,
        importance: m.importance,
        ...(m.source_ref !== null ? { sourceRef: m.source_ref } : {}),
        validFrom: m.valid_from,
        ...(m.invalid_at !== null ? { invalidAt: m.invalid_at } : {}),
        ...(m.superseded_by !== null ? { supersededBy: m.superseded_by } : {}),
        ...(m.expires_at !== null ? { expiresAt: m.expires_at } : {}),
        ...(m.last_used_ts !== null ? { lastUsedTs: m.last_used_ts } : {}),
        useCount: m.use_count,
      })),
    );

    await this.writeJson(
      join(dir, "memory", "topics.json"),
      topics.map((t) => ({
        normalKey: t.normalized_key,
        topic: t.topic,
        aliases: JSON.parse(t.aliases_json) as string[],
        hits: t.hits,
        lastSeenTs: t.last_seen_ts,
        ...(t.promoted_ts !== null ? { promotedTs: t.promoted_ts } : {}),
        ...(t.forgotten_ts !== null ? { forgottenTs: t.forgotten_ts } : {}),
      })),
    );

    // 设置只放非敏感项：时区/形象/内置种子标记；凭据类通道配置一律不写
    await this.writeJson(join(dir, "settings", "settings.json"), {
      ...(user?.tz_offset_minutes !== null && user?.tz_offset_minutes !== undefined
        ? { tzOffsetMinutes: user.tz_offset_minutes }
        : {}),
      ...(user?.avatar ? { avatar: user.avatar } : {}),
      ...(user?.emoji ? { emoji: user.emoji } : {}),
      ...(user?.color ? { color: user.color } : {}),
      builtinsSeeded: user?.builtins_seeded === 1,
    });

    const counts = {
      conversations: convRows.length,
      tasks: tasks.length,
      taskRuns,
      memoryItems: memoryItems.length,
      topics: topics.length,
    };
    // 导出时刻只出现在这份清单里，其他文件不带时间噪音
    await this.writeJson(join(dir, "openprism-sync.json"), {
      schema: 1,
      uid,
      userName: user?.username ?? "",
      exportedAt: this.deps.now(),
      counts,
    });
    return { counts };
  }

  // ── 提交 / 状态 ──

  private async isDirty(dir: string): Promise<boolean> {
    const status = await this.runner.run(["status", "--porcelain"], { cwd: dir });
    return status.code === 0 && status.stdout.trim() !== "";
  }

  /** 提交结果三态：无改动 / 提交成功 / 提交真失败（git-missing 或 commit-failed） */
  private commitFailure(raw: GitRunnerResult): { ok: false; reason: "commit-failed"; error: string } {
    const classified = classifyGitError(raw.stderr || raw.stdout, "commit");
    return { ok: false, reason: "commit-failed", error: classified.message };
  }

  private gitMissingResult(): { ok: false; reason: "git-missing"; error: string } {
    return { ok: false, reason: "git-missing", error: "未检测到 git 命令，请先安装 git 后重试" };
  }

  /** 导出当前数据 → add 固定条目 → commit；无改动回 noChanges；失败回业务结果而不是抛错 */
  async commit(uid: string): Promise<CommitResult> {
    const config = this.getConfig(uid);
    if (!config.enabled) throw new Error("Git 同步未启用");
    await this.ensureRepo(uid, config.repoDir, config.branch);
    await this.exportSnapshot(uid, config.repoDir);

    let add: GitRunnerResult;
    try {
      add = await this.runner.run(["add", "-A", "--", ...TRACKED_ENTRIES], { cwd: config.repoDir });
    } catch {
      return this.gitMissingResult();
    }
    if (add.code !== 0) return this.commitFailure(add);

    let cached: GitRunnerResult;
    try {
      cached = await this.runner.run(["diff", "--cached", "--name-only"], { cwd: config.repoDir });
    } catch {
      return this.gitMissingResult();
    }
    const files = cached.stdout.split(/\r?\n/).filter((f) => f !== "");
    if (files.length === 0) return { ok: true, noChanges: true };

    const authorArgs: string[] = [];
    if (config.authorName !== "") authorArgs.push("-c", `user.name=${config.authorName}`);
    if (config.authorEmail !== "") authorArgs.push("-c", `user.email=${config.authorEmail}`);
    let commit: GitRunnerResult;
    try {
      commit = await this.runner.run([...authorArgs, "commit", "-m", "openprism: sync data snapshot"], {
        cwd: config.repoDir,
      });
    } catch {
      return this.gitMissingResult();
    }
    if (commit.code !== 0) return this.commitFailure(commit);

    let sha: GitRunnerResult;
    try {
      sha = await this.runner.run(["rev-parse", "HEAD"], { cwd: config.repoDir });
    } catch {
      return this.gitMissingResult();
    }
    return { ok: true, noChanges: false, sha: sha.stdout.trim(), files };
  }

  // ── overview（不发起任何网络请求） ──

  async overview(uid: string): Promise<{
    enabled: boolean;
    repoDir: string;
    branch: string;
    authorName: string;
    authorEmail: string;
    dirty: boolean;
    lastSyncTs: number | null;
    remotes: RemoteView[];
  }> {
    const config = this.getConfig(uid);
    this.seedRemotes(uid);
    const rows = this.listRemoteRows(uid);
    let dirty = false;
    if (config.enabled && existsSync(join(config.repoDir, ".git"))) {
      dirty = await this.isDirty(config.repoDir);
      await this.syncGitRemotes(config.repoDir, rows);
    }
    const remotes: RemoteView[] = [];
    for (const row of rows) {
      let ahead: number | null = null;
      let behind: number | null = null;
      if (config.enabled && existsSync(join(config.repoDir, ".git"))) {
        const ab = await this.aheadBehind(config.repoDir, config.branch, row);
        ahead = ab.ahead;
        behind = ab.behind;
      }
      remotes.push(remoteView(row, ahead, behind));
    }
    // 上次同步时间 = 最近一次成功推送/测试的远端时间；一个成功的都没有就回 null，不回 0
    const lastRow = this.db
      .prepare("SELECT MAX(last_ts) AS ts FROM sync_remotes WHERE uid = ? AND last_ok = 1")
      .get(uid) as { ts: number | null | undefined };
    return {
      enabled: config.enabled,
      repoDir: config.repoDir,
      branch: config.branch,
      authorName: config.authorName,
      authorEmail: config.authorEmail,
      dirty,
      lastSyncTs: lastRow?.ts ?? null,
      remotes,
    };
  }

  // ── 远端动作：测试 / 推送 / 拉取 ──

  private markRemoteResult(uid: string, row: RemoteRow, ok: boolean, error: string | null): void {
    this.db
      .prepare("UPDATE sync_remotes SET last_ok = ?, last_ts = ?, last_error = ? WHERE id = ? AND uid = ?")
      .run(ok ? 1 : 0, this.deps.now(), error, row.id, uid);
  }

  /** git ls-remote 连通性测试；失败回归类后的中文文案与 reason */
  async testRemote(uid: string, id: string): Promise<{ ok: boolean; reason?: GitErrorKind; error?: string }> {
    const row = this.findRemote(uid, id);
    if (!row) throw new Error("远端不存在");
    // 完整性校验先于仓库与网络：缺 URL / HF 缺命名空间直接回业务结果，不碰目录、不发请求
    if (row.url.trim() === "") {
      return { ok: false, reason: "other", error: "还没填仓库地址：先在远端里填 URL 再测" };
    }
    if (row.platform === "huggingface" && row.auth_user.trim() === "") {
      return { ok: false, reason: "other", error: "Hugging Face 需要先填用户名/命名空间" };
    }
    const config = this.getConfig(uid);
    await this.ensureRepo(uid, config.repoDir, config.branch);
    const result = await this.runner.run([...this.authArgs(row), "ls-remote", row.url, "HEAD"], {
      cwd: config.repoDir,
      timeoutMs: 20_000,
    });
    if (result.code === 0) {
      this.markRemoteResult(uid, row, true, null);
      return { ok: true };
    }
    const classified = classifyGitError(redactSecrets(result.stderr || result.stdout, this.secretsFor(row)), "test");
    this.markRemoteResult(uid, row, false, classified.message);
    return { ok: false, reason: classified.kind, error: classified.message };
  }

  /** 推单个远端；force 必须带 confirm:true，否则 400（路由层把关） */
  async pushRemote(
    uid: string,
    id: string,
    opts: { force: boolean; confirm: boolean },
  ): Promise<{ ok: boolean; reason?: GitErrorKind; error?: string }> {
    const row = this.findRemote(uid, id);
    if (!row) throw new Error("远端不存在");
    if (opts.force && !opts.confirm) throw new Error("强制推送必须带 confirm:true");
    const config = this.getConfig(uid);
    await this.ensureRepo(uid, config.repoDir, config.branch);
    await this.syncGitRemotes(config.repoDir, [row]);
    const refspec = row.branch ? `refs/heads/${config.branch}:refs/heads/${row.branch}` : `refs/heads/${config.branch}`;
    const args = [...this.authArgs(row), "push", ...(opts.force ? ["--force"] : []), row.id, refspec];
    const result = await this.runner.run(args, { cwd: config.repoDir, timeoutMs: PUSH_TIMEOUT_MS });
    if (result.code === 0) {
      this.markRemoteResult(uid, row, true, null);
      return { ok: true };
    }
    const classified = classifyGitError(redactSecrets(result.stderr || result.stdout, this.secretsFor(row)), "push");
    this.markRemoteResult(uid, row, false, classified.message);
    return { ok: false, reason: classified.kind, error: classified.message };
  }

  /** fetch + pull --ff-only；非快进给可读错误，不悄悄 force */
  async pull(
    uid: string,
    opts: { remoteId?: string; confirm?: boolean },
  ): Promise<{
    ok: boolean;
    reason?: GitErrorKind;
    error?: string;
  }> {
    const config = this.getConfig(uid);
    if (!config.enabled) throw new Error("Git 同步未启用");
    await this.ensureRepo(uid, config.repoDir, config.branch);
    let row: RemoteRow | undefined;
    if (opts.remoteId !== undefined) {
      row = this.findRemote(uid, opts.remoteId);
      if (!row) throw new Error("远端不存在");
    } else {
      const rows = this.listRemoteRows(uid);
      row = rows.find((r) => r.enabled === 1) ?? rows[0];
    }
    if (!row) throw new Error("没有可拉取的远端");
    await this.syncGitRemotes(config.repoDir, [row]);
    const branch = row.branch ?? config.branch;

    const fetch = await this.runner.run([...this.authArgs(row), "fetch", row.id, branch], {
      cwd: config.repoDir,
      timeoutMs: PUSH_TIMEOUT_MS,
    });
    if (fetch.code !== 0) {
      const classified = classifyGitError(redactSecrets(fetch.stderr || fetch.stdout, this.secretsFor(row)), "pull");
      return { ok: false, reason: classified.kind, error: classified.message };
    }
    const pull = await this.runner.run(["pull", "--ff-only", row.id, branch], {
      cwd: config.repoDir,
      timeoutMs: PUSH_TIMEOUT_MS,
    });
    if (pull.code === 0) return { ok: true };
    const classified = classifyGitError(redactSecrets(pull.stderr || pull.stdout, this.secretsFor(row)), "pull");
    return { ok: false, reason: classified.kind, error: classified.message };
  }

  // ── 回灌工作树到本机库 ──

  /** 导入前先把本机现状落成一次本地 commit（失败可回退）；按稳定 id upsert */
  async apply(uid: string, confirm: boolean): Promise<{ ok: boolean; imported: Record<string, number> }> {
    if (!confirm) throw new Error("回灌必须带 confirm:true");
    const config = this.getConfig(uid);
    if (!config.enabled) throw new Error("Git 同步未启用");
    await this.ensureRepo(uid, config.repoDir, config.branch);
    // 先落一次本地快照，回灌出错可回到这个提交
    await this.commit(uid);

    const dir = config.repoDir;
    const counts = { conversations: 0, tasks: 0, taskRuns: 0, memoryItems: 0, topics: 0 };

    // 会话 + 事件
    const convDir = join(dir, "conversations");
    if (existsSync(convDir)) {
      for (const file of listDirFiles(convDir)) {
        if (!file.endsWith(".json")) continue;
        const parsed = JSON.parse(await readFile(join(convDir, file), "utf8")) as {
          cid: string;
          title: string;
          scene: string | null;
          createdTs: number;
          updatedTs: number;
          events: { seq: number; type: string; ts: number; payload: Record<string, unknown> }[];
        };
        this.db
          .prepare(
            `INSERT INTO conversations (cid, uid, title, scene, created_ts) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(cid) DO UPDATE SET title=excluded.title, scene=excluded.scene`,
          )
          .run(parsed.cid, uid, parsed.title, parsed.scene, parsed.createdTs);
        this.db.prepare("DELETE FROM conversation_events WHERE cid = ?").run(parsed.cid);
        for (const ev of parsed.events) {
          const eventJson = JSON.stringify({ ...ev.payload, seq: ev.seq, type: ev.type, ts: ev.ts });
          const role = ev.type === "user/message" ? "user" : ev.type === "assistant/message" ? "assistant" : null;
          this.db
            .prepare("INSERT INTO conversation_events (cid, seq, type, ts, role, event_json) VALUES (?, ?, ?, ?, ?, ?)")
            .run(parsed.cid, ev.seq, ev.type, ev.ts, role, eventJson);
        }
        counts.conversations += 1;
      }
    }

    // 任务 + 运行记录
    const tasksFile = join(dir, "tasks", "tasks.json");
    if (existsSync(tasksFile)) {
      const tasks = JSON.parse(await readFile(tasksFile, "utf8")) as Array<{
        id: string;
        agentId?: string;
        title: string;
        instruction: string;
        trigger: Record<string, unknown>;
        enabled: boolean;
        notifyChannel?: string;
        builtin?: string;
        customized?: boolean;
        tzOffsetMinutes: number;
        createdTs: number;
        lastRunTs?: number;
      }>;
      for (const t of tasks) {
        this.db
          .prepare(
            `INSERT INTO tasks (id, uid, agent_id, title, instruction, trigger_json, enabled, tz_offset_minutes, created_ts, last_run_ts, notify_channel, builtin, customized)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET title=excluded.title, instruction=excluded.instruction,
               trigger_json=excluded.trigger_json, enabled=excluded.enabled, tz_offset_minutes=excluded.tz_offset_minutes`,
          )
          .run(
            t.id,
            uid,
            t.agentId ?? null,
            t.title,
            t.instruction,
            JSON.stringify(t.trigger),
            t.enabled ? 1 : 0,
            t.tzOffsetMinutes,
            t.createdTs,
            t.lastRunTs ?? null,
            t.notifyChannel ?? null,
            t.builtin ?? null,
            t.customized === true ? 1 : 0,
          );
      }
      counts.tasks = tasks.length;
    }

    const runsFile = join(dir, "tasks", "runs.jsonl");
    if (existsSync(runsFile)) {
      const lines = (await readFile(runsFile, "utf8")).split(/\r?\n/).filter((l) => l.trim() !== "");
      for (const line of lines) {
        const r = JSON.parse(line) as { id: number; taskId: string; ts: number; status: string; detail?: string };
        this.db
          .prepare(
            `INSERT INTO task_runs (id, uid, task_id, ts, status, detail) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id, ts=excluded.ts, status=excluded.status, detail=excluded.detail`,
          )
          .run(r.id, uid, r.taskId, r.ts, r.status, r.detail ?? null);
      }
      counts.taskRuns = lines.length;
    }

    // 记忆条目 + 主题统计
    const itemsFile = join(dir, "memory", "items.jsonl");
    if (existsSync(itemsFile)) {
      const lines = (await readFile(itemsFile, "utf8")).split(/\r?\n/).filter((l) => l.trim() !== "");
      for (const line of lines) {
        const m = JSON.parse(line) as {
          id: string;
          kind: string;
          status: string;
          origin: string;
          topic: string;
          normKey: string;
          content: string;
          importance: number;
          sourceRef?: string;
          validFrom: number;
          invalidAt?: number;
          supersededBy?: string;
          expiresAt?: number;
          lastUsedTs?: number;
          useCount: number;
        };
        this.db
          .prepare(
            `INSERT INTO memory_items (uid, id, kind, status, origin, topic, norm_key, content, importance, source_ref, valid_from, invalid_at, superseded_by, expires_at, last_used_ts, use_count)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(uid, id) DO UPDATE SET kind=excluded.kind, status=excluded.status, origin=excluded.origin,
               topic=excluded.topic, norm_key=excluded.norm_key, content=excluded.content, importance=excluded.importance,
               source_ref=excluded.source_ref, invalid_at=excluded.invalid_at, superseded_by=excluded.superseded_by,
               expires_at=excluded.expires_at, last_used_ts=excluded.last_used_ts, use_count=excluded.use_count`,
          )
          .run(
            uid,
            m.id,
            m.kind,
            m.status,
            m.origin,
            m.topic,
            m.normKey,
            m.content,
            m.importance,
            m.sourceRef ?? null,
            m.validFrom,
            m.invalidAt ?? null,
            m.supersededBy ?? null,
            m.expiresAt ?? null,
            m.lastUsedTs ?? null,
            m.useCount,
          );
      }
      counts.memoryItems = lines.length;
    }

    const topicsFile = join(dir, "memory", "topics.json");
    if (existsSync(topicsFile)) {
      const topics = JSON.parse(await readFile(topicsFile, "utf8")) as Array<{
        normalKey: string;
        topic: string;
        aliases: string[];
        hits: number;
        lastSeenTs: number;
        promotedTs?: number;
        forgottenTs?: number;
      }>;
      for (const t of topics) {
        this.db
          .prepare(
            `INSERT INTO memory_topic_stats (uid, normalized_key, topic, aliases_json, hits, last_seen_ts, promoted_ts, forgotten_ts)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(uid, normalized_key) DO UPDATE SET topic=excluded.topic, aliases_json=excluded.aliases_json,
               hits=excluded.hits, last_seen_ts=excluded.last_seen_ts, promoted_ts=excluded.promoted_ts, forgotten_ts=excluded.forgotten_ts`,
          )
          .run(
            uid,
            t.normalKey,
            t.topic,
            JSON.stringify(t.aliases),
            t.hits,
            t.lastSeenTs,
            t.promotedTs ?? null,
            t.forgottenTs ?? null,
          );
      }
      counts.topics = topics.length;
    }

    // 非敏感设置回写；凭据类不进工作树，自然不回灌
    const settingsFile = join(dir, "settings", "settings.json");
    if (existsSync(settingsFile)) {
      const s = JSON.parse(await readFile(settingsFile, "utf8")) as {
        tzOffsetMinutes?: number;
        avatar?: string;
        emoji?: string;
        color?: string;
        builtinsSeeded?: boolean;
      };
      this.db
        .prepare(
          "UPDATE users SET avatar = ?, emoji = ?, color = ?, tz_offset_minutes = ?, builtins_seeded = ? WHERE uid = ?",
        )
        .run(
          s.avatar ?? null,
          s.emoji ?? "",
          s.color ?? "",
          s.tzOffsetMinutes ?? null,
          s.builtinsSeeded === true ? 1 : 0,
          uid,
        );
    }

    return { ok: true, imported: counts };
  }
}

/** 目录直读文件名（apply 回灌枚举会话文件用） */
function listDirFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => d.name);
}
