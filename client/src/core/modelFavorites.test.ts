import { describe, expect, it } from "vitest";
import { remapUiState } from "./dataRoot";
import { normalizeFavoriteModels, toggleFavoriteModel } from "./modelFavorites";
import { parseUiState, serializeUiState } from "./uiState";

const GPT_TEAM = "lzxsvn/gpt-image-2.6-sunburst";
const GPT_BYOK = "openai/gpt-image-2.6-sunburst";

describe("模型收藏偏好：完整来源标识、往返与损坏回退", () => {
  it("只保留可解析的来源模型标识，规范化为完整标识并去重", () => {
    expect(normalizeFavoriteModels([GPT_BYOK, " qwen-image-3.0-pro ", GPT_BYOK, GPT_TEAM, "", 42, null, "Bad Prefix/model", "missing-upstream/"])).toEqual([
      GPT_BYOK,
      "lzxsvn/qwen-image-3.0-pro",
      GPT_TEAM,
    ]);
    expect(normalizeFavoriteModels("not-an-array")).toEqual([]);
  });

  it("切换收藏只增删目标项，保留其他偏好顺序", () => {
    const added = toggleFavoriteModel([GPT_TEAM], GPT_BYOK);
    expect(added).toEqual([GPT_TEAM, GPT_BYOK]);
    expect(toggleFavoriteModel(added, GPT_TEAM)).toEqual([GPT_BYOK]);
    expect(toggleFavoriteModel([GPT_TEAM], GPT_TEAM)).toEqual([]);
    expect(toggleFavoriteModel([GPT_TEAM, GPT_BYOK], "openai/gpt-image-2.6-sunburst")).toEqual([GPT_TEAM]);
  });

  it("ui-state 旧文件丢弃遗留 window，收藏与真正的未知偏好字段可无损往返", () => {
    const legacy = parseUiState(JSON.stringify({ open_boards: ["/a"], active_board: "/a", last_seen_version: "1.9.13", window: { width: 1280, height: 720 } }));
    expect(legacy).toEqual({ open_boards: ["/a"], active_board: "/a", last_seen_version: "1.9.13" });
    expect(parseUiState(serializeUiState(legacy))).toEqual(legacy);
    expect(JSON.parse(serializeUiState(legacy))).not.toHaveProperty("window");

    const withPreferences = parseUiState(
      JSON.stringify({
        open_boards: ["/a", "/b"],
        active_board: "/b",
        last_seen_version: "1.9.13",
        window: { width: 1280, height: 720 },
        favorite_models: [GPT_BYOK, GPT_TEAM, GPT_BYOK],
        future_toggle: true,
        nested_pref: { density: "compact", columns: [1, 2] },
      }),
    );
    expect(withPreferences.favorite_models).toEqual([GPT_BYOK, GPT_TEAM]);
    expect(withPreferences.extra).toEqual({ future_toggle: true, nested_pref: { density: "compact", columns: [1, 2] } });
    const text = serializeUiState(withPreferences);
    expect(JSON.parse(text)).not.toHaveProperty("window");
    expect(JSON.parse(text)).toMatchObject({
      open_boards: ["/a", "/b"],
      active_board: "/b",
      last_seen_version: "1.9.13",
      favorite_models: [GPT_BYOK, GPT_TEAM],
      future_toggle: true,
      nested_pref: { density: "compact", columns: [1, 2] },
    });
    expect(parseUiState(text)).toEqual(withPreferences);
  });

  it("收藏字段损坏时只回退为空收藏，不连累画板恢复；整份损坏仍回退安全默认", () => {
    for (const broken of ["not-an-array", 17, { gpt: true }, [null, 3, "not valid//model"]]) {
      const parsed = parseUiState(JSON.stringify({ open_boards: ["/a"], active_board: "/a", favorite_models: broken, future_flag: "keep" }));
      expect(parsed.open_boards).toEqual(["/a"]);
      expect(parsed.active_board).toBe("/a");
      expect(parsed.favorite_models).toBeUndefined();
      expect(parsed.extra).toEqual({ future_flag: "keep" });
    }
    expect(parseUiState("{bad")).toEqual({ open_boards: [], active_board: null });
    expect(parseUiState(JSON.stringify({ favorite_models: [GPT_TEAM] }))).toEqual({ open_boards: [], active_board: null });
  });

  it("数据根迁移重映射画板路径时保留收藏与未知偏好", () => {
    const state = parseUiState(
      JSON.stringify({
        open_boards: ["C:/old/boards/a.json"],
        active_board: "C:/old/boards/a.json",
        favorite_models: [GPT_BYOK],
        future_toggle: true,
      }),
    );
    const moved = remapUiState(state, "C:/old", "D:/new");
    expect(moved.open_boards).toEqual(["D:/new\\boards\\a.json"]);
    expect(moved.active_board).toBe("D:/new\\boards\\a.json");
    expect(moved.favorite_models).toEqual([GPT_BYOK]);
    expect(moved.extra).toEqual({ future_toggle: true });
  });
});
