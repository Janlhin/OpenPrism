// 订阅源抓取（design scheduled-agent.md §5/§6）：只允许 http/https，限超时、限响应体大小、限单 run 次数，
// 防 SSRF（禁 file://、localhost、私网段/回环/链路本地地址）。零第三方依赖：抓取走注入的 fetch（缺省全局 fetch）。
// 解析在 job-parse.ts（纯函数，零 IO、零网络）；失败归类见 §6。

import { Buffer } from "node:buffer";

/** 单次抓取超时上限（默认 10s） */
export const DEFAULT_TIMEOUT_MS = 10_000;
/** 响应体大小上限（默认 512KB） */
export const DEFAULT_MAX_BYTES = 512 * 1024;
/** 单次 run 抓取总次数上限（默认 20） */
export const DEFAULT_MAX_CALLS = 20;
/** 跳转次数上限 */
export const MAX_REDIRECTS = 3;

/** §6 抓取失败码：DNS/连接失败、超时、4xx/5xx、响应体超限、跳转超限、地址被拦 */
export type JobFetchErrorCode = "fetch_failed";

export interface FetchResult {
  /** 最终响应状态码（2xx 才返回） */
  status: number;
  /** 响应 Content-Type 原文（含 charset，解析层按需取用） */
  contentType: string;
  /** 响应体（UTF-8 文本；超限直接抛错，不留半截） */
  body: string;
}

/** 报错携带 error_code，便于 run 记账；不笼统一句「失败了」（§6） */
export class JobFetchError extends Error {
  constructor(
    public readonly errorCode: JobFetchErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "JobFetchError";
  }
}

/** 单 run 抓取次数预算：calls 已用次数，maxCalls 上限；超限由调用方在派发前拦截 */
export interface FetchBudget {
  calls: number;
  maxCalls: number;
}

export function createFetchBudget(maxCalls: number = DEFAULT_MAX_CALLS): FetchBudget {
  return { calls: 0, maxCalls };
}

/** 解析 fetch 注入签名（便于测试塞假 fetch，零网络） */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/** IPv4 是否回环/私网/链路本地/未指定（防 SSRF 字面量地址） */
function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  if (a === 127) return true; // 回环 127/8
  if (a === 10) return true; // 私网 10/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 私网 172.16/12
  if (a === 192 && b === 168) return true; // 私网 192.168/16
  if (a === 169 && b === 254) return true; // 链路本地 169.254/16
  if (a === 0) return true; // 未指定 0.0.0.0
  return false;
}

/** IPv6 是否回环/唯一本地/链路本地（::1、fc00::/7、fe80::/10） */
function isPrivateIpv6(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "::1") return true;
  if (h.startsWith("fc") || h.startsWith("fd")) return true; // 唯一本地 fc00::/7
  if (h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")) return true; // 链路本地 fe80::/10
  return false;
}

/** 地址安全校验：协议只认 http/https；主机名拒 localhost 与其私网/回环字面量 */
function assertSafeUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new JobFetchError("fetch_failed", "地址不是合法 URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new JobFetchError("fetch_failed", `协议被禁止（仅允许 http/https，收到 ${url.protocol}）`);
  }
  const host = url.hostname;
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new JobFetchError("fetch_failed", "地址被禁止：不可访问本机 localhost");
  }
  if (isPrivateIpv4(host) || isPrivateIpv6(host)) {
    throw new JobFetchError("fetch_failed", "地址被禁止：不可访问私网段/回环/链路本地地址");
  }
  return url;
}

/** 读响应体并按上限截断；超上限抛 fetch_failed（不留半截文件/半截正文） */
async function readBodyCapped(resp: Response, maxBytes: number): Promise<string> {
  const reader = resp.body?.getReader();
  if (!reader) return "";
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value as Uint8Array);
    size += chunk.length;
    if (size > maxBytes) {
      throw new JobFetchError("fetch_failed", `响应体超过上限 ${maxBytes} 字节`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface FetchUrlOptions {
  /** 注入 fetch（测试假实现；缺省全局 fetch） */
  fetch?: FetchLike;
  /** 单次超时毫秒（默认 10s） */
  timeoutMs?: number;
  /** 响应体字节上限（默认 512KB） */
  maxBytes?: number;
  /** 单 run 次数预算（可选；派发前由调用方核对，成功一次计一次） */
  budget?: FetchBudget;
}

/**
 * 抓一个订阅源：SSRF 校验 → 手动跟跳转（≤3 跳）→ 超时中断 → 读 body 限大小。
 * 非 2xx 一律记 fetch_failed；网络/超时/超限/跳转超限/地址被拦同归此类（§6）。
 */
export async function fetchUrl(rawUrl: string, opts: FetchUrlOptions = {}): Promise<FetchResult> {
  const budget = opts.budget;
  if (budget && budget.calls >= budget.maxCalls) {
    throw new JobFetchError("fetch_failed", "单次运行抓取次数已达上限");
  }
  const url = assertSafeUrl(rawUrl);
  const doFetch = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;

  let current = url;
  let hops = 0;

  for (;;) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let resp: Response;
    try {
      resp = await doFetch(current.toString(), { redirect: "manual", signal: controller.signal });
    } catch (error) {
      clearTimeout(timer);
      const reason = controller.signal.aborted ? "超时" : "网络/连接失败";
      throw new JobFetchError("fetch_failed", `${reason}：${(error as Error).message}`);
    }
    clearTimeout(timer);

    const status = resp.status;
    const contentType = resp.headers.get("content-type") ?? "";

    if (isRedirectStatus(status)) {
      const location = resp.headers.get("location");
      if (!location) throw new JobFetchError("fetch_failed", `HTTP ${status} 缺少 Location`);
      if (hops >= MAX_REDIRECTS) {
        throw new JobFetchError("fetch_failed", `跳转次数超过上限 ${MAX_REDIRECTS}`);
      }
      current = new URL(location, current);
      assertSafeUrl(current.toString()); // 跳转目标同样过 SSRF 校验
      hops += 1;
      continue;
    }

    if (status < 200 || status >= 300) {
      throw new JobFetchError("fetch_failed", `HTTP ${status}`);
    }

    const body = await readBodyCapped(resp, maxBytes);
    if (budget) budget.calls += 1;
    return { status, contentType, body };
  }
}
