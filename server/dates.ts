import { dateSchema } from "./task-schema.ts";

export function calendarDay(at: Date, timeZone: string) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

export function dayCount(raw: string) {
  if (/^\d+$/.test(raw)) return Number(raw);
  const digits = "零一二三四五六七八九";
  const parts = raw.replace("两", "二").split("十");
  if (parts.length === 1) return parts[0].length === 1 ? digits.indexOf(parts[0]) : -1;
  if (parts.length !== 2 || parts.some((part) => part.length > 1)) return -1;
  const tens = parts[0] ? digits.indexOf(parts[0]) : 1;
  const units = parts[1] ? digits.indexOf(parts[1]) : 0;
  return tens > 0 && units >= 0 ? tens * 10 + units : -1;
}

export function explicitDates(text: string, today: string): Set<string> {
  const result = new Set<string>();
  const origin = new Date(today + "T12:00:00Z");
  const relative: Record<string, number> = {
    今天: 0,
    今日: 0,
    明天: 1,
    明日: 1,
    后天: 2,
    大后天: 3,
  };
  function offset(n: number) {
    const date = new Date(origin);
    date.setUTCDate(date.getUTCDate() + n);
    result.add(date.toISOString().slice(0, 10));
  }
  for (const m of text.matchAll(/(?<!大)(大后天|后天|明天|明日|今天|今日)/gu))
    offset(relative[m[0]]);
  for (const m of text.matchAll(
    /(?<![\d零一二两三四五六七八九十百千万])([零一二两三四五六七八九十]+|\d{1,4})天(?:以|之)?后/gu,
  )) {
    const days = dayCount(m[1]);
    if (days >= 0) offset(days);
  }
  for (const m of text.matchAll(
    /(?<![上下])((?:下+|上+|本|这)?)(?:周|星期)([一二三四五六日天])/gu,
  )) {
    const diff =
      "一二三四五六日".indexOf(m[2].replace("天", "日")) - ((origin.getUTCDay() + 6) % 7);
    const weeks = m[1].startsWith("下")
      ? m[1].length
      : m[1].startsWith("上")
        ? -m[1].length
        : !m[1] && diff < 0
          ? 1
          : 0;
    offset(diff + 7 * weeks);
  }
  for (const m of text.matchAll(/(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/gu))
    if (dateSchema.safeParse(m[0]).success) result.add(m[0]);
  for (const m of text.matchAll(
    /(?<![\d年])(?:(\d{4})年|([今明后去])年)?\s*(\d{1,2})月\s*(\d{1,2})(?:日|号)?(?!\d)/gu,
  )) {
    const shift: Record<string, number> = { 今: 0, 明: 1, 后: 2, 去: -1 };
    const year = m[1] || String(origin.getUTCFullYear() + (shift[m[2]] ?? 0));
    const label = [year, m[3].padStart(2, "0"), m[4].padStart(2, "0")].join("-");
    if (dateSchema.safeParse(label).success) result.add(label);
  }
  return result;
}
