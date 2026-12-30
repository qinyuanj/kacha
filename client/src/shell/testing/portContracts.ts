import { describe, expect, it, vi } from "vitest";
import { base64Of } from "../../core/base64";
import { PNG_1X1 } from "../../core/testing/png";
import type {
  DesktopBridge, DesktopClipboardBridge, DesktopDataRootBridge, DesktopDiagnosticsBridge,
  DesktopFeedbackBridge, DesktopGatewayBridge, DesktopInfo, DesktopLocalBridge,
  DesktopPackBridge, DesktopUpdateBridge, DesktopUsageBridge,
} from "../desktop";
import type { ShellPort } from "../port";
import { FEEDBACK_CONTRIBUTORS } from "./feedbackContract";

const OK = { ok: true, kind: "", message: "", version: "v1" };
export const TEST_INFO: DesktopInfo = { version: "1.8.6", user_data_root: "C:/data", board_root: "C:/data/画板", features: { update: true, feedback: true } };

export function makeBridge(overrides: Partial<DesktopBridge> = {}): DesktopBridge {
  const local: DesktopLocalBridge = {
    readBoard: vi.fn(async () => ({ main: "{}", bak: null, version: "v1" })),
    writeBoard: vi.fn(async () => OK),
    listBoardNames: vi.fn(async () => ["a.ugcboard.json"]),
    listBoards: vi.fn(async () => ({ boards: [{ name: "a.ugcboard.json", path: "画板/a.ugcboard.json", archived: false, bytes: 10 }], slots: { used: 1, total: 20 }, size_lines: { warn: 1, alert: 2 } })),
    renameBoard: vi.fn(async () => OK),
    renameBoardText: vi.fn(async () => OK),
    deleteBoard: vi.fn(async () => OK),
    archiveBoard: vi.fn(async () => OK),
    unarchiveBoard: vi.fn(async () => OK),
    readFile: vi.fn(async () => base64Of(PNG_1X1)),
    pickImages: vi.fn(async () => [{ name: "a.png", data: base64Of(PNG_1X1) }]),
    pickVideo: vi.fn(async () => ({ ...OK, path: "导入参考图/v.mp4", name: "v.mp4", sha256: "sha-v" })),
    writeNewFileBase64: vi.fn(async () => OK),
    saveCopyAs: vi.fn(async () => OK),
    saveResult: vi.fn(async () => OK),
    openTaskDir: vi.fn(async () => OK),
    isFile: vi.fn(async () => true),
    listDir: vi.fn(async () => [{ name: "x.png", is_dir: false }]),
    fileSha256: vi.fn(async () => "sha1"),
    inspectImage: vi.fn(async () => ({ sha256: "s", bytes: 10, width: 1, height: 1, format: "png", has_alpha: false })),
    readSettings: vi.fn(async (): Promise<string | null> => null),
    writeSettings: vi.fn(async () => OK),
    readUiState: vi.fn(async () => '{"active_board":null}'),
    writeUiState: vi.fn(async () => OK),
    readModelsCache: vi.fn(async (): Promise<string | null> => null),
    writeModelsCache: vi.fn(async () => OK),
    readCapabilityOverride: vi.fn(async (): Promise<string | null> => null),
  };
  const clipboard: DesktopClipboardBridge = {
    read: vi.fn(async () => ({ kind: "text", text: "hi", images: [], reason: "", formats: [] })),
    copyImage: vi.fn(async () => ({ ok: true, kind: "", message: "", bytes: 8 })),
    writeText: vi.fn(async () => ({ ok: true, kind: "", message: "" })),
  };
  const pack: DesktopPackBridge = {
    pick: vi.fn(async () => ""),
    start: vi.fn(async () => ({ ok: true, kind: "", step: "", message: "" })),
    snapshot: vi.fn(async () => ({ running: false, progress: { step: "", done: 0, total: 0, detail: "", bytes_done: 0, bytes_total: 0 }, outcome: null })),
    cancel: vi.fn(async () => undefined),
    pickExport: vi.fn(async () => ({ path: "", overwrite: false })),
    facts: vi.fn(async () => []),
    exportPack: vi.fn(async () => ({ ok: true, kind: "", step: "", message: "" })),
    exportSnapshot: vi.fn(async () => ({ running: false, progress: { step: "", done: 0, total: 0, detail: "", bytes_done: 0, bytes_total: 0 }, outcome: null })),
    cancelExport: vi.fn(async () => undefined),
  };
  const gateway: DesktopGatewayBridge = {
    request: vi.fn(async () => ({ status: 200, headers: { "Content-Type": "application/json" }, body: '{"ok":true}' })),
    requestForSource: vi.fn(async () => ({ status: 200, headers: { "Content-Type": "application/json" }, body: '{"ok":true}' })),
    requestForFrozenSource: vi.fn(async () => ({ status: 200, headers: { "Content-Type": "application/json" }, body: '{"ok":true}' })),
    downloadToFile: vi.fn(async () => ({ ok: true, kind: "", message: "", status: 200, bytes: 1024, format: "mp4" })),
    cancelDownload: vi.fn(async () => true),
    hasApiKey: vi.fn(async () => true),
    sourceCredentialRevision: vi.fn(async (prefix: string) => `rev-${prefix}`),
    writeApiKeyForSource: vi.fn(async () => undefined),
    deleteApiKeyForSource: vi.fn(async () => undefined),
    applySourceSettings: vi.fn(async (req) => ({
      settings_written: req.write_settings,
      configured: Object.fromEntries(req.prefixes.map((p: string) => [p, true])),
      revisions: Object.fromEntries(req.prefixes.map((p: string) => [p, `rev-${p}`])),
    })),
  };
  const diagnostics: DesktopDiagnosticsBridge = {
    log: vi.fn(),
    export: vi.fn(async () => ({ ok: true, kind: "", message: "", bytes: 42 })),
    pack: vi.fn(async () => ({ ok: true, kind: "saved", name: "diag.zip", data: "UEs=", bytes: 3 })),
  };
  const usage: DesktopUsageBridge = {
    usage: vi.fn(async () => ({ total_bytes: 10, boards_bytes: 5, meta_bytes: 5, last_access: 1, by_date: [], unreferenced: [], unreadable_board: null, limit_bytes: 100, limit_level: "warn" as const })),
    cleanup: vi.fn(async () => ({ ok: true, kind: "", message: "", moved: [], skipped: [], failed: [] })),
    setLimit: vi.fn(async () => ({ ok: true, kind: "", message: "" })),
    recycle: vi.fn(async () => []),
    restore: vi.fn(async () => ({ ok: true, kind: "", message: "" })),
    purgeExpired: vi.fn(async () => ({ ok: true, kind: "", message: "" })),
  };
  const update: DesktopUpdateBridge = {
    status: vi.fn(async () => ({ phase: "idle", current: "1.8.6", version: "", notes: "", page_url: "", downloaded: 0, total: 0, verified: false, installable: false, error: "", checked_at: "" })),
    check: vi.fn(async () => undefined),
    install: vi.fn(async () => undefined),
  };
  const dataRoot: DesktopDataRootBridge = {
    status: vi.fn(async () => ({ root: "C:/data", moving: false, done: 0, total: 0 })),
    pick: vi.fn(async () => "D:/new"),
    move: vi.fn(async () => ({ ok: true, kind: "", message: "", root: "D:/new", files: 2, bytes: 10 })),
  };
  const feedback: DesktopFeedbackBridge = {
    send: vi.fn(async () => ({ ok: true, kind: "ok" as const, message: "ok", number: 1, url: "http://x" })),
    authStatus: vi.fn(async () => ({ authorized: true, pending: false, message: "" })),
    authStart: vi.fn(async () => ({ ok: true, url: "http://auth", message: "" })),
    authReset: vi.fn(async () => undefined),
    contributors: vi.fn(async () => [...FEEDBACK_CONTRIBUTORS]),
    listMine: vi.fn(async () => ({ ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false, items: [], unread_count: 0, needs_info_count: 0 })),
    thread: vi.fn(async (number: number) => ({ ok: true, kind: "ok", message: "", number, title: "", body: "", html_url: "", status: "queued", status_label: "排队处理中", created_at: "", updated_at: "", comments: [] })),
    markRead: vi.fn(async () => undefined),
  };
  return { info: async () => TEST_INFO, setTheme: vi.fn(async () => undefined), local, clipboard, pack, gateway, diagnostics, usage, update, dataRoot, feedback, ...overrides };
}

export interface BoardStoreHarness {
  port: ShellPort;
  /** 预置的画板路径；正文固定为「原内容」。 */
  boardPath: string;
}

/** 真实桌面端口与内存替身共用：写盘冲突是返回值，不是空成功。 */
export function boardStoreContract(name: string, createHarness: () => Promise<BoardStoreHarness> | BoardStoreHarness): void {
  describe(`${name} 的 BoardStore 共享契约`, () => {
    it("只新建：目标已存在就拒绝，原内容不被覆盖", async () => {
      const { port, boardPath } = await createHarness();
      await expect(port.board.write(boardPath, "新内容", { createOnly: true })).rejects.toMatchObject({ kind: "alreadyExists" });
      expect((await port.board.read(boardPath)).main).toBe("原内容");
    });

    it("版本不符报 conflict，不覆盖", async () => {
      const { port, boardPath } = await createHarness();
      await expect(port.board.write(boardPath, "新内容", { version: "stale" })).rejects.toMatchObject({ kind: "conflict" });
      expect((await port.board.read(boardPath)).main).toBe("原内容");
    });

    // 带版本写时主文件不在：真实壳报 missing、不凭空建出画板（localstore.go:343），替身必须同判据。
    it("带版本写一个不存在的画板：报 missing，不凭空建出来", async () => {
      const { port, boardPath } = await createHarness();
      const absent = boardPath + ".absent";
      await expect(port.board.write(absent, "内容", { version: "任意" })).rejects.toMatchObject({ kind: "missing" });
      expect((await port.board.read(absent)).main).toBeNull();
    });

    // 版本号就是内容字节的 sha256（desktop/internal/localstore/localstore.go:358 返回
    // hashOf([]byte(text))，ReadBoard 也按文件字节算）。客户端保存后按同一摘要回写版本，
    // 所以两侧都必须让「第一次写入读回的版本」能直接用作「第二次写入」的版本（#225）。
    //
    // 期望值是**字面摘要**，由独立工具算出（sha256sum 与 Python hashlib 一致），不经被测的
    // sha256Hex：两侧若用同一函数重算期望值，大写、带前缀这类形状缺陷会被一起放过。
    const FIRST_TEXT = '{"format_version":2,"nodes":[]}';
    const FIRST_DIGEST = "7a84bb239f6af54e1990a3618e87c7a3ece9b9f59564c6c8adbaf6dc2e83ba6a";
    it("连续两次写入同一画板不判冲突：读回的版本就是内容字节的摘要", async () => {
      const { port, boardPath } = await createHarness();
      await port.board.write(boardPath, FIRST_TEXT);
      expect((await port.board.read(boardPath)).version).toBe(FIRST_DIGEST);
      await port.board.write(boardPath, "第二次写入", { version: FIRST_DIGEST });
      expect((await port.board.read(boardPath)).main).toBe("第二次写入");
    });
  });
}

export interface FileStoreHarness {
  port: ShellPort;
  /** 可新建的文件路径、父目录与期望字节；harness 负责两侧同样为空。 */
  filePath: string;
  fileDir: string;
  bytes: Uint8Array;
}

/** 真实桌面端口与内存替身共用：写、读、isFile、listDir 指向同一份文件事实。 */
export function fileStoreContract(name: string, createHarness: () => Promise<FileStoreHarness> | FileStoreHarness): void {
  describe(`${name} 的 FileStore 共享契约`, () => {
    it("写新文件后读回字节，isFile 与 listDir 认得它", async () => {
      const { port, filePath, fileDir, bytes } = await createHarness();
      await port.files.writeNewFile(filePath, bytes);
      expect(await port.files.readFile(filePath)).toEqual(bytes);
      expect(await port.files.isFile(filePath)).toBe(true);
      expect((await port.files.listDir(fileDir)).map((e) => e.name)).toContain(filePath.split("/").at(-1));
    });
  });
}

export interface DownloadToFileHarness {
  port: ShellPort;
  targetPath: string;
}

/** 真实桌面端口与内存替身共用：流式下载落盘到任务目录、不覆盖已有文件、支持信号取消。 */
export function downloadToFileContract(name: string, createHarness: () => Promise<DownloadToFileHarness> | DownloadToFileHarness): void {
  describe(`${name} 的流式下载共享契约`, () => {
    it("成功落盘后 isFile 认得它，重复写入报 alreadyExists，预取消报 cancelled", async () => {
      const { port, targetPath } = await createHarness();
      const res = await port.core.runDeps.downloadToFile({ url: "https://cdn.example/video.mp4", targetPath });
      expect(res.bytes).toBeGreaterThan(0);
      expect(res.format).toBe("mp4");
      expect(res.status).toBe(200);
      expect(await port.files.isFile(targetPath)).toBe(true);

      await expect(port.core.runDeps.downloadToFile({ url: "https://cdn.example/video.mp4", targetPath }))
        .rejects.toMatchObject({ kind: "alreadyExists" });

      const aborted = new AbortController();
      aborted.abort();
      const cancelledPath = targetPath.replace(/result\.mp4$/, "cancelled.mp4");
      await expect(port.core.runDeps.downloadToFile({ url: "https://cdn.example/video.mp4", targetPath: cancelledPath, signal: aborted.signal }))
        .rejects.toMatchObject({ kind: "cancelled" });
      expect(await port.files.isFile(cancelledPath)).toBe(false);
    });
  });
}
