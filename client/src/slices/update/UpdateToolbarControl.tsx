import { useOptionalUpdateView } from "./context";
import { updateButtonView, updateToolbarView } from "./updateView";
import type { UpdatePhase } from "./update";

function installLabel(preparing: boolean, phase: UpdatePhase): string {
  if (preparing) return "准备中…";
  return phase === "installing" ? "安装中…" : "下载并安装";
}

/** 顶栏版本入口自包含：直接读取更新切片，不再由 AppShell 透传状态与回调。 */
export function UpdateToolbarControl() {
  const update = useOptionalUpdateView();
  if (!update) return null;
  const { snapshot, state, version, enabled } = update;
  if (!version) return null;
  const view = updateToolbarView({
    snapshot,
    preparing: state.preparing,
    prepareError: state.prepareError,
    installError: state.installError,
    updateEnabled: enabled,
  });
  const button = updateButtonView(snapshot, version, enabled);
  const accessibleName = `当前版本 ${version}，${button.status}，查看更新说明`;

  return (
    <div className="topbar-update" aria-label="更新入口">
      <button
        className={`topbar-button topbar-version topbar-update-btn topbar-update-${button.tone}`}
        onClick={update.openChangelog}
        aria-haspopup="dialog"
        aria-label={accessibleName}
        title={accessibleName}
        data-update-tone={button.tone}
      >
        {button.label}
      </button>
      {view.showInstall && (
        <button
          className="topbar-button topbar-update-install"
          onClick={() => void update.install()}
          disabled={!view.canInstall}
        >
          {installLabel(state.preparing, snapshot.phase)}
        </button>
      )}
      {view.reason && <span className="topbar-update-error">{view.reason}</span>}
      {view.manualUrl && (
        <button className="topbar-button topbar-update-manual" onClick={() => update.openExternal(view.manualUrl)}>
          手动下载
        </button>
      )}
    </div>
  );
}
