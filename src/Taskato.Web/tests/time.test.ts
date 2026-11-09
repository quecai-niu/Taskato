import { afterEach, describe, expect, it } from "vitest";
import {
  appDateTimeToIso, formatAppDateTime, formatAppDateTimeToMinute, formatAppTime, formatTimeZone,
  setAppTimeZone, shiftCalendarDate, toAppDateInput, toAppTimeInput,
} from "../src/time";

afterEach(() => setAppTimeZone(480));

describe("软件时区", () => {
  it("默认 UTC+8，跨午夜的日期、时间和补录往返一致", () => {
    const instant = "2026-07-29T16:15:00Z";
    expect(toAppDateInput(instant)).toBe("2026-07-30");
    expect(toAppTimeInput(instant)).toBe("00:15");
    expect(appDateTimeToIso("2026-07-30", "00:15")).toBe("2026-07-29T16:15:00.000Z");
    expect(formatAppTime(instant, { hour: "2-digit", minute: "2-digit" })).toBe("00:15");
    expect(formatAppDateTime(instant)).toContain("00:15");
    expect(formatAppDateTimeToMinute(instant)).toBe("2026-07-30 00:15");
  });

  it("支持负偏移、半小时和四分之三小时，保持时间间隔不变", () => {
    const instant = "2026-07-30T01:15:00Z";
    for (const [offset, date, time] of [
      [-420, "2026-07-29", "18:15"],
      [330, "2026-07-30", "06:45"],
      [345, "2026-07-30", "07:00"],
      [-720, "2026-07-29", "13:15"],
      [840, "2026-07-30", "15:15"],
    ] as const) {
      setAppTimeZone(offset);
      expect(toAppDateInput(instant)).toBe(date);
      expect(toAppTimeInput(instant)).toBe(time);
      expect(Date.parse(appDateTimeToIso(date, time))).toBe(Date.parse(instant));
    }
    expect(formatTimeZone(345)).toBe("UTC+05:45");
  });

  it("日期翻页不受时区、月末和跨年影响", () => {
    for (const offset of [-720, 480, 840]) {
      setAppTimeZone(offset);
      expect(shiftCalendarDate("2026-12-31", 1)).toBe("2027-01-01");
      expect(shiftCalendarDate("2026-03-01", -1)).toBe("2026-02-28");
      expect(shiftCalendarDate("2026-07-15", 0, -1)).toBe("2026-06-15");
      expect(shiftCalendarDate("2026-01-31", 0, 1)).toBe("2026-02-28");
      expect(shiftCalendarDate("2028-03-31", 0, -1)).toBe("2028-02-29");
    }
  });

  it("无效配置回退到 UTC+8", () => {
    for (const invalid of [NaN, 900, -800, 1, 480.5]) {
      setAppTimeZone(invalid);
      expect(toAppTimeInput("2026-07-29T16:15:00Z")).toBe("00:15");
    }
  });
});
