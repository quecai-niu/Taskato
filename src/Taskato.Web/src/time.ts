let offsetMinutes = 480;

export function setAppTimeZone(value: number): void {
  offsetMinutes = Number.isInteger(value) && value >= -720 && value <= 840 && value % 15 === 0
    ? value : 480;
}

function shifted(value: string | Date = new Date()): Date {
  return new Date(new Date(value).getTime() + offsetMinutes * 60_000);
}

export function toAppDateInput(value: string | Date = new Date()): string {
  return shifted(value).toISOString().slice(0, 10);
}

export function toAppTimeInput(value: string | Date = new Date()): string {
  return shifted(value).toISOString().slice(11, 16);
}

export function appDateTimeToIso(date: string, time: string): string {
  return new Date(Date.parse(`${date}T${time}:00Z`) - offsetMinutes * 60_000).toISOString();
}

export function formatAppDate(value: string | Date, options?: Intl.DateTimeFormatOptions): string {
  return shifted(value).toLocaleDateString("zh-CN", { ...options, timeZone: "UTC" });
}

export function formatAppTime(value: string | Date, options?: Intl.DateTimeFormatOptions): string {
  return shifted(value).toLocaleTimeString("zh-CN", { ...options, timeZone: "UTC", hour12: false });
}

export function formatAppDateTime(value: string | Date, options?: Intl.DateTimeFormatOptions): string {
  return shifted(value).toLocaleString("zh-CN", { ...options, timeZone: "UTC", hour12: false });
}

export function formatAppDateTimeToMinute(value: string): string {
  return shifted(value).toISOString().slice(0, 16).replace("T", " ");
}

// 日历翻页处理日期本身，不能把日期再次当成电脑时区中的瞬间转换。
export function shiftCalendarDate(date: string, days: number, months = 0): string {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  if (months !== 0) {
    const day = value.getUTCDate();
    value.setUTCMonth(value.getUTCMonth() + months, 1);
    const lastDay = new Date(value);
    lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0);
    value.setUTCDate(Math.min(day, lastDay.getUTCDate()));
  }
  return value.toISOString().slice(0, 10);
}

export function formatTimeZone(value: number): string {
  const hours = String(Math.floor(Math.abs(value) / 60)).padStart(2, "0");
  const minutes = String(Math.abs(value) % 60).padStart(2, "0");
  return `UTC${value >= 0 ? "+" : "−"}${hours}:${minutes}`;
}
