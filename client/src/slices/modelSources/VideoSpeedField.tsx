// 生成任务节点的视频「标准 / 极速」分段切换：同来源配对规范化、价格倍率与置灰提示统一在切片内。
import { speedVariantPair, type CapabilityTable } from "../../core/capabilities";
import { videoSpeedCostCompare } from "../../core/cost";
import { canonicalSourceModel } from "../../core/modelSources";
import { useModelSourcesView } from "./context";

export interface VideoSpeedControl {
  baseId: string;
  baseName: string;
  baseAvailable: boolean;
  fastId: string;
  fastName: string;
  fastAvailable: boolean;
  isFast: boolean;
  multiplierLabel?: string | null;
  baseRateLabel?: string | null;
  fastRateLabel?: string | null;
  onSelectModel: (modelId: string) => void;
}

/** 当前模型所属来源的「标准 / 极速」配对与写回标识；没有配对时返回 null 控件。 */
export function videoSpeedControlFor(
  table: CapabilityTable,
  availableIds: readonly string[],
  modelId: string,
  listed: boolean,
  onSelectModel: (nextModelId: string) => void,
  resolution?: string,
  qualified = false,
): { control: VideoSpeedControl | null; pickerValue: string } {
  const pair = speedVariantPair(table, modelId);
  if (!pair) return { control: null, pickerValue: modelId };
  const ids = new Set(availableIds);
  const baseId = qualified ? pair.baseId : pair.base.model_id;
  const fastId = qualified ? pair.fastId : pair.fast.model_id;
  const baseAvailable = ids.has(baseId);
  const fastAvailable = ids.has(fastId);
  const pickerValue = listed && pair.isFast && baseAvailable ? baseId : modelId;
  const costCompare = videoSpeedCostCompare(pair.base, pair.fast, resolution);
  return {
    pickerValue,
    control: {
      baseId,
      baseName: pair.base.display_name,
      baseAvailable,
      fastId,
      fastName: pair.fast.display_name,
      fastAvailable,
      isFast: pair.isFast,
      multiplierLabel: costCompare.multiplierLabel,
      baseRateLabel: costCompare.baseRateLabel,
      fastRateLabel: costCompare.fastRateLabel,
      onSelectModel,
    },
  };
}

/** 任务节点直接调用：从切片上下文读取来源投影与规范化选择，返回选择器显示值与速度控件。 */
export function useVideoSpeedSelection(
  modelId: string,
  listed: boolean,
  resolution: string | undefined,
  onSelectModel: (nextModelId: string) => void,
): { control: VideoSpeedControl | null; pickerValue: string } {
  const view = useModelSourcesView();
  let selected = modelId;
  try {
    selected = canonicalSourceModel(modelId);
  } catch {
    selected = modelId;
  }
  const ids = view.availableSourceModels.map((entry) => entry.id);
  return videoSpeedControlFor(view.table, ids, selected, listed, onSelectModel, resolution, true);
}

function speedOptionTitle(
  name: string,
  available: boolean,
  modeHint: string,
  rateLabel?: string | null,
  peerHint?: string | null,
): string {
  if (!available) return `当前网关未提供 ${name}`;
  if (!rateLabel) return `${name}（${modeHint}）`;
  return `${name}（${modeHint} · ${rateLabel}${peerHint ? `，${peerHint}` : ""}）`;
}

/** 节点内分段切换：标准未提供或极速未发现时置灰，写回只调用传入的 onSelectModel。 */
export function VideoSpeedField({ speed, locked }: { speed: VideoSpeedControl; locked: boolean }) {
  const peerBase = speed.baseRateLabel ? `标准 ${speed.baseRateLabel}` : null;
  const options = [
    {
      key: "standard",
      label: "标准",
      badge: null,
      active: !speed.isFast,
      available: speed.baseAvailable,
      modelId: speed.baseId,
      title: speedOptionTitle(speed.baseName, speed.baseAvailable, "标准速度", speed.baseRateLabel),
    },
    {
      key: "fast",
      label: "极速",
      badge: speed.multiplierLabel ?? null,
      active: speed.isFast,
      available: speed.fastAvailable,
      modelId: speed.fastId,
      title: speedOptionTitle(speed.fastName, speed.fastAvailable, "更快生成", speed.fastRateLabel, peerBase),
    },
  ];
  return (
    <div className="field video-mode-field">
      <span className="field-label">速度</span>
      <div className="video-mode-tabs" role="group" aria-label="生成速度">
        {options.map((opt) => (
          <button
            key={opt.key}
            type="button"
            className={`video-duration-preset ${opt.active ? "active" : ""}`}
            aria-pressed={opt.active}
            disabled={locked || !opt.available}
            title={opt.title}
            onClick={() => {
              if (!opt.active) speed.onSelectModel(opt.modelId);
            }}
          >
            {opt.label}
            {opt.badge && (
              <>
                {" "}
                <span className="video-speed-mult">{opt.badge}</span>
              </>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}