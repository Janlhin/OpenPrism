/** 网关错误体 {error, code} → 可读提示（不泄漏栈/原始 JSON） */
export function readableError(e: unknown): string {
  return String((e as Error).message ?? e);
}

/** 快速记录表单校验与请求体构造：失败只返回文案，不改表单状态（保留已填内容供重试） */
export function quickFlowInput(fields: { category: string; note: string; value: string; unit: string }):
  | { error: string; payload?: undefined }
  | {
      error?: undefined;
      payload: { category: string; note?: string; value?: number; unit?: string };
    } {
  const category = fields.category.trim();
  if (category === "") return { error: "分类必填（如：餐饮 / 运动 / 心情）" };
  const rawVal = fields.value.trim();
  const numVal = rawVal === "" ? undefined : Number(rawVal);
  if (numVal !== undefined && !Number.isFinite(numVal)) return { error: "数值需为有效数字" };
  return {
    payload: {
      category,
      ...(fields.note.trim() !== "" ? { note: fields.note.trim() } : {}),
      ...(numVal !== undefined ? { value: numVal } : {}),
      ...(fields.unit.trim() !== "" ? { unit: fields.unit.trim() } : {}),
    },
  };
}
