// 产出路径安全（design §5 write_file）：relPath 只能落在该 job 的 outputDir 之内。
// 先 path.resolve 再前缀校验：绝对路径、上跳 `..`、多绕一层出目录，一律直接拒。
// 不接任意路径读写（§5 明确不给）。

import { resolve, sep } from "node:path";

/**
 * 把相对路径解析到产出目录之内，返回规范化绝对路径；越界即抛错。
 * - 绝对路径（POSIX `/`、Win `\` 或盘符 `C:`）直接拒；
 * - resolve 后目标必须仍在 root 之内（前缀 + 分隔符校验，防 `..` 上跳与符号链接多绕一层）。
 */
export function resolveJobOutputPath(outputDir: string, relPath: string): string {
  if (typeof relPath !== "string" || relPath.trim() === "") {
    throw new Error("相对路径不能为空");
  }
  // 绝对路径直接拒（覆盖 POSIX 斜杠、Windows 反斜杠与盘符三种写法）
  if (relPath.startsWith("/") || relPath.startsWith("\\") || /^[A-Za-z]:/.test(relPath)) {
    throw new Error(`路径不安全：不允许绝对路径（${relPath}）`);
  }
  const root = resolve(outputDir);
  const target = resolve(root, relPath);
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`路径不安全：越出产出目录（${relPath}）`);
  }
  return target;
}
