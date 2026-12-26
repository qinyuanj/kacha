// 远端异步任务记录（remote.json）：取得远端任务编号后在任务目录一次性原子写入，
// 永不改写已落盘的 task.json（ADR 0010 / ADR 0030），供轮询防重与跨会话续查（#285）复用。
import { joinPath } from "./paths";
import { taskDirOfTaskId, taskFilePath, type TaskFs } from "./taskDir";
import { DEFAULT_SOURCE_PREFIX } from "./modelSources";

/** 远端任务记录文件名（相对任务目录）。 */
export const REMOTE_TASK_FILE = "remote.json";

/** 任务目录内一次性写入的远端异步任务记录。 */
export interface RemoteTaskRecord {
  remote_task_id: string;
  submitted_at: string;
  request_shape: string;
  model: string;
  /** 可选自定义轮询路径（相对网关 baseUrl）；缺省由 request_shape 默认规则推导。 */
  poll_path?: string;
  /** 创建远端任务时的网关请求编号（仅诊断追溯）。 */
  request_id?: string | null;
  /** 提交时固化的来源前缀与原 Base URL；旧记录缺省视为内置 lzxsvn。 */
  source_prefix?: string;
  base_url?: string;
  /** 画板包导出时已脱敏原 Base URL；不能跨机凭猜测地址续查。旧记录缺省为未标记。 */
  base_url_redacted?: boolean;
}

/** 旧 remote.json 没有 source_prefix 时归内置来源；新记录一律显式写入。 */
export function remoteSourcePrefix(remote: Pick<RemoteTaskRecord, "source_prefix" | "remote_task_id">): string {
  return remote.source_prefix ?? DEFAULT_SOURCE_PREFIX;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/**
 * 识别「文件不存在」错误：同时兼容桌面壳层 PortError（kind / code === "missing"）
 * 与 HTTP/测试替身的 status === 404，避免把文件缺失误判为 I/O 故障。
 */
export function isMissingFileError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { status?: unknown; kind?: unknown; code?: unknown };
  return e.status === 404 || e.kind === "missing" || e.code === "missing";
}

function remoteTaskPath(userRoot: string, relDir: string): string {
  return joinPath(userRoot, ...relDir.split("/"), REMOTE_TASK_FILE);
}

/** 原子写入一次性远端任务记录 remote.json；目标已存在时拒绝覆盖。 */
export async function writeRemoteTask(
  fs: Pick<TaskFs, "writeNewFile">,
  userRoot: string,
  relDir: string,
  record: RemoteTaskRecord,
): Promise<void> {
  const payload: RemoteTaskRecord = {
    remote_task_id: record.remote_task_id,
    submitted_at: record.submitted_at,
    request_shape: record.request_shape,
    model: record.model,
    ...(record.poll_path ? { poll_path: record.poll_path } : {}),
    ...(record.request_id !== undefined ? { request_id: record.request_id } : {}),
    ...(record.source_prefix !== undefined ? { source_prefix: record.source_prefix } : {}),
    ...(record.base_url !== undefined ? { base_url: record.base_url } : {}),
    ...(record.base_url_redacted !== undefined ? { base_url_redacted: record.base_url_redacted } : {}),
  };
  await fs.writeNewFile(remoteTaskPath(userRoot, relDir), new TextEncoder().encode(`${JSON.stringify(payload, null, 2)}\n`));
}

function hasRequiredRemoteFields(raw: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(raw.remote_task_id) &&
    isNonEmptyString(raw.submitted_at) &&
    isNonEmptyString(raw.request_shape) &&
    isNonEmptyString(raw.model)
  );
}

function optionalNonEmptyString(value: unknown): boolean {
  return value === undefined || isNonEmptyString(value);
}

function optionalNullableString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function hasValidOptionalRemoteFields(raw: Record<string, unknown>): boolean {
  return (
    optionalNonEmptyString(raw.poll_path) &&
    optionalNullableString(raw.request_id) &&
    optionalNonEmptyString(raw.source_prefix) &&
    optionalNonEmptyString(raw.base_url) &&
    optionalBoolean(raw.base_url_redacted)
  );
}

/** 解析并校验 remote.json；损坏或缺少必填字段返回 null。 */
export function parseRemoteTask(bytes: Uint8Array): RemoteTaskRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  if (!isObject(raw) || !hasRequiredRemoteFields(raw) || !hasValidOptionalRemoteFields(raw)) return null;
  return {
    remote_task_id: raw.remote_task_id as string,
    submitted_at: raw.submitted_at as string,
    request_shape: raw.request_shape as string,
    model: raw.model as string,
    ...(raw.poll_path !== undefined ? { poll_path: raw.poll_path as string } : {}),
    ...(raw.request_id !== undefined ? { request_id: raw.request_id as string | null } : {}),
    ...(raw.source_prefix !== undefined ? { source_prefix: raw.source_prefix as string } : {}),
    ...(raw.base_url !== undefined ? { base_url: raw.base_url as string } : {}),
    ...(raw.base_url_redacted !== undefined ? { base_url_redacted: raw.base_url_redacted as boolean } : {}),
  };
}

/**
 * 按任务编号读取 remote.json；任务编号无效、文件不存在或内容损坏返回 null。
 * 其他读取故障（权限、I/O、断网等）原样抛出，不掩盖真实错误。
 */
export async function readRemoteTask(
  fs: Pick<TaskFs, "readFile">,
  userRoot: string,
  taskId: string,
): Promise<RemoteTaskRecord | null> {
  if (!taskDirOfTaskId(taskId)) return null;
  const path = taskFilePath(userRoot, taskId, REMOTE_TASK_FILE);
  if (!path) return null;
  try {
    const bytes = await fs.readFile(path);
    return parseRemoteTask(bytes);
  } catch (e) {
    if (isMissingFileError(e)) return null;
    throw e;
  }
}
