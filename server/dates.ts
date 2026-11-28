import { dateSchema } from "./task-schema.ts";

// Work with calendar labels in UTC here: 'today' has already been computed in the user's zone.
export function explicitDates(text: string, today: string): Set<string> {
  const result = new Set<string>();
  const origin = new Date(today + "T12:00:00Z");
  function offset(days: number) {
    const day = new Date(origin);
    day.setUTCDate(day.getUTCDate() + days);
    result.add(day.toISOString().slice(0, 10));
  }
  for (const match of text.matchAll(/今天|今日|明天|明日|后天/g)) {
    offset(
      { 今天: 0, 今日: 0, 明天: 1, 明日: 1, 后天: 2 }[
        match[0] as "今天" | "今日" | "明天" | "明日" | "后天"
      ],
    );
  }
  for (const match of text.matchAll(/(本|这|下)?(?:周|星期)([一二三四五六日天])/g)) {
    const target = "一二三四五六日".indexOf(match[2].replace("天", "日"));
    const difference = target - ((origin.getUTCDay() + 6) % 7);
    offset(difference + (match[1] === "下" || (!match[1] && difference < 0) ? 7 : 0));
  }
  for (const match of text.matchAll(/\d{4}-\d{2}-\d{2}/g)) {
    if (dateSchema.safeParse(match[0]).success) result.add(match[0]);
  }
  for (const match of text.matchAll(/(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]?/g)) {
    const label = [
      match[1] || today.slice(0, 4),
      match[2].padStart(2, "0"),
      match[3].padStart(2, "0"),
    ].join("-");
    if (dateSchema.safeParse(label).success) result.add(label);
  }
  return result;
}
