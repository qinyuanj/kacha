// 反馈与诊断窄端口唯一主契约：同一套参数化断言分别驱动桌面生产适配器与切片内存同形适配器。
import { createDesktopDiagnosticsHarness, createDesktopFeedbackHarness } from "./desktopFeedbackHarness";
import { createFakeDiagnosticsHarness, createFakeFeedbackHarness } from "../../slices/feedback/testing/fakeFeedbackPort";
import { feedbackDiagnosticsPortContract, feedbackPortContract } from "../../slices/feedback/testing/feedbackPortContract";

feedbackPortContract("桌面生产适配器", createDesktopFeedbackHarness);
feedbackPortContract("内存同形适配器", createFakeFeedbackHarness);
feedbackDiagnosticsPortContract("桌面生产适配器", createDesktopDiagnosticsHarness);
feedbackDiagnosticsPortContract("内存同形适配器", createFakeDiagnosticsHarness);
