// 画板包导入的用户可见文案（ADR 0013）。
export const PACK_IMPORT_TEXT = {
  failed: (error: string) => `导入画板包失败：${error}`,
  cancelled: "已取消导入；已移入的任务目录保留",
  /** 本机存储导入请求失败时弹窗里的说明：画板一块都没写入。 */
  commitFailed: "画板没有写入。已移入的任务目录保留，重新导入时会跳过它们。",
  /** 本机存储已写好画板，只是本页打开失败。 */
  openFailed: (error: string) => `画板已导入，但打开失败：${error}。可从画板列表打开。`,
} as const;
