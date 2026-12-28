import { describe, expect, it } from "vitest";
import { pickerLayoutInputOf, placeModelPicker, type PickerRect } from "./modelPickerLayout";

const rect = (left: number, top: number, width: number, height: number): PickerRect => ({
  left, top, width, height, right: left + width, bottom: top + height,
});

const canvas = rect(0, 0, 1280, 720);

describe("模型选择浮层边界定位", () => {
  it("下方空间足够时向下展开，左侧保持原偏移且不越界", () => {
    const layout = placeModelPicker({
      rootRect: rect(40, 100, 260, 60), canvasRect: canvas, scale: 1,
      naturalWidth: 410, chromeHeight: 140, naturalListHeight: 300,
    });
    expect(layout).toMatchObject({ placement: "below", left: -32, top: 65, width: 410, listMaxHeight: 300, overflow: false });
  });

  it("右下边缘翻转到上方、水平左移并限制列表高度，始终留在画布边界内", () => {
    const layout = placeModelPicker({
      rootRect: rect(900, 500, 300, 60), canvasRect: canvas, scale: 1,
      naturalWidth: 410, chromeHeight: 140, naturalListHeight: 300,
    });
    expect(layout.placement).toBe("above");
    expect(layout.left).toBe(-38);
    expect(layout.top).toBe(-445);
    expect(layout.listMaxHeight).toBe(300);
    expect(layout.width).toBe(410);
    const screenLeft = 900 + layout.left;
    const screenTop = 500 + layout.top;
    const screenBottom = 500 - 5;
    expect(screenLeft).toBeGreaterThanOrEqual(8);
    expect(screenLeft + layout.width).toBeLessThanOrEqual(1280 - 8);
    expect(screenTop).toBeGreaterThanOrEqual(8);
    expect(screenBottom).toBeLessThanOrEqual(720 - 8);
  });

  it("上下都不足时选择空间较大的一侧，列表压缩且 chrome 超出时标记滚动", () => {
    const narrow = placeModelPicker({
      rootRect: rect(60, 60, 260, 60), canvasRect: rect(0, 0, 400, 160), scale: 1,
      naturalWidth: 410, chromeHeight: 140, naturalListHeight: 300,
    });
    expect(narrow.width).toBe(384);
    expect(narrow.left).toBe(-52);
    expect(narrow.placement).toBe("above");
    expect(narrow.top).toBe(-52);
    expect(narrow.listMaxHeight).toBe(0);
    expect(narrow.maxHeight).toBe(47);
    expect(narrow.overflow).toBe(true);
  });

  it("画布缩放时按 CSS 像素换算宽度、间距与列表高度", () => {
    const layout = placeModelPicker({
      rootRect: rect(100, 90, 130, 30), canvasRect: rect(0, 0, 640, 360), scale: 0.5,
      naturalWidth: 410, chromeHeight: 140, naturalListHeight: 300,
    });
    expect(layout.width).toBe(410);
    expect(layout.placement).toBe("below");
    expect(layout.listMaxHeight).toBe(300);
    expect(layout.top).toBe(65);
  });

  it("从宿主元素读取画布边界与缩放，缺失边界时回退到窗口视口", () => {
    const doc = { defaultView: { innerWidth: 1024, innerHeight: 640 } } as unknown as Document;
    const root = { getBoundingClientRect: () => rect(100, 80, 150, 30), offsetWidth: 300 } as unknown as HTMLElement;
    const popover = { offsetHeight: 420 } as unknown as HTMLElement;
    const list = { offsetHeight: 280, scrollHeight: 360 } as unknown as HTMLElement;
    const boundary = { getBoundingClientRect: () => canvas } as unknown as Element;

    const withCanvas = pickerLayoutInputOf(doc, root, popover, list, boundary);
    expect(withCanvas).toMatchObject({ canvasRect: canvas, scale: 0.5, chromeHeight: 140, naturalListHeight: 360 });

    const withViewport = pickerLayoutInputOf(doc, root, popover, list, null);
    expect(withViewport?.canvasRect).toEqual(rect(0, 0, 1024, 640));

    const zeroRoot = { getBoundingClientRect: () => rect(0, 0, 0, 0), offsetWidth: 0 } as unknown as HTMLElement;
    expect(pickerLayoutInputOf(doc, zeroRoot, popover, list, boundary)).toBeNull();
    const emptyDoc = { defaultView: { innerWidth: 0, innerHeight: 0 } } as unknown as Document;
    expect(pickerLayoutInputOf(emptyDoc, root, popover, list, null)).toBeNull();
  });
});
