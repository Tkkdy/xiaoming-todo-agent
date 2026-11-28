import { z } from "zod";
import { chatRequestSchema, type ChatMessage } from "../shared/chat.ts";
import { prepareTurn, Clarification, decideWithModel, type Decide } from "./agent.ts";
import type { Repository, Turn } from "./sqlite.ts";

export const turnSchema = z.object({
  requestId: z.string().min(1).max(128),
  content: z.string().trim().min(1).max(16000),
  timeZone: chatRequestSchema.shape.timeZone,
});
type Input = z.infer<typeof turnSchema>;
export class TurnError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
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
    const messages: ChatMessage[] = prior?.length
      ? [...prior]
      : recent.flatMap((t) => [
          { role: "user", content: t.content },
          { role: "assistant", content: t.reply },
        ]);
    messages.push({ role: "user", content: input.content });
    const snapshot = repo.tasks.list();
    let apply;
    try {
      apply = await prepareTurn(messages, snapshot, decide, now(), timeZone);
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
        throw new TurnError(409, "清单或会话刚有变化，请重试。");
      let reply: string;
      try {
        reply = repo.tasks.transact(apply);
      } catch (error) {
        if (!(error instanceof Clarification)) throw error;
        reply = "清单暂未改动。" + error.message;
      }
      const turn: Turn = { ...input, timeZone, reply };
      repo.append(turn);
      return turn;
    });
  }
  return {
    history: () => repo.history(),
    submit(input: Input, prior?: ChatMessage[]) {
      const result = tail.then(() => run(input, prior));
      tail = result.catch(() => {});
      return result;
    },
  };
}
