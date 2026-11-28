import type { ChatMessage } from "../shared/chat.ts";
export interface Outgoing {
  requestId: string;
  content: string;
  timeZone: string;
  baseTurnId?: string | null;
}
interface Turn extends Outgoing {
  reply: string;
}
export class RejectedTurn extends Error {
  stale: boolean;
  constructor(message: string, stale: boolean) {
    super(message);
    this.stale = stale;
  }
}
export async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(
    path,
    body === undefined
      ? { cache: "no-store" }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const data = await response.json();
  if (!response.ok) {
    if (data.outcome === "not_committed") throw new RejectedTurn(data.error, !!data.stale);
    throw new Error(data.error || "服务暂时不可用。");
  }
  return data as T;
}
export async function readHistory() {
  const turns = await api<Turn[]>("/api/session");
  const messages: ChatMessage[] = turns.flatMap((t) => [
    { role: "user", content: t.content },
    { role: "assistant", content: t.reply },
  ]);
  return { turns, messages };
}
