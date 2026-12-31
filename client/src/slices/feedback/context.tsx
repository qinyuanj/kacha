// 反馈与排障切片的 React 上下文：工作台在根部注入窄端口与只读上下文，顶栏触发、弹窗、我的反馈与设置分区共享同一状态。
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { FeedbackDiagnosticsPort, FeedbackMediaPort, FeedbackPort } from "./ports";
import { useFeedbackReceipts, type FeedbackReceiptsControl } from "./useFeedbackReceipts";

export interface FeedbackViewValue {
  readonly feedback: FeedbackPort;
  readonly diagnostics: FeedbackDiagnosticsPort;
  readonly media: FeedbackMediaPort;
  readonly openExternal: (url: string) => void;
  readonly enabled: boolean;
  readonly version: string;
  readonly build: string;
  readonly boardName: string;
  readonly open: boolean;
  readonly receipts: FeedbackReceiptsControl;
  openDialog(): void;
  closeDialog(): void;
}

export interface FeedbackProviderProps {
  readonly feedback: FeedbackPort;
  readonly diagnostics: FeedbackDiagnosticsPort;
  readonly media: FeedbackMediaPort;
  readonly openExternal: (url: string) => void;
  readonly enabled: boolean;
  readonly version: string;
  readonly build: string;
  readonly boardName: string;
  readonly initialOpen?: boolean;
  readonly autoPoll?: boolean;
  readonly children: ReactNode;
}

const FeedbackContext = createContext<FeedbackViewValue | null>(null);

export function FeedbackProvider({
  feedback, diagnostics, media, openExternal, enabled, version, build, boardName,
  initialOpen = false, autoPoll = true, children,
}: FeedbackProviderProps) {
  const [open, setOpen] = useState(initialOpen);
  const receipts = useFeedbackReceipts(feedback, { enabled, auto: autoPoll });
  const activateReceipts = receipts.activate;
  const openDialog = useCallback(() => {
    setOpen(true);
    activateReceipts();
  }, [activateReceipts]);
  const closeDialog = useCallback(() => { setOpen(false); }, []);
  const value = useMemo<FeedbackViewValue>(() => ({
    feedback, diagnostics, media, openExternal, enabled, version, build, boardName, open, receipts, openDialog, closeDialog,
  }), [feedback, diagnostics, media, openExternal, enabled, version, build, boardName, open, receipts, openDialog, closeDialog]);
  return <FeedbackContext.Provider value={value}>{children}</FeedbackContext.Provider>;
}

export function useOptionalFeedbackView(): FeedbackViewValue | null {
  return useContext(FeedbackContext);
}

function requireFeedbackProvider(): never {
  throw new Error("FeedbackProvider 未提供");
}

export function useFeedbackView(): FeedbackViewValue {
  return useOptionalFeedbackView() ?? requireFeedbackProvider();
}
