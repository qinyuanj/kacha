import { createContext, useEffect, useMemo, useState } from "react";
import type { Board, PortRef, VideoInputMode } from "../core/board";
import type { CapabilityTable, ModelCapability } from "../core/capabilities";
import type { BoardAction, MenuTarget } from "../core/contextMenu";
import type { BoardChange, EditResult } from "../core/edit";
import type { NodeImage } from "../core/graph";
import type { NodeRunState } from "../core/runner";
import type { AvailableSourceModel } from "../core/settings";
import { createInterruptedLog, interruptedCandidates, storedStatuses, type AwaitingResumePredicate } from "../core/submission";
import type { TaskFs } from "../core/taskDir";
import type { ImageInfo, ShellPort } from "../shell/port";
import { useShell } from "./shell";
import { useRequiredContext } from "./shell";
import { CACHE_CAPACITY, createImageInfoCache, setBounded } from "./imageInfoCache";

export interface BoardActions {
  table: CapabilityTable;
  userRoot: string;
  availableModels: ModelCapability[];
  /** 多来源模式下的来源限定选项；旧测试/调用方不提供时按 availableModels 展示。 */
  availableSourceModels?: AvailableSourceModel[];
  /** 本机收藏的完整来源模型标识；不可用来源的收藏仍保留，由模型选择器按候选隐藏。 */
  favoriteModels?: readonly string[];
  onToggleFavoriteModel?: (favoriteId: string) => void;
  concurrency: number;
  apply: (change: BoardChange) => EditResult | null;
  switchModel: (taskId: string, model: string) => void;
  switchVideoMode: (taskId: string, mode: VideoInputMode) => void;
  continueEditing: (nodeId: string, sourceLayer?: number | null, at?: { x: number; y: number }) => void;
  addAsReference: (resultId: string, sourceLayer?: number | null) => void;
  generateVariant: (resultId: string) => void;
  relocate: (nodeId: string, mode: "pick" | "search") => void;
  previewNode: (nodeId: string) => void;
  editRegion: (taskId: string, ref: { from: PortRef; to: PortRef }) => void;
  /** 图片节点入口：按 7 种前置状态直达框选 / 自动建任务连线 / 给出原因。 */
  startRegionEdit: (nodeId: string) => void;
  /** 预览弹窗保存区域后触发，驱动关联提示词的「区域N」芯片脉冲提示。 */
  onRegionSaved?: (taskId: string) => void;
  perform: (action: BoardAction, target: MenuTarget, at?: { x: number; y: number }) => void;
  setPromptDraft: (promptId: string, text: string | null) => void;
  takePromptFocus: (promptId: string) => boolean;
}

export const BoardContext = createContext<BoardActions | null>(null);

export function useBoardActions(): BoardActions {
  return useRequiredContext(BoardContext, "BoardContext 未提供");
}

const imageInfoCache = createImageInfoCache();

export function useImageInfo(absPath: string | null): ImageInfo | null | undefined {
  const port = useShell();
  const [info, setInfo] = useState<ImageInfo | null | undefined>(undefined);
  useEffect(() => {
    if (absPath === null) return setInfo(undefined);
    let alive = true;
    void imageInfoCache.read(port.files.inspectImage, absPath).then((value) => alive && setInfo(value));
    return () => {
      alive = false;
    };
  }, [absPath]);
  return info;
}

export function primeImageInfo(absPath: string, info: ImageInfo): void {
  imageInfoCache.prime(absPath, info);
}

export function knownImageInfo(absPath: string): ImageInfo | undefined {
  return imageInfoCache.known(absPath);
}

export function useImageInfos(absPaths: string[]): ReadonlyMap<string, ImageInfo | null> {
  const port = useShell();
  const [infos, setInfos] = useState<ReadonlyMap<string, ImageInfo | null>>(new Map());
  const signature = JSON.stringify(absPaths);
  useEffect(() => {
    let alive = true;
    const unique = [...new Set(absPaths)];
    void Promise.all(unique.map(async (abs) => [abs, await imageInfoCache.read(port.files.inspectImage, abs)] as const)).then(
      (entries) => alive && setInfos(new Map(entries)),
    );
    return () => {
      alive = false;
    };
  }, [signature]);
  return infos;
}

export function useMissingImages(images: readonly NodeImage[], imageInfos: ReadonlyMap<string, ImageInfo | null>): ReadonlySet<string> {
  return useMemo(() => {
    const missing = new Set<string>();
    for (const { key, absPath } of images) {
      if (imageInfos.get(absPath) === null) missing.add(key);
    }
    return missing;
  }, [images, imageInfos]);
}

const fileRecheckListeners = new Set<() => void>();

/** 视频等非图片资产重新定位后触发一次存在性复查（同路径修复时 signature 不变也能清掉缺失占位）。 */
export function notifyFileRelocated(): void {
  for (const fn of fileRecheckListeners) fn();
}

/** 非图片结果（如视频）按文件存在性判活，旁路 inspectImage 避免将合法媒体误判为缺图。 */
export function useMissingFiles(files: readonly NodeImage[]): ReadonlySet<string> {
  const port = useShell();
  const [missing, setMissing] = useState<ReadonlySet<string>>(() => new Set());
  const [rev, setRev] = useState(0);
  useEffect(() => {
    const bump = () => setRev((n) => n + 1);
    fileRecheckListeners.add(bump);
    return () => {
      fileRecheckListeners.delete(bump);
    };
  }, []);
  const signature = JSON.stringify(files);
  useEffect(() => {
    if (files.length === 0) {
      setMissing((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }
    let alive = true;
    void Promise.all(
      files.map(async ({ key, absPath }) => ((await port.files.isFile(absPath).catch(() => false)) ? null : key)),
    ).then((keys) => {
      if (alive) setMissing(new Set(keys.filter((k): k is string => k !== null)));
    });
    return () => {
      alive = false;
    };
  }, [signature, rev]);
  return missing;
}

const fileReads = new Map<string, Promise<Uint8Array>>();
export function cachedReadFs(
  taskFs: Pick<TaskFs, "readFile">,
  cache: Map<string, Promise<Uint8Array>> = fileReads,
  capacity = CACHE_CAPACITY,
): Pick<TaskFs, "readFile"> {
  return {
    readFile: (path) => {
      let pending = cache.get(path);
      if (!pending) {
        pending = taskFs.readFile(path);
        setBounded(cache, path, pending, capacity);
        void pending.catch(() => cache.delete(path));
      }
      return pending;
    },
  };
}

const interruptedLog = createInterruptedLog();

/** 读结局 / remote.json 与检查视频成片存在性的统一端口封装。 */
export function storedStatusFs(port: Pick<ShellPort, "core" | "files">) {
  return {
    ...cachedReadFs(port.core.taskFs),
    isFile: (abs: string) => port.files.isFile(abs).catch(() => false),
  };
}

export function useStoredStatuses(
  board: Board,
  boardFile: string,
  userRoot: string,
  handled: ReadonlySet<string>,
  apiKeyConfigured = true,
  awaitingResume?: AwaitingResumePredicate,
  resumeConfigSignature = "",
): ReadonlyMap<string, NodeRunState> {
  const port = useShell();
  const [statuses, setStatuses] = useState<ReadonlyMap<string, NodeRunState>>(new Map());
  const signature = JSON.stringify([userRoot, boardFile, apiKeyConfigured, resumeConfigSignature, interruptedCandidates(board, handled)]);
  useEffect(() => {
    let alive = true;
    void storedStatuses(storedStatusFs(port), board, handled, userRoot, boardFile, { apiKeyConfigured, ...(awaitingResume ? { awaitingResume } : {}) }).then(({ statuses, interruptedEvents }) => {
      for (const event of interruptedLog.take(interruptedEvents)) port.ui.log("task", { ...event });
      if (alive) setStatuses(statuses);
    }, () => {
    });
    return () => {
      alive = false;
    };
  }, [signature, awaitingResume]);
  return statuses;
}
