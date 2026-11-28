import type { ChatMessage } from "../shared/chat.ts";
import type { Task } from "./task-store.ts";

// A status lookup is read-only, including when the user answers the assistant's own status question.
export function taskStatus(
  messages: ChatMessage[],
  tasks: Task[],
  deleted: string[],
): string | undefined {
  const clean = (s: string) => s.trim().replace(/[？?。！!]+$/u, "");
  let query = clean(messages.at(-1)!.content);
  const status =
    /^(?:查(?:一下|询)?|看看|请问)?\s*(.{0,200}?)(?:现在)?(?:什么情况|什么状态|是什么状态|的状态|状态如何|还在吗|去哪了|怎么样了|状态)$/u;
  if (/^(?:帮我|请)?(?:记|新增|添加|删除|修改|把|完成|标记)/u.test(query)) return undefined;
  let match: readonly string[] | null = status.exec(query);
  if (!match || /[，,；;]|另外|顺便|然后/.test(query)) return undefined;
  if (!match[1]) {
    query = clean(messages.at(-3)?.content ?? "");
    match = status.exec(query);
    if (!match?.[1]) {
      const names = [...(messages.at(-2)?.content ?? "").matchAll(/「([^」]+)」/gu)].map(
        (m) => m[1],
      );
      if (new Set(names).size !== 1) return "想查看哪条任务的状态？请告诉我任务名称。";
      match = [query, names[0]];
    }
  }
  const ref = match[1]
    .replace(/(?:的?[那这](?:张|条|项|个)|那件事|这件事|的)$/u, "")
    .replace(/^[「“]|[」”]$/gu, "")
    .trim();
  if (!ref) return "想查看哪条任务的状态？请告诉我任务名称。";
  const titles = [...new Set([...tasks.map((t) => t.title), ...deleted])];
  const hits = titles.includes(ref) ? [ref] : titles.filter((t) => t.includes(ref));
  if (hits.length === 0) return "没有查到与「" + ref + "」对应的任务记录。";
  if (hits.length > 1)
    return (
      "有多条匹配记录，请用任务全名查询：" + hits.map((t) => "「" + t + "」").join("、") + "。"
    );
  const title = hits[0],
    active = tasks.filter((t) => t.title === title);
  if (!active.length) return "「" + title + "」已删除，目前不在清单中。";
  return active
    .map(
      (t) =>
        "「" +
        title +
        "」" +
        (t.done ? "已完成" : "待办中") +
        (t.dueDate ? "，" + t.dueDate + " 到期" : "") +
        "。",
    )
    .join("\n");
}
