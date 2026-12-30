// 同一套 ModelSourcesPort 共享契约分别驱动桌面生产适配器与独立内存同形适配器。
import { createDesktopModelSourcesHarness } from "./desktopModelSourcesHarness";
import { createFakeModelSourcesPort } from "../../slices/modelSources/testing/fakeModelSourcesPort";
import { modelSourcesPortContract } from "../../slices/modelSources/testing/modelSourcesPortContract";

modelSourcesPortContract("桌面生产适配器", () => createDesktopModelSourcesHarness());
modelSourcesPortContract("内存同形适配器", () => createFakeModelSourcesPort({ now: () => new Date("2026-12-30T12:00:00.000Z") }));
