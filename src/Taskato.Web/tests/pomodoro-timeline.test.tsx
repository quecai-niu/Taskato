import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridge, type PomodoroTimelineDto, type TimerDto } from "../src/bridge";
import { PomodoroTimeline } from "../src/components/PomodoroTimeline";
import { setAppTimeZone } from "../src/time";

function event(id: number, title: string, time: string, durationSeconds?: number): PomodoroTimelineDto {
  return {
    id, title, occurredAt: `2026-10-28T${time}+08:00`, durationSeconds,
    kind: title.startsWith("开始") ? "action" : "completion", detail: "", taskTitle: "",
  };
}

// 截图中的顺序：长间隔之后接三轮专注，轮次之间只间隔几秒，最后一轮仍在进行。
function screenshotEntries(phase = "专注"): PomodoroTimelineDto[] {
  return [
    event(9, "开始专注", "13:58:55", 0),
    event(8, "停止专注", "13:58:55", 174),
    event(7, "开始专注", "13:56:00", 4),
    event(6, "停止专注", "13:55:56", 127),
    event(5, "开始专注", "13:53:48", 2),
    event(4, "专注时间到", "13:53:46", 2760),
    event(3, "开始专注", "13:07:46", 4239),
    event(2, "专注时间到", "11:57:07", 2760),
    event(1, "开始专注", "11:11:07", 0),
  ].map((entry) => ({ ...entry, title: entry.title.replace("专注", phase) }));
}

describe("番茄钟简略时间链", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    setAppTimeZone(480);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    setAppTimeZone(480);
  });

  async function render(entries: PomodoroTimelineDto[], threshold = 1): Promise<void> {
    vi.spyOn(bridge, "request").mockImplementation(async <T,>(method: string) => {
      if (method === "pomodoro.timeline") return { entries, previousWorkSeconds: 0 } as T;
      if (method === "settings.get") return { timelinePauseThresholdMinutes: threshold } as T;
      throw new Error(`未预期的请求：${method}`);
    });
    await act(async () => { root.render(<PomodoroTimeline timerId="test" />); });
  }

  function rows(): HTMLLIElement[] {
    return [...host.querySelectorAll<HTMLLIElement>(".pomodoro-timeline-event")];
  }

  it.each(["专注", "休息"])("长暂停之后的连续%s仍合并，保留长暂停和进行中节点", async (phase) => {
    const entries = screenshotEntries(phase);
    const original = structuredClone(entries);
    await render(entries);

    expect(rows().map((row) => row.querySelector("strong")?.textContent))
      .toEqual([`开始${phase}`, `结束${phase}`, `开始${phase}`, `结束${phase}`]);
    expect(rows()[1].textContent).toContain(`${phase}时长 51 分 1 秒`);
    expect(rows()[1].textContent).toContain("13:07:46");
    expect(rows()[1].textContent).toContain("13:58:55");
    expect(rows()[2].textContent).toContain("暂停时长 1 小时 10 分 39 秒");
    expect(rows()[3].textContent).toContain(`${phase}时长 46 分 0 秒`);
    expect(entries).toEqual(original);
  });

  it.each([480, -420, 345])("软件时区偏移 %i 分钟只改变时间显示，不改变合并和时长", async (offset) => {
    setAppTimeZone(offset);
    await render(screenshotEntries());
    expect(rows()).toHaveLength(4);
    expect(rows()[1].textContent).toContain("专注时长 51 分 1 秒");
    const expectedHour = offset === 480 ? "13:58:55" : offset === -420 ? "22:58:55" : "11:43:55";
    expect(rows()[1].querySelector("time")?.textContent).toContain(expectedHour);
  });

  it.each([59, 60, 61])("轮次间隔 %i 秒按一分钟阈值决定是否合并", async (gap) => {
    const start = new Date(Date.parse("2026-10-28T09:10:00+08:00") + gap * 1000);
    await render([
      event(4, "专注时间到", "09:21:01", 600),
      { ...event(3, "开始专注", "09:11:00", gap), occurredAt: start.toISOString() },
      event(2, "专注时间到", "09:10:00", 600),
      event(1, "开始专注", "09:00:00", 0),
    ]);
    expect(rows()).toHaveLength(gap < 60 ? 1 : 3);
    expect(rows()[0].textContent).toContain(gap < 60 ? "专注时长 20 分 0 秒" : "专注时长 10 分 0 秒");
  });

  it("阈值为零时保留全部开始和结束节点", async () => {
    await render(screenshotEntries(), 0);
    expect(rows()).toHaveLength(9);
  });

  it("修改暂停阈值后重新获取连续专注累计，同时刷新暂停时长", async () => {
    const entries = [
      event(3, "开始专注", "09:21:30", 90),
      event(2, "专注时间到", "09:20:00", 600),
      event(1, "开始专注", "09:10:00", 0),
    ];
    let threshold = 1;
    let settingsChanged: ((payload: unknown) => void) | undefined;
    vi.spyOn(bridge, "subscribe").mockImplementation((name, listener) => {
      if (name === "settings.changed") settingsChanged = listener;
      return () => {};
    });
    const request = vi.spyOn(bridge, "request").mockImplementation(async <T,>(method: string) => {
      if (method === "pomodoro.timeline") return { entries, previousWorkSeconds: threshold > 1 ? 600 : 0 } as T;
      if (method === "settings.get") return { timelinePauseThresholdMinutes: threshold } as T;
      throw new Error(`未预期的请求：${method}`);
    });
    const timer = { phase: "work", status: "进行中", currentPhaseElapsedSeconds: 120 } as TimerDto;
    await act(async () => { root.render(<PomodoroTimeline timerId="test" timer={timer} />); });
    expect(host.textContent).toContain("当前连续专注已进行 2 分 0 秒");
    expect(rows()[0].textContent).toContain("暂停时长 1 分 30 秒");

    threshold = 2;
    await act(async () => { settingsChanged!({ timelinePauseThresholdMinutes: threshold }); });
    expect(host.textContent).toContain("当前连续专注已进行 12 分 0 秒");
    expect(rows()[0].textContent).not.toContain("暂停时长");
    expect(request.mock.calls.filter(([method]) => method === "pomodoro.timeline")).toHaveLength(2);
  });

  it("不跨过休息阶段合并专注", async () => {
    await render([
      event(6, "专注时间到", "09:25:00", 600),
      event(5, "开始专注", "09:15:00", 0),
      event(4, "休息时间到", "09:15:00", 300),
      event(3, "开始休息", "09:10:00", 0),
      event(2, "专注时间到", "09:10:00", 600),
      event(1, "开始专注", "09:00:00", 0),
    ]);
    expect(rows().map((row) => row.querySelector("strong")?.textContent))
      .toEqual(["结束专注", "结束休息", "结束专注"]);
  });

  it.each(["缺少开始", "缺少时长"])("%s的旧记录单独保留，不妨碍后面完整轮次合并", async (missing) => {
    const entries = screenshotEntries().slice(0, 6);
    if (missing === "缺少时长") {
      entries[5].durationSeconds = null;
      entries.push(event(3, "开始专注", "13:07:46", 0));
    }
    await render(entries);
    expect(rows()).toHaveLength(missing === "缺少开始" ? 3 : 4);
    expect(rows()[1].textContent).toContain("专注时长 5 分 1 秒");
    expect(rows()[2].querySelector("time")?.textContent).toContain("13:53:46");
  });

  it("切换详细模式后保留原始事件和每轮时长", async () => {
    await render(screenshotEntries());
    const detailButton = [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "详细")!;
    await act(async () => detailButton.click());
    expect(rows()).toHaveLength(9);
    expect(rows()[1].textContent).toContain("提前结束专注");
    expect(rows()[1].textContent).toContain("专注时长 2 分 54 秒");
    expect(rows()[3].textContent).toContain("专注时长 2 分 7 秒");
  });
});
