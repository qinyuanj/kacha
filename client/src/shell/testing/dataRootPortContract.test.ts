// 同一套 DataRootStore 共享契约分别驱动桌面生产适配器与独立内存同形适配器。
import { createDesktopDataRootHarness } from "./desktopDataRootHarness";
import { createFakeDataRootStore } from "../../slices/dataRoot/testing/fakeDataRootStore";
import { dataRootPortContract } from "../../slices/dataRoot/testing/dataRootPortContract";

dataRootPortContract("桌面生产适配器", () => createDesktopDataRootHarness());
dataRootPortContract("内存同形适配器", () => createFakeDataRootStore());
