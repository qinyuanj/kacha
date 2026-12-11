import { useShell } from "./shell";
import { updateButtonView } from "./updateView";
import { updateSectionView } from "./updateView";
import type { UpdateControl } from "./useUpdate";
import type { UpdatePhase } from "../core/update";

export type UpdateToolbarControlProps = UpdateControl & {
  version: string;
  onOpenChangelog(): void;
};

const UPDATE_PHASES: ReadonlySet<UpdatePhase> = new Set(["available", "downloading", "ready", "installing"]);

const VISIBLE_STATUS_PHASES: ReadonlySet<UpdatePhase> = new Set(["downloading", "ready", "installing"]);

function hasUpdate(phase: UpdatePhase): boolean {
  return UPDATE_PHASES.has(phase);
}

function installLabel(preparing: boolean, phase: UpdatePhase): string {
  if (preparing) return "准备中…";
  return phase === "installing" ? "安装中…" : "下载并安装";
}

function errorText(error: string, prepareError: string): string {
  if (prepareError) return prepareError;
  return error;
}

export function UpdateToolbarControl({
  snapshot,
  state,
  install,
  version,
  onOpenChangelog,
}: UpdateToolbarControlProps) {
  const port = useShell();
  const updateEnabled = Boolean(port.features.update);

  const view = updateSectionView({ snapshot, preparing: state.preparing, prepareError: state.prepareError || state.installError });
  const button = updateButtonView(snapshot, version, updateEnabled);
  const failed = snapshot.phase === "error";
  const reason = errorText(failed ? snapshot.error : "", view.prepareError);
  const visibleStatus = updateEnabled && VISIBLE_STATUS_PHASES.has(snapshot.phase) ? view.status : "";
  const accessibleName = `当前版本 ${version}，${button.status}，查看更新说明`;

  return (
    <div className="topbar-update" aria-label="更新入口">
      <button
        className={`topbar-button topbar-version topbar-update-btn topbar-update-${button.tone}`}
        onClick={onOpenChangelog}
        aria-haspopup="dialog"
        aria-label={accessibleName}
        title={accessibleName}
        data-update-tone={button.tone}
      >
        {version}
      </button>
      {visibleStatus && <span className="topbar-update-status">{visibleStatus}</span>}
      {updateEnabled && hasUpdate(snapshot.phase) && (
        <button
          className="topbar-button topbar-update-install"
          onClick={() => void install()}
          disabled={!view.canInstall || state.preparing}
        >
          {installLabel(state.preparing, snapshot.phase)}
        </button>
      )}
      {reason && <span className="topbar-update-error">{reason}</span>}
    </div>
  );
}
