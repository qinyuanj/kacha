// 同一套 UsagePort 共享契约分别驱动桌面生产适配器与独立内存同形适配器。
import { createDesktopUsageHarness } from "./desktopUsageHarness";
import { createFakeUsagePort } from "../../slices/usage/testing/fakeUsagePort";
import { usagePortContract } from "../../slices/usage/testing/usagePortContract";

usagePortContract("桌面生产适配器", () => createDesktopUsageHarness());
usagePortContract("内存同形适配器", () => createFakeUsagePort());
