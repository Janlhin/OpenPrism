// 产出落地（design §4/§5）：成稿 Markdown 写到 <output_dir>/<job_id>/<YYYY-MM-DD>.md。
// 路径守卫复用 job-paths.ts；写盘面走 node:fs/promises，零第三方依赖。

import { mkdir, writeFile as fsWriteFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { dirname, join } from "node:path";
import { resolveJobOutputPath } from "./job-paths";
import type { FeedItem } from "./job-parse";

export interface JobMarkdownInput {
  title: string;
  runDate: string;
  items: FeedItem[];
  /** 缺源说明（哪些源失败/解析为空）；空数组不写该段 */
  failureNotes: string[];
  /** 模型成稿正文 */
  draft: string;
}

/** 拼当日 Markdown：标题 + 日期 + 缺源说明 + 条目清单 + 成稿 */
export function buildJobMarkdown(input: JobMarkdownInput): string {
  const lines: string[] = [`# ${input.title}`, "", `日期：${input.runDate}`, ""];

  if (input.failureNotes.length > 0) {
    lines.push("> 缺源说明：");
    for (const note of input.failureNotes) lines.push(`> - ${note}`);
    lines.push("");
  }

  lines.push("## 今日条目");
  for (const [index, item] of input.items.entries()) {
    lines.push(`${index + 1}. ${item.title} — ${item.link}${item.date ? `（${item.date}）` : ""}`);
  }
  lines.push("", "## 成稿", "", input.draft.trim());
  return lines.join("\n");
}

export interface JobOutputResult {
  absPath: string;
  bytes: number;
}

/** 把成稿写进产出目录内 `<job_id>/<YYYY-MM-DD>.md`；越界由路径守卫先拒 */
export async function writeJobOutput(deps: {
  outputDir: string;
  jobId: string;
  runDate: string;
  content: string;
}): Promise<JobOutputResult> {
  const relPath = join(deps.jobId, `${deps.runDate}.md`);
  const absPath = resolveJobOutputPath(deps.outputDir, relPath);
  await mkdir(dirname(absPath), { recursive: true });
  const bytes = Buffer.byteLength(deps.content, "utf8");
  await fsWriteFile(absPath, deps.content, "utf8");
  return { absPath, bytes };
}
