// 反馈脱敏的跨语言 parity（#227 复审判断题 6）：contracts/redaction-samples.json 的 samples
// 是精确输出映射的唯一 owner（TS 比 ts 字段、Go parity_test.go 比 go 字段），组件测试与单语言
// 单测不再重复这些精确字符串映射。repass_samples 在 TS 端只验证对已脱敏 URL 输出的幂等不变量。
import { describe, expect, it } from "vitest";
import fixture from "../../../contracts/redaction-samples.json" with { type: "json" };
import { redactFeedbackText } from "../slices/feedback/redaction";

describe("反馈脱敏与 Go 侧一致", () => {
  it("samples 精确映射契约（含干净对照逐字保留）", () => {
    expect(fixture.samples.some((s) => s.ts !== s.text)).toBe(true);
    expect(fixture.samples.some((s) => s.ts === s.text)).toBe(true);
    for (const sample of fixture.samples) {
      expect(redactFeedbackText(sample.text), sample.name).toBe(sample.ts);
    }
  });

  it("前端对已脱敏 URL 输出重复脱敏保持幂等（TS 自身不变量）", () => {
    expect(fixture.repass_samples.length).toBeGreaterThan(0);
    for (const sample of fixture.repass_samples) {
      expect(redactFeedbackText(sample.ts_redacted), sample.name).toBe(sample.ts_redacted);
    }
  });
});
