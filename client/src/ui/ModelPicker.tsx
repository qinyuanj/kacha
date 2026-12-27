// 任务节点的模型选择浮层：可搜索、按来源/媒体分类筛选、收藏置顶并展示行内决策信息。
// 候选资格只读 availableSourceModels；写回只调用 onPick（由任务节点接到 switchModel）。
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import type { CapabilityTable, ModelCapability } from "../core/capabilities";
import {
  filterModelChoices,
  MODEL_CATEGORY_FILTERS,
  modelChoices,
  modelSourcePrefixes,
  type ModelCategoryFilter,
  type ModelChoice,
  type ModelScope,
} from "../core/modelPicker";
import { DEFAULT_SOURCE_PREFIX } from "../core/modelSources";
import type { AvailableSourceModel } from "../core/settings";

export interface ModelPickerProps {
  table: CapabilityTable;
  availableModels: readonly ModelCapability[];
  availableSourceModels?: readonly AvailableSourceModel[];
  /** 当前高亮的有效选择（视频极速态折叠时是可见的同来源标准版标识）。 */
  selectedId: string;
  /** 触发器展示：当前模型名称、来源与不可用原因。 */
  label: string;
  /** 当前选择是否仍是可用候选；false 时触发器保留不可用/标红语义。 */
  currentAvailable: boolean;
  /** 任务锁定或只读时不可展开、改选。 */
  disabled: boolean;
  favoriteModels?: readonly string[];
  onToggleFavorite?: (favoriteId: string) => void;
  onPick: (modelId: string) => void;
}

const IME_PROCESS_KEY = 229;

function isImeComposing(event: { isComposing?: boolean; keyCode?: number }, composing: boolean): boolean {
  return composing || event.isComposing === true || event.keyCode === IME_PROCESS_KEY;
}

interface ChoiceGroup {
  key: string;
  label: string;
  items: ModelChoice[];
}

interface PickerControls {
  setOpen: Dispatch<SetStateAction<boolean>>;
  setQuery: Dispatch<SetStateAction<string>>;
  setScope: Dispatch<SetStateAction<ModelScope>>;
  setCategory: Dispatch<SetStateAction<ModelCategoryFilter>>;
  setActiveId: Dispatch<SetStateAction<string | null>>;
}

function groupsOf(ordered: readonly ModelChoice[], favorites: ReadonlySet<string>): ChoiceGroup[] {
  const groups: ChoiceGroup[] = [];
  const pinned = ordered.filter((choice) => favorites.has(choice.favoriteId));
  if (pinned.length > 0) groups.push({ key: "favorites", label: "收藏", items: pinned });
  for (const choice of ordered) {
    if (favorites.has(choice.favoriteId)) continue;
    const last = groups.at(-1);
    if (last && last.key === choice.category) last.items.push(choice);
    else groups.push({ key: choice.category, label: choice.categoryLabel, items: [choice] });
  }
  return groups;
}

function initialActiveId(choices: readonly ModelChoice[], selectedId: string): string | null {
  const current = choices.find((choice) => choice.id === selectedId || choice.favoriteId === selectedId);
  return current ? current.favoriteId : null;
}

function foundActiveIndex(ordered: readonly ModelChoice[], activeId: string | null): number {
  return activeId === null ? -1 : ordered.findIndex((choice) => choice.favoriteId === activeId);
}

function effectiveActiveIndex(foundActive: number, length: number): number {
  if (foundActive >= 0) return foundActive;
  return length > 0 ? 0 : -1;
}

function activeChoiceAt(ordered: readonly ModelChoice[], index: number): ModelChoice | null {
  return index >= 0 ? ordered[index] : null;
}

function optionIdFor(baseId: string, index: number): string | undefined {
  return index >= 0 ? `${baseId}-option-${index}` : undefined;
}

function rowClass(isActive: boolean, isCurrent: boolean): string {
  return `model-picker-row${isActive ? " is-active" : ""}${isCurrent ? " is-selected" : ""}`;
}

function isSourceScope(scope: ModelScope, prefix: string): boolean {
  return scope.kind === "source" && scope.prefix === prefix;
}

function emptyFavoritesText(query: string): string {
  const trimmed = query.trim();
  return trimmed ? `没有匹配“${trimmed}”的可用收藏模型` : "没有可用的已收藏模型";
}

function emptyTextFor(choiceCount: number, scope: ModelScope, category: ModelCategoryFilter, query: string): string {
  if (choiceCount === 0) return "当前没有可用的来源模型";
  if (scope.kind === "favorites") return emptyFavoritesText(query);
  const trimmed = query.trim();
  if (trimmed) return `没有匹配“${trimmed}”的可用模型`;
  if (category !== "all") return "当前分类没有可用模型";
  if (scope.kind === "source") return `来源 ${scope.prefix} 没有可用模型`;
  return "没有可用的模型";
}

function openPicker(
  controls: PickerControls,
  disabled: boolean,
  open: boolean,
  choices: readonly ModelChoice[],
  selectedId: string,
): void {
  if (disabled || open) return;
  controls.setQuery("");
  controls.setScope({ kind: "all" });
  controls.setCategory("all");
  controls.setActiveId(initialActiveId(choices, selectedId));
  controls.setOpen(true);
}

function closePickerWithFocus(controls: PickerControls, triggerRef: RefObject<HTMLButtonElement | null>): void {
  controls.setOpen(false);
  triggerRef.current?.focus();
}

function chooseModel(
  choice: ModelChoice,
  selectedId: string,
  onPick: (modelId: string) => void,
  controls: PickerControls,
  triggerRef: RefObject<HTMLButtonElement | null>,
): void {
  if (choice.id !== selectedId) onPick(choice.id);
  closePickerWithFocus(controls, triggerRef);
}

function moveActiveChoice(
  ordered: readonly ModelChoice[],
  foundActive: number,
  controls: PickerControls,
  delta: 1 | -1,
): void {
  if (ordered.length === 0) return;
  if (foundActive < 0) {
    const edge = delta === 1 ? ordered[0] : ordered[ordered.length - 1];
    controls.setActiveId(edge.favoriteId);
    return;
  }
  const next = Math.min(ordered.length - 1, Math.max(0, foundActive + delta));
  controls.setActiveId(ordered[next].favoriteId);
}

type SearchKeyAction = "down" | "up" | "first" | "last" | "enter" | "none";

function searchKeyAction(key: string, hasChoices: boolean): SearchKeyAction {
  if (key === "ArrowDown") return "down";
  if (key === "ArrowUp") return "up";
  if (!hasChoices) return "none";
  if (key === "Home") return "first";
  if (key === "End") return "last";
  if (key === "Enter") return "enter";
  return "none";
}

function handleSearchKeyDown(
  event: ReactKeyboardEvent<HTMLInputElement>,
  composing: boolean,
  ordered: readonly ModelChoice[],
  foundActive: number,
  activeChoice: ModelChoice | null,
  controls: PickerControls,
  onChoose: (choice: ModelChoice) => void,
): void {
  if (isImeComposing(event.nativeEvent, composing)) return;
  const action = searchKeyAction(event.key, ordered.length > 0);
  if (action === "none") return;
  event.preventDefault();
  if (action === "down" || action === "up") moveActiveChoice(ordered, foundActive, controls, action === "down" ? 1 : -1);
  else if (action === "first") controls.setActiveId(ordered[0].favoriteId);
  else if (action === "last") controls.setActiveId(ordered[ordered.length - 1].favoriteId);
  else if (activeChoice) onChoose(activeChoice);
}

function handleTriggerKey(
  event: ReactKeyboardEvent<HTMLButtonElement>,
  open: boolean,
  onOpen: () => void,
  onClose: () => void,
): void {
  if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") return;
  event.preventDefault();
  if (open) onClose();
  else onOpen();
}

function activateChoice(controls: PickerControls, current: string | null, favoriteId: string): void {
  if (current !== favoriteId) controls.setActiveId(favoriteId);
}

function pickScope(controls: PickerControls, next: ModelScope): void {
  controls.setScope(next);
  controls.setActiveId(null);
}

function pickCategory(controls: PickerControls, next: ModelCategoryFilter): void {
  controls.setCategory(next);
  controls.setActiveId(null);
}

function changeQuery(controls: PickerControls, next: string): void {
  controls.setQuery(next);
  controls.setActiveId(null);
}

function outsideClickHandler(
  rootRef: RefObject<HTMLDivElement | null>,
  triggerRef: RefObject<HTMLButtonElement | null>,
  setOpen: Dispatch<SetStateAction<boolean>>,
): (event: Event) => void {
  return (event) => {
    const target = event.target as Node | null;
    if (target && (rootRef.current?.contains(target) || triggerRef.current?.contains(target))) return;
    // 点击浮层外只收起；不改模型，也不抢走用户刚点击目标的焦点。
    setOpen(false);
  };
}

function escapeKeyHandler(
  setOpen: Dispatch<SetStateAction<boolean>>,
  triggerRef: RefObject<HTMLButtonElement | null>,
  composingRef: RefObject<boolean>,
): (event: KeyboardEvent) => void {
  return (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || isImeComposing(event, composingRef.current)) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    triggerRef.current?.focus();
  };
}

function useFocusSearch(open: boolean, searchRef: RefObject<HTMLInputElement | null>): void {
  useEffect(() => {
    if (open) searchRef.current?.focus();
  }, [open, searchRef]);
}

function useCloseWhenDisabled(disabled: boolean, open: boolean, setOpen: Dispatch<SetStateAction<boolean>>): void {
  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open, setOpen]);
}

function useKeepActiveValid(
  open: boolean,
  ordered: readonly ModelChoice[],
  activeId: string | null,
  setActiveId: Dispatch<SetStateAction<string | null>>,
): void {
  useEffect(() => {
    if (!open) return;
    if (ordered.length === 0) {
      if (activeId !== null) setActiveId(null);
      return;
    }
    if (!ordered.some((choice) => choice.favoriteId === activeId)) setActiveId(ordered[0].favoriteId);
  }, [open, ordered, activeId, setActiveId]);
}

function useDismissPicker(
  open: boolean,
  rootRef: RefObject<HTMLDivElement | null>,
  triggerRef: RefObject<HTMLButtonElement | null>,
  setOpen: Dispatch<SetStateAction<boolean>>,
  composingRef: RefObject<boolean>,
): void {
  useEffect(() => {
    if (!open) return;
    const outside = outsideClickHandler(rootRef, triggerRef, setOpen);
    const escape = escapeKeyHandler(setOpen, triggerRef, composingRef);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("mousedown", outside);
    document.addEventListener("click", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("click", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open, rootRef, triggerRef, setOpen, composingRef]);
}

interface TriggerProps {
  triggerRef: RefObject<HTMLButtonElement | null>;
  open: boolean;
  label: string;
  currentAvailable: boolean;
  disabled: boolean;
  listboxId: string | undefined;
  onOpen: () => void;
  onClose: () => void;
}

function ModelPickerTrigger({ triggerRef, open, label, currentAvailable, disabled, listboxId, onOpen, onClose }: TriggerProps) {
  return (
    <button
      ref={triggerRef}
      type="button"
      className={`model-picker-trigger${currentAvailable ? "" : " is-unavailable"}`}
      aria-label="模型"
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-controls={open && listboxId ? listboxId : undefined}
      title={label}
      disabled={disabled}
      onClick={open ? onClose : onOpen}
      onKeyDown={(event) => handleTriggerKey(event, open, onOpen, onClose)}
    >
      <span className="model-picker-value">{label}</span>
      <span className="model-picker-caret" aria-hidden="true">▾</span>
    </button>
  );
}

interface SearchProps {
  searchRef: RefObject<HTMLInputElement | null>;
  query: string;
  listboxId: string | undefined;
  activeOptionId: string | undefined;
  onChange: (value: string) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
}

function ModelPickerSearch({ searchRef, query, listboxId, activeOptionId, onChange, onKeyDown, onCompositionStart, onCompositionEnd }: SearchProps) {
  return (
    <div className="model-picker-search">
      <input
        ref={searchRef}
        type="text"
        role="combobox"
        aria-label="搜索模型"
        aria-autocomplete="list"
        aria-expanded={listboxId ? "true" : "false"}
        aria-controls={listboxId}
        aria-activedescendant={listboxId ? activeOptionId : undefined}
        autoComplete="off"
        spellCheck={false}
        placeholder="搜索模型名称、ID 或来源…"
        value={query}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
      />
    </div>
  );
}

interface FiltersProps {
  scope: ModelScope;
  category: ModelCategoryFilter;
  sourcePrefixes: readonly string[];
  onScope: (next: ModelScope) => void;
  onCategory: (next: ModelCategoryFilter) => void;
}

function ModelPickerFilters({ scope, category, sourcePrefixes, onScope, onCategory }: FiltersProps) {
  return (
    <div className="model-picker-filters">
      <div className="model-picker-filter-group" role="group" aria-label="筛选来源">
        <span className="model-picker-filter-label">来源</span>
        <div className="model-picker-chips">
          <button type="button" className="model-picker-chip" aria-pressed={scope.kind === "all"} onClick={() => onScope({ kind: "all" })}>全部</button>
          <button type="button" className="model-picker-chip" aria-pressed={scope.kind === "favorites"} onClick={() => onScope({ kind: "favorites" })}>收藏</button>
          {sourcePrefixes.map((prefix) => (
            <button
              key={prefix}
              type="button"
              className="model-picker-chip"
              aria-pressed={isSourceScope(scope, prefix)}
              title={prefix === DEFAULT_SOURCE_PREFIX ? "内置团队网关" : `只看来源 ${prefix}`}
              onClick={() => onScope({ kind: "source", prefix })}
            >
              {prefix}
            </button>
          ))}
        </div>
      </div>
      <div className="model-picker-filter-group" role="group" aria-label="筛选分类">
        <span className="model-picker-filter-label">分类</span>
        <div className="model-picker-chips">
          {MODEL_CATEGORY_FILTERS.map((item) => (
            <button
              key={item.value}
              type="button"
              className="model-picker-chip"
              aria-pressed={category === item.value}
              onClick={() => onCategory(item.value)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

interface OptionRowProps {
  baseId: string;
  choice: ModelChoice;
  optionIndex: number;
  isActive: boolean;
  isCurrent: boolean;
  isFavorite: boolean;
  onActivate: () => void;
  onChoose: () => void;
  onToggleFavorite: () => void;
  optionRef: (el: HTMLDivElement | null) => void;
  favoriteRef: (el: HTMLButtonElement | null) => void;
}

function ModelPickerOptionRow({ baseId, choice, optionIndex, isActive, isCurrent, isFavorite, onActivate, onChoose, onToggleFavorite, optionRef, favoriteRef }: OptionRowProps) {
  const favoriteAction = isFavorite ? "取消收藏" : "收藏";
  return (
    <div className={rowClass(isActive, isCurrent)} data-model-id={choice.id} onMouseMove={onActivate}>
      <div
        ref={optionRef}
        id={`${baseId}-option-${optionIndex}`}
        role="option"
        aria-selected={isCurrent}
        data-model-id={choice.id}
        className="model-picker-option"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onChoose}
      >
        <div className="model-picker-option-head">
          <span className="model-picker-option-name">{choice.model.display_name}</span>
          {isCurrent && <span className="model-picker-current">✓ 当前</span>}
        </div>
        <div className="model-picker-option-id mono muted">{choice.model.model_id}</div>
        <div className="model-picker-option-meta">
          <span className="model-picker-tag model-picker-source">{choice.sourcePrefix}</span>
          <span className="model-picker-tag">{choice.categoryLabel}</span>
          <span className="model-picker-tag">参考图上限 {choice.referenceLimit}</span>
          <span className={`model-picker-tag model-picker-price${choice.priceSummary.includes("¥") ? "" : " is-note"}`}>{choice.priceSummary}</span>
        </div>
      </div>
      <button
        ref={favoriteRef}
        type="button"
        className="model-picker-favorite"
        aria-pressed={isFavorite}
        aria-label={`${favoriteAction} ${choice.model.display_name}（${choice.sourcePrefix}）`}
        title={favoriteAction}
        onClick={onToggleFavorite}
      >
        {isFavorite ? "★" : "☆"}
      </button>
    </div>
  );
}

interface ListProps {
  baseId: string;
  listboxId: string | undefined;
  ordered: readonly ModelChoice[];
  groups: readonly ChoiceGroup[];
  optionIndex: ReadonlyMap<string, number>;
  effectiveActive: number;
  selectedId: string;
  favoriteSet: ReadonlySet<string>;
  emptyText: string;
  onActivate: (favoriteId: string) => void;
  onChoose: (choice: ModelChoice) => void;
  onToggleFavorite: (favoriteId: string) => void;
  onOptionRef: (favoriteId: string, el: HTMLDivElement | null) => void;
  onFavoriteRef: (favoriteId: string, el: HTMLButtonElement | null) => void;
}

function ModelPickerList({
  baseId,
  listboxId,
  ordered,
  groups,
  optionIndex,
  effectiveActive,
  selectedId,
  favoriteSet,
  emptyText,
  onActivate,
  onChoose,
  onToggleFavorite,
  onOptionRef,
  onFavoriteRef,
}: ListProps) {
  const optionIds = ordered.map((_, index) => optionIdFor(baseId, index)).filter((id): id is string => Boolean(id));
  return (
    <div className="model-picker-list">
      {listboxId && ordered.length > 0 && (
        <div
          id={listboxId}
          role="listbox"
          aria-label="可用模型"
          aria-owns={optionIds.join(" ")}
          className="model-picker-listbox"
        />
      )}
      {ordered.length === 0 ? (
        <div className="model-picker-empty" role="status">{emptyText}</div>
      ) : groups.flatMap((group, groupIndex) => [
        <div
          key={`heading-${group.key}`}
          role="presentation"
          aria-hidden="true"
          className={`model-picker-group-label${groupIndex === 0 ? " is-first" : ""}`}
        >
          {group.label}
        </div>,
        ...group.items.map((choice) => {
          const index = optionIndex.get(choice.favoriteId) ?? 0;
          return (
            <ModelPickerOptionRow
              key={choice.favoriteId}
              baseId={baseId}
              choice={choice}
              optionIndex={index}
              isActive={index === effectiveActive}
              isCurrent={choice.id === selectedId}
              isFavorite={favoriteSet.has(choice.favoriteId)}
              onActivate={() => onActivate(choice.favoriteId)}
              onChoose={() => onChoose(choice)}
              onToggleFavorite={() => onToggleFavorite(choice.favoriteId)}
              optionRef={(el) => onOptionRef(choice.favoriteId, el)}
              favoriteRef={(el) => onFavoriteRef(choice.favoriteId, el)}
            />
          );
        }),
      ])}
    </div>
  );
}

interface PopoverProps extends Omit<ListProps, "baseId" | "listboxId" | "emptyText"> {
  baseId: string;
  listboxId: string | undefined;
  searchRef: RefObject<HTMLInputElement | null>;
  query: string;
  scope: ModelScope;
  category: ModelCategoryFilter;
  sourcePrefixes: readonly string[];
  activeOptionId: string | undefined;
  emptyText: string;
  onQueryChange: (value: string) => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  onScope: (next: ModelScope) => void;
  onCategory: (next: ModelCategoryFilter) => void;
}

function ModelPickerPopover(props: PopoverProps) {
  return (
    <div className="model-picker-popover nodrag nowheel">
      <ModelPickerSearch
        searchRef={props.searchRef}
        query={props.query}
        listboxId={props.listboxId}
        activeOptionId={props.activeOptionId}
        onChange={props.onQueryChange}
        onKeyDown={props.onSearchKeyDown}
        onCompositionStart={props.onCompositionStart}
        onCompositionEnd={props.onCompositionEnd}
      />
      <ModelPickerFilters
        scope={props.scope}
        category={props.category}
        sourcePrefixes={props.sourcePrefixes}
        onScope={props.onScope}
        onCategory={props.onCategory}
      />
      <ModelPickerList
        baseId={props.baseId}
        listboxId={props.listboxId}
        ordered={props.ordered}
        groups={props.groups}
        optionIndex={props.optionIndex}
        effectiveActive={props.effectiveActive}
        selectedId={props.selectedId}
        favoriteSet={props.favoriteSet}
        emptyText={props.emptyText}
        onActivate={props.onActivate}
        onChoose={props.onChoose}
        onToggleFavorite={props.onToggleFavorite}
        onOptionRef={props.onOptionRef}
        onFavoriteRef={props.onFavoriteRef}
      />
      <div className="model-picker-hint muted small">↑↓ 选择 · Enter 确认 · Esc 取消</div>
    </div>
  );
}

const NO_FAVORITES: readonly string[] = [];

function favoritesOf(favoriteModels: readonly string[] | undefined): readonly string[] {
  return favoriteModels ?? NO_FAVORITES;
}

function activeFavoriteIdOf(choice: ModelChoice | null): string | null {
  return choice?.favoriteId ?? null;
}

function rememberRef<T>(refs: Map<string, T>, favoriteId: string, element: T | null): void {
  if (element) refs.set(favoriteId, element);
  else refs.delete(favoriteId);
}

function toggleFavoriteWithFocus(
  favoriteId: string,
  scope: ModelScope,
  favoriteSet: ReadonlySet<string>,
  ordered: readonly ModelChoice[],
  pendingFavoriteFocusRef: RefObject<string | null | undefined>,
  onToggleFavorite: ((favoriteId: string) => void) | undefined,
): void {
  if (scope.kind === "favorites" && favoriteSet.has(favoriteId)) {
    const index = ordered.findIndex((choice) => choice.favoriteId === favoriteId);
    const neighbor = ordered[index + 1] ?? ordered[index - 1];
    pendingFavoriteFocusRef.current = neighbor ? neighbor.favoriteId : null;
  } else {
    // 取消/添加置顶会让行跨分组迁移；重排后把焦点目标滚回可视区，而不是只滚动活动项。
    pendingFavoriteFocusRef.current = favoriteId;
  }
  onToggleFavorite?.(favoriteId);
}

function useResetPickerWhenClosed(
  open: boolean,
  composingRef: RefObject<boolean>,
  pendingFavoriteFocusRef: RefObject<string | null | undefined>,
): void {
  useEffect(() => {
    if (!open) {
      composingRef.current = false;
      pendingFavoriteFocusRef.current = undefined;
    }
  }, [open, composingRef, pendingFavoriteFocusRef]);
}

function useScrollActiveChoice(
  open: boolean,
  activeFavoriteId: string | null,
  ordered: readonly ModelChoice[],
  optionRefs: RefObject<Map<string, HTMLDivElement>>,
): void {
  useEffect(() => {
    if (!open || activeFavoriteId === null) return;
    optionRefs.current.get(activeFavoriteId)?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeFavoriteId, ordered, optionRefs]);
}

function useRestoreFavoriteFocus(
  open: boolean,
  ordered: readonly ModelChoice[],
  favorites: readonly string[],
  pendingFavoriteFocusRef: RefObject<string | null | undefined>,
  favoriteRefs: RefObject<Map<string, HTMLButtonElement>>,
  searchRef: RefObject<HTMLInputElement | null>,
): void {
  useEffect(() => {
    if (!open || pendingFavoriteFocusRef.current === undefined) return;
    const target = pendingFavoriteFocusRef.current;
    pendingFavoriteFocusRef.current = undefined;
    if (target === null || !ordered.some((choice) => choice.favoriteId === target)) {
      searchRef.current?.focus();
      return;
    }
    const element = favoriteRefs.current.get(target);
    if (!element) {
      searchRef.current?.focus();
      return;
    }
    element.focus();
    element.scrollIntoView?.({ block: "nearest" });
  }, [open, ordered, favorites, pendingFavoriteFocusRef, favoriteRefs, searchRef]);
}

export function ModelPicker({
  table,
  availableModels,
  availableSourceModels,
  selectedId,
  label,
  currentAvailable,
  disabled,
  favoriteModels,
  onToggleFavorite,
  onPick,
}: ModelPickerProps) {
  const favorites = favoritesOf(favoriteModels);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<ModelScope>({ kind: "all" });
  const [category, setCategory] = useState<ModelCategoryFilter>("all");
  const [activeId, setActiveId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const optionRefs = useRef(new Map<string, HTMLDivElement>());
  const favoriteRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFavoriteFocusRef = useRef<string | null | undefined>(undefined);
  const baseId = useId();
  const controls: PickerControls = { setOpen, setQuery, setScope, setCategory, setActiveId };

  const choices = useMemo(
    () => modelChoices(table, availableSourceModels, availableModels),
    [table, availableSourceModels, availableModels],
  );
  const sourcePrefixes = useMemo(() => modelSourcePrefixes(choices), [choices]);
  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);
  const ordered = useMemo(
    () => filterModelChoices(choices, { query, scope, category, favorites }),
    [choices, query, scope, category, favorites],
  );
  const groups = useMemo(() => groupsOf(ordered, favoriteSet), [ordered, favoriteSet]);
  const optionIndex = useMemo(() => new Map(ordered.map((choice, index) => [choice.favoriteId, index])), [ordered]);
  // 无候选时不渲染空 listbox：组合框收起语义，等候选恢复后重新关联列表与活动项。
  const listboxId = ordered.length > 0 ? `${baseId}-listbox` : undefined;
  const foundActive = foundActiveIndex(ordered, activeId);
  const effectiveActive = effectiveActiveIndex(foundActive, ordered.length);
  const activeChoice = activeChoiceAt(ordered, effectiveActive);
  const activeOptionId = listboxId ? optionIdFor(baseId, effectiveActive) : undefined;

  useFocusSearch(open, searchRef);
  useCloseWhenDisabled(disabled, open, setOpen);
  useKeepActiveValid(open, ordered, activeId, setActiveId);
  useDismissPicker(open, rootRef, triggerRef, setOpen, composingRef);

  const activeFavoriteId = activeFavoriteIdOf(activeChoice);
  useResetPickerWhenClosed(open, composingRef, pendingFavoriteFocusRef);
  useScrollActiveChoice(open, activeFavoriteId, ordered, optionRefs);
  useRestoreFavoriteFocus(open, ordered, favorites, pendingFavoriteFocusRef, favoriteRefs, searchRef);

  const close = () => closePickerWithFocus(controls, triggerRef);
  const openMenu = () => openPicker(controls, disabled, open, choices, selectedId);
  const choose = (choice: ModelChoice) => chooseModel(choice, selectedId, onPick, controls, triggerRef);
  const activate = (favoriteId: string) => activateChoice(controls, activeId, favoriteId);
  const toggleFavorite = (favoriteId: string) => toggleFavoriteWithFocus(favoriteId, scope, favoriteSet, ordered, pendingFavoriteFocusRef, onToggleFavorite);
  const onOptionRef = (favoriteId: string, el: HTMLDivElement | null) => rememberRef(optionRefs.current, favoriteId, el);
  const onFavoriteRef = (favoriteId: string, el: HTMLButtonElement | null) => rememberRef(favoriteRefs.current, favoriteId, el);
  const onCompositionStart = () => {
    composingRef.current = true;
  };
  const onCompositionEnd = () => {
    composingRef.current = false;
  };

  return (
    <div ref={rootRef} className="model-picker">
      <ModelPickerTrigger
        triggerRef={triggerRef}
        open={open}
        label={label}
        currentAvailable={currentAvailable}
        disabled={disabled}
        listboxId={listboxId}
        onOpen={openMenu}
        onClose={close}
      />
      {open && (
        <ModelPickerPopover
          baseId={baseId}
          listboxId={listboxId}
          ordered={ordered}
          groups={groups}
          optionIndex={optionIndex}
          effectiveActive={effectiveActive}
          selectedId={selectedId}
          favoriteSet={favoriteSet}
          emptyText={emptyTextFor(choices.length, scope, category, query)}
          onActivate={activate}
          onChoose={choose}
          onToggleFavorite={toggleFavorite}
          onOptionRef={onOptionRef}
          onFavoriteRef={onFavoriteRef}
          searchRef={searchRef}
          query={query}
          scope={scope}
          category={category}
          sourcePrefixes={sourcePrefixes}
          activeOptionId={activeOptionId}
          onQueryChange={(next) => changeQuery(controls, next)}
          onSearchKeyDown={(event) => handleSearchKeyDown(event, composingRef.current, ordered, foundActive, activeChoice, controls, choose)}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={onCompositionEnd}
          onScope={(next) => pickScope(controls, next)}
          onCategory={(next) => pickCategory(controls, next)}
        />
      )}
    </div>
  );
}
