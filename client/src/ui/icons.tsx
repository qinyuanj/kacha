// 统一单色内联 SVG 图标集：替代分散的 Unicode 符号（✕/×/⚙/↶/↷/▶/▾/▸/＋/ⓘ/▭/⋮⋮），
// 保持 16x16 坐标系与一致的描边风格，视觉上随 currentColor 继承主题文字色。
import type { ReactElement } from "react";

export interface IconProps {
  size?: number;
  className?: string;
}

interface IconSpec {
  defaultSize?: number;
  strokeWidth?: number;
  paths?: readonly string[];
  circles?: readonly (readonly [cx: number, cy: number, r: number])[];
  rect?: readonly [x: number, y: number, width: number, height: number, rx: number];
}

function makeIcon(spec: IconSpec): (props: IconProps) => ReactElement {
  const defaultSize = spec.defaultSize ?? 16;
  const strokeWidth = spec.strokeWidth ?? 1.6;
  return function Icon({ size = defaultSize, className }: IconProps): ReactElement {
    return (
      <svg
        className={className ? `ui-icon ${className}` : "ui-icon"}
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        {spec.circles?.map(([cx, cy, r], i) => <circle key={i} cx={cx} cy={cy} r={r} />)}
        {spec.rect && <rect x={spec.rect[0]} y={spec.rect[1]} width={spec.rect[2]} height={spec.rect[3]} rx={spec.rect[4]} />}
        {spec.paths?.map((d, i) => <path key={i} d={d} />)}
      </svg>
    );
  };
}

export const CloseIcon = makeIcon({ paths: ["M4 4l8 8M12 4l-8 8"] });
export const SettingsIcon = makeIcon({
  circles: [[8, 8, 2], [8, 8, 4.4]],
  paths: ["M8 1.6v2M8 12.4v2M1.6 8h2M12.4 8h2M3.5 3.5l1.4 1.4M11.1 11.1l1.4 1.4M12.5 3.5l-1.4 1.4M4.9 11.1l-1.4 1.4"],
});
export const UndoIcon = makeIcon({ paths: ["M4 6.5h6a3.5 3.5 0 1 1 0 7H7", "M6.5 4L4 6.5 6.5 9"] });
export const RedoIcon = makeIcon({ paths: ["M12 6.5H6a3.5 3.5 0 1 0 0 7h3", "M9.5 4L12 6.5 9.5 9"] });
export const PlayIcon = makeIcon({ defaultSize: 14, paths: ["M5 3.5l7.5 4.5L5 12.5V3.5Z"] });
export const ChevronDownIcon = makeIcon({ defaultSize: 14, paths: ["M4.5 6.2L8 9.8l3.5-3.6"] });
export const ChevronRightIcon = makeIcon({ defaultSize: 14, paths: ["M6.2 4.5L9.8 8l-3.6 3.5"] });
export const PlusIcon = makeIcon({ defaultSize: 14, paths: ["M8 3.5v9M3.5 8h9"] });
export const InfoIcon = makeIcon({ defaultSize: 14, circles: [[8, 8, 6]], paths: ["M8 7.5v3.5", "M8 5.2h.01"] });
export const RegionIcon = makeIcon({ defaultSize: 14, rect: [2.5, 3.5, 11, 9, 1.5] });
export const GripIcon = makeIcon({ defaultSize: 14, strokeWidth: 2.2, paths: ["M6 4h.01M10 4h.01M6 8h.01M10 8h.01M6 12h.01M10 12h.01"] });
export const VideoIcon = makeIcon({ defaultSize: 20, rect: [1.8, 3.5, 9, 9, 1.6], paths: ["M10.8 6.5l3.4-2v7l-3.4-2"] });
