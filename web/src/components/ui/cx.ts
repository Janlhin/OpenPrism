/** 拼 className 的小工具：过滤 false / null / undefined，避免各组件重复写 filter(Boolean).join(" ") */
export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}
