import {
  appDateTimeToIso,
  formatAppDate,
  formatAppDateTime,
  formatAppDateTimeToMinute,
  formatAppTime,
  shiftCalendarDate,
  toAppTimeInput,
} from "../time";
import { taskDetails, taskTitle } from "../taskText";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";
import {
  ArrowCounterClockwise,
  CalendarBlank,
  CaretDown,
  CaretLeft,
  CaretRight,
  Check,
  CheckCircle,
  ClockCounterClockwise,
  Copy,
  DotsThree,
  DotsSixVertical,
  DownloadSimple,
  GearSix,
  ListChecks,
  MagnifyingGlass,
  NotePencil,
  Pause,
  Play,
  Plus,
  Stop,
  Timer,
  Trash,
  X,
} from "@phosphor-icons/react";
import {
  bridge,
  type ProgressRecordDto,
  type SettingsDto,
  type SummaryResult,
  type TaskActivityDto,
  type TaskDto,
  type TaskListResult,
  type TaskProgressResult,
  type TimerListResult,
} from "../bridge";
import {
  applyTheme,
  IconButton,
  toLocalDateInput,
  useBridgeRefresh,
} from "../ui";
import { TaskPicker } from "../components/TaskPicker";
import {
  TaskImages,
  TaskImageButton,
  DraftImages,
  clipboardImages,
  prepareImage,
  type PreparedTaskImage,
} from "../components/TaskImages";
import { PomodoroTimeline } from "../components/PomodoroTimeline";

type TaskNode = TaskDto & { children: TaskNode[] };
type TaskReorderSection = "groupedRoots" | "ungroupedRoots" | "subtasks";
type TaskDropPlacement = "before" | "after";

interface TaskReorderConfig {
  section: TaskReorderSection;
  orderedTaskIds: number[];
  disabled: boolean;
}

interface TaskDragVisual {
  taskId: number;
  title: string;
  clientX: number;
  clientY: number;
  targetTaskId: number | null;
  placement: TaskDropPlacement | null;
  invalid: boolean;
}

interface PendingTaskDrag {
  pointerId: number;
  task: TaskDto;
  config: TaskReorderConfig;
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  active: boolean;
  activationTimer: number | null;
  captureElement: HTMLElement;
  scrollContainer: HTMLElement | null;
  targetTaskId: number | null;
  placement: TaskDropPlacement | null;
  invalid: boolean;
}

type TaskContentSaveStatus = "saved" | "unsaved" | "saving" | "error";

interface TaskContentDraftEntry {
  value: string;
  baseline: string;
  revision: number;
  status: TaskContentSaveStatus;
}

const TASK_EXPANSION_STORAGE_KEY = "taskato.expandedTaskIds";
const PROGRESS_RECORD_PREVIEW_COUNT = 3;
const TASK_REORDER_LONG_PRESS_MS = 300;
const TASK_REORDER_MOVE_TOLERANCE = 6;
const TASK_REORDER_SCROLL_EDGE = 42;
const TASK_REORDER_SCROLL_STEP = 10;

function loadStoredTaskExpansion(): {
  hasStoredValue: boolean;
  taskIds: Set<number>;
} {
  const rawValue = window.localStorage.getItem(TASK_EXPANSION_STORAGE_KEY);
  if (rawValue == null) return { hasStoredValue: false, taskIds: new Set() };
  try {
    const parsed = JSON.parse(rawValue) as unknown;
    if (!Array.isArray(parsed))
      return { hasStoredValue: false, taskIds: new Set() };
    return {
      hasStoredValue: true,
      taskIds: new Set(
        parsed.filter(
          (taskId): taskId is number =>
            Number.isInteger(taskId) && taskId > 0,
        ),
      ),
    };
  } catch {
    return { hasStoredValue: false, taskIds: new Set() };
  }
}

export function compareTaskDisplayOrder(left: TaskDto, right: TaskDto): number {
  const completionGroupOrder =
    Number(left.isCompleted) - Number(right.isCompleted);
  if (completionGroupOrder !== 0) return completionGroupOrder;
  return (
    right.priority - left.priority ||
    left.orderIndex - right.orderIndex ||
    Date.parse(right.createdAt) - Date.parse(left.createdAt) ||
    right.id - left.id
  );
}

export function moveTaskId(
  orderedTaskIds: number[],
  taskId: number,
  targetTaskId: number,
  placement: TaskDropPlacement,
): number[] {
  if (taskId === targetTaskId) return orderedTaskIds;
  const nextTaskIds = orderedTaskIds.filter((candidateId) => candidateId !== taskId);
  const targetIndex = nextTaskIds.indexOf(targetTaskId);
  if (targetIndex < 0) return orderedTaskIds;
  nextTaskIds.splice(targetIndex + (placement === "after" ? 1 : 0), 0, taskId);
  return nextTaskIds;
}

function taskReorderConfig(
  tasks: TaskDto[],
  task: TaskDto,
  section: TaskReorderSection,
  disabled: boolean,
): TaskReorderConfig {
  return {
    section,
    disabled,
    orderedTaskIds: tasks
      .filter(
        (candidate) =>
          candidate.priority === task.priority &&
          candidate.isCompleted === task.isCompleted,
      )
      .map((candidate) => candidate.id),
  };
}

export function buildTree(tasks: TaskDto[]): TaskNode[] {
  const nodes = new Map(
    tasks.map((task) => [task.id, { ...task, children: [] } as TaskNode]),
  );
  const roots: TaskNode[] = [];
  nodes.forEach((node) => {
    const parent = node.parentId == null ? null : nodes.get(node.parentId);
    if (parent) parent.children.push(node);
    else roots.push(node);
  });
  nodes.forEach((node) => node.children.sort(compareTaskDisplayOrder));
  return roots.sort(compareTaskDisplayOrder);
}

export function filterTasksWithAncestors(
  tasks: TaskDto[],
  keyword: string,
): TaskDto[] {
  const query = keyword.trim().toLocaleLowerCase();
  if (!query) return tasks;
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visibleIds = new Set<number>();
  for (const task of tasks) {
    if (!task.title.toLocaleLowerCase().includes(query)) continue;
    let current: TaskDto | undefined = task;
    while (current && !visibleIds.has(current.id)) {
      visibleIds.add(current.id);
      current = current.parentId == null ? undefined : byId.get(current.parentId);
    }
  }
  // 搜索结果保留祖先链，避免命中的子任务被错误提升成顶级任务。
  return tasks.filter((task) => visibleIds.has(task.id));
}

const TREE_PANE_DEFAULT = 300;
const TREE_PANE_COLLAPSED_WIDTH = 200;
const TREE_PANE_MIN = 220;
const TREE_PANE_MAX = 560;
const INSPECTOR_PANE_DEFAULT = 310;
const INSPECTOR_PANE_MIN = 250;
const INSPECTOR_PANE_MAX = 560;
const CANVAS_PANE_MIN = 360;
const RESIZER_WIDTH = 24;
const CONTEXT_MENU_VIEWPORT_GAP = 8;

function storedPaneWidth(key: string, fallback: number): number {
  const value = Number(window.localStorage.getItem(key));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), Math.max(minimum, maximum));
}

export function formatTimerSeconds(totalSeconds: number): string {
  const safeSeconds = Math.max(0, Math.round(totalSeconds));
  const minutes = Math.floor(safeSeconds / 60);
  const seconds = safeSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function timerAdjustmentValues(
  minimum: number,
  maximum: number,
  step: number,
): number[] {
  const safeStep = Math.max(1, step);
  const safeMaximum = Math.max(minimum, maximum);
  const values: number[] = [];
  for (let value = minimum; value <= safeMaximum; value += safeStep)
    values.push(value);
  if (values.at(-1) !== safeMaximum) values.push(safeMaximum);
  return values;
}

export function normalizeTimerAdjustment(
  value: number,
  minimum: number,
  maximum: number,
  step: number,
): number {
  const values = timerAdjustmentValues(minimum, maximum, step);
  const target = clamp(value, minimum, maximum);
  return values.reduce((closest, candidate) =>
    Math.abs(candidate - target) < Math.abs(closest - target)
      ? candidate
      : closest,
  );
}

const priorityLabels = ["无", "低", "中", "高"] as const;

function PrioritySelector({
  value,
  onChange,
  label,
  caption = "优先级",
  className = "",
  disabled = false,
}: {
  value: number;
  onChange(value: number): void;
  label: string;
  caption?: string;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <div
      className={`priority-selector ${className}`.trim()}
      role="radiogroup"
      aria-label={label}
      aria-busy={disabled}
    >
      <span>{caption}</span>
      {priorityLabels.map((priority, index) => (
        <button
          key={priority}
          type="button"
          role="radio"
          aria-label={`${label}：${priority}`}
          aria-checked={value === index}
          disabled={disabled}
          className={`priority-option priority-${index} ${value === index ? "selected" : ""}`}
          onClick={() => onChange(index)}
        >
          {priority}
        </button>
      ))}
    </div>
  );
}

function goalDateText(date: string) {
  const [year, month, day] = date.split("-");
  const prefix = year === toLocalDateInput().slice(0, 4) ? "" : `${year}/`;
  const weekday = new Date(date).toLocaleDateString("zh-CN", { weekday: "short", timeZone: "UTC" });
  return `${prefix}${Number(month)}/${Number(day)} ${weekday}`;
}

function GoalBadge({ task }: { task: TaskDto }) {
  if (!task.goal || task.isCompleted) return null;
  const { date, isExtra, carried } = task.goal;
  const today = toLocalDateInput();
  const kind = date === today ? (isExtra ? "extra" : "today")
    : date === shiftCalendarDate(today, 1) ? "tomorrow" : "future";
  const label = kind === "future" ? goalDateText(date)
    : { extra: "今日额外", today: "今日目标", tomorrow: "明日目标" }[kind];
  return (
    <span className={`task-goal-badge goal-${kind}`} title={`${date}${carried ? " · 自动顺延" : ""}`}>
      <CalendarBlank size={12} />{label}
    </span>
  );
}

function GoalMenu({ task, onSet }: { task: TaskDto; onSet(days: number | null): void }) {
  const today = toLocalDateInput();
  const daysUntil = (date: string) => (Date.parse(date) - Date.parse(today)) / 86_400_000;
  const existing = task.goal ? daysUntil(task.goal.date) : null;
  const [value, setValue] = useState(String(existing && existing > 1 ? existing : 2));
  const input = useRef<HTMLInputElement>(null);
  const days = Number(value);
  const max = daysUntil("9999-12-31");
  const valid = /^\d+$/.test(value) && days >= 1 && days <= max;

  useEffect(() => {
    const field = input.current!;
    const adjust = (event: WheelEvent) => {
      if (document.activeElement !== field || !event.deltaY) return;
      event.preventDefault();
      setValue((current) => String(clamp((Number(current) || 0) - Math.sign(event.deltaY), 1, max)));
    };
    field.addEventListener("wheel", adjust, { passive: false });
    return () => field.removeEventListener("wheel", adjust);
  }, [max]);

  return (
    <div className="task-goal-menu">
      <span className="priority-context-menu-title">目标设置</span>
      {["今日额外目标", "明日目标"].map((label, index) => {
        const checked = index === 0 ? !!task.goal?.isExtra : existing === 1;
        return (
          <button key={label} type="button" role="menuitemradio" aria-checked={checked}
            className="priority-context-option" onClick={() => onSet(index)}>
            {label}{checked && <Check size={14} weight="bold" />}
          </button>
        );
      })}
      <div className="goal-days-row">
        <label>
          未来
          <input ref={input} type="text" inputMode="numeric" aria-label="未来目标天数"
            title="点击后滚动或输入天数，按回车确认" aria-invalid={!valid}
            value={value} onChange={(event) => setValue(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
            onClick={(event) => event.currentTarget.select()}
            onKeyDown={(event) => {
              if (event.key === "Escape") return;
              event.stopPropagation();
              if (event.key === "Enter" && valid) onSet(days);
              if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                event.preventDefault();
                setValue(String(clamp((days || 0) + (event.key === "ArrowUp" ? 1 : -1), 1, max)));
              }
            }}
          />
          天
        </label>
        <button type="button" role="menuitem" disabled={!valid} onClick={() => onSet(days)}>
          确定
        </button>
      </div>
      <small aria-live="polite" className="goal-date-preview">
        {valid ? goalDateText(shiftCalendarDate(today, days)) : "请输入有效的正整数天数"}
      </small>
      {task.goal && (
        <button type="button" role="menuitem" className="priority-context-option" onClick={() => onSet(null)}>
          取消目标
        </button>
      )}
    </div>
  );
}

function PriorityContextMenu({
  task,
  left,
  top,
  disabled,
  onChange,
  onSetGoal,
  onDelete,
  onClose,
  isFocusTarget,
  onToggleFocusTarget,
}: {
  task: TaskDto;
  left: number;
  top: number;
  disabled: boolean;
  onChange(priority: number): void;
  onSetGoal(days: number | null): void;
  onDelete(): void;
  onClose(): void;
  isFocusTarget: boolean;
  onToggleFocusTarget?: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const menu = menuRef.current!;
    const gap = CONTEXT_MENU_VIEWPORT_GAP;
    menu.style.left = `${clamp(left, gap, window.innerWidth - menu.offsetWidth - gap)}px`;
    menu.style.top = `${clamp(top, gap, window.innerHeight - menu.offsetHeight - gap)}px`;
  }, [left, top, task]);

  useEffect(() => {
    const closeOnOutsideClick = (event: globalThis.MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    const focusTimer = window.setTimeout(() => {
      menuRef.current
        ?.querySelector<HTMLButtonElement>('.priority-context-option[aria-label][aria-checked="true"]')
        ?.focus();
    });
    window.addEventListener("mousedown", closeOnOutsideClick);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener("mousedown", closeOnOutsideClick);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = [
      ...(menuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled), [role="menuitem"]:not(:disabled)',
      ) ?? []),
    ];
    if (items.length === 0) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Home") items[0].focus();
    else if (event.key === "End") items.at(-1)?.focus();
    else {
      const offset = event.key === "ArrowDown" ? 1 : -1;
      const nextIndex = (currentIndex + offset + items.length) % items.length;
      items[nextIndex].focus();
    }
  };

  return (
    <div
      ref={menuRef}
      className="priority-context-menu"
      role="menu"
      aria-label={`“${taskTitle(task.title)}”的任务菜单`}
      style={{ left, top }}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={moveFocus}
    >
      {onToggleFocusTarget && (
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={isFocusTarget}
          className="priority-context-option"
          onClick={onToggleFocusTarget}
        >
          <span>{isFocusTarget ? "取消专注目标" : "设为专注目标"}</span>
          {isFocusTarget && <Check size={14} weight="bold" />}
        </button>
      )}
      {!task.isCompleted && <GoalMenu task={task} onSet={onSetGoal} />}
      <span className="priority-context-menu-title" role="presentation">
        切换优先级
      </span>
      {priorityLabels.map((priority, index) => (
        <button
          key={priority}
          type="button"
          role="menuitemradio"
          aria-label={`切换为${priority}优先级`}
          aria-checked={task.priority === index}
          disabled={disabled}
          className={`priority-context-option priority-${index}`}
          onClick={() => onChange(index)}
        >
          <span>{priority}</span>
          {task.priority === index && <Check size={14} weight="bold" />}
        </button>
      ))}
      <button
        type="button"
        role="menuitem"
        className="progress-context-delete"
        disabled={disabled}
        onClick={onDelete}
      >
        <Trash size={16} />
        删除
      </button>
    </div>
  );
}

function TaskTreeRow({
  task,
  selectedId,
  expanded,
  onToggle,
  onSelect,
  onEditContent,
  onComplete,
  onOpenPriorityMenu,
  reorder,
  dragVisual,
  onReorderPointerDown,
  onReorderPointerMove,
  onReorderPointerUp,
  onReorderPointerCancel,
  onReorderKeyDown,
}: {
  task: TaskNode;
  selectedId: number | null;
  expanded: Set<number>;
  onToggle(id: number): void;
  onSelect(id: number): void;
  onEditContent(id: number): void;
  onComplete(task: TaskDto): void;
  onOpenPriorityMenu(task: TaskDto, clientX: number, clientY: number): void;
  reorder?: TaskReorderConfig;
  dragVisual: TaskDragVisual | null;
  onReorderPointerDown(
    event: PointerEvent<HTMLDivElement>,
    task: TaskDto,
    config: TaskReorderConfig,
  ): void;
  onReorderPointerMove(event: PointerEvent<HTMLDivElement>): void;
  onReorderPointerUp(event: PointerEvent<HTMLDivElement>): void;
  onReorderPointerCancel(event: PointerEvent<HTMLDivElement>): void;
  onReorderKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    task: TaskDto,
    config: TaskReorderConfig,
  ): void;
}) {
  const isParent = task.hasChildren;
  const hasVisibleChildren = task.children.length > 0;
  const isExpanded = expanded.has(task.id);
  const canReorder = reorder && !reorder.disabled && reorder.orderedTaskIds.length > 1;
  const dropIndicatorClass =
    dragVisual?.targetTaskId === task.id && dragVisual.placement
      ? `task-drop-${dragVisual.placement}`
      : "";
  return (
    <div className={`tree-branch ${hasVisibleChildren ? "has-children" : ""}`}>
      <div
        className={`tree-row ${isParent ? "parent-node" : "leaf-node"} ${
          selectedId === task.id ? "selected" : ""
        } ${dragVisual?.taskId === task.id ? "task-reorder-source" : ""} ${dropIndicatorClass}`.trim()}
        data-reorder-task-id={reorder ? task.id : undefined}
        data-reorder-section={reorder?.section}
        onPointerDown={(event) =>
          reorder && onReorderPointerDown(event, task, reorder)
        }
        onPointerMove={onReorderPointerMove}
        onPointerUp={onReorderPointerUp}
        onPointerCancel={onReorderPointerCancel}
        onLostPointerCapture={onReorderPointerCancel}
        onContextMenu={(event) => {
          event.preventDefault();
          onOpenPriorityMenu(task, event.clientX, event.clientY);
        }}
      >
        {reorder ? (
          <button
            type="button"
            className="task-drag-handle"
            data-task-drag-handle
            disabled={!canReorder}
            aria-label={`调整“${taskTitle(task.title)}”的顺序`}
            title={
              reorder.disabled
                ? "清除任务筛选后可调整顺序"
                : canReorder
                  ? "拖动调整顺序，或使用上下方向键"
                  : "当前分组没有其他可排序任务"
            }
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => onReorderKeyDown(event, task, reorder)}
          >
            <DotsSixVertical size={15} weight="bold" />
          </button>
        ) : (
          <span className="task-drag-handle-placeholder" />
        )}
        <button
          className="tree-expand"
          aria-label={
            hasVisibleChildren
              ? isExpanded
                ? "收起子任务"
                : "展开子任务"
              : "无子任务"
          }
          onClick={() => hasVisibleChildren && onToggle(task.id)}
        >
          {hasVisibleChildren ? (
            <CaretRight className={isExpanded ? "rotated" : ""} size={14} />
          ) : (
            <span />
          )}
        </button>
        {isParent ? (
          <button
            className={`group-state ${task.isCompleted ? "completed" : ""}`}
            aria-label={task.isCompleted ? "取消完成父任务" : "完成父任务"}
            title="所有叶子任务完成后，可手动完成父任务"
            onClick={() => onComplete(task)}
          >
            {task.isCompleted ? (
              <Check size={12} weight="bold" />
            ) : (
              <ListChecks size={13} />
            )}
          </button>
        ) : (
          <button
            className={`task-check ${task.isCompleted ? "checked" : ""}`}
            aria-label={task.isCompleted ? "取消完成" : "标记完成"}
            onClick={() => onComplete(task)}
          >
            {task.isCompleted && <Check size={12} weight="bold" />}
          </button>
        )}
        <button
          className="tree-title"
          aria-label={taskTitle(task.title)}
          title={task.parentId == null ? taskTitle(task.title) : `${taskTitle(task.title)}（双击编辑任务内容）`}
          onClick={() => onSelect(task.id)}
          onDoubleClick={() => task.parentId != null && onEditContent(task.id)}
        >
          {task.goal ? (
            <>
              <span className="tree-goal-title">{taskTitle(task.title)}</span>
              <GoalBadge task={task} />
            </>
          ) : taskTitle(task.title)}
        </button>
        <span className="tree-task-badges">
          {task.hasImages && <TaskImageButton taskId={task.id} />}
          <span className={`priority-badge priority-${task.priority}`}>
            {priorityLabels[task.priority]}
          </span>
        </span>
        {isParent && (
          <span className="tree-parent-progress">
            <i>
              <b
                style={{
                  width: `${task.totalLeafCount ? (task.completedLeafCount / task.totalLeafCount) * 100 : 0}%`,
                }}
              />
            </i>
            <span>
              {task.completedLeafCount}/{task.totalLeafCount}
            </span>
          </span>
        )}
      </div>
      {hasVisibleChildren && isExpanded && (
        <div className="tree-children">
          {task.children.map((child) => (
            <TaskTreeRow
              key={child.id}
              task={child}
              selectedId={selectedId}
              expanded={expanded}
              onToggle={onToggle}
              onSelect={onSelect}
              onEditContent={onEditContent}
              onComplete={onComplete}
              onOpenPriorityMenu={onOpenPriorityMenu}
              dragVisual={dragVisual}
              onReorderPointerDown={onReorderPointerDown}
              onReorderPointerMove={onReorderPointerMove}
              onReorderPointerUp={onReorderPointerUp}
              onReorderPointerCancel={onReorderPointerCancel}
              onReorderKeyDown={onReorderKeyDown}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ParentCandidateRow({
  task,
  currentParentId,
  onSelect,
}: {
  task: TaskNode;
  currentParentId: number | null;
  onSelect(id: number): void;
}) {
  return (
    <>
      <button
        className={`parent-option ${currentParentId === task.id ? "selected" : ""}`}
        style={
          { "--candidate-depth": `${task.depth * 18}px` } as React.CSSProperties
        }
        role="treeitem"
        aria-selected={currentParentId === task.id}
        onClick={() => onSelect(task.id)}
      >
        <span className="parent-option-marker" />
        <span>{taskTitle(task.title)}</span>
        {task.hasChildren && (
          <small>
            {task.completedLeafCount}/{task.totalLeafCount}
          </small>
        )}
      </button>
      {task.children.map((child) => (
        <ParentCandidateRow
          key={child.id}
          task={child}
          currentParentId={currentParentId}
          onSelect={onSelect}
        />
      ))}
    </>
  );
}

function ParentTaskPicker({
  task,
  candidates,
  currentParentTitle,
  onMove,
}: {
  task: TaskDto;
  candidates: TaskDto[];
  currentParentTitle: string | null;
  onMove(parentId: number | null): void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const controlRef = useRef<HTMLDivElement>(null);
  const candidateTree = useMemo(
    () => buildTree(filterTasksWithAncestors(candidates, query)),
    [candidates, query],
  );

  useEffect(() => {
    if (!open) return;
    const close = (event: globalThis.MouseEvent) => {
      if (!controlRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  const choose = (parentId: number | null) => {
    setOpen(false);
    setQuery("");
    if (parentId !== task.parentId) onMove(parentId);
  };

  return (
    <div className="parent-picker" ref={controlRef}>
      <button
        className="parent-picker-trigger"
        aria-haspopup="tree"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span>
          <small>当前父任务</small>
          <strong>{currentParentTitle ?? "未归类（顶级任务）"}</strong>
        </span>
        <span className="parent-picker-action">更改</span>
      </button>
      {open && (
        <div
          className="parent-picker-popover"
          role="dialog"
          aria-label="选择父任务"
        >
          <label className="parent-picker-search">
            <MagnifyingGlass size={15} />
            <input
              autoFocus
              type="search"
              placeholder="搜索父任务"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <div className="parent-picker-tree" role="tree">
            <button
              className={`parent-option root-option ${task.parentId == null ? "selected" : ""}`}
              role="treeitem"
              aria-selected={task.parentId == null}
              onClick={() => choose(null)}
            >
              <span className="parent-option-marker" />
              <span>设为顶级任务</span>
              <small>移入未归类任务</small>
            </button>
            {candidateTree.map((candidate) => (
              <ParentCandidateRow
                key={candidate.id}
                task={candidate}
                currentParentId={task.parentId}
                onSelect={choose}
              />
            ))}
            {candidateTree.length === 0 && <p>没有匹配的可用父任务。</p>}
          </div>
        </div>
      )}
    </div>
  );
}

function CompletionDialog({
  task,
  onClose,
  onComplete,
}: {
  task: TaskDto;
  onClose(): void;
  onComplete(duration: number | null): void;
}) {
  const [duration, setDuration] = useState("");
  return (
    <div className="modal-backdrop">
      <section className="modal" role="dialog" aria-modal="true">
        <header>
          <div>
            <span className="section-kicker">
              {task.hasChildren ? "完成父任务" : "完成叶子任务"}
            </span>
            <h2>{taskTitle(task.title)}</h2>
          </div>
          <IconButton label="关闭" onClick={onClose}>
            <X size={19} />
          </IconButton>
        </header>
        <p>
          {task.hasChildren
            ? "所有叶子任务已经完成；确认后才会记录这项父级成果。"
            : "可以记录本次实际专注时长；父任务仍需由你手动确认完成。"}
        </p>
        {!task.hasChildren && (
          <div className="modal-fields">
            <label>
              <span>专注时长（分钟，可选）</span>
              <input
                autoFocus
                type="number"
                min="1"
                value={duration}
                onChange={(event) => setDuration(event.target.value)}
              />
            </label>
          </div>
        )}
        <footer>
          <button className="secondary-button" onClick={onClose}>
            取消
          </button>
          <button
            className="primary-button"
            onClick={() => onComplete(duration ? Number(duration) : null)}
          >
            <Check size={17} />
            确认完成
          </button>
        </footer>
      </section>
    </div>
  );
}

function toDateTimeFields(value: string | Date): { date: string; time: string } {
  const date = new Date(value);
  return {
    date: toLocalDateInput(date),
    time: toAppTimeInput(date),
  };
}

function formatProgressDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (hours && remainder) return `${hours} 小时 ${remainder} 分钟`;
  if (hours) return `${hours} 小时`;
  return `${minutes} 分钟`;
}

function ProgressEditorDialog({
  tasks,
  initialTaskId,
  record,
  reportError,
  onClose,
  onSaved,
}: {
  tasks: TaskDto[];
  initialTaskId: number | null;
  record?: ProgressRecordDto | null;
  reportError(error: unknown): void;
  onClose(): void;
  onSaved(): Promise<void>;
}) {
  const initialDateTime = toDateTimeFields(record?.completedAt ?? new Date());
  const [taskId, setTaskId] = useState(record ? record.taskId : initialTaskId);
  const [note, setNote] = useState(record?.note ?? "");
  const [duration, setDuration] = useState(
    String(record?.durationMinutes ?? 25),
  );
  const [date, setDate] = useState(initialDateTime.date);
  const [time, setTime] = useState(initialDateTime.time);
  const [saving, setSaving] = useState(false);
  const durationMinutes = Number(duration);
  const validDuration = Number.isInteger(durationMinutes) &&
    durationMinutes >= 1 && durationMinutes <= 1440;

  const save = async () => {
    if (!validDuration) return;
    try {
      setSaving(true);
      if (record) {
        await bridge.request("progress.update", {
          recordId: record.id,
          taskId,
          note,
          durationMinutes,
        });
      } else {
        await bridge.request("progress.create", {
          taskId,
          note,
          durationMinutes,
          completedAt: appDateTimeToIso(date, time),
        });
      }
      await onSaved();
      onClose();
    } catch (error) {
      reportError(error);
    } finally {
      setSaving(false);
    }
  };
  const remove = async () => {
    if (!record || !window.confirm("删除这条推进记录吗？任务状态不会自动回退。")) return;
    try {
      setSaving(true);
      await bridge.request("progress.delete", { recordId: record.id });
      await onSaved();
      onClose();
    } catch (error) {
      reportError(error);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <section className="modal progress-editor-modal" role="dialog" aria-modal="true">
        <header>
          <div>
            <span className="section-kicker">
              {record ? "编辑推进记录" : "记录当前进展"}
            </span>
            <h2>{record ? "修改推进" : "新增推进"}</h2>
          </div>
          <IconButton label="关闭" onClick={onClose}>
            <X size={19} />
          </IconButton>
        </header>
        <label className="progress-note-field">
          <span>推进内容（可选）</span>
          <textarea
            autoFocus
            maxLength={5000}
            placeholder="记录这次完成或推进了什么"
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        {!record && (
          <label className="progress-current-task">
            <input
              type="checkbox"
              checked={taskId === initialTaskId}
              onChange={(event) => setTaskId(event.target.checked ? initialTaskId : null)}
            />
            归属当前任务
          </label>
        )}
        <span className="field-label">所属任务</span>
        <TaskPicker tasks={tasks} value={taskId} onChange={setTaskId} embedded />
        <div className="modal-fields progress-fields">
          {!record && (
            <>
              <label>
                <span>日期</span>
                <input
                  type="date"
                  max={toLocalDateInput()}
                  value={date}
                  onChange={(event) => setDate(event.target.value)}
                />
              </label>
              <label>
                <span>完成时间</span>
                <input
                  type="time"
                  value={time}
                  onChange={(event) => setTime(event.target.value)}
                />
              </label>
            </>
          )}
          <label>
            <span>统计时长（分钟）</span>
            <input
              type="number"
              min="1"
              max="1440"
              value={duration}
              onChange={(event) => setDuration(event.target.value)}
            />
          </label>
        </div>
        {record && record.originalDurationMinutes > 0 &&
          record.originalDurationMinutes !== durationMinutes && (
            <div className="adjusted-duration-note">
              <span>原始计时：{record.originalDurationMinutes} 分钟</span>
              <button
                type="button"
                onClick={() => setDuration(String(record.originalDurationMinutes))}
              >
                恢复原始计时
              </button>
            </div>
          )}
        <footer>
          {record && (
            <button className="danger-text-button" onClick={() => void remove()}>
              删除记录
            </button>
          )}
          <span className="modal-footer-spacer" />
          <button className="secondary-button" onClick={onClose}>取消</button>
          <button
            className="primary-button"
            disabled={!validDuration || saving}
            onClick={() => void save()}
          >
            {saving ? "正在保存…" : "保存推进"}
          </button>
        </footer>
      </section>
    </div>
  );
}

export function TaskPage({
  reportError,
  requestedTaskId,
  sessionSelectedTaskId = null,
  sessionProgressTargetsByTaskId = {},
  sessionTaskViewMode = "detail",
  onSelectedTaskIdChange,
  onProgressTargetsByTaskIdChange,
  onTaskViewModeChange,
  onRequestedTaskHandled,
}: {
  reportError(error: unknown): void;
  requestedTaskId: number | null;
  sessionSelectedTaskId?: number | null;
  sessionProgressTargetsByTaskId?: Record<number, number[]>;
  sessionTaskViewMode?: "detail" | "create";
  onSelectedTaskIdChange?(taskId: number | null): void;
  onProgressTargetsByTaskIdChange?(targets: Record<number, number[]>): void;
  onTaskViewModeChange?(mode: "detail" | "create"): void;
  onRequestedTaskHandled?(): void;
}) {
  const [tasks, setTasks] = useState<TaskDto[]>([]);
  const [detailTasks, setDetailTasks] = useState<TaskDto[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(
    sessionSelectedTaskId,
  );
  const [progressTargetsByTaskId, setProgressTargetsByTaskId] = useState(sessionProgressTargetsByTaskId);
  const progressTargetTaskIds = useMemo(
    () => selectedId === null ? [] : progressTargetsByTaskId[selectedId] ?? [],
    [progressTargetsByTaskId, selectedId],
  );
  const [taskViewMode, setTaskViewMode] = useState<"detail" | "create">(
    sessionTaskViewMode,
  );
  const [storedTaskExpansion] = useState(loadStoredTaskExpansion);
  const [expanded, setExpanded] = useState(
    () => new Set(storedTaskExpansion.taskIds),
  );
  const expansionInitialized = useRef(false);
  const [filter, setFilter] = useState("");
  const [rootTitle, setRootTitle] = useState("");
  const [rootPriority, setRootPriority] = useState(0);
  const [newTaskParentId, setNewTaskParentId] = useState<number | null>(null);
  const [childTitle, setChildTitle] = useState("");
  const [childPriority, setChildPriority] = useState(0);
  const [rootImages, setRootImages] = useState<PreparedTaskImage[]>([]);
  const [childImages, setChildImages] = useState<PreparedTaskImage[]>([]);
  const [draftBusy, setDraftBusy] = useState(false);
  const draftBusyRef = useRef(false);
  // 保存附件失败后重试同一个已创建任务，避免重复新增任务。
  const draftTaskIds = useRef<{ root: number | null; child: number | null }>({ root: null, child: null });
  const [contentDraft, setContentDraft] = useState("");
  const [contentStatus, setContentStatus] =
    useState<TaskContentSaveStatus>("saved");
  const [taskMenuOpen, setTaskMenuOpen] = useState(false);
  const [pendingTaskDelete, setPendingTaskDelete] = useState<{
    task: TaskDto;
    mode: "deleteBranch" | "promoteChildren";
  } | null>(null);
  const [taskDeleting, setTaskDeleting] = useState(false);
  const taskDeleteDialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!pendingTaskDelete) return;
    const dialog = taskDeleteDialogRef.current!;
    dialog.showModal();
    return () => dialog.close();
  }, [pendingTaskDelete]);
  const [priorityContextMenu, setPriorityContextMenu] = useState<{
    task: TaskDto;
    left: number;
    top: number;
  } | null>(null);
  const [undoAction, setUndoAction] = useState<{
    message: string;
    run(): Promise<void>;
  } | null>(null);
  const contentDrafts = useRef(new Map<number, TaskContentDraftEntry>());
  const contentDraftTaskId = useRef<number | null>(null);
  const contentDraftValue = useRef("");
  const contentRevision = useRef(0);
  const contentSaveQueue = useRef<Promise<void>>(Promise.resolve());
  const pendingContentSaves = useRef(
    new Map<number, Map<number, Promise<void>>>(),
  );
  const contentDebounceTimer = useRef<number | null>(null);
  const taskLoadVersion = useRef(0);
  const contentFocusTaskId = useRef<number | null>(null);
  const [completionTask, setCompletionTask] = useState<TaskDto | null>(null);
  const [progressScope, setProgressScope] = useState<"own" | "all">("own");
  const [progressResult, setProgressResult] = useState<TaskProgressResult | null>(null);
  const [progressEditor, setProgressEditor] = useState<
    ProgressRecordDto | "new" | null
  >(null);
  const [progressRecordsExpanded, setProgressRecordsExpanded] = useState(false);
  const [prioritySaving, setPrioritySaving] = useState(false);
  const [reorderSaving, setReorderSaving] = useState(false);
  const [taskDragVisual, setTaskDragVisual] = useState<TaskDragVisual | null>(null);
  const pendingTaskDrag = useRef<PendingTaskDrag | null>(null);
  const taskDragScrollFrame = useRef<number | null>(null);
  const suppressTaskClick = useRef(false);
  const [completedChildrenExpanded, setCompletedChildrenExpanded] =
    useState(false);
  const [parentCandidates, setParentCandidates] = useState<TaskDto[]>([]);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const paneSearchRef = useRef<HTMLInputElement>(null);
  const paneDrag = useRef<{
    side: "tree" | "inspector";
    pointerId: number;
    startX: number;
    startWidth: number;
  } | null>(null);
  const [treePaneWidth, setTreePaneWidth] = useState(() =>
    storedPaneWidth("taskato.treePaneWidth", TREE_PANE_DEFAULT),
  );
  const [treePaneCollapsed, setTreePaneCollapsed] = useState(
    () => window.localStorage.getItem("taskato.treePaneCollapsed") === "true",
  );
  const [inspectorPaneWidth, setInspectorPaneWidth] = useState(() =>
    storedPaneWidth("taskato.inspectorPaneWidth", INSPECTOR_PANE_DEFAULT),
  );
  useEffect(() => {
    window.localStorage.setItem("taskato.treePaneWidth", String(treePaneWidth));
  }, [treePaneWidth]);
  useEffect(() => {
    window.localStorage.setItem(
      "taskato.treePaneCollapsed",
      String(treePaneCollapsed),
    );
  }, [treePaneCollapsed]);
  useEffect(() => {
    window.localStorage.setItem(
      "taskato.inspectorPaneWidth",
      String(inspectorPaneWidth),
    );
  }, [inspectorPaneWidth]);
  useEffect(() => {
    if (!expansionInitialized.current) return;
    window.localStorage.setItem(
      TASK_EXPANSION_STORAGE_KEY,
      JSON.stringify([...expanded]),
    );
  }, [expanded]);
  useEffect(() => {
    const fitPanesToWindow = () => {
      const total = workspaceRef.current?.getBoundingClientRect().width ?? 0;
      if (!total) return;
      if (treePaneCollapsed) {
        const available =
          total - TREE_PANE_COLLAPSED_WIDTH - CANVAS_PANE_MIN - RESIZER_WIDTH / 2;
        if (inspectorPaneWidth > available) {
          setInspectorPaneWidth(
            clamp(available, INSPECTOR_PANE_MIN, INSPECTOR_PANE_MAX),
          );
        }
        return;
      }
      const available = total - CANVAS_PANE_MIN - RESIZER_WIDTH;
      if (treePaneWidth + inspectorPaneWidth <= available) return;
      // 缩小窗口时优先保住中央任务内容，并让左右栏都保持可操作的最小宽度。
      const nextTree = clamp(available - INSPECTOR_PANE_MIN, TREE_PANE_MIN, TREE_PANE_MAX);
      const nextInspector = clamp(available - nextTree, INSPECTOR_PANE_MIN, INSPECTOR_PANE_MAX);
      setTreePaneWidth(nextTree);
      setInspectorPaneWidth(nextInspector);
    };
    fitPanesToWindow();
    window.addEventListener("resize", fitPanesToWindow);
    return () => window.removeEventListener("resize", fitPanesToWindow);
  }, [inspectorPaneWidth, treePaneWidth, treePaneCollapsed]);
  const [timerState, setTimerState] = useState<TimerListResult>({
    activeId: "",
    multipleEnabled: false,
    timers: [],
  });
  const [timerAdjustmentDraft, setTimerAdjustmentDraft] = useState<{
    timerId: string;
    seconds: number;
  } | null>(null);
  const timerAdjustmentDraftRef = useRef<typeof timerAdjustmentDraft>(null);
  const [timerAdjustmentSaving, setTimerAdjustmentSaving] = useState(false);

  const load = useCallback(async () => {
    const version = ++taskLoadVersion.current;
    try {
      const result = await bridge.request<TaskListResult>("tasks.list");
      if (taskLoadVersion.current !== version) return;
      setTasks(result.tasks);
      setDetailTasks(result.detailTasks);
      // 只在完整任务列表成功加载后清理失效标记；加载中或加载失败不能覆盖已保存目标。
      const tasksById = new Map(result.detailTasks.map((task) => [task.id, task]));
      setProgressTargetsByTaskId((current) => {
        let changed = false;
        const next: Record<number, number[]> = {};
        for (const [ownerId, ids] of Object.entries(current)) {
          const owner = Number(ownerId);
          const validIds = tasksById.has(owner)
            ? ids.filter((id) => {
                const task = tasksById.get(id);
                return task?.parentId === owner && !task.isCompleted;
              })
            : [];
          if (validIds.length !== ids.length || validIds.length === 0) changed = true;
          if (validIds.length > 0) next[owner] = validIds;
        }
        return changed ? next : current;
      });
      setSelectedId((current) => {
        if (result.detailTasks.some((task) => task.id === current)) return current;
        return result.detailTasks.some((task) => task.id === result.selectedTaskId)
          ? result.selectedTaskId
          : (result.tasks[0]?.id ?? null);
      });
      const expandableIds = new Set(
        result.tasks
          .map((task) => task.parentId)
          .filter((parentId): parentId is number => parentId != null),
      );
      if (!expansionInitialized.current) {
        // 第一次使用仍默认全展开；已有记录（包括空集合）必须原样恢复，避免切换菜单后复位。
        expansionInitialized.current = true;
        setExpanded(
          storedTaskExpansion.hasStoredValue
            ? new Set(
                [...storedTaskExpansion.taskIds].filter((taskId) =>
                  expandableIds.has(taskId),
                ),
              )
            : expandableIds,
        );
      } else {
        setExpanded(
          (current) =>
            new Set([...current].filter((taskId) => expandableIds.has(taskId))),
        );
      }
    } catch (error) {
      if (taskLoadVersion.current !== version) return;
      reportError(error);
    }
  }, [reportError, storedTaskExpansion]);
  const persistTaskOrder = useCallback(
    async (orderedTaskIds: number[]) => {
      if (reorderSaving) return;
      setReorderSaving(true);
      try {
        await bridge.request("tasks.reorder", { taskIds: orderedTaskIds });
        await load();
      } catch (error) {
        await load();
        reportError(error);
      } finally {
        setReorderSaving(false);
      }
    },
    [load, reorderSaving, reportError],
  );
  const loadTimers = useCallback(async () => {
    try {
      setTimerState(await bridge.request<TimerListResult>("pomodoro.list"));
    } catch (error) {
      reportError(error);
    }
  }, [reportError]);
  const loadProgress = useCallback(async () => {
    if (selectedId == null || taskViewMode !== "detail") {
      setProgressResult(null);
      return;
    }
    try {
      setProgressResult(
        await bridge.request<TaskProgressResult>("progress.list", {
          taskId: selectedId,
          includeDescendants: progressScope === "all",
        }),
      );
    } catch (error) {
      reportError(error);
    }
  }, [progressScope, reportError, selectedId, taskViewMode]);
  useEffect(() => {
    void load();
    void loadTimers();
    void loadProgress();
  }, [load, loadProgress, loadTimers]);
  useBridgeRefresh("tasks.changed", () => {
    void load();
    void loadProgress();
  });
  useBridgeRefresh("tasks.images.changed", () => void load());
  useBridgeRefresh("pomodoro.changed", () => void loadTimers());
  useEffect(() => {
    // 选中项交由应用保存；各任务组的专注目标独立保存。
    onSelectedTaskIdChange?.(selectedId);
  }, [onSelectedTaskIdChange, selectedId]);
  useEffect(() => {
    onProgressTargetsByTaskIdChange?.(progressTargetsByTaskId);
  }, [onProgressTargetsByTaskIdChange, progressTargetsByTaskId]);
  useEffect(() => {
    onTaskViewModeChange?.(taskViewMode);
  }, [onTaskViewModeChange, taskViewMode]);
  useEffect(() => {
    if (requestedTaskId == null) return;
    setTaskViewMode("detail");
    setSelectedId(requestedTaskId);
    onRequestedTaskHandled?.();
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLElement>(".task-title-display")
        ?.scrollIntoView?.({ block: "center" }),
    );
  }, [onRequestedTaskHandled, requestedTaskId]);
  useEffect(() => {
    if (selectedId == null) {
      setParentCandidates([]);
      return;
    }
    void bridge
      .request<TaskDto[]>("tasks.parentCandidates", { taskId: selectedId })
      .then(setParentCandidates)
      .catch(reportError);
  }, [reportError, selectedId, tasks]);

  const filtered = useMemo(
    () => filterTasksWithAncestors(tasks, filter),
    [filter, tasks],
  );
  const roots = useMemo(() => buildTree(filtered), [filtered]);
  const groupedRoots = roots.filter((task) => task.hasChildren);
  const ungroupedRoots = roots.filter((task) => !task.hasChildren);
  const expandableTaskIds = useMemo(
    () =>
      new Set(
        tasks
          .map((task) => task.parentId)
          .filter((parentId): parentId is number => parentId != null),
      ),
    [tasks],
  );
  const hasExpandedTasks = [...expandableTaskIds].some((taskId) =>
    expanded.has(taskId),
  );
  const toggleAllExpanded = () =>
    setExpanded(hasExpandedTasks ? new Set() : new Set(expandableTaskIds));
  const toggleExpanded = (id: number) =>
    setExpanded((value) => {
      const next = new Set(value);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  const selected = detailTasks.find((task) => task.id === selectedId) ?? null;
  const children = useMemo(
    () =>
      detailTasks
        .filter((task) => task.parentId === selectedId)
        .sort(compareTaskDisplayOrder),
    [detailTasks, selectedId],
  );
  const progressTargets = useMemo(
    () => children.filter((task) => !task.isCompleted && progressTargetTaskIds.includes(task.id)),
    [children, progressTargetTaskIds],
  );
  const incompleteChildren = children.filter((task) => !task.isCompleted);
  const completedChildren = children
    .filter((task) => task.isCompleted)
    .sort(
      (left, right) =>
        (right.completedAt ? Date.parse(right.completedAt) : 0) -
        (left.completedAt ? Date.parse(left.completedAt) : 0),
    );
  const collapseCompletedChildren =
    selected?.depth === 0 && completedChildren.length > 0;
  const progressRecords = progressResult?.records ?? [];
  const hasHiddenProgressRecords =
    progressRecords.length > PROGRESS_RECORD_PREVIEW_COUNT;
  const visibleProgressRecords = progressRecordsExpanded
    ? progressRecords
    : progressRecords.slice(0, PROGRESS_RECORD_PREVIEW_COUNT);
  const selectedPath = useMemo(() => {
    if (!selected) return [];
    const byId = new Map(detailTasks.map((task) => [task.id, task]));
    const path: TaskDto[] = [];
    let current: TaskDto | undefined = selected;
    while (current) {
      path.unshift(current);
      current = current.parentId == null ? undefined : byId.get(current.parentId);
    }
    return path;
  }, [detailTasks, selected]);
  useEffect(() => {
    if (!selected) {
      contentDraftTaskId.current = null;
      contentDraftValue.current = "";
      setContentDraft("");
      setContentStatus("saved");
      return;
    }

    const entry = contentDrafts.current.get(selected.id);
    if (contentDraftTaskId.current !== selected.id) {
      const nextValue = entry?.value ?? selected.title;
      if (entry?.status === "saved" && entry.value === selected.title) {
        contentDrafts.current.delete(selected.id);
      }
      contentDraftTaskId.current = selected.id;
      contentDraftValue.current = nextValue;
      setContentDraft(nextValue);
      setContentStatus(entry?.status ?? "saved");
      return;
    }

    if (entry) {
      if (entry.status === "saved") {
        if (entry.value === selected.title) {
          contentDrafts.current.delete(selected.id);
        }
        return;
      }

      entry.baseline = selected.title;
      const hasPendingSave =
        (pendingContentSaves.current.get(selected.id)?.size ?? 0) > 0;
      if (entry.value === selected.title && !hasPendingSave) {
        contentDrafts.current.delete(selected.id);
        setContentStatus("saved");
      }
      return;
    }

    if (contentDraftValue.current !== selected.title) {
      contentDraftValue.current = selected.title;
      setContentDraft(selected.title);
    }
    setContentStatus("saved");
  }, [selected?.id, selected?.title]);
  useEffect(() => setCompletedChildrenExpanded(false), [selected?.id]);
  useEffect(
    () => setProgressRecordsExpanded(false),
    [progressScope, selected?.id],
  );
  const focusTaskContentEditor = useCallback(() => {
    const editor = document.querySelector<HTMLTextAreaElement>(
      ".task-content-input",
    );
    editor?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    editor?.focus();
  }, []);

  useEffect(() => {
    if (selectedId == null || contentFocusTaskId.current !== selectedId) return;
    contentFocusTaskId.current = null;
    focusTaskContentEditor();
  }, [focusTaskContentEditor, selectedId]);

  const saveTaskContent = useCallback(
    (taskId: number, content: string, revision: number): Promise<void> => {
      const entry = contentDrafts.current.get(taskId);
      if (
        !entry ||
        entry.revision !== revision ||
        entry.value !== content
      ) {
        return Promise.resolve();
      }

      if (!content.trim()) {
        entry.status = "error";
        if (contentDraftTaskId.current === taskId) setContentStatus("error");
        return Promise.resolve();
      }

      const taskPendingSaves =
        pendingContentSaves.current.get(taskId) ??
        new Map<number, Promise<void>>();
      const existingSave = taskPendingSaves.get(revision);
      if (existingSave) {
        entry.status = "saving";
        if (contentDraftTaskId.current === taskId) setContentStatus("saving");
        return existingSave;
      }

      if (entry.value === entry.baseline && taskPendingSaves.size === 0) {
        entry.status = "saved";
        if (contentDraftTaskId.current === taskId) setContentStatus("saved");
        return Promise.resolve();
      }

      entry.status = "saving";
      if (contentDraftTaskId.current === taskId) setContentStatus("saving");

      const executeSave = async () => {
        try {
          await bridge.request<TaskDto>("tasks.update", {
            taskId,
            title: content,
          });
          setTasks((current) =>
            current.map((task) =>
              task.id === taskId ? { ...task, title: content } : task,
            ),
          );
          setDetailTasks((current) =>
            current.map((task) =>
              task.id === taskId ? { ...task, title: content } : task,
            ),
          );

          const currentEntry = contentDrafts.current.get(taskId);
          if (!currentEntry) return;
          currentEntry.baseline = content;
          if (
            currentEntry.revision === revision &&
            currentEntry.value === content
          ) {
            contentDrafts.current.delete(taskId);
            if (contentDraftTaskId.current === taskId) {
              setContentStatus("saved");
            }
          }
        } catch (error) {
          const currentEntry = contentDrafts.current.get(taskId);
          if (
            currentEntry?.revision === revision &&
            currentEntry.value === content
          ) {
            currentEntry.status = "error";
            if (contentDraftTaskId.current === taskId) {
              setContentStatus("error");
            }
            reportError(error);
          }
        } finally {
          const currentTaskSaves = pendingContentSaves.current.get(taskId);
          currentTaskSaves?.delete(revision);
          if (currentTaskSaves?.size === 0) {
            pendingContentSaves.current.delete(taskId);
          }
        }
      };

      const save = contentSaveQueue.current.then(executeSave);
      contentSaveQueue.current = save;
      taskPendingSaves.set(revision, save);
      pendingContentSaves.current.set(taskId, taskPendingSaves);
      return save;
    },
    [reportError],
  );

  const editTaskContent = (taskId: number) => {
    setTaskViewMode("detail");
    if (selectedId === taskId) {
      focusTaskContentEditor();
      return;
    }
    contentFocusTaskId.current = taskId;
    setSelectedId(taskId);
  };

  const selectTask = (taskId: number) => {
    setTaskViewMode("detail");
    setSelectedId(taskId);
  };
  const activeTimer =
    timerState.timers.find((timer) => timer.id === timerState.activeId) ??
    timerState.timers[0];
  const isCompletionPending = activeTimer?.status === "等待处理";
  const activeTimerDraft =
    timerAdjustmentDraft?.timerId === activeTimer?.id
      ? timerAdjustmentDraft
      : null;
  const timerPhaseLabel = activeTimer?.phase === "rest" ? "休息" : "专注";
  const timerDisplay = activeTimerDraft
    ? formatTimerSeconds(activeTimerDraft.seconds)
    : (activeTimer?.display ?? "25:00");
  const timerMinimum = activeTimer?.minimumAdjustableSeconds ?? 60;
  const timerMaximum = Math.max(
    timerMinimum,
    activeTimer?.maximumAdjustableSeconds ?? 25 * 90,
  );
  const timerSliderSeconds = clamp(
    activeTimerDraft?.seconds ?? activeTimer?.remainingSeconds ?? 25 * 60,
    timerMinimum,
    timerMaximum,
  );
  const timerSliderProgress =
    ((timerSliderSeconds - timerMinimum) / (timerMaximum - timerMinimum || 1)) *
    100;

  useEffect(() => {
    const draft = timerAdjustmentDraftRef.current;
    if (!draft) return;
    if (draft.timerId === activeTimer?.id && activeTimer.canAdjustRemaining)
      return;
    timerAdjustmentDraftRef.current = null;
    setTimerAdjustmentDraft(null);
  }, [activeTimer?.canAdjustRemaining, activeTimer?.id]);

  const pasteDraftImages = async (event: ClipboardEvent<HTMLTextAreaElement>, source: "root" | "child") => {
    const files = clipboardImages(event);
    if (!files.length) return;
    event.preventDefault();
    if (draftBusyRef.current) return;
    draftBusyRef.current = true;
    setDraftBusy(true);
    try {
      for (const file of files) {
        const image = await prepareImage(file);
        if (source === "root") setRootImages((current) => [...current, image]);
        else setChildImages((current) => [...current, image]);
      }
    } catch (error) {
      reportError(error);
    } finally {
      draftBusyRef.current = false;
      setDraftBusy(false);
    }
  };

  const add = async (
    event: FormEvent,
    parentId: number | null,
    source: "root" | "child",
  ) => {
    event.preventDefault();
    const title = source === "root" ? rootTitle.trim() : childTitle.trim();
    const priority = source === "root" ? rootPriority : childPriority;
    if (!title || draftBusyRef.current) return;
    draftBusyRef.current = true;
    setDraftBusy(true);
    try {
      let taskId = draftTaskIds.current[source];
      if (taskId === null) {
        const created = await bridge.request<TaskDto>("tasks.add", { title, parentId, priority });
        taskId = created.id;
        draftTaskIds.current[source] = taskId;
      }
      const images = source === "root" ? rootImages : childImages;
      for (const image of images) {
        await bridge.request("tasks.images.add", { taskId, ...image });
        if (source === "root") setRootImages((current) => current.slice(1));
        else setChildImages((current) => current.slice(1));
      }
      draftTaskIds.current[source] = null;
      if (source === "root") {
        setRootTitle("");
        setRootPriority(0);
        setNewTaskParentId(null);
        setSelectedId(taskId);
        setTaskViewMode("detail");
      } else {
        setChildTitle("");
        setChildPriority(0);
      }
      await load();
    } catch (error) {
      reportError(error);
    } finally {
      draftBusyRef.current = false;
      setDraftBusy(false);
    }
  };
  const offerUndo = (message: string, run: () => Promise<void>) => {
    setUndoAction({ message, run });
    window.setTimeout(() => {
      setUndoAction((current) => (current?.message === message ? null : current));
    }, 6000);
  };
  const toggleComplete = (task: TaskDto) => {
    if (!task.isCompleted && task.hasChildren) {
      const remaining = Math.max(0, task.totalLeafCount - task.completedLeafCount);
      if (remaining > 0) {
        reportError(new Error(`父任务还有 ${remaining} 个叶子任务未完成。`));
        return;
      }
    }
    if (task.isCompleted)
      return void bridge
        .request("tasks.toggle", { taskId: task.id, completed: false })
        .then(async () => {
          await load();
          offerUndo(`已取消完成“${taskTitle(task.title)}”`, async () => {
            await bridge.request("tasks.toggle", {
              taskId: task.id,
              completed: true,
              durationMinutes: task.completionDurationMinutes,
            });
            await load();
          });
        })
        .catch(reportError);
    if (bridge.isNative)
      return void bridge
        .request<{ completed: boolean; cancelled: boolean }>(
          "tasks.completeDialog",
          { taskId: task.id },
        )
        .then(async (result) => {
          if (result.completed) {
            await load();
            offerUndo(`已完成“${taskTitle(task.title)}”`, async () => {
              await bridge.request("tasks.toggle", {
                taskId: task.id,
                completed: false,
              });
              await load();
            });
          }
        })
        .catch(reportError);
    setCompletionTask(task);
  };
  const complete = async (durationMinutes: number | null) => {
    if (!completionTask) return;
    try {
      await bridge.request("tasks.toggle", {
        taskId: completionTask.id,
        completed: true,
        durationMinutes,
      });
      setCompletionTask(null);
      await load();
      const completedTask = completionTask;
      offerUndo(`已完成“${taskTitle(completedTask.title)}”`, async () => {
        await bridge.request("tasks.toggle", {
          taskId: completedTask.id,
          completed: false,
        });
        await load();
      });
    } catch (error) {
      reportError(error);
    }
  };
  const updateTaskPriority = async (task: TaskDto, priority: number) => {
    if (prioritySaving || priority === task.priority) return;
    const taskId = task.id;
    const previousPriority = task.priority;
    const applyPriority = (items: TaskDto[], value: number) =>
      items.map((item) =>
        item.id === taskId ? { ...item, priority: value } : item,
      );

    setTasks((current) => applyPriority(current, priority));
    setDetailTasks((current) => applyPriority(current, priority));
    setPrioritySaving(true);
    try {
      await bridge.request("tasks.update", { taskId, priority });
      await load();
      offerUndo(
        `已将“${taskTitle(task.title)}”优先级设为“${priorityLabels[priority]}”`,
        async () => {
          await bridge.request("tasks.update", {
            taskId,
            priority: previousPriority,
          });
          await load();
        },
      );
    } catch (error) {
      await load();
      reportError(error);
    } finally {
      setPrioritySaving(false);
    }
  };
  const openPriorityContextMenu = (
    task: TaskDto,
    clientX: number,
    clientY: number,
  ) => {
    setPriorityContextMenu({ task, left: clientX, top: clientY });
  };
  const closePriorityContextMenu = useCallback(
    () => setPriorityContextMenu(null),
    [],
  );
  const deleteTask = (
    mode: "deleteBranch" | "promoteChildren",
    task = selected,
  ) => {
    if (!task) return;
    setTaskMenuOpen(false);
    setPendingTaskDelete({ task, mode });
  };
  const confirmTaskDelete = async () => {
    if (!pendingTaskDelete || taskDeleting) return;
    const { task, mode } = pendingTaskDelete;
    setTaskDeleting(true);
    try {
      await bridge.request("tasks.delete", { taskId: task.id, mode });
      setPendingTaskDelete(null);
      await load();
    } catch (error) {
      reportError(error);
    } finally {
      setTaskDeleting(false);
    }
  };
  const moveTask = async (parentId: number | null) => {
    if (!selected) return;
    const previousParentId = selected.parentId;
    const taskId = selected.id;
    try {
      await bridge.request("tasks.move", { taskId, parentId });
      await load();
      offerUndo(`已移动“${taskTitle(selected.title)}”`, async () => {
        await bridge.request("tasks.move", {
          taskId,
          parentId: previousParentId,
        });
        await load();
      });
    } catch (error) {
      reportError(error);
    }
  };
  const timerCommand = async (command: string) => {
    try {
      setTimerState(
        await bridge.request<TimerListResult>("pomodoro.command", {
          command,
          timerId: activeTimer?.id,
        }),
      );
    } catch (error) {
      reportError(error);
    }
  };

  const previewTimerAdjustment = (value: number) => {
    if (!activeTimer?.canAdjustRemaining || timerAdjustmentSaving) return;
    const seconds = normalizeTimerAdjustment(
      value,
      activeTimer.minimumAdjustableSeconds,
      activeTimer.maximumAdjustableSeconds,
      activeTimer.adjustmentStepSeconds,
    );
    const draft = { timerId: activeTimer.id, seconds };
    timerAdjustmentDraftRef.current = draft;
    setTimerAdjustmentDraft(draft);
  };

  const commitTimerAdjustment = async () => {
    const draft = timerAdjustmentDraftRef.current;
    if (!draft || timerAdjustmentSaving) return;
    timerAdjustmentDraftRef.current = null;
    setTimerAdjustmentSaving(true);
    try {
      setTimerState(
        await bridge.request<TimerListResult>("pomodoro.command", {
          command: "adjustRemaining",
          timerId: draft.timerId,
          remainingSeconds: draft.seconds,
        }),
      );
    } catch (error) {
      await loadTimers();
      reportError(error);
    } finally {
      setTimerAdjustmentDraft((current) =>
        current?.timerId === draft.timerId && current.seconds === draft.seconds
          ? null
          : current,
      );
      setTimerAdjustmentSaving(false);
    }
  };

  const cancelTimerAdjustment = () => {
    timerAdjustmentDraftRef.current = null;
    setTimerAdjustmentDraft(null);
  };

  const adjustTimerByKeyboard = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!activeTimer?.canAdjustRemaining || timerAdjustmentSaving) return;
    const values = timerAdjustmentValues(
      activeTimer.minimumAdjustableSeconds,
      activeTimer.maximumAdjustableSeconds,
      activeTimer.adjustmentStepSeconds,
    );
    const pendingDraft = timerAdjustmentDraftRef.current;
    const current =
      pendingDraft?.timerId === activeTimer.id
        ? pendingDraft.seconds
        : activeTimer.remainingSeconds;
    let next: number | undefined;
    if (event.key === "Home") next = values[0];
    else if (event.key === "End") next = values.at(-1);
    else if (event.key === "ArrowLeft" || event.key === "ArrowDown")
      next = [...values].reverse().find((value) => value < current) ?? values[0];
    else if (event.key === "ArrowRight" || event.key === "ArrowUp")
      next = values.find((value) => value > current) ?? values.at(-1);
    if (next == null) return;
    event.preventDefault();
    previewTimerAdjustment(next);
  };

  const stopTaskDragAutoScroll = () => {
    if (taskDragScrollFrame.current == null) return;
    window.cancelAnimationFrame(taskDragScrollFrame.current);
    taskDragScrollFrame.current = null;
  };

  const updateTaskDropTarget = (drag: PendingTaskDrag) => {
    const pointedElement =
      typeof document.elementFromPoint === "function"
        ? document.elementFromPoint(drag.clientX, drag.clientY)
        : null;
    const targetRow = pointedElement?.closest<HTMLElement>(
      "[data-reorder-task-id]",
    );
    const targetTaskId = Number(targetRow?.dataset.reorderTaskId);
    const targetIsValid =
      targetRow?.dataset.reorderSection === drag.config.section &&
      drag.config.orderedTaskIds.includes(targetTaskId);

    drag.invalid = targetRow != null && !targetIsValid;
    if (!targetIsValid || targetTaskId === drag.task.id) {
      drag.targetTaskId = null;
      drag.placement = null;
    } else {
      const targetBounds = targetRow.getBoundingClientRect();
      drag.targetTaskId = targetTaskId;
      drag.placement =
        drag.clientY < targetBounds.top + targetBounds.height / 2
          ? "before"
          : "after";
    }

    setTaskDragVisual({
      taskId: drag.task.id,
      title: taskTitle(drag.task.title),
      clientX: drag.clientX,
      clientY: drag.clientY,
      targetTaskId: drag.targetTaskId,
      placement: drag.placement,
      invalid: drag.invalid,
    });
  };

  const continueTaskDragAutoScroll = () => {
    taskDragScrollFrame.current = null;
    const drag = pendingTaskDrag.current;
    const scrollContainer = drag?.scrollContainer;
    if (!drag?.active || !scrollContainer) return;

    const bounds = scrollContainer.getBoundingClientRect();
    let scrollDelta = 0;
    if (drag.clientY < bounds.top + TASK_REORDER_SCROLL_EDGE)
      scrollDelta = -TASK_REORDER_SCROLL_STEP;
    else if (drag.clientY > bounds.bottom - TASK_REORDER_SCROLL_EDGE)
      scrollDelta = TASK_REORDER_SCROLL_STEP;

    if (scrollDelta === 0) return;
    scrollContainer.scrollTop += scrollDelta;
    updateTaskDropTarget(drag);
    taskDragScrollFrame.current = window.requestAnimationFrame(
      continueTaskDragAutoScroll,
    );
  };

  const startTaskDragAutoScroll = () => {
    if (taskDragScrollFrame.current != null) return;
    taskDragScrollFrame.current = window.requestAnimationFrame(
      continueTaskDragAutoScroll,
    );
  };

  const activatePendingTaskDrag = (drag: PendingTaskDrag) => {
    if (pendingTaskDrag.current !== drag || drag.active) return;
    drag.active = true;
    drag.activationTimer = null;
    suppressTaskClick.current = true;
    document.body.classList.add("task-reorder-active");
    updateTaskDropTarget(drag);
    startTaskDragAutoScroll();
  };

  const beginTaskReorder = (
    event: PointerEvent<HTMLDivElement>,
    task: TaskDto,
    config: TaskReorderConfig,
  ) => {
    if (
      event.button !== 0 ||
      !event.isPrimary ||
      config.disabled ||
      config.orderedTaskIds.length < 2 ||
      reorderSaving
    )
      return;

    const eventTarget = event.target instanceof Element ? event.target : null;
    const handle = eventTarget?.closest("[data-task-drag-handle]");
    const interactiveElement = eventTarget?.closest(
      "button,input,textarea,select,a,[contenteditable='true'],[data-task-reorder-ignore]",
    );
    if (interactiveElement && !handle) return;

    const captureElement = event.currentTarget;
    const scrollContainer = captureElement.closest<HTMLElement>(
      config.section === "subtasks" ? ".task-canvas" : ".task-tree",
    );
    const drag: PendingTaskDrag = {
      pointerId: event.pointerId,
      task,
      config,
      startX: event.clientX,
      startY: event.clientY,
      clientX: event.clientX,
      clientY: event.clientY,
      active: false,
      activationTimer: null,
      captureElement,
      scrollContainer,
      targetTaskId: null,
      placement: null,
      invalid: false,
    };

    pendingTaskDrag.current = drag;
    captureElement.setPointerCapture(event.pointerId);
    if (handle) {
      event.preventDefault();
      activatePendingTaskDrag(drag);
    } else {
      drag.activationTimer = window.setTimeout(
        () => activatePendingTaskDrag(drag),
        TASK_REORDER_LONG_PRESS_MS,
      );
    }
  };

  const moveTaskReorder = (event: PointerEvent<HTMLDivElement>) => {
    const drag = pendingTaskDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag.clientX = event.clientX;
    drag.clientY = event.clientY;

    if (!drag.active) {
      const distance = Math.hypot(
        drag.clientX - drag.startX,
        drag.clientY - drag.startY,
      );
      if (distance <= TASK_REORDER_MOVE_TOLERANCE) return;
      if (drag.activationTimer != null)
        window.clearTimeout(drag.activationTimer);
      pendingTaskDrag.current = null;
      if (drag.captureElement.hasPointerCapture(drag.pointerId))
        drag.captureElement.releasePointerCapture(drag.pointerId);
      return;
    }

    event.preventDefault();
    updateTaskDropTarget(drag);
    startTaskDragAutoScroll();
  };

  const finishTaskReorder = (
    event: PointerEvent<HTMLDivElement>,
    persist: boolean,
  ) => {
    const drag = pendingTaskDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.activationTimer != null)
      window.clearTimeout(drag.activationTimer);
    pendingTaskDrag.current = null;
    stopTaskDragAutoScroll();
    document.body.classList.remove("task-reorder-active");
    setTaskDragVisual(null);
    if (drag.captureElement.hasPointerCapture(drag.pointerId))
      drag.captureElement.releasePointerCapture(drag.pointerId);

    if (!drag.active) return;
    event.preventDefault();
    window.setTimeout(() => {
      suppressTaskClick.current = false;
    }, 0);
    if (!persist || drag.targetTaskId == null || drag.placement == null) return;

    const nextTaskIds = moveTaskId(
      drag.config.orderedTaskIds,
      drag.task.id,
      drag.targetTaskId,
      drag.placement,
    );
    if (
      nextTaskIds.some(
        (taskId, index) => taskId !== drag.config.orderedTaskIds[index],
      )
    )
      void persistTaskOrder(nextTaskIds);
  };

  const finishTaskReorderWithDrop = (event: PointerEvent<HTMLDivElement>) =>
    finishTaskReorder(event, true);
  const cancelTaskReorder = (event: PointerEvent<HTMLDivElement>) =>
    finishTaskReorder(event, false);

  const reorderTaskByKeyboard = (
    event: KeyboardEvent<HTMLButtonElement>,
    task: TaskDto,
    config: TaskReorderConfig,
  ) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    event.stopPropagation();
    if (config.disabled || reorderSaving) return;
    const taskIndex = config.orderedTaskIds.indexOf(task.id);
    const targetIndex = taskIndex + (event.key === "ArrowUp" ? -1 : 1);
    if (taskIndex < 0 || targetIndex < 0 || targetIndex >= config.orderedTaskIds.length)
      return;
    const nextTaskIds = [...config.orderedTaskIds];
    [nextTaskIds[taskIndex], nextTaskIds[targetIndex]] = [
      nextTaskIds[targetIndex],
      nextTaskIds[taskIndex],
    ];
    void persistTaskOrder(nextTaskIds);
  };

  const consumeSuppressedTaskClick = (event: MouseEvent<HTMLElement>) => {
    if (!suppressTaskClick.current) return false;
    suppressTaskClick.current = false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  };

  useEffect(
    () => {
      const cancelOnEscape = (event: globalThis.KeyboardEvent) => {
        if (event.key !== "Escape") return;
        const drag = pendingTaskDrag.current;
        if (!drag) return;
        event.preventDefault();
        if (drag.activationTimer != null)
          window.clearTimeout(drag.activationTimer);
        pendingTaskDrag.current = null;
        stopTaskDragAutoScroll();
        document.body.classList.remove("task-reorder-active");
        setTaskDragVisual(null);
        suppressTaskClick.current = false;
        if (drag.captureElement.hasPointerCapture(drag.pointerId))
          drag.captureElement.releasePointerCapture(drag.pointerId);
      };
      window.addEventListener("keydown", cancelOnEscape);
      return () => {
        window.removeEventListener("keydown", cancelOnEscape);
        const drag = pendingTaskDrag.current;
        if (drag?.activationTimer != null)
          window.clearTimeout(drag.activationTimer);
        stopTaskDragAutoScroll();
        document.body.classList.remove("task-reorder-active");
      };
    },
    [],
  );

  const availableWidth = () =>
    workspaceRef.current?.getBoundingClientRect().width ?? window.innerWidth;
  const resizePane = (side: "tree" | "inspector", width: number) => {
    const total = availableWidth();
    if (side === "tree") {
      setTreePaneWidth(
        clamp(
          width,
          TREE_PANE_MIN,
          Math.min(
            TREE_PANE_MAX,
            total - inspectorPaneWidth - CANVAS_PANE_MIN - RESIZER_WIDTH,
          ),
        ),
      );
    } else {
      const visibleTreeWidth = treePaneCollapsed ? TREE_PANE_COLLAPSED_WIDTH : treePaneWidth;
      const visibleResizerWidth = treePaneCollapsed ? RESIZER_WIDTH / 2 : RESIZER_WIDTH;
      setInspectorPaneWidth(
        clamp(
          width,
          INSPECTOR_PANE_MIN,
          Math.min(
            INSPECTOR_PANE_MAX,
            total - visibleTreeWidth - CANVAS_PANE_MIN - visibleResizerWidth,
          ),
        ),
      );
    }
  };
  const beginPaneResize =
    (side: "tree" | "inspector") =>
    (event: PointerEvent<HTMLDivElement>) => {
      paneDrag.current = {
        side,
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth: side === "tree" ? treePaneWidth : inspectorPaneWidth,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    };
  const movePaneResize = (event: PointerEvent<HTMLDivElement>) => {
    const drag = paneDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const delta = event.clientX - drag.startX;
    resizePane(
      drag.side,
      drag.startWidth + (drag.side === "tree" ? delta : -delta),
    );
  };
  const finishPaneResize = (event: PointerEvent<HTMLDivElement>) => {
    if (paneDrag.current?.pointerId !== event.pointerId) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    paneDrag.current = null;
  };
  const resizePaneByKeyboard =
    (side: "tree" | "inspector") =>
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const delta = event.key === "ArrowRight" ? 12 : -12;
      resizePane(
        side,
        (side === "tree" ? treePaneWidth : inspectorPaneWidth) +
          (side === "tree" ? delta : -delta),
      );
    };

  useEffect(() => {
    if (contentDebounceTimer.current != null) {
      window.clearTimeout(contentDebounceTimer.current);
      contentDebounceTimer.current = null;
    }

    if (selectedId == null) return;
    const entry = contentDrafts.current.get(selectedId);
    if (
      !entry ||
      entry.value !== contentDraft ||
      entry.status !== "unsaved"
    ) {
      return;
    }

    const timer = window.setTimeout(() => {
      contentDebounceTimer.current = null;
      void saveTaskContent(selectedId, entry.value, entry.revision);
    }, 700);
    contentDebounceTimer.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (contentDebounceTimer.current === timer) {
        contentDebounceTimer.current = null;
      }
    };
  }, [contentDraft, saveTaskContent, selectedId]);

  const renderSubtaskRow = (item: TaskDto) => {
    const isProgressTarget = !item.isCompleted && progressTargetTaskIds.includes(item.id);
    const details = taskDetails(item.title);
    const sortedByCompletionTime = collapseCompletedChildren && item.isCompleted;
    const reorder = taskReorderConfig(
      children,
      item,
      "subtasks",
      reorderSaving || sortedByCompletionTime,
    );
    const canReorder = !reorder.disabled && reorder.orderedTaskIds.length > 1;
    const dropIndicatorClass =
      taskDragVisual?.targetTaskId === item.id && taskDragVisual.placement
        ? `task-drop-${taskDragVisual.placement}`
        : "";
    return (
      <div
        className={`subtask-row ${item.isCompleted ? "completed" : ""} ${isProgressTarget ? "progress-target" : ""} ${taskDragVisual?.taskId === item.id ? "task-reorder-source" : ""} ${dropIndicatorClass}`.trim()}
        key={item.id}
        role="listitem"
        tabIndex={0}
        data-reorder-task-id={item.id}
        data-reorder-section="subtasks"
        aria-current={isProgressTarget ? "true" : undefined}
        aria-label={`${taskTitle(item.title)}${details ? `，${details}` : ""}${item.isCompleted ? "" : isProgressTarget ? "，当前专注目标" : "，右键可设为专注目标"}`}
        onPointerDown={(event) => beginTaskReorder(event, item, reorder)}
        onPointerMove={moveTaskReorder}
        onPointerUp={finishTaskReorderWithDrop}
        onPointerCancel={cancelTaskReorder}
        onLostPointerCapture={cancelTaskReorder}
        onClick={consumeSuppressedTaskClick}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
          event.preventDefault();
          const bounds = event.currentTarget.getBoundingClientRect();
          openPriorityContextMenu(item, bounds.left, bounds.bottom);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          openPriorityContextMenu(item, event.clientX, event.clientY);
        }}
      >
        <button
          type="button"
          className="task-drag-handle"
          data-task-drag-handle
          disabled={!canReorder}
          aria-label={`调整“${taskTitle(item.title)}”的顺序`}
          title={
            sortedByCompletionTime
              ? "按最后完成时间从新到旧排序"
              : canReorder
                ? "拖动调整顺序，或使用上下方向键"
                : "当前分组没有其他可排序任务"
          }
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => reorderTaskByKeyboard(event, item, reorder)}
        >
          <DotsSixVertical size={15} weight="bold" />
        </button>
        <button
          className={`task-check ${item.isCompleted ? "checked" : ""}`}
          aria-label={item.isCompleted ? "取消完成" : "标记完成"}
          onClick={(event) => {
            event.stopPropagation();
            toggleComplete(item);
          }}
        >
          {item.isCompleted && <Check size={12} />}
        </button>
        <div
          className="subtask-copy"
          data-task-reorder-ignore
          title="双击编辑任务内容"
          onDoubleClick={() => editTaskContent(item.id)}
        >
          <span className={item.isCompleted ? "done" : ""}>
            {taskTitle(item.title)}
          </span>
          {details && <p className="subtask-details">{details}</p>}
        </div>
        <span className="subtask-row-badges">
          <GoalBadge task={item} />
          {item.hasImages && <TaskImageButton taskId={item.id} />}
          {item.priority > 0 && (
            <span
              className={`priority-badge subtask-priority-badge priority-${item.priority}`}
              title={`优先级：${priorityLabels[item.priority]}`}
            >
              {priorityLabels[item.priority]}
            </span>
          )}
          {isProgressTarget && (
            <span className="progress-target-badge">专注目标</span>
          )}
        </span>
        <small className="subtask-row-meta">
          <span>
            创建 <time dateTime={item.createdAt}>
              {formatAppDateTimeToMinute(item.createdAt)}
            </time>
          </span>
          {item.isCompleted && (
            <span>
              完成 {item.completedAt ? (
                <time dateTime={item.completedAt}>
                  {formatAppDateTimeToMinute(item.completedAt)}
                </time>
              ) : "未记录"}
            </span>
          )}
          {item.completionDurationMinutes ? (
            <span>{item.completionDurationMinutes} 分钟</span>
          ) : null}
        </small>
      </div>
    );
  };

  const focusPanel = (
    <section className="focus-panel timer-card">
      <div className="focus-heading">
        <div>
          <Timer size={19} />
          <span>当前专注</span>
        </div>
        <span className="live-label timer-status-pill">
          {activeTimer?.status ?? "未连接"}
        </span>
      </div>
      <label className="timer-picker-row">
        <span>计时器</span>
        <select
          className="timer-select"
          aria-label="选择番茄钟"
          value={timerState.activeId}
          onChange={(event) =>
            void bridge
              .request("pomodoro.command", {
                command: "select",
                timerId: event.target.value,
              })
              .then(loadTimers)
              .catch(reportError)
          }
        >
          {timerState.timers.map((timer) => (
            <option key={timer.id} value={timer.id}>
              {timer.name}
            </option>
          ))}
        </select>
      </label>
      <div className="timer-display-stage">
        <span>{timerPhaseLabel}倒计时</span>
        <strong className="timer-value">
          {timerDisplay}
        </strong>
        <p>
          {taskViewMode === "create"
            ? "新增任务页面 · 专注计时无所属"
            : taskTitle(selected?.title ?? "选择任务后开始专注")}
          {taskViewMode === "detail" && progressTargets.length > 0 &&
            ` · 专注目标：${progressTargets.length} 项`}
        </p>
        {isCompletionPending ? (
          <div className="timer-progress" aria-label="当前阶段已经结束">
            <span />
          </div>
        ) : (
          <input
            className="timer-progress-slider"
            type="range"
            min={timerMinimum}
            max={timerMaximum}
            step="any"
            value={timerSliderSeconds}
            disabled={
              !activeTimer?.canAdjustRemaining || timerAdjustmentSaving
            }
            aria-label={`调整${timerPhaseLabel}剩余时长`}
            aria-valuetext={`${timerPhaseLabel}剩余 ${timerDisplay}`}
            title={
              activeTimer?.canAdjustRemaining
                ? `拖动调整剩余时间，最大 ${formatTimerSeconds(timerMaximum)}`
                : "仅在倒计时运行时可以调整"
            }
            style={
              {
                "--timer-slider-progress": `${timerSliderProgress}%`,
              } as CSSProperties
            }
            onChange={(event) =>
              previewTimerAdjustment(event.currentTarget.valueAsNumber)
            }
            onPointerUp={() => void commitTimerAdjustment()}
            onPointerCancel={cancelTimerAdjustment}
            onKeyDown={adjustTimerByKeyboard}
            onKeyUp={() => void commitTimerAdjustment()}
            onBlur={() => void commitTimerAdjustment()}
          />
        )}
      </div>
      <div className="timer-duration-controls" aria-label="调整番茄钟时长">
        <button
          type="button"
          aria-label="减少五分钟"
          disabled={activeTimer?.isStarted ?? true}
          onClick={() => void timerCommand("decrease")}
        >
          −5 分钟
        </button>
        <span>{activeTimer?.workMinutes ?? 25} 分钟专注</span>
        <button
          type="button"
          aria-label="增加五分钟"
          disabled={activeTimer?.isStarted ?? true}
          onClick={() => void timerCommand("increase")}
        >
          ＋5 分钟
        </button>
      </div>
      <div className="timer-controls">
        <button
          className="primary-control"
          disabled={
            isCompletionPending || (activeTimer?.isStarted
              ? !activeTimer.canPause
              : !activeTimer?.canStart)
          }
          onClick={() =>
            void timerCommand(activeTimer?.isStarted ? "pause" : "start")
          }
        >
          {isCompletionPending ? (
            <Timer size={18} />
          ) : activeTimer?.isStarted ? (
            <Pause size={18} />
          ) : (
            <Play size={18} />
          )}
          {isCompletionPending
            ? "请处理完成提醒"
            : activeTimer?.isStarted
              ? "暂停 / 继续"
              : "开始专注"}
        </button>
      </div>
      <div className="timer-secondary-controls timer-action-row">
        <button
          disabled={!activeTimer?.canStop}
          onClick={() => void timerCommand("stop")}
        >
          <Stop size={15} />
          停止
        </button>
        <button
          disabled={!activeTimer?.canRest}
          onClick={() => void timerCommand("rest")}
        >
          <Timer size={15} />
          提前完成
        </button>
      </div>
      <div className="timer-secondary-controls timer-management-row">
        {timerState.multipleEnabled && (
          <button onClick={() => void timerCommand("add")}>
            添加计时器
          </button>
        )}
        {timerState.multipleEnabled && activeTimer?.id !== "timer-0" && (
          <button onClick={() => void timerCommand("remove")}>
            移除当前计时器
          </button>
        )}
      </div>
    </section>
  );

  return (
    <div
      className={`task-workspace page-enter${treePaneCollapsed ? " tree-is-collapsed" : ""}`}
      ref={workspaceRef}
      style={
        {
          "--tree-pane-width": `${treePaneCollapsed ? TREE_PANE_COLLAPSED_WIDTH : treePaneWidth}px`,
          "--inspector-pane-width": `${inspectorPaneWidth}px`,
        } as React.CSSProperties
      }
    >
      <section className="tree-pane">
        <div className="pane-heading">
          <div>
            <span className="section-kicker">工作空间</span>
            <h2>项目与任务</h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label={treePaneCollapsed ? "展开项目与任务栏" : "折叠项目与任务栏"}
            title={treePaneCollapsed ? "展开项目与任务栏" : "折叠项目与任务栏"}
            aria-expanded={!treePaneCollapsed}
            aria-controls="task-tree"
            onClick={() => setTreePaneCollapsed((value) => !value)}
          >
            {treePaneCollapsed ? <CaretRight size={18} /> : <CaretLeft size={18} />}
          </button>
        </div>
        <div className="tree-toolbar">
          <button
            type="button"
            className={`open-task-create ${taskViewMode === "create" ? "active" : ""}`}
            aria-label="新增任务"
            title="新增任务"
            onClick={() => setTaskViewMode("create")}
          >
            <Plus size={17} weight="bold" />
            {treePaneCollapsed ? "新" : "新增任务"}
          </button>
          {treePaneCollapsed && (
            <button
              type="button"
              className="pane-search compact-task-search"
              aria-label="筛选任务"
              title="筛选任务"
              onClick={() => {
                setTreePaneCollapsed(false);
                window.requestAnimationFrame(() => paneSearchRef.current?.focus());
              }}
            >
              <MagnifyingGlass size={16} />
              搜
            </button>
          )}
        </div>
        <label className="pane-search">
          <MagnifyingGlass size={16} />
          <input
            ref={paneSearchRef}
            type="search"
            aria-label="筛选任务"
            placeholder="筛选任务"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        </label>
        <div className="tree-filter-row">
          <button className="filter-chip active">全部</button>
          <div className="tree-filter-actions">
            <span>{filtered.length} 个任务</span>
            <button
              type="button"
              className="tree-expand-all"
              aria-label={hasExpandedTasks ? "全部收起" : "全部展开"}
              onClick={toggleAllExpanded}
            >
              {hasExpandedTasks ? "全部收起" : "全部展开"}
            </button>
          </div>
        </div>
        <div className="task-tree" id="task-tree">
          <div className="tree-section-label">
            <span>{treePaneCollapsed ? "项目" : "任务组"}</span>
            <small>{groupedRoots.length}</small>
          </div>
          {groupedRoots.map((task) => (
            <TaskTreeRow
              key={task.id}
              task={task}
              selectedId={taskViewMode === "detail" ? selectedId : null}
              expanded={expanded}
              onToggle={toggleExpanded}
              onSelect={selectTask}
              onEditContent={editTaskContent}
              onComplete={toggleComplete}
              onOpenPriorityMenu={openPriorityContextMenu}
              reorder={taskReorderConfig(
                groupedRoots,
                task,
                "groupedRoots",
                Boolean(filter.trim()) || reorderSaving,
              )}
              dragVisual={taskDragVisual}
              onReorderPointerDown={beginTaskReorder}
              onReorderPointerMove={moveTaskReorder}
              onReorderPointerUp={finishTaskReorderWithDrop}
              onReorderPointerCancel={cancelTaskReorder}
              onReorderKeyDown={reorderTaskByKeyboard}
            />
          ))}
          <div className="tree-section-label ungrouped">
            <span>未归类任务</span>
            <small>{ungroupedRoots.length}</small>
          </div>
          {ungroupedRoots.map((task) => (
            <TaskTreeRow
              key={task.id}
              task={task}
              selectedId={taskViewMode === "detail" ? selectedId : null}
              expanded={expanded}
              onToggle={toggleExpanded}
              onSelect={selectTask}
              onEditContent={editTaskContent}
              onComplete={toggleComplete}
              onOpenPriorityMenu={openPriorityContextMenu}
              reorder={taskReorderConfig(
                ungroupedRoots,
                task,
                "ungroupedRoots",
                Boolean(filter.trim()) || reorderSaving,
              )}
              dragVisual={taskDragVisual}
              onReorderPointerDown={beginTaskReorder}
              onReorderPointerMove={moveTaskReorder}
              onReorderPointerUp={finishTaskReorderWithDrop}
              onReorderPointerCancel={cancelTaskReorder}
              onReorderKeyDown={reorderTaskByKeyboard}
            />
          ))}
        </div>
      </section>
      <div
        className="pane-resizer"
        role="separator"
        aria-label="调整任务树宽度"
        aria-orientation="vertical"
        aria-hidden={treePaneCollapsed}
        tabIndex={treePaneCollapsed ? -1 : 0}
        onPointerDown={beginPaneResize("tree")}
        onPointerMove={movePaneResize}
        onPointerUp={finishPaneResize}
        onPointerCancel={finishPaneResize}
        onKeyDown={resizePaneByKeyboard("tree")}
      />
      <main className="task-canvas">
        {taskViewMode === "create" ? (
          <section className="task-create-page" aria-labelledby="task-create-title">
            <div className="task-create-heading">
              <div>
                <span className="section-kicker">新增任务</span>
                <h2 id="task-create-title">记录接下来要完成的事情</h2>
                <p>停留在此页面时，番茄钟专注计时不关联任务。</p>
              </div>
              <button
                type="button"
                className="secondary-button"
                onClick={() => setTaskViewMode("detail")}
              >
                取消
              </button>
            </div>
            <form
              className="task-create-form"
              onSubmit={(event) => void add(event, newTaskParentId, "root")}
            >
              <label className="task-create-content">
                <span>任务内容</span>
                <textarea
                  autoFocus
                  maxLength={5000}
                  aria-label="新任务内容"
                  placeholder="写下任务内容；可以使用多行文字。"
                  readOnly={draftBusy || draftTaskIds.current.root !== null}
                  onPaste={(event) => void pasteDraftImages(event, "root")}
                  value={rootTitle}
                  onChange={(event) => setRootTitle(event.target.value)}
                />
                <small>{rootTitle.length} / 5000</small>
              </label>
              <small className="task-images-help">Ctrl+V 粘贴图片，创建任务时保存附图。</small>
              <DraftImages images={rootImages} disabled={draftBusy} onRemove={(index) => setRootImages((current) => current.filter((_, i) => i !== index))} />
              {!draftBusy && draftTaskIds.current.root !== null && <p role="alert">任务已创建，部分图片未保存。再次点击创建任务可重试剩余图片。</p>}
              <div className="task-create-options">
                <PrioritySelector
                  label="新任务优先级"
                  value={rootPriority}
                  onChange={setRootPriority}
                />
                <div className="task-create-parent">
                  <span>所属父任务</span>
                  <TaskPicker
                    tasks={detailTasks.filter((task) => task.canAddChild)}
                    value={newTaskParentId}
                    onChange={setNewTaskParentId}
                    unassignedLabel="未归类（顶级任务）"
                    label="新任务所属父任务"
                  />
                </div>
              </div>
              <div className="task-create-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setTaskViewMode("detail")}
                >
                  返回任务详情
                </button>
                <button
                  type="submit"
                  className="primary-button"
                  disabled={!rootTitle.trim() || draftBusy}
                >
                  <Plus size={17} />
                  创建任务
                </button>
              </div>
            </form>
          </section>
        ) : selected ? (
          <div className="task-document">
            <div className="task-overview">
              <div className="task-overview-content">
                <div className="canvas-header">
                  <div className="breadcrumbs">
                    <span>任务</span>
                    {selectedPath.map((item, index) => {
                      const isCurrentTask = index === selectedPath.length - 1;
                      return (
                        <span className="breadcrumb-part" key={item.id}>
                          <CaretRight size={13} />
                          {isCurrentTask ? (
                            <span aria-current="page">{taskTitle(item.title)}</span>
                          ) : (
                            <button
                              className="breadcrumb-link"
                              aria-label={`返回父任务：${taskTitle(item.title)}`}
                              onClick={() => selectTask(item.id)}
                            >
                              {taskTitle(item.title)}
                            </button>
                          )}
                        </span>
                      );
                    })}
                  </div>
                  <IconButton
                    label="更多操作"
                    onClick={() => setTaskMenuOpen((value) => !value)}
                  >
                    <DotsThree size={20} />
                  </IconButton>
                  {taskMenuOpen && (
                    <div className="task-action-menu" role="menu">
                      <button
                        role="menuitem"
                        onClick={() => {
                          setTaskMenuOpen(false);
                          focusTaskContentEditor();
                        }}
                      >
                        <NotePencil size={16} />
                        编辑任务
                      </button>
                      <button
                        role="menuitem"
                        onClick={() => {
                          setTaskMenuOpen(false);
                          document
                            .getElementById("task-operations")
                            ?.scrollIntoView({ behavior: "smooth", block: "center" });
                        }}
                      >
                        <ListChecks size={16} />
                        移动或调整层级
                      </button>
                      <button
                        className="danger"
                        role="menuitem"
                        onClick={() => {
                          setTaskMenuOpen(false);
                          void deleteTask("deleteBranch");
                        }}
                      >
                        <Trash size={16} />
                        删除任务分支
                      </button>
                    </div>
                  )}
                </div>
                <div className="task-title-block">
                  <button
                    className={`task-check large ${selected.isCompleted ? "checked" : ""}`}
                    onClick={() => toggleComplete(selected)}
                  >
                    {selected.isCompleted && <Check size={15} />}
                  </button>
                  <div>
                    <h2 className="task-title-display">{taskTitle(selected.title)}</h2>
                    <p>
                      {selected.hasChildren
                        ? "所有叶子任务完成后，由你手动确认父任务完成。"
                        : "专注完成当前任务，并按需记录实际耗时。"}
                    </p>
                  </div>
                </div>
                <div className="meta-strip">
                  <GoalBadge task={selected} />
                  <PrioritySelector
                    className="detail-priority-selector"
                    label="任务优先级"
                    value={selected.priority}
                    disabled={prioritySaving}
                    onChange={(priority) =>
                      void updateTaskPriority(selected, priority)
                    }
                  />
                  <span className="meta-item">
                    <CalendarBlank size={16} />
                    {formatAppDate(selected.createdAt)}
                  </span>
                </div>
                <section className="content-section">
                  <div className="section-title-row">
                    <div>
                      <h3>直属子任务</h3>
                      <span>
                        {children.filter((item) => item.isCompleted).length}/
                        {children.length} 已完成
                      </span>
                    </div>
                  </div>
                  <div className="progress-track">
                    <span
                      style={{
                        width: `${children.length ? (children.filter((item) => item.isCompleted).length / children.length) * 100 : 0}%`,
                      }}
                    />
                  </div>
                  {selected.canAddChild && (
                    <form
                      className="subtask-composer subtask-composer-card"
                      aria-label="新增直属子任务"
                      onSubmit={(event) => void add(event, selected.id, "child")}
                    >
                      <header className="subtask-composer-heading">
                        <span aria-hidden="true">
                          <Plus size={16} weight="bold" />
                        </span>
                        <div>
                          <strong>新增直属子任务</strong>
                          <small>将创建在当前任务下</small>
                        </div>
                      </header>
                      <div className="subtask-composer-body">
                        <div className="subtask-input-row">
                          <textarea
                            aria-label="新建子任务"
                            aria-describedby="subtask-input-hint"
                            rows={2}
                            maxLength={5000}
                            readOnly={draftBusy || draftTaskIds.current.child !== null}
                            onPaste={(event) => void pasteDraftImages(event, "child")}
                            value={childTitle}
                            onChange={(event) => setChildTitle(event.target.value)}
                            onKeyDown={(event) => {
                              if (
                                event.key === "Enter" &&
                                !event.shiftKey &&
                                !event.nativeEvent.isComposing
                              ) {
                                event.preventDefault();
                                event.currentTarget.form!.requestSubmit();
                              }
                            }}
                            placeholder="输入子任务内容"
                          />
                          <button
                            type="submit"
                            aria-label="添加子任务"
                            disabled={!childTitle.trim() || draftBusy}
                          >
                            <Plus size={15} />
                            <span>添加</span>
                          </button>
                        </div>
                        <small id="subtask-input-hint" className="subtask-input-hint">
                          Enter 保存 · Shift+Enter 换行 · Ctrl+V 粘贴图片
                        </small>
                        <DraftImages images={childImages} disabled={draftBusy} onRemove={(index) => setChildImages((current) => current.filter((_, i) => i !== index))} />
                        {!draftBusy && draftTaskIds.current.child !== null && <p role="alert">子任务已创建，部分图片未保存。再次点击添加可重试剩余图片。</p>}
                        <PrioritySelector
                          className="subtask-create-priority"
                          label="新子任务优先级"
                          caption="新子任务优先级"
                          value={childPriority}
                          onChange={setChildPriority}
                        />
                      </div>
                    </form>
                  )}
                </section>
              </div>
              {focusPanel}
            </div>
            <section className="content-section">
              <div className="subtask-list">
                {(collapseCompletedChildren ? incompleteChildren : children).map(
                  renderSubtaskRow,
                )}
                {collapseCompletedChildren && (
                  <button
                    type="button"
                    className="completed-subtasks-toggle"
                    aria-expanded={completedChildrenExpanded}
                    onClick={() =>
                      setCompletedChildrenExpanded((current) => !current)
                    }
                  >
                    <CaretRight
                      size={15}
                      className={completedChildrenExpanded ? "expanded" : ""}
                    />
                    <span>已完成任务</span>
                    <small>{completedChildren.length} 项</small>
                    <strong>
                      {completedChildrenExpanded ? "收起" : "展开"}
                    </strong>
                  </button>
                )}
                {collapseCompletedChildren &&
                  completedChildrenExpanded &&
                  completedChildren.map(renderSubtaskRow)}
              </div>
            </section>
            <TaskImages key={selected.id} taskId={selected.id}>
            <section id="task-content" className="content-section task-content-section">
              <div className="section-title-row">
                <h3>任务内容</h3>
                <span
                  className={`save-status ${contentStatus}`}
                  role={contentStatus === "error" ? "alert" : "status"}
                >
                  {contentStatus === "saving"
                    ? "正在保存…"
                    : contentStatus === "unsaved"
                      ? "等待自动保存"
                      : contentStatus === "error"
                        ? "保存失败，继续输入可重试"
                        : "已保存"}
                </span>
              </div>
              <textarea
                className="task-content-input"
                aria-label="任务内容"
                maxLength={5000}
                placeholder="第一行作为标题，其余内容作为详细说明；停止输入后自动保存。"
                value={contentDraft}
                onChange={(event) => {
                  if (!selected) return;
                  const value = event.target.value;
                  const existing = contentDrafts.current.get(selected.id);
                  const baseline = existing?.baseline ?? selected.title;
                  const revision = ++contentRevision.current;
                  const hasPendingSave =
                    (pendingContentSaves.current.get(selected.id)?.size ?? 0) > 0;

                  contentDraftTaskId.current = selected.id;
                  contentDraftValue.current = value;
                  setContentDraft(value);
                  if (value === baseline && !hasPendingSave) {
                    contentDrafts.current.delete(selected.id);
                    setContentStatus("saved");
                    return;
                  }

                  contentDrafts.current.set(selected.id, {
                    value,
                    baseline,
                    revision,
                    status: "unsaved",
                  });
                  setContentStatus("unsaved");
                }}
                onBlur={() => {
                  if (contentDebounceTimer.current != null) {
                    window.clearTimeout(contentDebounceTimer.current);
                    contentDebounceTimer.current = null;
                  }
                  const taskId = contentDraftTaskId.current;
                  if (taskId == null) return;
                  const entry = contentDrafts.current.get(taskId);
                  if (entry) {
                    void saveTaskContent(taskId, entry.value, entry.revision);
                  }
                }}
              />
            </section>
            </TaskImages>
            <section id="task-progress" className="content-section progress-section">
              <div className="section-title-row progress-section-heading">
                <div>
                  <h3>推进记录</h3>
                  <span>
                    本任务 {progressResult?.ownCount ?? 0} 次 · 推进耗时{
                      " "
                    }
                    {formatProgressDuration(progressResult?.allDurationMinutes ?? 0)}
                  </span>
                </div>
                <button
                  className="secondary-button"
                  onClick={() => setProgressEditor("new")}
                >
                  <Plus size={16} />
                  记录推进
                </button>
              </div>
              {selected.hasChildren && (
                <div className="segmented progress-scope-tabs" role="tablist">
                  <button
                    className={progressScope === "own" ? "active" : ""}
                    role="tab"
                    aria-selected={progressScope === "own"}
                    onClick={() => setProgressScope("own")}
                  >
                    本任务 {progressResult?.ownCount ?? 0}
                  </button>
                  <button
                    className={progressScope === "all" ? "active" : ""}
                    role="tab"
                    aria-selected={progressScope === "all"}
                    onClick={() => setProgressScope("all")}
                  >
                    全部推进 {progressResult?.allCount ?? 0}
                  </button>
                </div>
              )}
              <div className="progress-record-list">
                {visibleProgressRecords.map((record) => (
                  <article className="progress-record-row" key={record.id}>
                    <div className="progress-record-time">
                      <strong>
                        {formatAppDate(record.completedAt, {
                          month: "2-digit",
                          day: "2-digit",
                        })}
                      </strong>
                      <span>
                        {formatAppTime(record.startedAt, {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                        {"–"}
                        {formatAppTime(record.completedAt, {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>
                    <div className="progress-record-content">
                      <strong>{record.note || "未填写"}</strong>
                      <span>
                        {progressScope === "all" ? `${record.taskPath} · ` : ""}
                        {record.endReasonDisplay} · 记录于{
                          " "
                        }
                        {formatAppDateTime(record.createdAt, {
                          month: "2-digit",
                          day: "2-digit",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>
                    <div className="progress-record-duration">
                      <strong>{formatProgressDuration(record.durationMinutes)}</strong>
                      {record.isDurationAdjusted && <span>已调整</span>}
                    </div>
                    <IconButton
                      label="编辑推进记录"
                      onClick={() => setProgressEditor(record)}
                    >
                      <NotePencil size={16} />
                    </IconButton>
                  </article>
                ))}
                {progressResult && progressRecords.length === 0 && (
                  <div className="progress-empty">
                    还没有推进记录。点击“记录推进”记录本次进展。
                  </div>
                )}
                {hasHiddenProgressRecords && (
                  <button
                    type="button"
                    className="progress-record-toggle"
                    aria-expanded={progressRecordsExpanded}
                    aria-label={
                      progressRecordsExpanded
                        ? "收起推进记录"
                        : "展开全部推进记录"
                    }
                    onClick={() =>
                      setProgressRecordsExpanded((current) => !current)
                    }
                  >
                    <CaretDown
                      size={15}
                      className={progressRecordsExpanded ? "expanded" : ""}
                    />
                    <span>
                      {progressRecordsExpanded
                        ? `收起，只显示最新 ${PROGRESS_RECORD_PREVIEW_COUNT} 条`
                        : `展开其余 ${progressRecords.length - PROGRESS_RECORD_PREVIEW_COUNT} 条`}
                    </span>
                  </button>
                )}
              </div>
            </section>
            <section id="task-operations" className="content-section">
              <div className="section-title-row">
                <h3>任务操作</h3>
              </div>
              <div className="setting-row compact-setting-row parent-task-operation">
                <div>
                  <strong>所属父任务</strong>
                  <span>仅可选择有效父任务，最多支持 5 层</span>
                </div>
                <TaskPicker
                  tasks={parentCandidates}
                  value={selected.parentId}
                  onChange={(parentId) => void moveTask(parentId)}
                  unassignedLabel="设为顶级任务"
                  label="所属父任务"
                />
              </div>
              <div className="timer-controls">
                <button
                  className="secondary-button"
                  onClick={() => void deleteTask("deleteBranch")}
                >
                  删除任务分支
                </button>
                {selected.hasChildren && (
                  <button
                    className="secondary-button"
                    onClick={() => void deleteTask("promoteChildren")}
                  >
                    仅删父级并提升子任务
                  </button>
                )}
              </div>
            </section>
          </div>
        ) : (
          <div className="empty-state">
            <h2>还没有任务</h2>
            <p>从左侧打开新增任务页面开始。</p>
          </div>
        )}
      </main>
      <div
        className="pane-resizer"
        role="separator"
        aria-label="调整任务详情宽度"
        aria-orientation="vertical"
        tabIndex={0}
        onPointerDown={beginPaneResize("inspector")}
        onPointerMove={movePaneResize}
        onPointerUp={finishPaneResize}
        onPointerCancel={finishPaneResize}
        onKeyDown={resizePaneByKeyboard("inspector")}
      />
      <aside className={`inspector-pane${taskViewMode === "detail" && selected ? " task-inspector-detail" : ""}`}>
        {(taskViewMode === "create" || !selected) && focusPanel}
        <PomodoroTimeline timerId={activeTimer?.id} timer={activeTimer} />
        <section className="details-panel">
          {taskViewMode === "create" ? (
            <div className="create-context-panel">
              <Plus size={20} />
              <h3>正在新增任务</h3>
              <p>当前没有打开具体任务，番茄钟专注计时不关联任务。</p>
            </div>
          ) : (
            <>
              <div className="section-title-row">
                <h3>任务详情</h3>
                <IconButton
                  label="编辑任务"
                  onClick={focusTaskContentEditor}
                >
                  <NotePencil size={16} />
                </IconButton>
              </div>
              <dl>
                <div>
                  <dt>状态</dt>
                  <dd>
                    <span
                      className={`status-dot ${selected?.status === "inProgress" ? "active" : ""}`}
                    />
                    {selected?.isCompleted || selected?.status === "completed"
                      ? "已完成"
                      : selected?.status === "inProgress"
                        ? "进行中"
                        : "未开始"}
                  </dd>
                </div>
                <div>
                  <dt>层级</dt>
                  <dd>{selected ? `${selected.depth + 1} / 5` : "—"}</dd>
                </div>
                <div>
                  <dt>累计推进耗时</dt>
                  <dd>
                    {progressResult && progressResult.ownDurationMinutes > 0
                      ? formatProgressDuration(progressResult.ownDurationMinutes)
                      : "未记录"}
                  </dd>
                </div>
                <div>
                  <dt>{selected?.hasChildren ? "最近推进（含子任务）" : "最近推进"}</dt>
                  <dd>
                    {progressResult?.lastProgressAt
                      ? formatAppDateTime(progressResult.lastProgressAt, {
                          month: "2-digit",
                          day: "2-digit",
                          hour: "2-digit",
                          minute: "2-digit",
                        })
                      : "未记录"}
                  </dd>
                </div>
              </dl>
            </>
          )}
        </section>
      </aside>
      {taskDragVisual && (
        <div
          className={`task-drag-preview ${taskDragVisual.invalid ? "invalid" : ""}`}
          style={{
            left: taskDragVisual.clientX + 14,
            top: taskDragVisual.clientY + 14,
          }}
          aria-hidden="true"
        >
          <DotsSixVertical size={15} weight="bold" />
          <span>{taskDragVisual.title}</span>
        </div>
      )}
      {priorityContextMenu && (
        <PriorityContextMenu
          key={priorityContextMenu.task.id}
          task={priorityContextMenu.task}
          left={priorityContextMenu.left}
          top={priorityContextMenu.top}
          disabled={prioritySaving}
          isFocusTarget={progressTargets.some((task) => task.id === priorityContextMenu.task.id)}
          onToggleFocusTarget={
            children.some((task) => task.id === priorityContextMenu.task.id && !task.isCompleted)
              ? () => {
                  const taskId = priorityContextMenu.task.id;
                  if (selectedId === null) return;
                  setProgressTargetsByTaskId((current) => {
                    const ids = current[selectedId] ?? [];
                    const nextIds = ids.includes(taskId)
                      ? ids.filter((id) => id !== taskId)
                      : [...ids, taskId];
                    const next = { ...current };
                    if (nextIds.length > 0) next[selectedId] = nextIds;
                    else delete next[selectedId];
                    return next;
                  });
                  closePriorityContextMenu();
                }
              : undefined
          }
          onClose={closePriorityContextMenu}
          onSetGoal={(days) => {
            const { id: taskId, goal } = priorityContextMenu.task;
            closePriorityContextMenu();
            if (days !== null && goal?.date === shiftCalendarDate(toLocalDateInput(), days) &&
                (days !== 0 || goal.isExtra)) return;
            void bridge.request("tasks.setGoal", { taskId, days }).catch(reportError);
          }}
          onChange={(priority) => {
            const task = priorityContextMenu.task;
            closePriorityContextMenu();
            void updateTaskPriority(task, priority);
          }}
          onDelete={() => {
            const task = priorityContextMenu.task;
            closePriorityContextMenu();
            void deleteTask("deleteBranch", task);
          }}
        />
      )}
      {pendingTaskDelete && (
        <dialog
          ref={taskDeleteDialogRef}
          className="modal task-delete-modal"
          aria-labelledby="task-delete-title"
          aria-describedby="task-delete-description"
          onCancel={(event) => {
            event.preventDefault();
            if (!taskDeleting) setPendingTaskDelete(null);
          }}
        >
          <header>
            <div>
              <span className="section-kicker">任务管理</span>
              <h2 id="task-delete-title">删除任务？</h2>
            </div>
            <IconButton
              label="关闭"
              disabled={taskDeleting}
              onClick={() => setPendingTaskDelete(null)}
            >
              <X size={19} />
            </IconButton>
          </header>
          <p id="task-delete-description">
            确定删除“{taskTitle(pendingTaskDelete.task.title)}”
            {pendingTaskDelete.mode === "deleteBranch"
              ? "及其全部子任务"
              : "并将直属子任务提升一级"}
            吗？完成历史会保留。
          </p>
          <footer>
            <button
              type="button"
              className="secondary-button"
              autoFocus
              disabled={taskDeleting}
              onClick={() => setPendingTaskDelete(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="progress-delete-confirm-button"
              disabled={taskDeleting}
              onClick={() => void confirmTaskDelete()}
            >
              <Trash size={16} />
              {taskDeleting ? "正在删除…" : "确认删除"}
            </button>
          </footer>
        </dialog>
      )}
      {completionTask && (
        <CompletionDialog
          task={completionTask}
          onClose={() => setCompletionTask(null)}
          onComplete={(duration) => void complete(duration)}
        />
      )}
      {progressEditor && selected && (
        <ProgressEditorDialog
          tasks={detailTasks}
          initialTaskId={selected.id}
          record={progressEditor === "new" ? null : progressEditor}
          reportError={reportError}
          onClose={() => setProgressEditor(null)}
          onSaved={async () => {
            await load();
            await loadProgress();
          }}
        />
      )}
      {undoAction && (
        <div className="undo-toast" role="status">
          <span>{undoAction.message}</span>
          <button
            onClick={() => {
              const action = undoAction;
              setUndoAction(null);
              void action.run().catch(reportError);
            }}
          >
            <ArrowCounterClockwise size={16} />
            撤销
          </button>
          <IconButton label="关闭撤销提示" onClick={() => setUndoAction(null)}>
            <X size={15} />
          </IconButton>
        </div>
      )}
    </div>
  );
}
