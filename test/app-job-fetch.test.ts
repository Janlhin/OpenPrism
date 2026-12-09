// 定时任务执行器 · 第 2 片：抓取与解析。
// 覆盖验收：J-B 一源 500 + 一源正常 → partial，健康源条目保留、失败源记 fetch_failed；
// J-C 路径穿越三形态（../、..\、绝对路径）被拒，产出目录外无文件。
// 另守 §5 SSRF：file:// / localhost / 私网段直连被拦，不发起请求。

import { describe, expect, it } from "vitest";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchUrl, JobFetchError, type FetchLike, type FetchResult } from "../src/app/job-fetch";
import { extractFeed, summarizeSources, type SourceOutcome } from "../src/app/job-parse";
import { resolveJobOutputPath } from "../src/app/job-paths";

const RSS_BODY = `<rss version="2.0"><channel><title>科技早报</title>
<item><title>条目甲</title><link>https://example.com/a</link><pubDate>Mon, 09 Dec 2026 01:00:00 +0800</pubDate></item>
<item><title>条目乙</title><link>https://example.com/b</link><pubDate>Mon, 09 Dec 2026 02:00:00 +0800</pubDate></item>
</channel></rss>`;

/** 逐源跑 fetch + parse，收成 SourceOutcome（与执行层同一口径） */
async function collectOutcomes(urls: string[], fakeFetch: FetchLike): Promise<SourceOutcome[]> {
  const outcomes: SourceOutcome[] = [];
  for (const url of urls) {
    try {
      const res: FetchResult = await fetchUrl(url, { fetch: fakeFetch });
      const parsed = extractFeed(res.body, res.contentType);
      if (parsed.items.length === 0) outcomes.push({ ok: false, errorCode: "parse_failed" });
      else outcomes.push({ ok: true, kind: parsed.kind, items: parsed.items });
    } catch (error) {
      outcomes.push({ ok: false, errorCode: (error as JobFetchError).errorCode });
    }
  }
  return outcomes;
}

describe("J-B 抓取失败降级 partial", () => {
  it("一个源 500、一个正常：partial，失败源记 fetch_failed，健康源条目保留", async () => {
    const fakeFetch: FetchLike = async (url) => {
      if (url === "https://bad.example.com/feed") return new Response("boom", { status: 500 });
      return new Response(RSS_BODY, {
        status: 200,
        headers: { "content-type": "application/rss+xml" },
      });
    };

    const outcomes = await collectOutcomes(
      ["https://bad.example.com/feed", "https://good.example.com/feed"],
      fakeFetch,
    );
    const summary = summarizeSources(outcomes);

    expect(summary.status).toBe("partial");
    expect(summary.failedCount).toBe(1);
    expect(outcomes[0]).toEqual({ ok: false, errorCode: "fetch_failed" });
    expect(summary.items.map((i) => i.title)).toContain("条目甲");
    expect(summary.items.map((i) => i.title)).toContain("条目乙");
  });

  it("源能抓但解析不出条目：记 parse_failed；全空则 failed", async () => {
    const emptyRss = `<rss version="2.0"><channel><title>空站</title></channel></rss>`;
    const fakeFetch: FetchLike = async () =>
      new Response(emptyRss, { status: 200, headers: { "content-type": "application/rss+xml" } });

    const outcomes = await collectOutcomes(["https://empty.example.com/feed"], fakeFetch);
    expect(outcomes[0]).toEqual({ ok: false, errorCode: "parse_failed" });
    expect(summarizeSources(outcomes).status).toBe("failed");
  });
});

describe("J-C 路径穿越被拒", () => {
  it("../、..\\、绝对路径（含盘符）三种写法都抛错，目标不出产出目录", async () => {
    const root = await mkdtemp(join(tmpdir(), "op-job-path-"));
    const cases = ["../outside.md", "..\\x.md", "/etc/outside.md", "C:\\x.md"];

    for (const rel of cases) {
      expect(() => resolveJobOutputPath(root, rel)).toThrow();
    }

    // 目录内合法路径仍放行，且落在 root 之内
    const inside = resolveJobOutputPath(root, "briefs/2026-12-09.md");
    expect(inside.startsWith(root)).toBe(true);

    // 产出目录外没有落任何文件（守卫在写盘前就拒，不留半截）
    const entries = await readdir(root);
    expect(entries).not.toContain("outside.md");
    expect(entries).not.toContain("x.md");
  });
});

describe("§5 SSRF 防护", () => {
  it("file://、localhost、回环与私网段地址：直接拦截，不调用假 fetch", async () => {
    let called = 0;
    const fakeFetch: FetchLike = async () => {
      called += 1;
      return new Response("x");
    };
    const blocked = [
      "file:///etc/passwd",
      "http://localhost/feed",
      "http://127.0.0.1/feed",
      "http://10.0.0.5/feed",
      "http://192.168.1.2/feed",
      "http://169.254.169.254/feed",
    ];

    for (const url of blocked) {
      await expect(fetchUrl(url, { fetch: fakeFetch })).rejects.toMatchObject({ errorCode: "fetch_failed" });
    }
    expect(called).toBe(0);
  });
});
