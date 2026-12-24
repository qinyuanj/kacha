import { autoInstallText, type AutoInstallView } from "../core/updateAutoInstall";
import { canCheck, canInstall, progressText, updateText, type UpdatePhase, type UpdateSnapshot } from "../core/update";

const VISIBLE_PHASES: ReadonlySet<UpdatePhase> = new Set(["available", "downloading", "ready", "installing"]);
const UPDATE_PHASES: ReadonlySet<UpdatePhase> = new Set(["available", "downloading", "ready", "installing"]);
const VISIBLE_STATUS_PHASES: ReadonlySet<UpdatePhase> = new Set(["downloading", "ready", "installing"]);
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

/**
 * 替换/检查失败后手动下载入口只指向桌面服务给出的可信发布页（page_url），且协议限 http(s)；
 * 绝不采用远端清单里的任意下载地址，也不接受 javascript:/file: 等危险协议。
 */
export const manualDownloadUrl = (snapshot: UpdateSnapshot, installError: string, preparing: boolean): string => {
  const failed = snapshot.phase === "error" || Boolean(installError || snapshot.error);
  if (preparing || !failed) return "";
  return /^https?:\/\//i.test(snapshot.page_url) ? snapshot.page_url : "";
};

export interface UpdateToolbarViewModel {
  showInstall: boolean;
  canInstall: boolean;
  statusText: string;
  reason: string;
  manualUrl: string;
}

export const updateToolbarView = (input: {
  snapshot: UpdateSnapshot;
  preparing: boolean;
  prepareError: string;
  installError: string;
  updateEnabled: boolean;
}): UpdateToolbarViewModel => {
  const { snapshot, preparing, prepareError, installError, updateEnabled } = input;
  const section = updateSectionView({ snapshot, preparing, prepareError: prepareError || installError });
  const failed = snapshot.phase === "error";
  return {
    showInstall: updateEnabled && UPDATE_PHASES.has(snapshot.phase),
    canInstall: section.canInstall,
    statusText: updateEnabled && VISIBLE_STATUS_PHASES.has(snapshot.phase) ? section.status : "",
    reason: prepareError || installError || (failed ? snapshot.error : ""),
    manualUrl: updateEnabled ? manualDownloadUrl(snapshot, installError, preparing) : "",
  };
};
