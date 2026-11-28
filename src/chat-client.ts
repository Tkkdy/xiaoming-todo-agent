import type { ChatMessage } from "../shared/chat.ts";
export interface Outgoing {
  requestId: string;
  content: string;
  timeZone: string;
}
interface Turn extends Outgoing {
  reply: string;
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
  if (!response.ok) throw new Error(data.error || "服务暂时不可用。");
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
