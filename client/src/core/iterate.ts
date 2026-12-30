// 迭代动作：以此继续编辑、加为参考图；以及谱系高亮与通用复制粘贴。
// 全部是 Board → Board 的纯函数；「生成变体」只是父任务按该结果的任务目录重跑，见 run.ts。
import { isVideoResult, type Board, type BoardEdge, type BoardNode, type PromptNode, type ResultNode, type TaskNode } from "./board";
import { acceptsNegativePromptFor, findModel, isRetiredModel, isVideoModel, maxReferencesOf, sizeRuleOf, type CapabilityTable, type ModelCapability } from "./capabilities";
import { canConnect, connect, IMAGE_PORT_PREFIX, imageEdges, nextImageTargetHandle, sourceLayerRecord, syncImagePorts, type Verdict } from "./graph";
import { COLUMN_GAP, placeNear, PROMPT_NODE_SIZE, ROW_GAP, TASK_NODE_SIZE } from "./layout";
import { availableSourceModels, defaultEditModel, defaultSourceTaskModel, type Discovery, type SourceState } from "./settings";
import { effectiveRegionRender, regionEditModel } from "./region";
import { defaultSizeSpec, type SizeSpec } from "./size";
import { canonicalSourceModel, isSourceEnabled, ownRecordValue, sourceDisabledReason, sourcePrefixOf } from "./modelSources";

export type Outcome = { ok: true; board: Board } | Extract<Verdict, { ok: false }>;

/** 一条用户连线（无区域、无图层）。 */
export const userEdge = (from: string, fromPort: string, to: string, toPort: string): BoardEdge => ({
  from: [from, fromPort],
  to: [to, toPort],
  source_layer: null,
  region: null,
  system: false,
  extra: {},
});

/** 产出某结果节点的任务节点（系统连线的起点）；已删除为 undefined。 */
export function producerOf(board: Board, resultId: string): TaskNode | undefined {
  const from = board.edges.find((e) => e.system && e.to[0] === resultId)?.from[0];
  const node = board.nodes.find((n) => n.id === from);
  return node?.type === "task" ? node : undefined;
}

const isImageNode = (n: BoardNode | undefined): n is Extract<BoardNode, { type: "reference" | "result" }> =>
  n?.type === "reference" || (n?.type === "result" && !isVideoResult(n));

type ImageSourceNode = Extract<BoardNode, { type: "reference" | "result" }>;

function validateSourceLayers(sources: ImageSourceNode[], sourceLayers: ReadonlyMap<string, number> | null): string | null {
  if (!sourceLayers) return null;
  for (const s of sources) {
    const layer = sourceLayers.get(s.id);
    if (layer === undefined || layer === null) continue;
    if (s.type !== "result") return `「${s.display_name}」是参考图，没有图层可接`;
    if (!sourceLayerRecord(s.record, layer)) return `图层${layer} 不在该结果的图层记录中`;
  }
  return null;
}

function inheritedEditSpec(trigger: ImageSourceNode, producer: TaskNode | undefined): { model: string; size_spec: SizeSpec } | null {
  if (trigger.type === "reference") return null;
  return producer ? { model: producer.model, size_spec: producer.size_spec } : { model: trigger.record.model, size_spec: trigger.record.size_spec };
}

function canInheritEditModel(model: ModelCapability | undefined): model is ModelCapability {
  return model !== undefined && !isVideoModel(model) && maxReferencesOf(model, "image_edit") > 0;
}

function editSizeSpec(
  inherited: { model: string; size_spec: SizeSpec } | null,
  model: ModelCapability | null,
  retired: boolean,
): SizeSpec {
  if (retired) {
    return { ...inherited!.size_spec, auto_ratio: { ratio: inherited!.size_spec.ratio ?? "1:1", image: null, source: null } };
  }
  return defaultSizeSpec(sizeRuleOf(model!, "image_edit"), inherited?.size_spec.tier ?? null);
}

export interface EditChoice {
  model: ModelCapability | null;
  modelId: string;
  retired: boolean;
}

function sourceStateOf(
  sources: readonly SourceState[] | Readonly<Record<string, SourceState>>,
  prefix: string,
): SourceState | undefined {
  if (Array.isArray(sources)) return sources.find((state) => state.source.prefix === prefix);
  return ownRecordValue(sources as Readonly<Record<string, SourceState>>, prefix);
}

function canInheritAvailableEdit(model: ModelCapability | undefined, requireRegion: boolean): model is ModelCapability {
  if (!canInheritEditModel(model)) return false;
  return !requireRegion || effectiveRegionRender(model) !== null;
}

function retiredSourceEditChoice(modelId: string, requireRegion: boolean): EditChoice | null {
  return requireRegion ? null : { model: null, modelId, retired: true };
}

function sourceEditChoiceFromAvailable(available: ReturnType<typeof availableSourceModels>[number] | undefined): EditChoice {
  return { model: available?.model ?? null, modelId: available?.id ?? "", retired: false };
}

function inheritedSourceEditChoice(
  table: CapabilityTable,
  inherited: { model: string; size_spec: SizeSpec } | null,
  sources: readonly SourceState[] | Readonly<Record<string, SourceState>>,
  requireRegion: boolean,
): EditChoice | null {
  if (inherited === null) return null;
  let canonical: string;
  try {
    canonical = canonicalSourceModel(inherited.model);
  } catch {
    return null;
  }
  // 已知来源的停用由 resolveSourceEditConfig 优先拒绝，不在这里回落其他来源。
  if (isRetiredModel(inherited.model)) return retiredSourceEditChoice(inherited.model, requireRegion);
  const inheritedModel = findModel(table, inherited.model);
  if (!canInheritAvailableEdit(inheritedModel, requireRegion)) return null;
  // 继承被点击任务自己的来源：该来源当前不可用时明确失败，不把编辑任务改投到别的来源。
  const available = availableSourceModels(table, sources).find((item) => item.id === canonical);
  return sourceEditChoiceFromAvailable(available);
}

/** 继续编辑必须守住原来源；已知来源已停用时返回其前缀，由调用方明确拒绝，绝不自动改投。 */
function disabledInheritedSourcePrefix(
  inherited: { model: string; size_spec: SizeSpec } | null,
  sources: readonly SourceState[] | Readonly<Record<string, SourceState>>,
): string | null {
  if (inherited === null) return null;
  try {
    const prefix = sourcePrefixOf(canonicalSourceModel(inherited.model));
    const inheritedState = sourceStateOf(sources, prefix);
    return inheritedState && !isSourceEnabled(inheritedState.source) ? prefix : null;
  } catch {
    return null;
  }
}

/** 多来源模型选择：只在当前已配置、已发现且协议兼容的来源模型里选，候选 ID 始终保留完整来源前缀。 */
export function availableSourceEditChoice(
  table: CapabilityTable,
  sources: readonly SourceState[] | Readonly<Record<string, SourceState>>,
  lastModel: string | null | undefined,
  requireRegion = false,
): EditChoice {
  const available = availableSourceModels(table, sources).filter(
    (item) => canInheritEditModel(item.model) && (!requireRegion || effectiveRegionRender(item.model) !== null),
  );
  const toolbarId = defaultSourceTaskModel(table, sources, lastModel);
  const toolbar = available.find((item) => item.id === toolbarId);
  const chosen = toolbar ?? available[0];
  return { model: chosen?.model ?? null, modelId: chosen?.id ?? "", retired: false };
}

type EditTarget = { model: string; size_spec: SizeSpec };

function chooseEditModel(
  board: Board,
  table: CapabilityTable,
  discovery: Discovery,
  inherited: EditTarget | null,
  retired: boolean,
): ModelCapability | null {
  if (retired) return null;
  const inheritedModel = inherited ? findModel(table, inherited.model) : undefined;
  return canInheritEditModel(inheritedModel) ? inheritedModel : defaultEditModel(table, discovery, board.last_model);
}

function resolveEditModel(
  board: Board,
  table: CapabilityTable,
  discovery: Discovery,
  inherited: EditTarget | null,
  retired: boolean,
  requireRegion: boolean,
): ModelCapability | null {
  const chosen = chooseEditModel(board, table, discovery, inherited, retired);
  if (requireRegion && (retired || effectiveRegionRender(chosen ?? undefined) === null)) return regionEditModel(table, discovery);
  return chosen;
}

function regionEditBlocker(model: ModelCapability | null, requireRegion: boolean): string | null {
  if (!requireRegion || (model !== null && effectiveRegionRender(model) !== null)) return null;
  return "上架清单中没有支持框选修改区域的图片模型";
}

function missingEditModelBlocker(model: ModelCapability | null, retired: boolean): string | null {
  if (!model && !retired) return "上架清单中没有支持图片编辑的模型";
  return null;
}

function referenceLimitBlocker(model: ModelCapability | null, sourceCount: number): string | null {
  const limit = model ? maxReferencesOf(model, "image_edit") : undefined;
  if (limit !== undefined && sourceCount > limit) return `${model!.display_name} 最多接 ${limit} 张参考图，选中了 ${sourceCount} 张`;
  return null;
}

function editConfigRejection(
  model: ModelCapability | null,
  retired: boolean,
  requireRegion: boolean,
  sourceCount: number,
): string | null {
  const regionReason = regionEditBlocker(model, requireRegion);
  if (regionReason !== null) return regionReason;
  const missingReason = missingEditModelBlocker(model, retired);
  if (missingReason !== null) return missingReason;
  return referenceLimitBlocker(model, sourceCount);
}

interface ResolvedEditConfig {
  ok: true;
  modelId: string;
  model: ModelCapability | null;
  retired: boolean;
  size_spec: SizeSpec;
}

function resolveSourceEditConfig(
  board: Board,
  table: CapabilityTable,
  sources: readonly SourceState[] | Readonly<Record<string, SourceState>>,
  trigger: ImageSourceNode,
  producer: TaskNode | undefined,
  sourceCount: number,
  requireRegion: boolean,
): ResolvedEditConfig | Extract<Verdict, { ok: false }> {
  const inherited = inheritedEditSpec(trigger, producer);
  const disabledPrefix = disabledInheritedSourcePrefix(inherited, sources);
  if (disabledPrefix !== null) return { ok: false, reason: sourceDisabledReason(disabledPrefix) };
  const inheritedChoice = inheritedSourceEditChoice(table, inherited, sources, requireRegion);
  const choice = inheritedChoice ?? availableSourceEditChoice(table, sources, board.last_model, requireRegion);
  const rejection = editConfigRejection(choice.model, choice.retired, requireRegion, sourceCount);
  if (rejection !== null) return { ok: false, reason: rejection };
  return { ok: true, modelId: choice.modelId, model: choice.model, retired: choice.retired, size_spec: editSizeSpec(inherited, choice.model, choice.retired) };
}

function resolveEditConfig(
  board: Board,
  table: CapabilityTable,
  discovery: Discovery,
  trigger: ImageSourceNode,
  producer: TaskNode | undefined,
  sourceCount: number,
  requireRegion = false,
  sources?: readonly SourceState[] | Readonly<Record<string, SourceState>>,
): ResolvedEditConfig | Extract<Verdict, { ok: false }> {
  if (sources) return resolveSourceEditConfig(board, table, sources, trigger, producer, sourceCount, requireRegion);
  const inherited = inheritedEditSpec(trigger, producer);
  const retired = !requireRegion && inherited !== null && isRetiredModel(inherited.model);
  const model = resolveEditModel(board, table, discovery, inherited, retired, requireRegion);
  const rejection = editConfigRejection(model, retired, requireRegion, sourceCount);
  if (rejection !== null) return { ok: false, reason: rejection };
  // 继承已选中的来源模型时保留画板里的完整来源标识；只有回落到工具栏默认时才取能力表裸 ID。
  const inheritedModel = inherited ? findModel(table, inherited.model) : undefined;
  const keepsInheritedId = retired || (model !== null && inherited !== null && model === inheritedModel);
  const modelId = keepsInheritedId ? inherited!.model : model!.model_id;
  return { ok: true, modelId, model, retired, size_spec: editSizeSpec(inherited, model, retired) };
}

function appendInheritedNegative(
  edges: BoardEdge[],
  board: Board,
  producer: TaskNode | undefined,
  taskId: string,
  allowNegative: boolean,
): void {
  const negative = producer && board.edges.find((e) => e.to[0] === producer.id && e.to[1] === "negative");
  if (negative && allowNegative) edges.push(userEdge(negative.from[0], negative.from[1], taskId, "negative"));
}

/**
 * 以此继续编辑：新任务节点按选中顺序接入触发节点的图片，新空提示词节点接正向，负向扇出复用源任务的。
 * 模型 / 分辨率档继承被点击的触发节点的源任务（产出任务已删则按结果记录）；宽高比不继承，统一为自动（跟随参考图）；源模型不支持编辑或触发于参考图时用工具栏模型（不支持编辑再退回默认编辑模型）。不带区域指示。
 * sourceLayers：节点 id → 图层序号（1 起）时接该图层而非合成结果。
 * 新任务与触发节点同行，横向在最右侧的选中节点右边；taskAt = 新任务左上角的指定落点（拖线建节点的松手处）。
 */
export function continueEditing(
  board: Board,
  table: CapabilityTable,
  discovery: Discovery,
  sourceIds: string[],
  triggerId: string,
  ids: { taskId: string; promptId: string },
  sourceLayers: ReadonlyMap<string, number> | null = null,
  taskAt: [number, number] | null = null,
  requireRegion = false,
  sourcesStates?: readonly SourceState[] | Readonly<Record<string, SourceState>>,
): Outcome {
  const sources = sourceIds.map((id) => board.nodes.find((n) => n.id === id)).filter(isImageNode);
  if (!sources.length) return { ok: false, reason: "先选中结果或参考图节点" };
  const layerError = validateSourceLayers(sources, sourceLayers);
  if (layerError) return { ok: false, reason: layerError };

  const trigger = sources.find((n) => n.id === triggerId) ?? sources[0];
  const producer = trigger.type === "result" ? producerOf(board, trigger.id) : undefined;
  const resolved = resolveEditConfig(board, table, discovery, trigger, producer, sources.length, requireRegion, sourcesStates);
  if (!resolved.ok) return resolved;

  const right = Math.max(...sources.map((n) => n.pos[0] + n.size[0]));
  const taskPos = taskAt ?? placeNear(board, [right + COLUMN_GAP, trigger.pos[1]], TASK_NODE_SIZE);
  const task: TaskNode = {
    id: ids.taskId,
    type: "task",
    pos: taskPos,
    size: TASK_NODE_SIZE,
    extra: {},
    model: resolved.modelId,
    size_spec: resolved.size_spec,
    image_ports: 0,
    layer_decomposition: false,
    transparent_background: false,
    last_submitted: null,
  };
  const promptPos = placeNear(
    board,
    [taskPos[0] - PROMPT_NODE_SIZE[0] - COLUMN_GAP, taskPos[1] - PROMPT_NODE_SIZE[1] - ROW_GAP],
    PROMPT_NODE_SIZE,
    [task],
  );
  const prompt: PromptNode = { id: ids.promptId, type: "prompt", pos: promptPos, size: PROMPT_NODE_SIZE, extra: {}, text: "" };

  const edges = [
    ...board.edges,
    userEdge(prompt.id, "out", task.id, "positive"),
    ...sources.map((s, i) => ({ ...userEdge(s.id, "out", task.id, `${IMAGE_PORT_PREFIX}${i}`), source_layer: sourceLayers?.get(s.id) ?? null })),
  ];
  const allowNegative = resolved.retired || (resolved.model !== null && acceptsNegativePromptFor(resolved.model, "image_edit"));
  appendInheritedNegative(edges, board, producer, task.id, allowNegative);

  return { ok: true, board: syncImagePorts({ ...board, nodes: [...board.nodes, prompt, task], edges }) };
}

/** 加为参考图的目标：选中节点里恰好一个生成任务节点。 */
export function addAsReferenceTarget(board: Board, selectedIds: string[]): { ok: true; taskId: string } | Extract<Verdict, { ok: false }> {
  const tasks = selectedIds.filter((id) => board.nodes.some((n) => n.id === id && n.type === "task"));
  return tasks.length === 1 ? { ok: true, taskId: tasks[0] } : { ok: false, reason: "先选一个生成任务" };
}

/** 加为参考图：结果节点接到目标任务的下一个空图片端口；不新增节点、不改参数（目标因图片端口集合变化而变脏）。sourceLayer（1 起）= 接该图层而非合成结果；无效身份明确拒绝。 */
export function addAsReference(board: Board, table: CapabilityTable, resultId: string, taskId: string, sourceLayer: number | null = null): Outcome {
  const node = board.nodes.find((n) => n.id === resultId);
  if (node?.type !== "result") return { ok: false, reason: "只能把结果节点加为参考图" };
  if (isVideoResult(node)) return { ok: false, reason: "视频结果不能作为图片参考图" };
  if (sourceLayer !== null && !sourceLayerRecord(node.record, sourceLayer)) return { ok: false, reason: `图层${sourceLayer} 不在该结果的图层记录中` };
  const c = { source: resultId, sourceHandle: "out", target: taskId, targetHandle: nextImageTargetHandle(board, table, taskId) };
  const verdict = canConnect(board, table, c);
  if (!verdict.ok) return verdict;
  let edges = connect(board, c);
  if (sourceLayer !== null) edges = edges.map((e, i) => (i === edges.length - 1 ? { ...e, source_layer: sourceLayer } : e));
  return { ok: true, board: syncImagePorts({ ...board, edges }) };
}

/** 谱系：选中节点沿连线的上游全链与下游全链（并集），不含兄弟旁支。 */
export function lineage(board: Board, ids: string[]): { nodes: Set<string>; edges: Set<BoardEdge> } {
  const nodes = new Set<string>(ids.filter((id) => board.nodes.some((n) => n.id === id)));
  const edges = new Set<BoardEdge>();
  const walk = (next: (e: BoardEdge) => [string, string]) => {
    const seen = new Set<string>();
    const stack = [...nodes];
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const e of board.edges) {
        const [here, there] = next(e);
        if (here !== id) continue;
        edges.add(e);
        stack.push(there);
      }
    }
    return seen;
  };
  const up = walk((e) => [e.to[0], e.from[0]]);
  const down = walk((e) => [e.from[0], e.to[0]]);
  return { nodes: new Set([...up, ...down]), edges };
}

// ---- 通用复制粘贴 ----

export interface Clip {
  nodes: Exclude<BoardNode, ResultNode | { type: "unknown" }>[];
  edges: BoardEdge[];
}

export const PASTE_OFFSET = 40;

/** 复制：提示词 / 参考图 / 任务节点及其之间的用户连线；结果节点由系统产出，不复制。存快照。 */
export function copySelection(board: Board, ids: string[]): Clip {
  const picked = new Set(ids);
  const nodes = board.nodes.filter((n): n is Clip["nodes"][number] => picked.has(n.id) && (n.type === "prompt" || n.type === "reference" || n.type === "task"));
  const kept = new Set(nodes.map((n) => n.id));
  return structuredClone({ nodes, edges: board.edges.filter((e) => !e.system && kept.has(e.from[0]) && kept.has(e.to[0])) });
}

/** 粘贴：新 id、整体偏移；任务节点的提交记录清空（新节点从未提交过）。 */
export function pasteClip(board: Board, clip: Clip, newId: () => string, offset = PASTE_OFFSET): { board: Board; ids: string[] } {
  const idMap = new Map(clip.nodes.map((n) => [n.id, newId()]));
  const nodes = clip.nodes.map((n): BoardNode => {
    const copy = { ...structuredClone(n), id: idMap.get(n.id)!, pos: [n.pos[0] + offset, n.pos[1] + offset] as [number, number] };
    return copy.type === "task" ? { ...copy, last_submitted: null } : copy;
  });
  const edges = clip.edges.map((e) => ({ ...structuredClone(e), from: [idMap.get(e.from[0])!, e.from[1]] as [string, string], to: [idMap.get(e.to[0])!, e.to[1]] as [string, string] }));
  // 图片端口序号在复制子集里可能不连续，按原顺序紧凑。
  let next: Board = { ...board, nodes: [...board.nodes, ...nodes], edges: [...board.edges, ...edges] };
  for (const taskId of new Set(edges.map((e) => e.to[0]))) {
    const ordered = imageEdges(next, taskId);
    const index = new Map(ordered.map((e, i) => [e, i]));
    next = { ...next, edges: next.edges.map((e) => (index.has(e) ? { ...e, to: [taskId, `${IMAGE_PORT_PREFIX}${index.get(e)}`] as [string, string] } : e)) };
  }
  return { board: syncImagePorts(next), ids: [...idMap.values()] };
}

export const LOCKED_HINT = "任务排队 / 执行中：模型、尺寸、开关、图片端口与连线已锁定";

export const TASK_BUSY = "任务正在排队 / 执行";

/** 「重新生成」不可用的原因（锁定之外）；null = 可用。节点按钮与菜单共用。 */
export function regenerateBlocker(task: TaskNode): string | null {
  return task.last_submitted === null ? "还没有提交过" : null;
}

/** 「生成变体」不可用的原因；null = 可用。节点按钮与菜单共用。 */
export function variantBlocker(board: Board, resultId: string, locked: ReadonlySet<string>): string | null {
  const parent = producerOf(board, resultId);
  return !parent ? "父任务已删除" : locked.has(parent.id) ? "父任务正在排队 / 执行" : null;
}
