import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { bridge, type TaskListResult } from "../src/bridge";

describe("专注目标持久化", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  async function renderApp() {
    await act(async () => {
      root.render(<StrictMode><App /></StrictMode>);
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
  }

  async function restartApp() {
    await act(async () => root.unmount());
    root = createRoot(host);
    await renderApp();
  }

  async function selectTask(title: string) {
    const button = [...host.querySelectorAll<HTMLButtonElement>(".tree-title")]
      .find((item) => item.textContent?.includes(title));
    expect(button).toBeDefined();
    await act(async () => button!.click());
  }

  async function toggleTarget(title: string) {
    const row = [...host.querySelectorAll<HTMLElement>(".subtask-row")]
      .find((item) => item.textContent?.includes(title));
    expect(row).toBeDefined();
    await act(async () => row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    await act(async () => host.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')!.click());
  }

  function expectTargets(...titles: string[]) {
    const rows = [...host.querySelectorAll(".subtask-row.progress-target")];
    expect(rows).toHaveLength(titles.length);
    for (const title of titles) expect(rows.some((row) => row.textContent?.includes(title))).toBe(true);
  }

  it("切换任务后分别恢复各任务组的目标，进入无目标任务不会清除其他组", async () => {
    await renderApp();
    await toggleTarget("重构任务工作区");
    await selectTask("重构任务工作区");
    expectTargets();
    await toggleTarget("实现详情编辑面板");
    await selectTask("发布 Taskato 3.0");
    expectTargets("重构任务工作区");
    await selectTask("确定新版信息架构");
    expectTargets();
    await selectTask("重构任务工作区");
    expectTargets("实现详情编辑面板");
  });

  it("停留在无目标任务时重启，仍保留其他任务组的目标", async () => {
    await renderApp();
    await toggleTarget("重构任务工作区");
    await selectTask("重构任务工作区");
    await toggleTarget("实现详情编辑面板");
    await selectTask("确定新版信息架构");
    await restartApp();
    expect(host.querySelector<HTMLTextAreaElement>('[aria-label="任务内容"]')?.value)
      .toBe("确定新版信息架构");
    expectTargets();
    await selectTask("发布 Taskato 3.0");
    expectTargets("重构任务工作区");
    await selectTask("重构任务工作区");
    expectTargets("实现详情编辑面板");
  });

  it("旧版多个目标迁移后，页面切换和再次重启均保留", async () => {
    window.localStorage.setItem("taskato.focusTargets", JSON.stringify({ selectedTaskId: 1, taskIds: [3, 2] }));
    await renderApp();
    expectTargets("重构任务工作区", "确定新版信息架构");
    for (const label of ["历史记录", "任务"]) {
      await act(async () => host.querySelector<HTMLButtonElement>(`.nav-item[aria-label="${label}"]`)!.click());
    }
    expectTargets("重构任务工作区", "确定新版信息架构");
    await restartApp();
    expectTargets("重构任务工作区", "确定新版信息架构");
  });

  it.each(["任务", "历史记录"])("从%s全局搜索打开任务时保留各组目标", async (page) => {
    await renderApp();
    await toggleTarget("重构任务工作区");
    await selectTask("重构任务工作区");
    await toggleTarget("实现详情编辑面板");
    await act(async () => host.querySelector<HTMLButtonElement>(`.nav-item[aria-label="${page}"]`)!.click());
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { ctrlKey: true, key: "k" })));
    await act(async () => {
      const input = host.querySelector<HTMLInputElement>('.command-input input')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "发布 Taskato");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 250)); });
    await act(async () => {
      host.querySelector<HTMLButtonElement>(".command-results button")!.click();
      await new Promise((resolve) => window.setTimeout(resolve, 30));
    });
    expectTargets("重构任务工作区");
    await selectTask("重构任务工作区");
    expectTargets("实现详情编辑面板");
  });

  it("取消当前组目标只影响当前组，全部取消后重启使用默认选中任务", async () => {
    await renderApp();
    await toggleTarget("重构任务工作区");
    await selectTask("重构任务工作区");
    await toggleTarget("实现详情编辑面板");
    await selectTask("发布 Taskato 3.0");
    await toggleTarget("重构任务工作区");
    await restartApp();
    expectTargets();
    await selectTask("重构任务工作区");
    expectTargets("实现详情编辑面板");
    await toggleTarget("实现详情编辑面板");
    expect(window.localStorage.getItem("taskato.focusTargets")).toBeNull();
    await restartApp();
    expect(host.querySelector(".tree-row.selected")?.textContent).toContain("发布 Taskato 3.0");
    expectTargets();
  });

  it("任务列表加载前不清除存储，加载成功后清理已删除或移出所属任务的目标", async () => {
    const stored = JSON.stringify({ selectedTaskId: 1, byTaskId: { 1: [2, 3], 3: [4], 999: [1000] } });
    window.localStorage.setItem("taskato.focusTargets", stored);
    const originalRequest = bridge.request.bind(bridge);
    const snapshot = await originalRequest<TaskListResult>("tasks.list");
    let resolveTasks!: (result: TaskListResult) => void;
    const pendingTasks = new Promise<TaskListResult>((resolve) => { resolveTasks = resolve; });
    vi.spyOn(bridge, "request").mockImplementation(<T,>(method: string, params?: Record<string, unknown>) =>
      method === "tasks.list" ? pendingTasks as Promise<T> : originalRequest<T>(method, params));
    await renderApp();
    expect(JSON.parse(window.localStorage.getItem("taskato.focusTargets")!)).toEqual(JSON.parse(stored));
    const detailTasks = snapshot.detailTasks.filter((task) => task.id !== 2)
      .map((task) => task.id === 3 ? { ...task, parentId: null, depth: 0 } : task);
    await act(async () => resolveTasks({ ...snapshot, tasks: detailTasks, detailTasks }));
    expectTargets();
    expect(JSON.parse(window.localStorage.getItem("taskato.focusTargets")!)).toEqual({
      selectedTaskId: 1, byTaskId: { 3: [4] },
    });
    await selectTask("重构任务工作区");
    expectTargets("实现详情编辑面板");
  });

  it("任务列表加载失败时保留目标，重试后恢复标记", async () => {
    const stored = JSON.stringify({ selectedTaskId: 1, byTaskId: { 1: [3] } });
    window.localStorage.setItem("taskato.focusTargets", stored);
    const originalRequest = bridge.request.bind(bridge);
    let fail = true;
    vi.spyOn(bridge, "request").mockImplementation(<T,>(method: string, params?: Record<string, unknown>) =>
      method === "tasks.list" && fail
        ? Promise.reject(new Error("任务列表暂时无法加载"))
        : originalRequest<T>(method, params));
    await renderApp();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("任务列表暂时无法加载");
    expect(window.localStorage.getItem("taskato.focusTargets")).toBe(stored);
    fail = false;
    await act(async () => host.querySelector<HTMLButtonElement>(".error-toast .text-action")!.click());
    expectTargets("重构任务工作区");
  });
});
