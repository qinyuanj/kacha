// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type TaskNode } from "../core/board";
import { REMOTE_TASK_FILE } from "../core/remoteTask";
import type { ResumeRequest, Runner, RunTarget } from "../core/runner";
import { taskFilePath } from "../core/taskDir";
import { TEST_VIDEO_MODEL_ID, TEST_VIDEO_REQUEST_SHAPE, tableWithTestVideoModels } from "../core/testing/videoCapabilities";
import { createFakePort } from "../shell/testing/fakePort";
import type { Session } from "./useBoardSessions";
import { useResumeVideoTasks } from "./appRunHooks";
import { ShellProvider } from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TEAM = { prefix: "lzxsvn", base_url: "https://team.example/v1", protocol: "openai-compatible" as const, enabled: true };
const OPENAI = { prefix: "openai", base_url: "https://video.example/v1", protocol: "openai-compatible" as const, enabled: true };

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
  return { ...newBoard("续查修订"), nodes: [task], edges: [] };
}

function Harness(props: { runner: Runner; sessions: readonly Session[]; userRoot: string; target: RunTarget }) {
  useResumeVideoTasks({
    sessions: props.sessions,
    userRoot: props.userRoot,
    enabled: true,
    hasApiKey: true,
    runner: props.runner,
    targetOf: () => props.target,
  });
  return null;
}

describe("自动续查跟随来源凭据修订重新扫描", () => {
  it("同址续查在修订尚未取得时暂缓入队，修订恢复后自动续查原远端任务", async () => {
    const userRoot = "/data";
    const taskId = "20261230T120000Z-revmiss";
    const taskNodeId = "t-vid-revmiss";
    const board = taskBoard(taskId, taskNodeId);
    const remote = {
      remote_task_id: "remote-revmiss", submitted_at: "2026-12-30T08:00:01.000Z",
      request_shape: TEST_VIDEO_REQUEST_SHAPE, model: TEST_VIDEO_MODEL_ID,
      source_prefix: "openai", base_url: OPENAI.base_url,
    };
    const port = createFakePort({
      userRoot,
      files: { [taskFilePath(userRoot, taskId, REMOTE_TASK_FILE)!]: new TextEncoder().encode(JSON.stringify(remote)) },
    });
    const resumed: { target: RunTarget; tasks: readonly ResumeRequest[] }[] = [];
    const runner = {
      getSnapshot: () => ({ board: () => ({ locked: new Set<string>(), nodes: new Map(), handled: new Set<string>() }) }),
      resume: vi.fn(async (target: RunTarget, _board: Board, tasks: readonly ResumeRequest[]) => {
        resumed.push({ target, tasks: [...tasks] });
        return [];
      }),
    } as unknown as Runner;
    const session = {
      key: "b1", path: `${userRoot}/boards/revmiss.ugcboard.json`, status: "ok", board,
      history: {} as never, notice: null, saveError: null, version: null, conflicted: false, missing: false,
    } as Session;
    const targetOf = (revision: string): RunTarget => ({
      boardKey: "b1", boardFile: "revmiss.ugcboard.json", table: tableWithTestVideoModels(), userRoot,
      baseUrl: TEAM.base_url, apiKey: "",
      sources: [TEAM, OPENAI], sourceKeys: { lzxsvn: true, openai: true },
      sourceCredentials: { lzxsvn: "rev-team", openai: revision },
    });
    const renderTarget = (target: RunTarget) => act(async () => root.render(createElement(ShellProvider, {
      port,
      children: createElement(Harness, { runner, sessions: [session], userRoot, target }),
    })));

    await renderTarget(targetOf(""));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(resumed).toEqual([]);

    await renderTarget(targetOf("rev-openai-1"));
    await vi.waitFor(() => expect(resumed).toHaveLength(1));
    expect(resumed[0].tasks).toHaveLength(1);
    expect(resumed[0].tasks[0]).toMatchObject({ taskNodeId, taskId, remote: { remote_task_id: "remote-revmiss" } });
    expect(resumed[0].target.sourceCredentials?.openai).toBe("rev-openai-1");
  });
});
