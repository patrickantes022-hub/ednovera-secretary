const dayMs = 86_400_000;

export function today() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((value, index) => String(value).padStart(index === 0 ? 4 : 2, "0")).join("-");
}

export function addDays(date: string, days: number) {
  return new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10);
}

export function dayOffset(start: string, date: string) {
  return (Date.parse(date) - Date.parse(start)) / dayMs;
}

export function validDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && addDays(value, 0) === value;
}

export function nextMonth(month: string) {
  return addDays(month + "-01", 32).slice(0, 7);
}

export function monthName(month: string) {
  return new Date(month + "-01").toLocaleDateString("en", {
    month: "long", year: "numeric", timeZone: "UTC",
  });
}

export function dayName(date: string) {
  return new Date(date).toLocaleDateString("en", {
    weekday: "long", month: "long", day: "numeric", timeZone: "UTC",
  });
}
