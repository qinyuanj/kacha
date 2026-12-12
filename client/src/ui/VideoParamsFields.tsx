// 视频生成任务节点的参数控件：分辨率档、宽高比（含无图自动解析展示）、时长（快捷档 / 自动 / 整秒）与原生音频开关。
import { useEffect, useRef, useState } from "react";
import type { TaskNode, VideoDuration, VideoInputMode, VideoParams } from "../core/board";
import { isSupported, type VideoCapability } from "../core/capabilities";
import type { BoardChange } from "../core/edit";
import { defaultVideoParams, VIDEO_INPUT_MODES, videoModeLabel } from "../core/video";

function commitSecondsDraft(draft: string | null, current: VideoDuration, min: number, max: number): number | null {
  const trimmed = draft?.trim() ?? "";
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  const clamped = Math.min(max, Math.max(min, Math.trunc(parsed)));
  return clamped === current ? null : clamped;
}

function VideoDurationInput({
  value,
  min,
  max,
  disabled,
  onCommit,
}: {
  value: VideoDuration;
  min: number;
  max: number;
  disabled: boolean;
  onCommit: (seconds: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const setBoth = (next: string | null) => {
    draftRef.current = next;
    setDraft(next);
  };
  useEffect(() => {
    if (disabled) setBoth(null);
  }, [disabled]);
  const commit = () => {
    const next = commitSecondsDraft(draftRef.current, value, min, max);
    setBoth(null);
    if (next !== null) onCommit(next);
  };
  return (
    <input
      type="number"
      aria-label="视频时长"
      className="video-duration-input nowheel"
      min={min}
      max={max}
      step={1}
      placeholder={value === "auto" ? "自动" : `${min}–${max}`}
      value={draft ?? (value === "auto" ? "" : String(value))}
      title={`视频时长（${min}–${max} 秒）`}
      disabled={disabled}
      onChange={(e) => setBoth(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        else if (e.key === "Escape") {
          setBoth(null);
          e.currentTarget.blur();
        }
      }}
    />
  );
}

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

function VideoSpeedField({ speed, locked }: { speed: VideoSpeedControl; locked: boolean }) {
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

function VideoModeField({
  mode: currentMode,
  workflows,
  locked,
  onSwitchMode,
}: {
  mode: VideoInputMode;
  workflows: readonly string[];
  locked: boolean;
  onSwitchMode: (mode: VideoInputMode) => void;
}) {
  return (
    <div className="field video-mode-field">
      <span className="field-label">输入</span>
      <div className="video-mode-tabs" role="group" aria-label="视频输入模式">
        {VIDEO_INPUT_MODES.map((mode) => {
          const supported = workflows.includes(mode);
          const active = currentMode === mode;
          return (
            <button
              key={mode}
              type="button"
              className={`video-duration-preset ${active ? "active" : ""}`}
              aria-pressed={active}
              disabled={locked || !supported}
              title={supported ? undefined : `当前模型不支持${videoModeLabel(mode)}模式`}
              onClick={() => {
                if (!active) onSwitchMode(mode);
              }}
            >
              {videoModeLabel(mode)}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function VideoSizeFields({
  params,
  video,
  hasImages,
  locked,
  patch,
}: {
  params: VideoParams;
  video: VideoCapability;
  hasImages: boolean;
  locked: boolean;
  patch: (next: Partial<VideoParams>) => void;
}) {
  const autoRatioText = hasImages ? "自动（跟随输入图）" : `自动（${video.fallback_ratio}）`;
  const resSupported = video.resolutions.includes(params.resolution as VideoCapability["resolutions"][number]);
  const ratioSupported = params.aspect_ratio === "auto" ? video.supports_auto_ratio : video.ratios.includes(params.aspect_ratio);
  return (
    <div className="field size-field">
      <select aria-label="分辨率档" value={params.resolution} disabled={locked} onChange={(e) => patch({ resolution: e.target.value })}>
        {!resSupported && <option value={params.resolution}>{params.resolution}（不支持）</option>}
        {video.resolutions.map((res) => (
          <option key={res} value={res}>
            {res}
          </option>
        ))}
      </select>
      <select aria-label="宽高比" value={params.aspect_ratio} disabled={locked} onChange={(e) => patch({ aspect_ratio: e.target.value })}>
        {video.supports_auto_ratio && <option value="auto">{autoRatioText}</option>}
        {!ratioSupported && <option value={params.aspect_ratio}>{params.aspect_ratio}（不支持）</option>}
        {video.ratios.map((ratio) => (
          <option key={ratio} value={ratio}>
            {ratio}
          </option>
        ))}
      </select>
    </div>
  );
}

function VideoDurationField({
  duration,
  rule,
  locked,
  onChange,
}: {
  duration: VideoDuration;
  rule: VideoCapability["duration"];
  locked: boolean;
  onChange: (duration: VideoDuration) => void;
}) {
  return (
    <div className="field video-duration-field">
      <span className="field-label">时长</span>
      <div className="video-duration-presets">
        {rule.presets.map((sec) => (
          <button
            key={sec}
            type="button"
            className={`video-duration-preset ${duration === sec ? "active" : ""}`}
            aria-pressed={duration === sec}
            disabled={locked}
            onClick={() => onChange(sec)}
          >
            {sec}s
          </button>
        ))}
        {rule.supports_auto && (
          <button
            type="button"
            className={`video-duration-preset ${duration === "auto" ? "active" : ""}`}
            aria-pressed={duration === "auto"}
            disabled={locked}
            onClick={() => onChange("auto")}
          >
            自动
          </button>
        )}
      </div>
      <VideoDurationInput value={duration} min={rule.min} max={rule.max} disabled={locked} onCommit={onChange} />
      <span className="muted small">秒</span>
    </div>
  );
}

function VideoAudioToggle({ audio, locked, onChange }: { audio: boolean; locked: boolean; onChange: (audio: boolean) => void }) {
  return (
    <div className="toggles">
      <label>
        <input type="checkbox" aria-label="原生音频" checked={audio} disabled={locked} onChange={(e) => onChange(e.target.checked)} />
        原生音频
      </label>
    </div>
  );
}

interface VideoParamsFieldsProps {
  node: TaskNode;
  video: VideoCapability;
  hasImages: boolean;
  locked: boolean;
  speed?: VideoSpeedControl | null;
  apply: (change: BoardChange) => void;
  onSwitchMode: (mode: VideoInputMode) => void;
}

export function VideoParamsFields({ node, video, hasImages, locked, speed, apply, onSwitchMode }: VideoParamsFieldsProps) {
  const params: VideoParams = node.video ?? defaultVideoParams(video);
  const patch = (next: Partial<VideoParams>) => apply({ kind: "setVideoParams", taskId: node.id, patch: next });

  return (
    <div className="video-params nodrag">
      {speed && <VideoSpeedField speed={speed} locked={locked} />}
      <VideoModeField mode={params.mode} workflows={video.workflows} locked={locked} onSwitchMode={onSwitchMode} />
      <VideoSizeFields params={params} video={video} hasImages={hasImages} locked={locked} patch={patch} />
      <VideoDurationField duration={params.duration} rule={video.duration} locked={locked} onChange={(duration) => patch({ duration })} />
      {isSupported(video.audio.supported) && (
        <VideoAudioToggle audio={params.audio} locked={locked} onChange={(audio) => patch({ audio })} />
      )}
    </div>
  );
}
