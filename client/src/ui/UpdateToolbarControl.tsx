import { useShell } from "./shell";
import { updateButtonView, updateToolbarView } from "./updateView";
import type { UpdateControl } from "./useUpdate";
import type { UpdatePhase } from "../core/update";

export type UpdateToolbarControlProps = UpdateControl & {
  version: string;
  onOpenChangelog(): void;
};

function installLabel(preparing: boolean, phase: UpdatePhase): string {
  if (preparing) return "准备中…";
  return phase === "installing" ? "安装中…" : "下载并安装";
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

  const view = updateToolbarView({
    snapshot,
    preparing: state.preparing,
    prepareError: state.prepareError,
    installError: state.installError,
    updateEnabled,
  });
  const button = updateButtonView(snapshot, version, updateEnabled);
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
      {view.statusText && <span className="topbar-update-status">{view.statusText}</span>}
      {view.showInstall && (
        <button
          className="topbar-button topbar-update-install"
          onClick={() => void install()}
          disabled={!view.canInstall}
        >
          {installLabel(state.preparing, snapshot.phase)}
        </button>
      )}
      {view.reason && <span className="topbar-update-error">{view.reason}</span>}
      {view.manualUrl && (
        <button className="topbar-button topbar-update-manual" onClick={() => port.ui.openExternal(view.manualUrl)}>
          手动下载
        </button>
      )}
    </div>
  );
}
