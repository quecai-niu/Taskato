import { taskTitle } from "../taskText";
import { shiftCalendarDate, toAppDateInput, toAppTimeInput } from "../time";
import type {
  BridgeApi,
  FocusAnalyticsResult,
  ProgressRecordDto,
  PomodoroTimelineDto,
  SettingsDto,
  SummaryResult,
  TaskActivityDto,
  TaskDto,
  TaskListResult,
  TimerDto,
  TimerListResult,
} from "./types";

const now = new Date().toISOString();

function recalculateTaskStats(items: TaskDto[]): TaskDto[] {
  const childrenByParent = new Map<number, TaskDto[]>();
  items.forEach((task) => {
    if (task.parentId == null) return;
    const children = childrenByParent.get(task.parentId) ?? [];
    children.push(task);
    childrenByParent.set(task.parentId, children);
  });
  const counts = new Map<number, { completed: number; total: number }>();
  const countLeaves = (task: TaskDto): { completed: number; total: number } => {
    const cached = counts.get(task.id);
    if (cached) return cached;
    const children = childrenByParent.get(task.id) ?? [];
    const result = children.length
      ? children
          .map(countLeaves)
          .reduce(
            (sum, child) => ({
              completed: sum.completed + child.completed,
              total: sum.total + child.total,
            }),
            { completed: 0, total: 0 },
          )
      : { completed: task.isCompleted ? 1 : 0, total: 1 };
    counts.set(task.id, result);
    return result;
  };

  items.forEach(countLeaves);
  return items.map((task) => {
    const children = childrenByParent.get(task.id) ?? [];
    const count = counts.get(task.id)!;
    return {
      ...task,
      hasChildren: children.length > 0,
      completedLeafCount: count.completed,
      totalLeafCount: count.total,
    };
  });
}

function reopenTaskAndAncestors(items: TaskDto[], taskId: number): TaskDto[] {
  const byId = new Map(items.map((task) => [task.id, task]));
  const reopenedIds = new Set<number>();
  let current = byId.get(taskId);
  while (current) {
    reopenedIds.add(current.id);
    current = current.parentId == null ? undefined : byId.get(current.parentId);
  }
  return items.map((task) =>
    reopenedIds.has(task.id)
      ? {
          ...task,
          isCompleted: false,
          status: "notStarted",
          completedAt: null,
          completionDurationMinutes: null,
        }
      : task,
  );
}

function buildMockTaskPath(items: TaskDto[], taskId: number): string {
  const tasksById = new Map(items.map((task) => [task.id, task]));
  const pathParts: string[] = [];
  const visitedTaskIds = new Set<number>();
  let currentTask = tasksById.get(taskId);
  while (currentTask && visitedTaskIds.add(currentTask.id)) {
    pathParts.unshift(currentTask.title.split(/\r?\n/, 1)[0] || "未命名任务");
    currentTask =
      currentTask.parentId == null
        ? undefined
        : tasksById.get(currentTask.parentId);
  }
  return pathParts.join(" / ");
}

let tasks: TaskDto[] = [
  {
    id: 1,
    title: "发布 Taskato 3.0\n发布前完成关键功能验证和交付说明。",
    parentId: null,
    depth: 0,
    isCompleted: false,
    status: "inProgress",
    priority: 2,
    orderIndex: 0,
    hasChildren: true,
    canAddChild: true,
    completedLeafCount: 1,
    totalLeafCount: 3,
    createdAt: now,
    completedAt: null,
    completionDurationMinutes: null,
  },
  {
    id: 2,
    title: "确定新版信息架构",
    parentId: 1,
    depth: 1,
    isCompleted: true,
    status: "completed",
    priority: 2,
    orderIndex: 0,
    hasChildren: false,
    canAddChild: true,
    completedLeafCount: 1,
    totalLeafCount: 1,
    createdAt: now,
    completedAt: now,
    completionDurationMinutes: 28,
  },
  {
    id: 3,
    title: "重构任务工作区\n重点检查深层嵌套、选中状态和子任务输入焦点。",
    parentId: 1,
    depth: 1,
    isCompleted: false,
    status: "inProgress",
    priority: 2,
    orderIndex: 1,
    hasChildren: true,
    canAddChild: true,
    completedLeafCount: 0,
    totalLeafCount: 2,
    createdAt: now,
    completedAt: null,
    completionDurationMinutes: null,
  },
  {
    id: 4,
    title: "实现详情编辑面板",
    parentId: 3,
    depth: 2,
    isCompleted: false,
    status: "inProgress",
    priority: 2,
    orderIndex: 0,
    hasChildren: false,
    canAddChild: true,
    completedLeafCount: 0,
    totalLeafCount: 1,
    createdAt: now,
    completedAt: null,
    completionDurationMinutes: null,
  },
  {
    id: 5,
    title: "补充键盘快捷键",
    parentId: 3,
    depth: 2,
    isCompleted: false,
    status: "notStarted",
    priority: 1,
    orderIndex: 0,
    hasChildren: false,
    canAddChild: true,
    completedLeafCount: 0,
    totalLeafCount: 1,
    createdAt: now,
    completedAt: null,
    completionDurationMinutes: null,
  },
];

let progressRecords: ProgressRecordDto[] = [
  {
    id: 1,
    taskId: 4,
    taskTitle: "实现详情编辑面板",
    taskPath: "发布 Taskato 3.0 > 重构任务工作区 > 实现详情编辑面板",
    note: "完成推进记录区域的信息结构",
    startedAt: new Date(Date.now() - 25 * 60_000).toISOString(),
    completedAt: now,
    createdAt: now,
    originalDurationMinutes: 25,
    durationMinutes: 25,
    isDurationAdjusted: false,
    endReason: "completed",
    endReasonDisplay: "自然结束",
    source: "pomodoro",
    canOpenTask: true,
  },
];

const settings: SettingsDto = {
  autoStartEnabled: false,
  workMinutes: 25,
  restMinutes: 5,
  timelinePauseThresholdMinutes: 1,
  timeZoneOffsetMinutes: 480,
  appearanceMode: "dark",
  themePrimaryColor: "#7775F5",
  themeSecondaryColor: "#A855F7",
  selectedColorIndex: 0,
  autoStartNextPomodoro: false,
  enableToastTimer: true,
  toastActionDelaySeconds: 1.5,
  showMainWindowOnTimerNotification: false,
  showTimerNotificationFullScreen: false,
  enableMultiplePomodoros: false,
  notificationSoundChoice: 3,
  customSoundPath: "",
  feishuEnabled: false,
  feishuWebhookUrl: "",
  feishuNotifyOnWork: true,
  feishuNotifyOnRest: true,
  feishuRepeatEnabled: true,
  feishuRestHalfwayEnabled: true,
  feishuWorkNotificationCount: 0,
  feishuRestHalfwayNotificationCount: 3,
  feishuRestCompletedNotificationCount: 6,
  feishuTestNotificationCount: 1,
  autoShowDailySummary: false,
};

export class MockBridge implements BridgeApi {
  private imageSequence = 0;
  private images: Array<{ id: number; taskId: number; fileName: string; thumbnailUrl: string; url: string }> = [];
  readonly isNative = false;
  private activeTimerId = "timer-0";
  private timerTimeline: Array<PomodoroTimelineDto & { timerId: string }> = [];
  private timers: TimerDto[] = [
    {
      id: "timer-0",
      name: "主番茄钟",
      display: "25:00",
      status: "空闲",
      progress: 1,
      workMinutes: 25,
      restMinutes: 5,
      phase: "work",
      remainingSeconds: 25 * 60,
      currentPhaseElapsedSeconds: null,
      minimumAdjustableSeconds: 60,
      maximumAdjustableSeconds: 25 * 90,
      adjustmentStepSeconds: 60,
      canAdjustRemaining: false,
      isStarted: false,
      canStart: true,
      canPause: false,
      canStop: false,
      canRest: false,
    },
  ];
  private readonly listeners = new Map<
    string,
    Set<(payload: unknown) => void>
  >();

  async request<T>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    let result: unknown;
    switch (method) {
      case "tasks.images.list":
        result = this.images.filter((image) => image.taskId === Number(params.taskId))
          .map(({ id, fileName, thumbnailUrl }) => ({ id, fileName, thumbnailUrl }));
        break;
      case "tasks.images.add": {
        const image = {
          id: ++this.imageSequence,
          taskId: Number(params.taskId),
          fileName: String(params.fileName),
          thumbnailUrl: `data:image/png;base64,${params.thumbnail}`,
          url: `data:${params.contentType};base64,${params.data}`,
        };
        this.images.push(image);
        result = { id: image.id };
        this.emit("tasks.images.changed", { taskId: image.taskId });
        break;
      }
      case "tasks.images.get": {
        const image = this.images.find((image) => image.taskId === Number(params.taskId) && image.id === Number(params.imageId));
        if (!image) throw new Error("图片已删除。");
        result = { url: image.url };
        break;
      }
      case "tasks.images.delete":
        this.images = this.images.filter((image) => image.taskId !== Number(params.taskId) || image.id !== Number(params.imageId));
        result = { affected: 1 };
        this.emit("tasks.images.changed", { taskId: Number(params.taskId) });
        break;
      case "app.ready":
        result = { protocolVersion: 1, appVersion: "preview" };
        break;
      case "workspace.context.set":
        result = {
          activePage: String(params.activePage ?? "tasks"),
          taskViewMode: String(params.taskViewMode ?? "detail"),
          selectedTaskId:
            typeof params.selectedTaskId === "number"
              ? params.selectedTaskId
              : null,
          progressTargetTaskId:
            typeof params.progressTargetTaskId === "number"
              ? params.progressTargetTaskId
              : null,
        };
        break;
      case "tasks.list": {
        const today = toAppDateInput();
        const list = tasks.map((task) => ({
          ...task,
          goal: task.isCompleted ? null : this.visibleGoal(task, today),
          hasImages: this.images.some((image) => image.taskId === task.id),
        }));
        result = {
          tasks: list,
          detailTasks: list,
          selectedTaskId: tasks[0]?.id ?? null,
          maximumDepth: 5,
        } satisfies TaskListResult;
        break;
      }
      case "tasks.setGoal": {
        const task = tasks.find((item) => item.id === params.taskId);
        const days = params.days;
        if (!task || task.isCompleted) throw new Error("请选择未完成的任务。");
        if (days !== null && (typeof days !== "number" || !Number.isInteger(days) || days < 0))
          throw new Error("目标天数无效。");
        task.goal = days === null ? null : {
          date: shiftCalendarDate(toAppDateInput(), days),
          isExtra: days === 0,
          carried: false,
        };
        if (days === 0 && toAppTimeInput() >= "17:00") this.lateGoals.set(task.id, toAppDateInput());
        else this.lateGoals.delete(task.id);
        result = { taskId: task.id, days };
        this.emit("tasks.changed", {});
        break;
      }
      case "tasks.options":
        result = tasks;
        break;
      case "tasks.add": {
        const parentId =
          typeof params.parentId === "number" ? params.parentId : null;
        const parent = tasks.find((task) => task.id === parentId);
        const priority = Number(params.priority ?? 0);
        const matchingSiblings = tasks.filter(
          (task) => task.parentId === parentId && task.priority === priority,
        );
        const orderIndex = matchingSiblings.length
          ? Math.min(...matchingSiblings.map((task) => task.orderIndex)) - 1
          : 0;
        const created: TaskDto = {
          id: Math.max(0, ...tasks.map((task) => task.id)) + 1,
          title: String(params.title),
          parentId,
          depth: parent ? parent.depth + 1 : 0,
          isCompleted: false,
          status: "notStarted",
          priority,
          orderIndex,
          hasChildren: false,
          canAddChild: true,
          completedLeafCount: 0,
          totalLeafCount: 1,
          createdAt: now,
          completedAt: null,
          completionDurationMinutes: null,
        };
        tasks = [...tasks, created];
        if (parentId != null) tasks = reopenTaskAndAncestors(tasks, parentId);
        tasks = recalculateTaskStats(tasks);
        result = created;
        this.emit("tasks.changed", {});
        break;
      }
      case "tasks.parentCandidates": {
        const taskId = Number(params.taskId);
        const descendantIds = new Set<number>();
        const pending = [taskId];
        while (pending.length) {
          const parentId = pending.shift()!;
          tasks
            .filter((task) => task.parentId === parentId)
            .forEach((task) => {
              if (descendantIds.has(task.id)) return;
              descendantIds.add(task.id);
              pending.push(task.id);
            });
        }
        result = tasks.filter(
          (task) => task.id !== taskId && !descendantIds.has(task.id),
        );
        break;
      }
      case "tasks.toggle": {
        const id = Number(params.taskId);
        const currentTask = tasks.find((task) => task.id === id);
        if (!currentTask) throw new Error("任务不存在。");
        const completed =
          typeof params.completed === "boolean"
            ? params.completed
            : !currentTask.isCompleted;
        if (
          completed &&
          currentTask.hasChildren &&
          currentTask.completedLeafCount < currentTask.totalLeafCount
        ) {
          throw new Error(
            `父任务还有 ${currentTask.totalLeafCount - currentTask.completedLeafCount} 个叶子任务未完成。`,
          );
        }
        tasks = completed
          ? tasks.map((task) =>
              task.id === id
                ? {
                    ...task,
                    isCompleted: true,
                    status: "completed",
                    completedAt: now,
                    completionDurationMinutes:
                      typeof params.durationMinutes === "number"
                        ? params.durationMinutes
                        : null,
                  }
                : task,
            )
          : reopenTaskAndAncestors(tasks, id);
        tasks = recalculateTaskStats(tasks);
        result = {
          completed: tasks.find((task) => task.id === id)?.isCompleted,
        };
        this.emit("tasks.changed", {});
        break;
      }
      case "tasks.update": {
        const id = Number(params.taskId);
        tasks = tasks.map((task) =>
          task.id === id ? ({ ...task, ...params } as TaskDto) : task,
        );
        result = tasks.find((task) => task.id === id);
        this.emit("tasks.changed", {});
        break;
      }
      case "tasks.move": {
        const id = Number(params.taskId);
        const parentId =
          typeof params.parentId === "number" ? params.parentId : null;
        const parent = tasks.find((task) => task.id === parentId);
        tasks = tasks.map((task) =>
          task.id === id
            ? { ...task, parentId, depth: parent ? parent.depth + 1 : 0 }
            : task,
        );
        if (parentId != null) tasks = reopenTaskAndAncestors(tasks, parentId);
        tasks = recalculateTaskStats(tasks);
        result = { moved: true };
        this.emit("tasks.changed", {});
        break;
      }
      case "tasks.reorder": {
        const orderedTaskIds = Array.isArray(params.taskIds)
          ? params.taskIds.map(Number)
          : [];
        const uniqueTaskIds = new Set(orderedTaskIds);
        const orderedTasks = orderedTaskIds
          .map((taskId) => tasks.find((task) => task.id === taskId))
          .filter((task): task is TaskDto => task != null);
        if (
          orderedTasks.length < 2 ||
          uniqueTaskIds.size !== orderedTaskIds.length ||
          orderedTasks.length !== orderedTaskIds.length
        ) {
          throw new Error("排序任务列表无效。");
        }

        const firstTask = orderedTasks[0];
        const sameSection = orderedTasks.every((task) => {
          const firstIsRootGroup =
            firstTask.parentId == null && firstTask.hasChildren;
          const taskIsRootGroup = task.parentId == null && task.hasChildren;
          return (
            task.parentId === firstTask.parentId &&
            task.priority === firstTask.priority &&
            task.isCompleted === firstTask.isCompleted &&
            (task.parentId != null || taskIsRootGroup === firstIsRootGroup)
          );
        });
        if (!sameSection) {
          throw new Error(
            "只能调整同一父级、同一优先级、同一完成状态和同一任务分区内的顺序。",
          );
        }

        const siblingPriorityGroup = tasks
          .filter(
            (task) =>
              task.parentId === firstTask.parentId &&
              task.priority === firstTask.priority,
          )
          .sort(
            (left, right) =>
              left.orderIndex - right.orderIndex ||
              Date.parse(right.createdAt) - Date.parse(left.createdAt) ||
              right.id - left.id,
          );
        const reorderSlots = siblingPriorityGroup
          .map((task, index) => ({ task, index }))
          .filter(({ task }) => uniqueTaskIds.has(task.id))
          .map(({ index }) => index);
        reorderSlots.forEach((slot, index) => {
          siblingPriorityGroup[slot] = orderedTasks[index];
        });
        const orderByTaskId = new Map(
          siblingPriorityGroup.map((task, index) => [task.id, index]),
        );
        tasks = tasks.map((task) =>
          orderByTaskId.has(task.id)
            ? { ...task, orderIndex: orderByTaskId.get(task.id)! }
            : task,
        );
        result = { reordered: true };
        this.emit("tasks.changed", {});
        break;
      }
      case "tasks.delete":
        tasks = tasks.filter((task) => task.id !== Number(params.taskId));
        this.images = this.images.filter((image) => tasks.some((task) => task.id === image.taskId));
        tasks = recalculateTaskStats(tasks);
        result = { affected: 1 };
        this.emit("tasks.changed", {});
        break;
      case "summary.get":
        result = this.summary(String(params.date ?? toAppDateInput()));
        break;
      case "summary.recalculate": {
        const date = String(params.date);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > toAppDateInput() || shiftCalendarDate(date, 0) !== date)
          throw new Error("请选择有效的日报日期。");
        this.recalculatedAt.set(date, new Date().toISOString());
        result = this.summary(date);
        break;
      }
      case "progress.list": {
        const taskId = Number(params.taskId);
        const descendantIds = new Set<number>([taskId]);
        if (params.includeDescendants === true) {
          const pending = [taskId];
          while (pending.length) {
            const parentId = pending.shift()!;
            tasks.filter((task) => task.parentId === parentId).forEach((task) => {
              if (descendantIds.has(task.id)) return;
              descendantIds.add(task.id);
              pending.push(task.id);
            });
          }
        }
        const own = progressRecords.filter((record) => record.taskId === taskId);
        const allIds = new Set<number>([taskId]);
        const pending = [taskId];
        while (pending.length) {
          const parentId = pending.shift()!;
          tasks.filter((task) => task.parentId === parentId).forEach((task) => {
            if (allIds.has(task.id)) return;
            allIds.add(task.id);
            pending.push(task.id);
          });
        }
        const all = progressRecords.filter(
          (record) => record.taskId != null && allIds.has(record.taskId),
        );
        const selected = progressRecords.filter(
          (record) => record.taskId != null && descendantIds.has(record.taskId),
        );
        result = {
          records: selected,
          ownCount: own.length,
          allCount: all.length,
          ownDurationMinutes: own.reduce((sum, item) => sum + item.durationMinutes, 0),
          allDurationMinutes: all.reduce((sum, item) => sum + item.durationMinutes, 0),
          lastProgressAt: all[0]?.completedAt ?? null,
        };
        break;
      }
      case "progress.create": {
        const taskId = typeof params.taskId === "number" ? params.taskId : null;
        const task = tasks.find((item) => item.id === taskId);
        const durationMinutes = Number(params.durationMinutes);
        const completedAt = String(params.completedAt ?? now);
        const created: ProgressRecordDto = {
          id: Math.max(0, ...progressRecords.map((item) => item.id)) + 1,
          taskId,
          taskTitle: task?.title.split(/\r?\n/, 1)[0] ?? "无所属",
          taskPath: task?.title.split(/\r?\n/, 1)[0] ?? "无所属",
          note: String(params.note ?? ""),
          startedAt: new Date(new Date(completedAt).getTime() - durationMinutes * 60_000).toISOString(),
          completedAt,
          createdAt: now,
          originalDurationMinutes: durationMinutes,
          durationMinutes,
          isDurationAdjusted: false,
          endReason: "manual",
          endReasonDisplay: "手动补录",
          source: "manual",
          canOpenTask: task != null,
        };
        progressRecords = [created, ...progressRecords];
        if (taskId != null) {
          tasks = tasks.map((item) =>
            item.id === taskId && !item.isCompleted
              ? { ...item, status: "inProgress" }
              : item,
          );
        }
        result = created;
        this.emit("tasks.changed", {});
        break;
      }
      case "progress.update": {
        const id = Number(params.recordId);
        const taskId = typeof params.taskId === "number" ? params.taskId : null;
        const task = tasks.find((item) => item.id === taskId);
        progressRecords = progressRecords.map((record) =>
          record.id === id
            ? {
                ...record,
                taskId,
                taskTitle: task?.title.split(/\r?\n/, 1)[0] ?? "无所属",
                taskPath: task?.title.split(/\r?\n/, 1)[0] ?? "无所属",
                note: String(params.note ?? record.note),
                durationMinutes: Number(params.durationMinutes ?? record.durationMinutes),
                isDurationAdjusted:
                  Number(params.durationMinutes ?? record.durationMinutes) !==
                  record.originalDurationMinutes,
                canOpenTask: task != null,
              }
            : record,
        );
        result = progressRecords.find((record) => record.id === id);
        this.emit("tasks.changed", {});
        break;
      }
      case "progress.delete":
        progressRecords = progressRecords.filter(
          (record) => record.id !== Number(params.recordId),
        );
        result = { deleted: true };
        this.emit("tasks.changed", {});
        break;
      case "progress.deleteBatch": {
        const recordIds = [
          ...new Set(
            Array.isArray(params.recordIds)
              ? params.recordIds.map((recordId) => Number(recordId))
              : [],
          ),
        ];
        progressRecords = progressRecords.filter(
          (record) => !recordIds.includes(record.id),
        );
        result = { deletedCount: recordIds.length };
        this.emit("tasks.changed", {});
        break;
      }
      case "focus.analytics":
        result = buildMockFocusAnalytics(
          String(params.period ?? "day") as "day" | "week" | "month",
          String(params.anchorDate ?? toMockDate(new Date(Date.now() + settings.timeZoneOffsetMinutes * 60_000))),
        );
        break;
      case "summary.candidates":
        result = tasks.filter(
          (task) =>
            !task.isCompleted &&
            !tasks.some((candidate) => candidate.parentId === task.id),
        );
        break;
      case "summary.backfill":
        result = { completedTaskIds: [Number(params.taskId)] };
        break;
      case "summary.copy":
        result = { copied: true };
        break;
      case "summary.export":
      case "history.export":
        result = { exported: true };
        break;
      case "search.global": {
        const keyword = String(params.keyword ?? "").toLowerCase();
        const matchingTasks = tasks.filter((task) =>
          task.title.toLowerCase().includes(keyword),
        );
        result = {
          tasks: matchingTasks,
          activities: this.activities({ keyword }),
        };
        break;
      }
      case "history.search":
        result = tasks;
        break;
      case "history.events": {
        result = this.activities(params);
        break;
      }
      case "settings.get":
        result = { ...settings };
        break;
      case "settings.save":
        Object.assign(settings, params);
        result = { ...settings };
        this.emit("settings.changed", result);
        break;
      case "settings.chooseSound":
        result = { selected: false, path: settings.customSoundPath };
        break;
      case "settings.previewSound":
        result = { played: settings.notificationSoundChoice !== 0 };
        break;
      case "settings.testFeishu":
        result = Boolean(params.webhookUrl)
          ? { sent: true, errorCode: "", message: `测试消息已发送 ${Number(params.notificationCount ?? settings.feishuTestNotificationCount)} 条。` }
          : { sent: false, errorCode: "invalid_url", message: "请先填写有效的 Webhook URL。" };
        break;
      case "settings.openFeishuGuide":
        result = { shouldConfigure: true };
        break;
      case "app.backupData":
        result = { created: true, fileName: "Taskato_浏览器预览.taskato-backup" };
        break;
      case "app.restoreData":
        result = { staged: true, restartRequired: true };
        break;
      case "app.openLogsFolder":
        result = { opened: true };
        break;
      case "pomodoro.timeline":
        result = {
          entries: this.timerTimeline.filter((entry) => entry.timerId === params.timerId).slice(-100).reverse(),
          previousWorkSeconds: 0,
        };
        break;
      case "pomodoro.list":
        result = {
          activeId: this.activeTimerId,
          multipleEnabled: settings.enableMultiplePomodoros,
          timers: this.timers,
        } satisfies TimerListResult;
        break;
      case "pomodoro.command": {
        const command = String(params.command);
        const timerId = String(params.timerId || this.activeTimerId);
        const previousTimer = this.timers.find((timer) => timer.id === timerId);
        if (command === "select") this.activeTimerId = timerId;
        else if (command === "add" && settings.enableMultiplePomodoros) {
          const id = `timer-${Date.now()}`;
          this.timers = [
            ...this.timers,
            { ...this.timers[0], id, name: `附加组 ${this.timers.length}` },
          ];
          this.activeTimerId = id;
        } else if (command === "remove" && timerId !== "timer-0") {
          this.timers = this.timers.filter((timer) => timer.id !== timerId);
          this.activeTimerId = "timer-0";
        } else {
          this.timers = this.timers.map((timer) => {
            if (timer.id !== timerId) return timer;
            if (command === "start")
              return {
                ...timer,
                display: `${String(timer.workMinutes).padStart(2, "0")}:00`,
                status: "专注中",
                phase: "work" as const,
                remainingSeconds: timer.workMinutes * 60,
                currentPhaseElapsedSeconds: 0,
                maximumAdjustableSeconds: timer.workMinutes * 90,
                canAdjustRemaining: true,
                isStarted: true,
                canStart: false,
                canPause: true,
                canStop: true,
                canRest: true,
              };
            if (command === "pause")
              return {
                ...timer,
                status:
                  timer.status === "已暂停"
                    ? timer.phase === "rest"
                      ? "休息中"
                      : "专注中"
                    : "已暂停",
                canAdjustRemaining: timer.status === "已暂停",
              };
            if (command === "rest")
              return {
                ...timer,
                status: "等待处理",
                display: "+00:00",
                remainingSeconds: 0,
                currentPhaseElapsedSeconds: null,
                canAdjustRemaining: false,
                canRest: false,
              };
            if (command === "stop")
              return {
                ...timer,
                status: "空闲",
                display: `${String(timer.workMinutes).padStart(2, "0")}:00`,
                phase: "work" as const,
                progress: 1,
                remainingSeconds: timer.workMinutes * 60,
                currentPhaseElapsedSeconds: null,
                maximumAdjustableSeconds: timer.workMinutes * 90,
                canAdjustRemaining: false,
                isStarted: false,
                canStart: true,
                canPause: false,
                canStop: false,
                canRest: false,
              };
            if (command === "increase" || command === "decrease") {
              const workMinutes = Math.min(
                240,
                Math.max(1, timer.workMinutes + (command === "increase" ? 5 : -5)),
              );
              return {
                ...timer,
                workMinutes,
                display: `${String(workMinutes).padStart(2, "0")}:00`,
                remainingSeconds: workMinutes * 60,
                maximumAdjustableSeconds: workMinutes * 90,
              };
            }
            if (command === "adjustRemaining") {
              const remainingSeconds = Number(params.remainingSeconds);
              const isAllowedStep =
                remainingSeconds % timer.adjustmentStepSeconds === 0 ||
                remainingSeconds === timer.maximumAdjustableSeconds;
              if (!timer.canAdjustRemaining)
                throw new Error("只能在专注或休息倒计时运行时调整剩余时间。");
              if (
                !Number.isInteger(remainingSeconds) ||
                remainingSeconds < timer.minimumAdjustableSeconds ||
                remainingSeconds > timer.maximumAdjustableSeconds ||
                !isAllowedStep
              )
                throw new Error("剩余时间不在允许的调整范围内。");
              const minutes = Math.floor(remainingSeconds / 60);
              const seconds = remainingSeconds % 60;
              return {
                ...timer,
                display: `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`,
                remainingSeconds,
                progress: remainingSeconds / timer.maximumAdjustableSeconds,
              };
            }
            return timer;
          });
        }
        const actionTitles: Record<string, string> = {
          start: "开始专注",
          pause: previousTimer?.status === "已暂停" ? "恢复计时" : "暂停计时",
          stop: "停止计时",
          rest: "提前完成专注",
          increase: "增加专注时长",
          decrease: "减少专注时长",
          adjustRemaining: "调整剩余时间",
        };
        if (previousTimer && actionTitles[command]) {
          this.timerTimeline.push({
            id: this.timerTimeline.length + 1,
            timerId,
            occurredAt: new Date().toISOString(),
            kind: command === "rest" ? "completion" : "action",
            title: actionTitles[command],
            detail: command === "adjustRemaining" ? `剩余 ${Number(params.remainingSeconds) / 60} 分钟` : "",
            taskTitle: "",
          });
          this.emit("focus.changed", {});
        }
        this.emit("pomodoro.changed", {});
        result = await this.request("pomodoro.list");
        break;
      }
      default:
        result = { accepted: true };
    }
    return result as T;
  }

  subscribe(
    eventName: string,
    listener: (payload: unknown) => void,
  ): () => void {
    const group = this.listeners.get(eventName) ?? new Set();
    group.add(listener);
    this.listeners.set(eventName, group);
    return () => group.delete(listener);
  }

  private emit(eventName: string, payload: unknown): void {
    this.listeners.get(eventName)?.forEach((listener) => listener(payload));
  }
  private readonly lateGoals = new Map<number, string>();
  private readonly recalculatedAt = new Map<string, string>();

  private visibleGoal(task: TaskDto, date: string) {
    const goal = task.goal;
    if (!goal || goal.date > date) return goal;
    if (toAppTimeInput() >= "17:00" && this.lateGoals.get(task.id) !== date)
      return { date: shiftCalendarDate(date, 1), isExtra: false, carried: true };
    return goal.date < date ? { date, isExtra: false, carried: true } : goal;
  }

  private summary(date: string): SummaryResult {
    const completed = tasks.filter((task) => task.isCompleted && task.completedAt && toAppDateInput(task.completedAt) === date);
    const item = (task: TaskDto) => ({ taskId: task.id, title: taskTitle(task.title) });
    const planned = tasks.filter(({ goal }) => goal && (goal.date < date || (goal.date === date && !goal.isExtra)))
      .map((task) => ({ ...item(task), completed: completed.includes(task), carried: task.goal?.date !== date }));
    const done = planned.filter((goal) => goal.completed).length;
    const tomorrow = shiftCalendarDate(date, 1);
    const taskDurationMinutes = completed.reduce(
      (sum, task) => sum + (task.completionDurationMinutes ?? 0),
      0,
    );
    const progressDurationMinutes = progressRecords.reduce(
      (sum, record) => sum + record.durationMinutes,
      0,
    );
    const focusDurationMinutes = Math.round(
      buildMockFocusAnalytics("day", date).workSeconds / 60,
    );
    const formatDuration = (minutes: number) => {
      const hours = Math.floor(minutes / 60);
      const remainder = minutes % 60;
      if (hours > 0 && remainder > 0) return `${hours}小时${remainder}分钟`;
      return hours > 0 ? `${hours}小时` : `${remainder}分钟`;
    };
    const summary = {
      date,
      recalculatedAt: this.recalculatedAt.get(date) ?? null,
      goalReport: date === toAppDateInput() ? {
        generated: toAppTimeInput() >= "17:00",
        completionRate: planned.length ? Math.round(done * 100 / planned.length) : null,
        completedCount: done,
        planned,
        extraCompleted: completed.filter((task) => !planned.some((goal) => goal.taskId === task.id)).map(item),
        extraPending: tasks.filter((task) => task.goal?.date === date && task.goal.isExtra && !task.isCompleted).map(item),
        tomorrow: tasks.filter((task) => !task.isCompleted && this.visibleGoal(task, date)?.date === tomorrow)
          .map((task) => ({ ...item(task), carried: task.goal?.date !== tomorrow })),
      } : null,
      summaryLine: `今天完成了 ${completed.length} 项有效成果。`,
      completedCount: completed.length,
      leafCompletedCount: completed.length,
      parentAchievementCount: 0,
      highPriorityCompleted: completed.filter((task) => task.priority >= 2)
        .length,
      focusDurationMinutes,
      focusDurationDisplay: formatDuration(focusDurationMinutes),
      taskDurationMinutes,
      taskDurationDisplay: formatDuration(taskDurationMinutes),
      totalDurationMinutes: taskDurationMinutes + progressDurationMinutes,
      totalDurationDisplay: formatDuration(
        taskDurationMinutes + progressDurationMinutes,
      ),
      progressCount: progressRecords.length,
      progressDurationMinutes,
      progressDurationDisplay: formatDuration(progressDurationMinutes),
      progressRecords,
      groups: [
        {
          topLevelTaskId: 1,
          title: "发布 Taskato 3.0",
          records: completed.map((task) => ({
            taskId: task.id,
            titleSnapshot: taskTitle(task.title),
            pathSnapshot: buildMockTaskPath(tasks, task.id),
            depthSnapshot: task.depth,
            prioritySnapshot: task.priority,
            kindDisplay: "子任务完成",
            completedAt: task.completedAt ?? now,
            durationDisplay: task.completionDurationMinutes
              ? `${task.completionDurationMinutes}分钟`
              : "",
            exists: true,
          })),
        },
      ],
    };
    const lines = [`${date} 每日总结`];
    const report = summary.goalReport;
    if (report) {
      lines.push(planned.length ? `今日目标完成率 ${report.completionRate}%（${done}/${planned.length}）` : "今日无原定目标");
      for (const [title, goals] of [
        ["今日目标", planned], ["额外完成", report.extraCompleted],
        ["额外未完成", report.extraPending], ["明日目标", report.tomorrow],
      ] as const) {
        lines.push(`[${title}]`);
        if (!goals.length) lines.push("无");
        for (const goal of goals) {
          const checked = goals === report.extraCompleted || ("completed" in goal && goal.completed);
          lines.push(`- [${checked ? "√" : " "}] ${goal.title}${"carried" in goal && goal.carried ? "（自动顺延）" : ""}`);
        }
      }
      lines.push("");
    }
    lines.push(summary.summaryLine,
      `专注时长：${summary.focusDurationDisplay}；单独记录耗时：任务 ${summary.taskDurationDisplay}，推进 ${summary.progressDurationDisplay}`,
      "", "[今日推进]",
      ...progressRecords.map((item) => `- ${item.note || "未填写"}｜${item.taskPath}｜${item.durationMinutes}分钟`));
    for (const group of summary.groups) {
      if (group.records.length) lines.push("", `[${group.title}]`,
        ...group.records.map((item) => `- ${item.titleSnapshot}（${item.kindDisplay}）`));
    }
    return { ...summary, summaryText: [...lines, ""].join("\r\n") };
  }

  private activities(params: Record<string, unknown>): TaskActivityDto[] {
    const keyword = String(params.keyword ?? "").toLowerCase();
    const eventFilter = String(params.eventFilter ?? "all");
    return tasks
      .map(
        (task) =>
          ({
            id: `created-${task.id}`,
            taskId: task.id,
            title: task.title,
            eventType: task.isCompleted ? "completed" : "created",
            eventLabel: task.isCompleted ? "完成任务" : "创建任务",
            occurredAt: task.completedAt ?? task.createdAt,
            detail: task.isCompleted ? "浏览器预览完成记录" : "创建任务",
            tone: task.isCompleted ? "success" : "neutral",
            canOpenTask: true,
            isLegacyBackfill: false,
          }) satisfies TaskActivityDto,
      )
      .filter(
        (item) => eventFilter === "all" || item.eventType === eventFilter,
      )
      .filter(
        (item) =>
          !keyword ||
          item.title.toLowerCase().includes(keyword) ||
          item.detail.toLowerCase().includes(keyword),
      )
      .sort(
        (left, right) =>
          (params.sortDesc === false ? 1 : -1) *
          left.occurredAt.localeCompare(right.occurredAt),
      );
  }
}

function buildMockFocusAnalytics(
  period: "day" | "week" | "month",
  anchorText: string,
): FocusAnalyticsResult {
  // 用 UTC 字段承载软件时区的日历时间，避免电脑夏令时增减格子或重复日期。
  const anchor = new Date(`${anchorText}T00:00:00Z`);
  const start = new Date(anchor);
  if (period === "week") {
    start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  } else if (period === "month") {
    start.setUTCDate(1);
  }
  const end = new Date(start);
  if (period === "day") end.setUTCDate(end.getUTCDate() + 1);
  else if (period === "week") end.setUTCDate(end.getUTCDate() + 7);
  else end.setUTCMonth(end.getUTCMonth() + 1);

  const offsetMilliseconds = settings.timeZoneOffsetMinutes * 60_000;
  const rangeStart = start.getTime() - offsetMilliseconds;
  const rangeEnd = end.getTime() - offsetMilliseconds;
  const isInRange = (value: string) => {
    const timestamp = Date.parse(value);
    return timestamp >= rangeStart && timestamp < rangeEnd;
  };
  const taskDurationMinutes = tasks
    .filter((task) => task.isCompleted && task.completedAt && isInRange(task.completedAt))
    .reduce((sum, task) => sum + (task.completionDurationMinutes ?? 0), 0);
  const progressDurationMinutes = progressRecords
    .filter((record) => isInRange(record.completedAt))
    .reduce((sum, record) => sum + record.durationMinutes, 0);
  const stepMinutes = period === "month" ? 24 * 60 : 30;
  const cells = [];
  for (let cursor = new Date(start), index = 0; cursor < end; index += 1) {
    const cellStart = new Date(cursor);
    cursor = new Date(cursor.getTime() + stepMinutes * 60_000);
    const active = period === "month"
      ? [1, 2, 4, 7, 8, 11, 14, 15, 19, 22, 23, 27].includes(index)
      : index % 17 === 0 || index % 29 === 0 || (index > 17 && index < 24);
    const workSeconds = active
      ? period === "month" ? ((index % 4) + 1) * 38 * 60 : 18 * 60
      : 0;
    const restSeconds = active && index % 3 === 0
      ? period === "month" ? 18 * 60 : 5 * 60
      : 0;
    const pauseSeconds = active && index % 4 === 0
      ? period === "month" ? 12 * 60 : 3 * 60
      : 0;
    cells.push({
      key: period === "month"
        ? toMockDate(cellStart)
        : `${toMockDate(cellStart)}T${toMockTime(cellStart)}`,
      date: toMockDate(cellStart),
      label: period === "month"
        ? `${cellStart.getUTCMonth() + 1}月${cellStart.getUTCDate()}日`
        : toMockTime(cellStart),
      startsAt: new Date(cellStart.getTime() - offsetMilliseconds).toISOString(),
      endsAt: new Date(cursor.getTime() - offsetMilliseconds).toISOString(),
      workSeconds,
      restSeconds,
      pauseSeconds,
      workStarts: active && index % 2 === 0
        ? [{
            time: toMockTime(cellStart),
            timerName: "主番茄钟",
            taskId: 1,
            taskTitle: "发布 Taskato 3.0",
          }]
        : [],
    });
  }
  const workSeconds = cells.reduce((sum, cell) => sum + cell.workSeconds, 0);
  const restSeconds = cells.reduce((sum, cell) => sum + cell.restSeconds, 0);
  const pauseSeconds = cells.reduce((sum, cell) => sum + cell.pauseSeconds, 0);
  const activeDays = new Set(
    cells
      .filter((cell) => cell.workSeconds + cell.restSeconds + cell.pauseSeconds > 0)
      .map((cell) => cell.date),
  ).size;
  return {
    period,
    anchorDate: anchorText,
    rangeLabel: period === "month"
      ? `${start.getUTCFullYear()}年${start.getUTCMonth() + 1}月`
      : period === "week"
        ? `${start.getUTCMonth() + 1}月${start.getUTCDate()}日 – ${new Date(end.getTime() - 86_400_000).getUTCMonth() + 1}月${new Date(end.getTime() - 86_400_000).getUTCDate()}日`
        : `${start.getUTCFullYear()}年${start.getUTCMonth() + 1}月${start.getUTCDate()}日`,
    rangeStart: toMockDate(start),
    rangeEndExclusive: toMockDate(end),
    workSeconds,
    restSeconds,
    pauseSeconds,
    totalSeconds: workSeconds + restSeconds + pauseSeconds,
    workStartCount: cells.reduce((sum, cell) => sum + cell.workStarts.length, 0),
    longestSessionSeconds: 48 * 60,
    activeDays,
    taskDurationMinutes,
    progressDurationMinutes,
    cells,
  };
}

function toMockDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function toMockTime(value: Date): string {
  return value.toISOString().slice(11, 16);
}
