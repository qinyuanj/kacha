// 同一套 UpdateShellPort 共享契约分别驱动桌面生产适配器与独立内存同形适配器。
import { createDesktopUpdateHarness } from "./desktopUpdateHarness";
import { createFakeUpdateShellPort } from "../../slices/update/testing/fakeUpdatePort";
import { disabledUpdatePortContract, updatePortContract } from "../../slices/update/testing/updatePortContract";

updatePortContract("桌面生产适配器", () => createDesktopUpdateHarness());
updatePortContract("内存同形适配器", () => createFakeUpdateShellPort());
disabledUpdatePortContract("桌面生产适配器", () => createDesktopUpdateHarness({ enabled: false }));
disabledUpdatePortContract("内存同形适配器", () => createFakeUpdateShellPort({ enabled: false }));
