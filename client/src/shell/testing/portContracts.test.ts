import { createDesktopPort, type DesktopFeedbackBridge, type DesktopLocalBridge } from "../desktop";
import { sha256Hex } from "../../core/sha256";
import { createFakePort } from "./fakePort";
import { boardStoreContract, downloadToFileContract, fileStoreContract, makeBridge, TEST_INFO } from "./portContracts";
import { FEEDBACK_CONTRIBUTORS, FEEDBACK_LIST, FEEDBACK_THREAD, feedbackPortContract, markFeedbackListRead } from "./feedbackContract";
import type { FeedbackListOutcome, FeedbackOutcome, FeedbackReadSpec, FeedbackSpec, FeedbackThreadOutcome } from "../port";

const BOARD_PATH = "C:/data/画板/共享.ugcboard.json";
const FILE_PATH = "C:/data/画板/任务/result.png";
const FILE_DIR = "C:/data/画板/任务";
const BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const digestOf = (text: string) => sha256Hex(new TextEncoder().encode(text));

function desktopHarness() {
  const boards = new Map<string, string>([[BOARD_PATH, "原内容"]]);
  const files = new Map<string, string>();
  const local = new Proxy({} as DesktopLocalBridge, {
    get: (_t, prop: string) => (...args: unknown[]) => {
      if (prop === "readBoard") {
        const text = boards.get(String(args[0]));
        return text === undefined ? Promise.resolve({ main: null, bak: null, version: null }) : digestOf(text).then((version) => ({ main: text, bak: null, version }));
      }
      if (prop === "writeBoard") {
        const [path, text, options] = args as [string, string, { create_only?: boolean; version?: string } | undefined];
        const found = boards.get(path);
        if (options?.create_only && found !== undefined) return Promise.resolve({ ok: false, kind: "alreadyExists", message: "目标已存在", version: "" });
        if (options?.version) {
          if (found === undefined) return Promise.resolve({ ok: false, kind: "missing", message: "画板不存在", version: "" });
          return digestOf(found).then((cur) =>
            cur === options.version
              ? digestOf(text).then((version) => { boards.set(path, text); return { ok: true, kind: "", message: "", version }; })
              : { ok: false, kind: "conflict", message: "版本不符", version: "" },
          );
        }
        return digestOf(text).then((version) => { boards.set(path, text); return { ok: true, kind: "", message: "", version }; });
      }
      if (prop === "writeNewFileBase64") { files.set(String(args[0]), String(args[1])); return Promise.resolve({ ok: true, kind: "", message: "", version: "" }); }
      if (prop === "readFile") return Promise.resolve(files.get(String(args[0])) ?? "");
      if (prop === "isFile") return Promise.resolve(files.has(String(args[0])));
      if (prop === "listDir") {
        const prefix = String(args[0]).replace(/\\/g, "/").replace(/\/+$/, "") + "/";
        return Promise.resolve([...files.keys()].filter((p) => p.startsWith(prefix)).map((p) => ({ name: p.slice(prefix.length), is_dir: false })));
      }
      return Promise.reject(new Error("未实现：" + prop));
    },
  });
  return createDesktopPort(makeBridge({
    local,
    gateway: {
      request: async () => ({ status: 200, headers: {}, body: "{}" }),
      requestForSource: async () => ({ status: 200, headers: {}, body: "{}" }),
      requestForFrozenSource: async () => ({ status: 200, headers: {}, body: "{}" }),
      downloadToFile: async (req) => {
        if (files.has(req.target_path)) return { ok: false, kind: "alreadyExists", message: "目标已存在" };
        files.set(req.target_path, "AAAAIGZ0eXBpc29t");
        return { ok: true, kind: "", message: "", status: 200, bytes: 12, format: "mp4" };
      },
      cancelDownload: async () => true,
      hasApiKey: async () => true,
      sourceCredentialRevision: async (prefix) => `rev-${prefix}`,
      writeApiKeyForSource: async () => undefined,
      deleteApiKeyForSource: async () => undefined,
      applySourceSettings: async (req) => ({
        settings_written: req.write_settings,
        configured: Object.fromEntries(req.prefixes.map((p) => [p, true])),
        revisions: Object.fromEntries(req.prefixes.map((p) => [p, `rev-${p}`])),
      }),
    },
  })).then(({ port }) => ({
    port,
    boardPath: BOARD_PATH,
    filePath: FILE_PATH,
    fileDir: FILE_DIR,
    bytes: BYTES,
    targetPath: "C:/data/2026-12-11/20261211T120000Z-abcdef01/result.mp4",
  }));
}

boardStoreContract("桌面壳", desktopHarness);
boardStoreContract("内存替身", () => ({ port: createFakePort({ boards: [{ path: BOARD_PATH, main: "原内容", version: "v1" }] }), boardPath: BOARD_PATH }));
fileStoreContract("桌面壳", desktopHarness);
fileStoreContract("内存替身", () => ({ port: createFakePort(), filePath: FILE_PATH, fileDir: FILE_DIR, bytes: BYTES }));
downloadToFileContract("桌面壳", desktopHarness);
downloadToFileContract("内存替身", () => ({ port: createFakePort(), targetPath: "C:/data/2026-12-11/20261211T120000Z-abcdef01/result.mp4" }));
feedbackPortContract("桌面壳", async (outcome: FeedbackOutcome, contributors: string[] = [...FEEDBACK_CONTRIBUTORS]) => {
  let sent: FeedbackSpec | undefined;
  let contributorsFailed = false;
  let authResetHandler: () => Promise<void> = async () => undefined;
  let listOutcome: FeedbackListOutcome = { ...FEEDBACK_LIST, items: [], unread_count: 0 };
  let threadOutcome: FeedbackThreadOutcome = FEEDBACK_THREAD;
  let lastForce: boolean | undefined;
  let lastMarkRead: FeedbackReadSpec | undefined;
  const feedbackBridge: DesktopFeedbackBridge = {
      send: async (s) => { sent = s; return outcome; },
      authStatus: async () => ({ authorized: true, pending: false, message: "" }),
      authStart: async () => ({ ok: true, url: "", message: "" }),
      authReset: () => authResetHandler(),
      contributors: async () => {
        if (contributorsFailed) throw new Error("offline");
        return contributors;
      },
      listMine: async (force) => { lastForce = force; return listOutcome; },
      thread: async () => threadOutcome,
      markRead: async (spec) => { lastMarkRead = spec; listOutcome = markFeedbackListRead(listOutcome, spec); },
  };
  const buildPort = async (feedbackEnabled: boolean) => (await createDesktopPort(makeBridge({
    info: async () => ({ ...TEST_INFO, features: { ...TEST_INFO.features, feedback: feedbackEnabled } }),
    feedback: feedbackBridge,
  }))).port;
  const port = await buildPort(true);
  return {
    port,
    lastSpec: () => sent,
    failContributors: () => { contributorsFailed = true; },
    setAuthReset: (handler) => { authResetHandler = handler; },
    lastListForce: () => lastForce,
    lastMarkRead: () => lastMarkRead,
    setListOutcome: (next) => { listOutcome = next; },
    setThreadOutcome: (next) => { threadOutcome = next; },
    setFeedbackEnabled: (enabled) => buildPort(enabled),
  };
});
feedbackPortContract("内存替身", (outcome: FeedbackOutcome, contributors: string[] = [...FEEDBACK_CONTRIBUTORS]) => {
  let contributorsFailed = false;
  let authResetHandler: () => Promise<void> = async () => undefined;
  let listOutcome: FeedbackListOutcome = { ...FEEDBACK_LIST, items: [], unread_count: 0 };
  let threadOutcome: FeedbackThreadOutcome = FEEDBACK_THREAD;
  let lastForce: boolean | undefined;
  let lastMarkRead: FeedbackReadSpec | undefined;
  const buildPort = (feedbackEnabled: boolean) => createFakePort({
    feedbackDisabled: !feedbackEnabled,
    feedbackOutcome: outcome,
    feedbackAuthReset: () => authResetHandler(),
    feedbackContributors: async () => {
      if (contributorsFailed) throw new Error("offline");
      return contributors;
    },
    feedbackList: (force) => { lastForce = force; return listOutcome; },
    feedbackThread: () => threadOutcome,
    feedbackMarkRead: (spec) => { lastMarkRead = spec; listOutcome = markFeedbackListRead(listOutcome, spec); },
  });
  const port = buildPort(true);
  return {
    port,
    lastSpec: () => port.calls.feedback.at(-1),
    failContributors: () => { contributorsFailed = true; },
    setAuthReset: (handler) => { authResetHandler = handler; },
    lastListForce: () => lastForce,
    lastMarkRead: () => lastMarkRead,
    setListOutcome: (next) => { listOutcome = next; },
    setThreadOutcome: (next) => { threadOutcome = next; },
    setFeedbackEnabled: async (enabled) => buildPort(enabled),
  };
});
