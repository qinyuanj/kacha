// 生成任务节点的视频「标准 / 极速」分段切换：同来源配对规范化、价格倍率与置灰提示统一在切片内。
import { speedVariantPair, type CapabilityTable, type ModelCapability } from "../../core/capabilities";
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
  baseMissingResolution?: string | null;
  fastMissingResolution?: string | null;
  isFast: boolean;
  multiplierLabel?: string | null;
  baseRateLabel?: string | null;
  fastRateLabel?: string | null;
  onSelectModel: (modelId: string) => void;
}

/** 当前分辨率档不在目标变体的能力声明内时返回该档标签；无分辨率或未声明分辨率能力时不设限。 */
function missingResolutionFor(model: ModelCapability, resolution: string | undefined): string | null {
  if (!resolution) return null;
  const resolutions = model.video?.resolutions;
  if (!resolutions || resolutions.length === 0) return null;
  return resolutions.some((entry) => entry === resolution) ? null : resolution;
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
  const currentResolution = resolution ?? pair.base.video?.default_resolution;
  const baseMissingResolution = missingResolutionFor(pair.base, currentResolution);
  const fastMissingResolution = missingResolutionFor(pair.fast, currentResolution);
  const baseDiscovered = ids.has(baseId);
  const baseAvailable = baseDiscovered && !baseMissingResolution;
  const fastAvailable = ids.has(fastId) && !fastMissingResolution;
  const pickerValue = listed && pair.isFast && baseDiscovered ? baseId : modelId;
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
      baseMissingResolution,
      fastMissingResolution,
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
  missingResolution?: string | null,
): string {
  if (!available) return missingResolution ? `当前 ${missingResolution} 档不支持 ${name}` : `当前网关未提供 ${name}`;
  if (!rateLabel) return `${name}（${modeHint}）`;
  return `${name}（${modeHint} · ${rateLabel}${peerHint ? `，${peerHint}` : ""}）`;
}

/** 节点内分段切换：网关未提供或目标变体不支持当前分辨率档时置灰，写回只调用传入的 onSelectModel。 */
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
      title: speedOptionTitle(speed.baseName, speed.baseAvailable, "标准速度", speed.baseRateLabel, null, speed.baseMissingResolution),
    },
    {
      key: "fast",
      label: "极速",
      badge: speed.multiplierLabel ?? null,
      active: speed.isFast,
      available: speed.fastAvailable,
      modelId: speed.fastId,
      title: speedOptionTitle(speed.fastName, speed.fastAvailable, "更快生成", speed.fastRateLabel, peerBase, speed.fastMissingResolution),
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
              if (!opt.active && opt.available) speed.onSelectModel(opt.modelId);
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
