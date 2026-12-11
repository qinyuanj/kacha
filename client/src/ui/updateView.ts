// 更新提示条、工具栏入口与面板视图逻辑。
import { autoInstallText, type AutoInstallView } from "../core/updateAutoInstall";
import { canCheck, canInstall, progressText, updateText, type UpdatePhase, type UpdateSnapshot } from "../core/update";

const VISIBLE_PHASES: ReadonlySet<UpdatePhase> = new Set(["available", "downloading", "ready", "installing"]);
const TONE: Record<UpdatePhase, UpdateButtonTone> = {
  disabled: "neutral", idle: "neutral", checking: "neutral", up_to_date: "neutral",
  available: "action", downloading: "action", ready: "action", installing: "action", error: "neutral",
};

export interface UpdateStatusView { visible: boolean; phase: UpdatePhase; text: string; canDefer: boolean }
export type UpdateButtonTone = "neutral" | "action";
export interface UpdateButtonView { label: string; tone: UpdateButtonTone; status: string }
export interface UpdateSectionView {
  status: string; canCheck: boolean; canInstall: boolean; progress: string;
  current: string; version: string; preparing: boolean; prepareError: string;
}

export const updateStatusView = ({ snapshot, auto }: { snapshot: UpdateSnapshot; auto: AutoInstallView }): UpdateStatusView => ({
  visible: VISIBLE_PHASES.has(snapshot.phase),
  phase: snapshot.phase,
  text: autoInstallText(auto, snapshot),
  canDefer: auto.counting,
});

export const updateSectionView = ({ snapshot, preparing, prepareError }: { snapshot: UpdateSnapshot; preparing: boolean; prepareError: string }): UpdateSectionView => ({
  status: updateText(snapshot),
  canCheck: canCheck(snapshot) && !preparing,
  canInstall: canInstall(snapshot) && !preparing,
  progress: progressText(snapshot),
  current: snapshot.current,
  version: snapshot.version,
  preparing,
  prepareError,
});

export const updateButtonView = (snapshot: UpdateSnapshot, currentVersion: string, updateEnabled: boolean): UpdateButtonView => ({
  label: currentVersion,
  tone: updateEnabled ? TONE[snapshot.phase] : "neutral",
  status: updateEnabled ? updateText(snapshot) : "自动更新尚不可用",
});
