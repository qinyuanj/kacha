// 模型选择浮层的视口定位纯逻辑：按画布可视边界翻转上下、平移左右，并限制列表高度。
export interface PickerRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface PickerLayoutInput {
  rootRect: PickerRect;
  canvasRect: PickerRect;
  /** 画布缩放：屏幕像素 / 画布局部 CSS 像素。 */
  scale: number;
  /** 浮层自然宽度（CSS 像素）。 */
  naturalWidth: number;
  /** 除列表外的固定 chrome 高度（CSS 像素）。 */
  chromeHeight: number;
  /** 列表自然内容高度（CSS 像素）。 */
  naturalListHeight: number;
  /** 列表在无边界限制时的最大高度（CSS 像素）。 */
  maxListHeight?: number;
  /** 距画布边缘的屏幕像素留白。 */
  marginScreen?: number;
  /** 触发器与浮层之间的 CSS 像素间距。 */
  gap?: number;
  /** 水平默认偏移（CSS 像素，沿用原来的 -32px 视觉）。 */
  leftOffset?: number;
}

export interface PickerLayout {
  placement: "above" | "below";
  left: number;
  top: number;
  width: number;
  listMaxHeight: number;
  maxHeight: number;
  overflow: boolean;
}

const DEFAULT_MARGIN_SCREEN = 8;
const DEFAULT_GAP = 5;
const DEFAULT_LIST_MAX = 318;
const DEFAULT_LEFT_OFFSET = -32;
const MODEL_PICKER_WIDTH = 410;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

export function placeModelPicker(input: PickerLayoutInput): PickerLayout {
  const scale = input.scale > 0 ? input.scale : 1;
  const margin = (input.marginScreen ?? DEFAULT_MARGIN_SCREEN) / scale;
  const gap = input.gap ?? DEFAULT_GAP;
  const maxList = input.maxListHeight ?? DEFAULT_LIST_MAX;
  const canvasLeft = (input.canvasRect.left - input.rootRect.left) / scale;
  const canvasTop = (input.canvasRect.top - input.rootRect.top) / scale;
  const canvasWidth = input.canvasRect.width / scale;
  const canvasHeight = input.canvasRect.height / scale;
  const rootHeight = input.rootRect.height / scale;

  const width = Math.max(0, Math.min(input.naturalWidth, canvasWidth - margin * 2));
  const minLeft = canvasLeft + margin;
  const maxLeft = canvasLeft + canvasWidth - margin - width;
  const left = clamp((input.leftOffset ?? DEFAULT_LEFT_OFFSET), minLeft, maxLeft);

  const belowTop = rootHeight + gap;
  const spaceBelow = Math.max(0, canvasTop + canvasHeight - margin - belowTop);
  const spaceAbove = Math.max(0, -gap - (canvasTop + margin));
  const naturalHeight = input.chromeHeight + Math.min(maxList, input.naturalListHeight);
  const placement = spaceBelow >= naturalHeight ? "below" : spaceAbove >= naturalHeight ? "above" : spaceAbove > spaceBelow ? "above" : "below";
  const available = placement === "below" ? spaceBelow : spaceAbove;
  const listMaxHeight = Math.max(0, Math.min(maxList, input.naturalListHeight, available - input.chromeHeight));
  const actualHeight = input.chromeHeight + listMaxHeight;
  const renderedHeight = Math.min(actualHeight, available);
  const top = placement === "below" ? belowTop : -gap - renderedHeight;
  return {
    placement,
    left,
    top,
    width,
    listMaxHeight,
    maxHeight: Math.max(0, available),
    overflow: actualHeight > available + 0.5,
  };
}

function hasArea(rect: PickerRect | undefined): rect is PickerRect {
  return Boolean(rect && rect.width > 0 && rect.height > 0);
}

function boundaryRectOf(doc: Document, boundary: Element | null): PickerRect | null {
  const boundRect = boundary?.getBoundingClientRect();
  if (hasArea(boundRect)) return boundRect;
  const width = doc.defaultView?.innerWidth ?? 0;
  const height = doc.defaultView?.innerHeight ?? 0;
  const fallback: PickerRect = { left: 0, top: 0, right: width, bottom: height, width, height };
  return hasArea(fallback) ? fallback : null;
}

export function pickerLayoutInputOf(doc: Document, root: HTMLElement, popover: HTMLElement, list: HTMLElement, boundary: Element | null): PickerLayoutInput | null {
  const rootRect = root.getBoundingClientRect();
  if (!hasArea(rootRect)) return null;
  const canvasRect = boundaryRectOf(doc, boundary);
  if (!canvasRect) return null;
  const scale = root.offsetWidth > 0 ? rootRect.width / root.offsetWidth : 1;
  return {
    rootRect,
    canvasRect,
    scale,
    naturalWidth: MODEL_PICKER_WIDTH,
    chromeHeight: Math.max(0, popover.offsetHeight - list.offsetHeight),
    naturalListHeight: list.scrollHeight,
    maxListHeight: DEFAULT_LIST_MAX,
  };
}
