/** "Good morning" / "Good afternoon" / "Good evening" for the viewer's local time. */
export function greeting(date: Date = new Date()): string {
  const hour = date.getHours();
  if (hour < 5) return "Good evening";
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

/** "Wednesday 24 September" in the viewer's locale. */
export function longDate(date: Date = new Date()): string {
  return date.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
}

/** `count`, or "1,000+" when it is only the least there is (`capped`: a read stopped short of every task). */
export function countText(count: number, capped = false): string {
  return capped ? `${count.toLocaleString("en-US")}+` : String(count);
}

export function plural(count: number, one: string, many: string = `${one}s`, capped = false): string {
  return `${countText(count, capped)} ${count === 1 && !capped ? one : many}`;
}
