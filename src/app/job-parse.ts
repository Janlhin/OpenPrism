// 订阅源解析（design §5/§6）：零 IO、零网络纯函数。RSS 2.0 / Atom 用正则拆条目，
// 静态 HTML 只取标题 + 链接 + 时间；解析不出条目由调用方归为 parse_failed。
// 不做网页 JS 渲染（§9.4）：需要 JS 的站点直接判空条目。

/** 一条解析出来的条目：标题 / 链接 / 时间（时间拿不到给空串） */
export interface FeedItem {
  title: string;
  link: string;
  date: string;
}

export type FeedKind = "rss" | "atom" | "html";

export interface FeedExtract {
  kind: FeedKind;
  items: FeedItem[];
  /** 解析提示（如「未解析出条目」）；不阻断，仅供记账与文案 */
  warnings: string[];
}

/** 去掉标签压成纯文本 */
function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, "");
}

/** 拆 CDATA 并归一空白 */
function cleanText(raw: string): string {
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(raw);
  return stripTags(cdata ? cdata[1] : raw)
    .replace(/\s+/g, " ")
    .trim();
}

/** 取某标签内文本（RSS/Atom 通用）；取不到给空串 */
function tagText(block: string, tag: string): string {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i");
  const m = re.exec(block);
  return m ? cleanText(m[1]!) : "";
}

/** Atom <link>：优先 rel="alternate"，否则取第一个；返回 href */
function atomLink(block: string): string {
  const links = [...block.matchAll(/<link\b[^>]*>/gi)];
  const alt = links.find((m) => /rel\s*=\s*["']alternate["']/i.test(m[0]));
  const pick = alt ?? links[0];
  if (!pick) return "";
  const href = /href\s*=\s*["']([^"']*)["']/i.exec(pick[0]);
  return href ? href[1]! : "";
}

/** RSS 2.0：<item> 块拆 title / link / pubDate（兼容 dc:date） */
function parseRss(body: string): FeedItem[] {
  const blocks = body.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
  return blocks
    .map((block) => ({
      title: tagText(block, "title"),
      link: tagText(block, "link"),
      date: tagText(block, "pubDate") || tagText(block, "dc:date"),
    }))
    .filter((it) => it.link);
}

/** Atom：<entry> 块拆 title / link(alternate) / updated|published */
function parseAtom(body: string): FeedItem[] {
  const blocks = body.match(/<entry\b[\s\S]*?<\/entry>/gi) ?? [];
  return blocks
    .map((block) => ({
      title: tagText(block, "title"),
      link: atomLink(block),
      date: tagText(block, "updated") || tagText(block, "published"),
    }))
    .filter((it) => it.link);
}

/** 静态 HTML：<a href> 锚点取标题 + 链接；不执行脚本、不抓结构化数据 */
function parseHtml(body: string): FeedItem[] {
  const anchors = [...body.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
  return anchors.map((m) => ({ title: cleanText(m[2]!), link: m[1]!, date: "" })).filter((it) => it.title && it.link);
}

/**
 * 解析订阅源正文。contentType 保留入参口径（嗅探以正文标记为准）；
 * 识别不出 RSS/Atom 就回落 HTML；条目为空时 warnings 记一条，调用方归 parse_failed。
 */
export function extractFeed(body: string, _contentType: string): FeedExtract {
  const lower = body.toLowerCase();
  let kind: FeedKind;
  let items: FeedItem[];

  if (/<rss[\s>]/.test(lower) || /<channel[\s>]/.test(lower)) {
    kind = "rss";
    items = parseRss(body);
  } else if (/<feed[\s>]/.test(lower)) {
    kind = "atom";
    items = parseAtom(body);
  } else {
    kind = "html";
    items = parseHtml(body);
  }

  const warnings: string[] = [];
  if (items.length === 0) warnings.push("未解析出条目");
  return { kind, items, warnings };
}

/** 单源失败码（§6）：抓不到 / 解析不出；模型失败由执行层另记 model_failed */
export type SourceError = "fetch_failed" | "parse_failed";

/** 单源结果：成功带条目，失败带错误码 */
export type SourceOutcome = { ok: true; kind: FeedKind; items: FeedItem[] } | { ok: false; errorCode: SourceError };

export type RunStatus = "ok" | "partial" | "failed";

/**
 * 汇总多源结果判定 run 状态（§6）：
 * - 全部源成功且有条目 → ok
 * - 有源失败但仍有条目 → partial（早报照常成型，缺条照写）
 * - 一条都没有 → failed（不写产出）
 */
export function summarizeSources(outcomes: SourceOutcome[]): {
  status: RunStatus;
  failedCount: number;
  items: FeedItem[];
} {
  const failedCount = outcomes.filter((o) => !o.ok).length;
  const items = outcomes.flatMap((o) => (o.ok ? o.items : []));
  if (items.length === 0) return { status: "failed", failedCount, items };
  return { status: failedCount > 0 ? "partial" : "ok", failedCount, items };
}
