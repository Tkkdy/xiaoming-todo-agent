import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { ChatMessage } from "../shared/chat.ts";
import { api, readHistory, RejectedTurn, type Outgoing } from "./chat-client.ts";
import { ChatHistory } from "./ChatHistory.tsx";

function isSendShortcut(event: KeyboardEvent<HTMLTextAreaElement>) {
  // 中文输入法会用 Enter 确认选词，部分浏览器此时只报告键码 229。
  const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
  return event.key === "Enter" && !event.shiftKey && !composing;
}

export default function App() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);

  const [ready, setReady] = useState(false);
  const [outgoing, setOutgoing] = useState<Outgoing | null>(null);
  const [tasks, setTasks] = useState<
    { id: string; title: string; done: boolean; dueDate?: string }[] | null
  >(null);
  const locked = useRef(false);
  const baseTurn = useRef<string | null>(null);
  const prefix = "xiaoming.outgoing.";
  const tabKey = "xiaoming.currentRequest";
  function forget(id: string) {
    localStorage.removeItem(prefix + id);
    if (sessionStorage.getItem(tabKey) === id) sessionStorage.removeItem(tabKey);
  }

  async function refresh() {
    const { messages: stored, turns } = await readHistory();
    baseTurn.current = turns.at(-1)?.requestId ?? null;
    const legacy = localStorage.getItem("xiaoming.pending.v1");
    if (legacy) {
      const previous = JSON.parse(legacy) as Outgoing;
      localStorage.setItem(prefix + previous.requestId, legacy);
      localStorage.removeItem("xiaoming.pending.v1");
    }
    const keys = Object.keys(localStorage).filter((key) => key.startsWith(prefix));
    const saved = new Set(turns.map((t) => t.requestId));
    for (const key of keys)
      if (saved.has(key.slice(prefix.length))) forget(key.slice(prefix.length));
    const own = sessionStorage.getItem(tabKey);
    const key =
      own && localStorage.getItem(prefix + own)
        ? prefix + own
        : keys.find((k) => localStorage.getItem(k) !== null);
    const pendingTurn: Outgoing | null = key ? JSON.parse(localStorage.getItem(key)!) : null;
    setMessages(stored);
    setOutgoing(pendingTurn);
    setReady(true);
  }
  useEffect(() => {
    refresh().catch(() => setError("无法读取本地会话，请重新加载页面。"));
  }, []);
  async function readTasks() {
    try {
      setTasks(await api<NonNullable<typeof tasks>>("/api/tasks"));
    } catch {
      setError("无法读取任务清单。");
    }
  }
  async function send(text: string) {
    const content = text.trim();
    if (!ready || locked.current || !content || (outgoing && content !== outgoing.content)) return;
    const turn = outgoing ?? {
      requestId: crypto.randomUUID(),
      baseTurnId: baseTurn.current,
      content,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    locked.current = true;
    setPending(true);
    setError("");
    try {
      localStorage.setItem(prefix + turn.requestId, JSON.stringify(turn));
      sessionStorage.setItem(tabKey, turn.requestId);
      setOutgoing(turn);
      setDraft("");
      await api("/api/session/turns", turn);
      await refresh();
      if (tasks !== null) await readTasks();
    } catch (cause) {
      if (cause instanceof RejectedTurn) {
        forget(turn.requestId);
        setOutgoing(null);
        setDraft(cause.stale ? "" : turn.content);
        if (cause.stale) {
          setReady(false);
          try {
            await refresh();
            if (tasks !== null) await readTasks();
          } catch {
            setError("无法读取最新会话，请刷新页面。");
            return;
          }
        }
      }
      setError(cause instanceof Error ? cause.message : "发送失败，请重试。");
    } finally {
      locked.current = false;
      setPending(false);
      requestAnimationFrame(() => input.current?.focus());
    }
  }

  return (
    <div className="app">
      <header>
        <img src="/logo.png" alt="" />
        <strong>TokeNow</strong>
        <span>小明智能体</span>
        <button
          className="tasks-toggle"
          onClick={() => (tasks === null ? void readTasks() : setTasks(null))}
        >
          {tasks === null ? "查看清单" : "收起清单"}
        </button>
      </header>
      {tasks !== null && (
        <aside aria-label="实际清单">
          <strong>任务清单</strong>
          {tasks.length === 0 ? (
            <p>清单还是空的。</p>
          ) : (
            <ul>
              {tasks.map((t) => (
                <li key={t.id}>
                  {t.done ? "已完成" : "待办"} · {t.title} {t.dueDate}
                </li>
              ))}
            </ul>
          )}
        </aside>
      )}
      <main>
        <ChatHistory
          messages={
            outgoing ? [...messages, { role: "user", content: outgoing.content }] : messages
          }
          pending={pending}
          onSelectPrompt={send}
        />
        <div className="compose">
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {outgoing && !pending && (
            <p role="status">
              这条消息待确认。{" "}
              <button onClick={() => void send(outgoing.content)}>重试这条消息</button>
            </p>
          )}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void send(draft);
            }}
          >
            <textarea
              aria-label="消息"
              ref={input}
              placeholder="输入消息…"
              rows={2}
              value={draft}
              maxLength={16000}
              readOnly={!ready || pending || !!outgoing}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (isSendShortcut(event)) {
                  event.preventDefault();
                  void send(draft);
                }
              }}
            />
            <button
              className="send"
              disabled={!ready || !!outgoing || pending || !draft.trim()}
              aria-label="发送消息"
            >
              ↑
            </button>
          </form>
          <small>Enter 发送 · Shift + Enter 换行</small>
        </div>
      </main>
    </div>
  );
}
