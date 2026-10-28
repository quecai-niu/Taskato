import { afterEach, describe, expect, it, vi } from "vitest";
import { MockBridge } from "../src/bridge/mock";
import type { FocusAnalyticsResult } from "../src/bridge/types";

const bridge = new MockBridge();

afterEach(async () => {
  vi.useRealTimers();
  await bridge.request("settings.save", { timeZoneOffsetMinutes: 480 });
});

describe.each([480, -420, 345])("专注统计预览固定偏移 %i 分钟", (offset) => {
  it.each([
    { period: "day", anchor: "2026-03-08", start: "2026-03-08", end: "2026-03-09", days: 1 },
    { period: "week", anchor: "2026-03-08", start: "2026-03-02", end: "2026-03-09", days: 7 },
    { period: "month", anchor: "2026-03-08", start: "2026-03-01", end: "2026-04-01", days: 31 },
    { period: "day", anchor: "2026-11-01", start: "2026-11-01", end: "2026-11-02", days: 1 },
    { period: "week", anchor: "2026-11-01", start: "2026-10-26", end: "2026-11-02", days: 7 },
    { period: "month", anchor: "2026-11-01", start: "2026-11-01", end: "2026-12-01", days: 30 },
  ])("$anchor 的 $period 视图不受电脑夏令时切换影响", async ({ period, anchor, start, end, days }) => {
    await bridge.request("settings.save", { timeZoneOffsetMinutes: offset });
    const result = await bridge.request<FocusAnalyticsResult>("focus.analytics", { period, anchorDate: anchor });
    const cellsPerDay = period === "month" ? 1 : 48;
    expect(result.rangeStart).toBe(start);
    expect(result.rangeEndExclusive).toBe(end);
    expect(result.cells).toHaveLength(days * cellsPerDay);
    expect(new Set(result.cells.map((cell) => cell.key)).size).toBe(result.cells.length);
    expect(new Set(result.cells.map((cell) => cell.date)).size).toBe(days);

    const expectedStart = Date.parse(`${start}T00:00:00Z`) - offset * 60_000;
    const expectedEnd = Date.parse(`${end}T00:00:00Z`) - offset * 60_000;
    expect(Date.parse(result.cells[0].startsAt)).toBe(expectedStart);
    expect(Date.parse(result.cells.at(-1)!.endsAt)).toBe(expectedEnd);
    result.cells.forEach((cell, index) => {
      const wallStart = new Date(Date.parse(cell.startsAt) + offset * 60_000).toISOString();
      expect(cell.date).toBe(wallStart.slice(0, 10));
      expect(Date.parse(cell.endsAt) - Date.parse(cell.startsAt)).toBe(period === "month" ? 86_400_000 : 1_800_000);
      if (index > 0) expect(cell.startsAt).toBe(result.cells[index - 1].endsAt);
      if (period !== "month") expect(cell.label).toBe(wallStart.slice(11, 16));
    });
    expect(result.workSeconds).toBe(result.cells.reduce((sum, cell) => sum + cell.workSeconds, 0));
    expect(result.totalSeconds).toBe(result.cells.reduce((sum, cell) => sum + cell.workSeconds + cell.restSeconds + cell.pauseSeconds, 0));
  });
});

it("未指定日期时按软件时区选取今天", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-28T17:30:00Z"));
  await bridge.request("settings.save", { timeZoneOffsetMinutes: 480 });
  const result = await bridge.request<FocusAnalyticsResult>("focus.analytics");
  expect(result.anchorDate).toBe("2026-10-29");
  expect(result.cells[0].startsAt).toBe("2026-10-28T16:00:00.000Z");
});
