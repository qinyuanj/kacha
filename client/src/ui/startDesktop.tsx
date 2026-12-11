import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { selectShellPort } from "../shell/desktopBoot";
import { errorText } from "../core/errors";
import { applyMirroredTheme, themeStorage } from "../core/theme";
import { Root } from "./Root";
import { ShellProvider } from "./shell";

export async function startDesktop(element: HTMLElement): Promise<void> {
  applyMirroredTheme(document.documentElement, themeStorage());
  const root = createRoot(element);
  try {
    const port = await selectShellPort();
    port.ui.installInputTakeover();
    document.addEventListener("contextmenu", (event) => {
      if (!port.ui.isEditableTarget(event.target)) event.preventDefault();
    });
    root.render(<StrictMode><ShellProvider port={port}><Root /></ShellProvider></StrictMode>);
  } catch (error) {
    root.render(<div className="fatal" role="alert">无法启动 Kacha 桌面客户端：{errorText(error)}</div>);
  }
}
