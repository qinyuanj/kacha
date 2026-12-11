/** 捕获值的可读文案：Error 取 message，其余转成字符串。 */
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** 执行中被取消：不存结果、不加结果节点。 */
export class CancelledError extends Error {
  override name = "CancelledError";
}
