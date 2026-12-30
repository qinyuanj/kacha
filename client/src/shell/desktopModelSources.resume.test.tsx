// @vitest-environment jsdom
import { act, createElement, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type TaskNode } from "../core/board";
import { REMOTE_TASK_FILE } from "../core/remoteTask";
import type { ResumeRequest, Runner, RunTarget } from "../core/runner";
import { DEFAULT_SETTINGS, serializeSettings, type ModelSource } from "../core/settings";
import { taskFilePath } from "../core/taskDir";
import { TEST_VIDEO_MODEL_ID, TEST_VIDEO_REQUEST_SHAPE, tableWithTestVideoModels } from "../core/testing/videoCapabilities";
import { ModelSourcesController } from "../slices/modelSources/controller";
import { useResumeVideoTasks } from "../ui/appRunHooks";
import { ShellProvider } from "../ui/shell";
import type { Session } from "../ui/useBoardSessions";
import { createDesktopModelSourcesHarness } from "./testing/desktopModelSourcesHarness";
import { createFakePort } from "./testing/fakePort";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TEAM: ModelSource = { prefix: "lzxsvn", base_url: "https://team.example/v1", protocol: "openai-compatible", enabled: true };
const OPENAI: ModelSource = { prefix: "openai", base_url: "https://video.example/v1", protocol: "openai-compatible", enabled: true };

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

function taskBoard(taskId: string, taskNodeId: string): Board {
  const task: TaskNode = {
    id: taskNodeId, type: "task", pos: [300, 0], size: [280, 260], extra: {},
    model: `openai/${TEST_VIDEO_MODEL_ID}`,
    size_spec: { tier: "720P", ratio: "16:9", width: null, height: null },
    image_ports: 0, layer_decomposition: false, transparent_background: false,
    video: { mode: "keyframe", duration: 5, resolution: "720P", aspect_ratio: "16:9", audio: false },
    last_submitted: {
      task_id: taskId, model: `openai/${TEST_VIDEO_MODEL_ID}`, prompt: "海岸灯塔", negative_prompt: "",
      size_spec: { tier: "720P", ratio: "16:9", width: null, height: null }, references: [],
      submitted_at: "2026-12-30T08:00:00.000Z",
    },
  };
  return { ...newBoard("续查修订恢复"), nodes: [task], edges: [] };
}

function LiveHarness(props: {
  controller: ModelSourcesController;
  base: RunTarget;
  sessions: readonly Session[];
  userRoot: string;
  runner: Runner;
}) {
  const { controller } = props;
  const [snapshot, setSnapshot] = useState(() => controller.getSnapshot());
  useEffect(() => controller.subscribe(() => setSnapshot(controller.getSnapshot())), [controller]);
  const target: RunTarget = { ...props.base, ...snapshot.runTarget };
  useResumeVideoTasks({
    sessions: props.sessions,
    userRoot: props.userRoot,
    enabled: snapshot.loaded,
    hasApiKey: snapshot.anyApiKeyConfigured,
    runner: props.runner,
    targetOf: () => target,
    onCredentialRevisionMissing: controller.reloadMissingCredentialRevisions,
  });
  return null;
}

describe("桌面生产链路：冷启动修订读取失败后的续查恢复", () => {
  it("同一控制器重读并发布缺失修订；暂缓不交运行器写结局，恢复后续查原远端任务", async () => {
    const userRoot = "/data";
    const taskId = "20261230T120000Z-revmiss";
    const taskNodeId = "t-vid-revmiss";
    const board = taskBoard(taskId, taskNodeId);
    const remote = {
      remote_task_id: "remote-revmiss", submitted_at: "2026-12-30T08:00:01.000Z",
      request_shape: TEST_VIDEO_REQUEST_SHAPE, model: TEST_VIDEO_MODEL_ID,
      source_prefix: "openai", base_url: OPENAI.base_url,
    };
    const fakePort = createFakePort({
      userRoot,
      files: { [taskFilePath(userRoot, taskId, REMOTE_TASK_FILE)!]: new TextEncoder().encode(JSON.stringify(remote)) },
    });
    const harness = createDesktopModelSourcesHarness();
    harness.seedSettings(serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [TEAM, OPENAI] }));
    await harness.port.vault.commit({
      writeSettings: false,
      settingsText: "",
      changes: [{ prefix: "openai", action: "replace", key: "sk-openai" }],
      prefixes: ["openai"],
    });
    harness.failCredentialFactOnce("openai", "revision");
    harness.queueProbe({ ok: true, ids: ["video-model"] });

    let factCalls = 0;
    let releaseRecovery!: () => void;
    const recoveryGate = new Promise<void>((resolve) => { releaseRecovery = resolve; });
    const desktopPort = harness.port;
    const port = {
      ...desktopPort,
      vault: {
        ...desktopPort.vault,
        credentialFacts: async (prefixes: readonly string[]) => {
          factCalls += 1;
          if (factCalls === 2) await recoveryGate;
          return desktopPort.vault.credentialFacts(prefixes);
        },
      },
    };
    const controller = new ModelSourcesController(port);
    await controller.start();
    await vi.waitFor(() => {
      expect(controller.getSnapshot().sources.find((state) => state.source.prefix === "openai")?.discovery.source).toBe("live");
    });
    const failed = controller.getSnapshot();
    expect(failed.sources.find((state) => state.source.prefix === "openai")).toMatchObject({ keyConfigured: true, credentialRevision: "" });
    expect(failed.runTarget.sourceKeys.openai).toBe(true);
    expect(failed.runTarget.sourceCredentials.openai).toBe("");
    expect(harness.probeLog().map((entry) => entry.prefix)).toEqual(["openai"]);

    const resumed: { target: RunTarget; tasks: readonly ResumeRequest[] }[] = [];
    const handled = new Set<string>();
    const resume = vi.fn(async (target: RunTarget, _board: Board, tasks: readonly ResumeRequest[]) => {
      // 空修订会触发冻结请求失败并写入结局；暂缓期间运行器不应收到任何续查任务。
      resumed.push({ target, tasks: [...tasks] });
      for (const task of tasks) handled.add(task.taskId);
      return [];
    });
    const runner = {
      getSnapshot: () => ({ board: () => ({ locked: new Set<string>(), nodes: new Map(), handled }) }),
      resume,
    } as unknown as Runner;
    const session = {
      key: "b1", path: `${userRoot}/boards/revmiss.ugcboard.json`, status: "ok", board,
      history: {} as never, notice: null, saveError: null, version: null, conflicted: false, missing: false,
    } as Session;
    const base: RunTarget = {
      boardKey: "b1", boardFile: "revmiss.ugcboard.json", table: tableWithTestVideoModels(), userRoot,
      baseUrl: TEAM.base_url, apiKey: "",
    };

    await act(async () => root.render(createElement(ShellProvider, {
      port: fakePort,
      children: createElement(LiveHarness, { controller, base, sessions: [session], userRoot, runner }),
    })));

    await vi.waitFor(() => expect(factCalls).toBe(2));
    expect(resume).not.toHaveBeenCalled();
    expect(handled.size).toBe(0);
    expect(controller.getSnapshot().runTarget.sourceCredentials.openai).toBe("");

    await act(async () => { releaseRecovery(); });
    await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    expect(resumed[0].tasks).toHaveLength(1);
    expect(resumed[0].tasks[0]).toMatchObject({ taskNodeId, taskId, remote: { remote_task_id: "remote-revmiss" } });
    expect(resumed[0].target.sourceCredentials?.openai).toBeTruthy();
    expect(controller.getSnapshot().sources.find((state) => state.source.prefix === "openai")).toMatchObject({ keyConfigured: true });
    expect(harness.probeLog().map((entry) => entry.prefix)).toEqual(["openai"]);
  });
});
