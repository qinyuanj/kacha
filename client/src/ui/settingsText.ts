// 高级设置文件状态的用户可见提示文案：只在这里定义，改文案只改这里。
// 不依赖 core：e2e 在 Node 里导入，core/capabilities 的 JSON 导入在那里加载不了。

/** 设置文件由更新版本创建（newer）。 */
const SETTINGS_NEWER_TEXT = "设置文件由更新版本创建，当前版本无法读取，本次使用默认设置且不会覆盖原文件";

/** 本次无法读取设置文件（unreadable）。 */
const SETTINGS_UNREADABLE_TEXT = "无法读取设置文件，本次使用默认设置且不会覆盖原文件；请重启后重试";

/** 设置文件已损坏：本次用默认设置。 */
const settingsCorruptText = (reason: string) => `设置文件已损坏（${reason}），本次使用默认设置`;

/** 文件状态的提示：ok 时没有提示，其余各给一句。 */
export function settingsFileProblem(kind: "ok" | "newer" | "corrupt" | "unreadable", _version?: number, reason?: string): string | null {
  switch (kind) {
    case "ok":
      return null;
    case "newer":
      return SETTINGS_NEWER_TEXT;
    case "corrupt":
      return settingsCorruptText(reason ?? "");
    case "unreadable":
      return SETTINGS_UNREADABLE_TEXT;
  }
}
