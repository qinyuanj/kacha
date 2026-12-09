// 高级设置文件状态的文案（#137）：ok 时没有提示，其余各给一句。
import { describe, expect, it } from "vitest";
import { settingsFileProblem } from "./settingsText";

describe("设置文件状态的文案", () => {
  it("ok：没有提示", () => {
    expect(settingsFileProblem("ok")).toBeNull();
  });

  it("newer：说明由更新版本创建且不覆盖原文件", () => {
    const text = settingsFileProblem("newer", 2);
    expect(text).toContain("更新版本");
    expect(text).toContain("不会覆盖");
    expect(text).not.toContain("format_version");
    expect(text).not.toContain("settings.json");
  });

  it("corrupt：说明已损坏并给出原因", () => {
    const text = settingsFileProblem("corrupt", undefined, "不是有效的 JSON");
    expect(text).toContain("设置文件已损坏");
    expect(text).toContain("不是有效的 JSON");
    expect(text).toContain("本次使用默认设置");
  });

  it("unreadable：说明无法读取且不覆盖原文件", () => {
    const text = settingsFileProblem("unreadable");
    expect(text).toContain("无法读取设置文件");
    expect(text).toContain("不会覆盖");
    expect(text).not.toContain("本机存储");
    expect(text).not.toContain("settings.json");
  });
});
