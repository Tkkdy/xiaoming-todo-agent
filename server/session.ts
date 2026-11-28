import { reminderAction } from "./reminders.ts";
import { calendarDay } from "./dates.ts";
import { taskStatus } from "./status.ts";
import type { TaskEditor } from "./task-store.ts";
import type { PendingRequest } from "./agent.ts";
import { z } from "zod";
import { chatRequestSchema, type ChatMessage } from "../shared/chat.ts";
import {
  deletionReference,
  prepareTurn,
  Clarification,
  decideWithModel,
  type Decide,
} from "./agent.ts";
import type { Repository, Turn } from "./sqlite.ts";

export const turnSchema = z.object({
  requestId: z.string().min(1).max(128),
  content: z.string().trim().min(1).max(16000),
  timeZone: chatRequestSchema.shape.timeZone,
  baseTurnId: z.string().min(1).max(128).nullable().optional(),
});
type Input = z.infer<typeof turnSchema>;
export class TurnError extends Error {
  status: number;
  stale: boolean;
  constructor(status: number, message: string, stale = false) {
    super(message);
    this.status = status;
    this.stale = stale;
  }
}
export function createSession(
  repo: Repository,
  decide: Decide = decideWithModel,
  now = () => new Date(),
) {
  let tail: Promise<unknown> = Promise.resolve();
  async function run(input: Input, prior?: ChatMessage[]) {
    const timeZone = input.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    function existing() {
      const saved = repo.receipt(input.requestId);
      if (saved && (saved.content !== input.content || saved.timeZone !== timeZone))
        throw new TurnError(409, "这个请求编号已经用于另一条消息。");
      return saved;
    }
    const saved = existing();
    if (saved) return saved;
    const recent = repo.history(24);
    const last = recent.at(-1);
    const stored = repo.getPending();
    const explicitNew = /^(?:请|帮我)?(?:把.+那条删掉|记一下|分别记|新增|再记)/u.test(
      input.content,
    );
    const legacyMatches =
      prior?.at(-1)?.role === "assistant" && prior.at(-1)?.content === last?.reply;
    const numeric = /^(?:第)?\d+(?:个|项|条|张)?[。.!！]?$/u.test(input.content);
    if (
      (input.baseTurnId !== undefined && input.baseTurnId !== (last?.requestId ?? null)) ||
      (input.baseTurnId === undefined && !legacyMatches && (numeric || (stored && !explicitNew)))
    )
      throw new TurnError(
        409,
        "会话已变化或回答没有关联到原问题。请查看最新对话，再选择任务。",
        true,
      );
    const reference = deletionReference(input.content);
    const selectsPending = reference && stored?.candidates.some((t) => t.title.includes(reference));
    const pending = explicitNew && !selectsPending ? undefined : stored;
    const messages: ChatMessage[] = prior?.length
      ? [...prior]
      : recent.flatMap((t) => [
          { role: "user", content: t.content },
          { role: "assistant", content: t.reply },
        ]);
    messages.push({ role: "user", content: input.content });
    const snapshot = repo.tasks.list();
    const at = now();
    const day = calendarDay(at, timeZone);
    const status = taskStatus(messages, snapshot, repo.deletedTitles());
    const cancel = !!pending && /^(?:取消这次|取消本次|算了)[。！!]?$/u.test(input.content);
    let apply: (editor: TaskEditor) => string;
    let retainPending = !!status;
    try {
      const reminder = reminderAction(input.content, at, timeZone, pending);
      if (reminder) {
        apply = reminder;
        retainPending =
          !pending?.question.includes("几点提醒你") &&
          !pending?.question.includes("有效且尚未过去的提醒时间");
      } else if (status) apply = () => status;
      else if (cancel) apply = () => "已取消刚才的请求，清单保持原样。";
      else if (
        pending &&
        /(?:^|[，,。；;])(?:你说的|[^，,。；;？?]{1,30}?是)?哪(?:两|几)(?:张|条|个|项)[？?。]?$/u.test(
          input.content,
        )
      ) {
        apply = () => {
          throw new Clarification(pending.question, pending.candidates);
        };
      } else if (numeric && (!pending || !pending.candidates.length)) {
        apply = () => {
          throw new Clarification("请用完整任务名称确认要处理的对象。");
        };
      } else {
        const prepared = await prepareTurn(messages, snapshot, decide, at, timeZone, pending);
        apply = prepared.apply;
        retainPending = prepared.listOnly;
      }
    } catch (e) {
      if (
        !process.env.DEEPSEEK_API_KEY &&
        !process.env.TODO_LOCAL_MODEL_PORT &&
        decide === decideWithModel
      )
        throw new TurnError(503, "尚未配置模型。请运行模型配置后重新启动小明。");
      const status = e && typeof e === "object" && "status" in e ? e.status : undefined;
      throw new TurnError(
        502,
        status === 401 || status === 403
          ? "模型认证失败，请检查密钥后重试。"
          : status === 402
            ? "模型账户余额不足。"
            : "模型未能返回有效结果，请检查连接后重试。",
      );
    }
    return repo.transaction(() => {
      const replay = existing();
      if (replay) return replay;
      if (
        repo.history(1)[0]?.requestId !== recent.at(-1)?.requestId ||
        JSON.stringify(snapshot) !== JSON.stringify(repo.tasks.list())
      )
        throw new TurnError(409, "清单或会话刚有变化，请重新查看后选择。", true);
      let reply: string;
      let nextPending: PendingRequest | undefined;
      try {
        reply = repo.tasks.transact(apply);
        if (retainPending && pending) {
          nextPending = pending;
          reply += "\n" + pending.question;
        }
      } catch (error) {
        if (!(error instanceof Clarification)) throw error;
        reply = "清单暂未改动。" + error.message;
        nextPending = {
          content: pending?.content ?? input.content,
          day: pending?.day ?? day,
          amendments:
            pending && input.content !== pending.content
              ? [...(pending.amendments ?? []), { content: input.content, day }]
              : pending?.amendments,
          question: error.message,
          candidates: error.candidates.length ? error.candidates : (pending?.candidates ?? []),
        };
      }
      repo.setPending(nextPending);
      const turn: Turn = { requestId: input.requestId, content: input.content, timeZone, reply };
      repo.append(turn);
      return turn;
    });
  }
  return {
    notices: repo.notices,
    history: () => repo.history(),
    submit(input: Input, prior?: ChatMessage[]) {
      const result = tail.then(() => run(input, prior));
      tail = result.catch(() => {});
      return result;
    },
  };
}
