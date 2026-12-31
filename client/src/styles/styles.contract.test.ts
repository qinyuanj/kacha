// 样式分层、弹窗标题语义、区域紫与浅色对比度契约。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REGION_COLORS } from "../core/overlay";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const tokens = read("./tokens.css");
const layers = { base: read("./base.css"), shell: read("./shell.css"), canvas: read("./canvas.css"), dialogs: read("./dialogs.css") } as const;
type Layer = keyof typeof layers;

const contrastOf = (fg: string, bg: string) => {
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
};

const tokensFor = (theme: "dark" | "light") => {
  const out = new Map<string, string>();
  const code = tokens.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const [, sel, body] of code.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const applies = sel.split(",").some((p) => {
      const s = p.trim();
      if (!s.startsWith(":root")) return false;
      if (s.includes('[data-theme="light"]')) return theme === "light";
      if (s.includes('[data-theme="dark"]')) return theme === "dark";
      return true;
    });
    if (!applies) continue;
    for (const [, k, v] of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out.set(k, v.trim());
  }
  return out;
};

const resolveToken = (map: Map<string, string>, name: string, depth = 0): string => {
  const v = map.get(name);
  if (v === undefined) throw new Error("缺少 " + name);
  if (depth > 8) throw new Error("var 引用过深：" + name);
  const ref = v.match(/^var\(\s*(--[\w-]+)\s*\)$/);
  return ref ? resolveToken(map, ref[1], depth + 1) : v;
};

const alphaOf = (c: string) => {
  if (c.startsWith("#")) return c.length === 9 ? parseInt(c.slice(7, 9), 16) / 255 : 1;
  const m = c.match(/\/\s*([\d.]+)(%)?/);
  return !m ? 1 : m[2] === "%" ? Number(m[1]) / 100 : Number(m[1]);
};

const over = (fg: string, bg: string) => {
  const rgb = (c: string) => c.startsWith("#") ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) : (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
  const [f, b, a] = [rgb(fg), rgb(bg), alphaOf(fg)];
  return "#" + f.map((v, i) => Math.round(a * v + (1 - a) * b[i]).toString(16).padStart(2, "0")).join("");
};

describe("样式契约", () => {
  it("入口按固定顺序引入五个模块，且关键类只在各自归属层定义", () => {
    const imported = [...read("./index.css").matchAll(/@import\s+"([^"]+)";/g)].map((m) => m[1]);
    expect(imported).toEqual(["./tokens.css", "./base.css", "./shell.css", "./canvas.css", "./dialogs.css"]);
    const ownership: [string, Layer][] = [
      ["badge-warn", "base"], ["error-list", "base"], ["warn-list", "base"], ["hint-list", "base"], ["icon-button", "base"],
      ["region-limit-exceeded", "dialogs"], ["board-list-popover", "dialogs"], ["field-label", "canvas"], ["form-row-label", "dialogs"],
    ];
    for (const [sel, owner] of ownership) {
      const count = (l: Layer) => [...layers[l].replace(/\/\*[\s\S]*?\*\//g, "").matchAll(new RegExp(`\\.${sel}\\s*[,{]`, "g"))].length;
      expect(count(owner)).toBeGreaterThanOrEqual(1);
      for (const l of Object.keys(layers) as Layer[]) if (l !== owner) expect(count(l)).toBe(0);
    }
  });

  it("弹窗标题栏使用 <h2> 而非 <strong>", () => {
    const dialogs = ["BoardPackDialog.tsx", "ChangelogDialog.tsx", "RunConfirmDialog.tsx", "SendTextDialog.tsx", "../slices/feedback/FeedbackDialog.tsx", "BoardListDialog.tsx", "UsageSection.tsx", "previewViews.tsx"];
    for (const name of dialogs) {
      const relative = name === "BoardPackDialog.tsx" ? `../slices/boardPack/${name}` : name === "ChangelogDialog.tsx" ? `../slices/update/${name}` : name === "UsageSection.tsx" ? `../slices/usage/${name}` : `../ui/${name}`;
      const blocks = [...read(relative).matchAll(/modal-head[^>]*>([\s\S]*?)<\/div>/g)].map((m) => m[1]);
      expect(blocks.length, name).toBeGreaterThanOrEqual(1);
      for (const b of blocks) {
        expect(b, name).not.toMatch(/<strong\b/);
        expect(b, name).toMatch(/<h2\b/);
      }
    }
    // 模型来源切片的高级设置弹窗同样遵守标题栏语义契约。
    const sliceBlocks = [...read("../slices/modelSources/SettingsPanel.tsx").matchAll(/modal-head[^>]*>([\s\S]*?)<\/div>/g)].map((m) => m[1]);
    expect(sliceBlocks.length).toBeGreaterThanOrEqual(1);
    for (const b of sliceBlocks) {
      expect(b).not.toMatch(/<strong\b/);
      expect(b).toMatch(/<h2\b/);
    }
  });

  it("浅色对比度、危险色、区域紫与框选遮罩/描边契约", () => {
    const light = tokensFor("light");
    const dark = tokensFor("dark");
    const canvasBg = resolveToken(light, "--canvas-bg");
    expect(canvasBg).toBe("#dedeba");
    expect(contrastOf(resolveToken(light, "--border-3"), canvasBg)).toBeGreaterThanOrEqual(3);
    expect(layers.canvas).toContain(':root[data-theme="light"] .node:not(.node-warn):not(.node-error)');
    expect(layers.canvas).toContain("border-color: var(--border-3)");
    for (const name of ["--port-image", "--port-positive", "--port-negative", "--edge-system"]) {
      expect(contrastOf(resolveToken(light, name), canvasBg)).toBeGreaterThanOrEqual(3);
    }
    expect(contrastOf(resolveToken(light, "--danger-text"), resolveToken(light, "--surface"))).toBeGreaterThanOrEqual(4.5);
    expect(layers.canvas).not.toMatch(/(?:^|[{;\s])color:\s*var\(--danger\);/);
    expect(dark.get("--danger-inline-text")).toBe("var(--danger)");
    expect(light.get("--danger-inline-text")).toBe("var(--danger-text)");

    const [r, g, b] = REGION_COLORS[0].rgb;
    for (const a of ["90%", "50%"]) expect(tokens).toContain(`rgb(${r} ${g} ${b} / ${a})`);

    for (const [theme, map] of [["dark", dark], ["light", light]] as const) {
      expect(map.get("--rf-selection-bg")).toBe("var(--selection-fill)");
      const a = alphaOf(resolveToken(map, "--rf-selection-bg"));
      expect(a, theme).toBeGreaterThan(0);
      expect(a, theme).toBeLessThan(1);
    }
    const fill = over(resolveToken(light, "--selection-fill"), canvasBg);
    expect(contrastOf(resolveToken(light, "--rf-selection-border"), fill)).toBeGreaterThanOrEqual(3);
    expect(resolveToken(dark, "--rf-selection-border")).toBe("rgb(76 141 255 / 50%)");
  });
});
