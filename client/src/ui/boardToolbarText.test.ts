import { describe, expect, it } from "vitest";
import { redoHint, selectedLabel, toolbarHint, undoHint } from "./boardToolbarText";

describe("工具栏文案", () => {
  it("置灰提示、选中标签与撤销/重做文案", () => {
    expect(toolbarHint(true, "某个入口的说明")).toBe("没有打开的画板");
    expect(toolbarHint(false, "运行整个画板")).toBe("运行整个画板");
    expect(selectedLabel(0)).toBe("");
    expect(selectedLabel(2)).toBe("选中");
    expect(undoHint(null)).toBe("没有可撤销的操作");
    expect(redoHint(null)).toBe("没有可重做的操作");
    expect(undoHint("新建提示词")).toBe("撤销 新建提示词（Ctrl+Z）");
    expect(redoHint("新建提示词")).toBe("重做 新建提示词（Ctrl+Shift+Z）");
  });
});
