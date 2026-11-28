import { calendarDay, dayCount, explicitDates } from "./dates.ts";
import { Clarification, type PendingRequest } from "./agent.ts";
import type { TaskEditor } from "./task-store.ts";

function instant(raw: string, now: Date, timeZone: string) {
  const relative = raw.match(/^(\d{1,6}|[一二两三四五六七八九十]+)(秒钟?|分钟|小时)后$/u);
  if (relative) {
    const count = dayCount(relative[1]);
    if (count > 0)
      return (
        now.getTime() +
        count * (relative[2] === "小时" ? 3600000 : relative[2] === "分钟" ? 60000 : 1000)
      );
    return;
  }
  const clock = raw.match(
    /^(今天|明天|后天|(?:下)?周[一二三四五六日天]|\d{4}-\d\d-\d\d)?(早上|上午|中午|下午|晚上)?(\d{1,2}|[一二两三四五六七八九十]+)(?:[:：](\d\d)|[点时](?:(半)|(\d{1,2}|[零一二三四五六七八九十]+)分)?)$/u,
  );
  if (!clock) return;
  const today = calendarDay(now, timeZone);
  const day = clock[1] ? [...explicitDates(clock[1], today)][0] : today;
  let hour = dayCount(clock[3]);
  const minute = clock[5] ? 30 : dayCount(clock[4] ?? clock[6] ?? "0");
  if (
    !day ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    (clock[2] && (hour < 1 || hour > 12))
  )
    return;
  if (/下午|晚上|中午/.test(clock[2] ?? "") && hour < 12) hour += 12;
  if (/早上|上午/.test(clock[2] ?? "") && hour === 12) hour = 0;
  const target =
    day + "T" + String(hour).padStart(2, "0") + ":" + String(minute).padStart(2, "0") + ":00";
  const wall = Date.parse(target + "Z");
  const fmt = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    dateStyle: "short",
    timeStyle: "medium",
    hourCycle: "h23",
  });
  let candidate = wall;
  for (let i = 0; i < 4; i++) {
    const local = fmt.format(candidate).replace(" ", "T");
    if (local === target) return candidate > now.getTime() ? candidate : undefined;
    candidate += wall - Date.parse(local + "Z");
  }
}

export function reminderAction(
  text: string,
  now: Date,
  zone: string,
  pending?: PendingRequest,
): ((editor: TaskEditor) => string) | undefined {
  const s = text
    .trim()
    .replace(/^(?:请|帮我)+/u, "")
    .replace(/[。！!]+$/u, "");
  const compound =
    /^(?:帮我)?(?:记一下|记下|记得)[，, ]*(今天|明天|后天)(?:上午|下午|晚上)?([^，,。；;]+)[，,]\s*(早上|上午|下午|晚上)提醒我(?:一下)?$/u;
  const follow = pending?.content
    .trim()
    .replace(/[。！!]+$/u, "")
    .match(compound);
  const first = s.match(compound);
  if (
    first ||
    (follow && /^(?:[零一二两三四五六七八九十\d]+[点时：:]|(?:上午|下午|晚上|早上))/.test(s))
  ) {
    const [, dayWord, title, period] = (first ?? follow)!;
    if (first)
      return () => {
        throw new Clarification(dayWord + period + "几点提醒你？");
      };
    const day = [...explicitDates(dayWord, pending!.day)][0];
    const clock = s.replace(/[吧呀啊]$/u, "");
    const at = instant(
      day + (/^(上午|下午|晚上|早上)/u.test(clock) ? "" : period) + clock,
      now,
      zone,
    );
    if (!at)
      return () => {
        throw new Clarification("请给出有效且尚未过去的提醒时间。");
      };
    return (editor) => {
      const task = editor.create(title.trim(), day);
      editor.update(task.id, { remindAt: at });
      return (
        "已记下「" +
        task.title +
        "」，截止日期为 " +
        day +
        "。会在 " +
        new Intl.DateTimeFormat("zh-CN", {
          timeZone: zone,
          dateStyle: "medium",
          timeStyle: "short",
        }).format(at) +
        " 提醒你。"
      );
    };
  }
  if (!s.includes("提醒")) return;
  const cancel = s.match(/^取消(.+?)的提醒$/u);
  const change = s.match(/^(?:把|将)?(.+?)的提醒(?:时间)?(?:改到|改为|改成|调到)(.+)$/u);
  const set = s.match(/^([^，,。；;]+?)提醒我(.+)$/u);
  if (!cancel && !change && !set) {
    if (/提醒我|的提醒/.test(s))
      return () => "请写出完整任务名和时间，例如“明天上午九点提醒我交作业”或“取消交作业的提醒”。";
    return;
  }
  const title = (cancel?.[1] ?? change?.[1] ?? set![2]).trim().replace(/^「(.+)」$/u, "$1");
  if (!title || title.length > 200 || /[，,；;。]|另外|顺便|然后|并且/.test(title))
    return () => "请分别发送每条提醒，并写出完整任务名称。";
  const at = cancel ? undefined : instant((change?.[2] ?? set![1]).trim(), now, zone);
  if (!cancel && !at) return () => "请给出未来的具体时间，例如“明天上午九点提醒我交作业”。";
  return (editor) => {
    const matches = editor.list().filter((t) => !t.done && t.title === title);
    if (matches.length > 1) return "有多条同名待办，请先把它们改成不同的名称。";
    let task = matches[0];
    if (!task) {
      if (!set || editor.list().some((t) => t.title === title))
        return "没有找到名为「" + title + "」的未完成待办。";
      task = editor.create(title);
    }
    if ((change || cancel) && !task.remindAt) return "「" + title + "」当前没有待触发的提醒。";
    editor.update(task.id, { remindAt: at });
    return cancel
      ? "已取消「" + title + "」的提醒。"
      : "会在 " +
          new Intl.DateTimeFormat("zh-CN", {
            timeZone: zone,
            dateStyle: "medium",
            timeStyle: "short",
          }).format(at) +
          " 提醒你「" +
          title +
          "」。";
  };
}
