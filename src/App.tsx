import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { ChatMessage } from "../shared/chat.ts";
import { api, readHistory, RejectedTurn, type Outgoing } from "./chat-client.ts";
import { TaskPanel, type Item } from "./TaskPanel.tsx";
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
  const [tasks, setTasks] = useState<Item[] | null>(null);
  const [panel, setPanel] = useState(false);
  const [notices, setNotices] = useState<
    { id: number; afterTurn: number; title: string; scheduled: number }[]
  >([]);
  useEffect(() => {
    let active = true,
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const [items, events] = await Promise.all([
          api<Item[]>("/api/tasks"),
          api<typeof notices>("/api/notices"),
        ]);
        if (active) {
          setTasks(items);
          setNotices((prev) => (JSON.stringify(prev) === JSON.stringify(events) ? prev : events));
        }
      } catch {
        /* Retry on the next poll when the service is back. */
      }
      if (active) timer = setTimeout(poll, 2000);
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);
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

  const timeline: ChatMessage[] = [];
  for (let i = 0; i <= messages.length; i++) {
    if (i % 2 === 0)
      for (const event of notices.filter((e) => Math.min(e.afterTurn * 2, messages.length) === i))
        timeline.push({
          role: "assistant",
          content:
            "提醒时间到了 · " +
            event.title +
            "\n" +
            new Date(event.scheduled).toLocaleString("zh-CN"),
        });
    if (messages[i]) timeline.push(messages[i]);
  }
  return (
    <div className="app">
      <header>
        <img src="/logo.png" alt="" />
        <div>
          <strong>小明</strong>
          <small>你的个人待办助手</small>
        </div>
        <button className="tasks-toggle" aria-expanded={panel} onClick={() => setPanel(!panel)}>
          {panel ? "收起清单" : "查看清单"}
        </button>
      </header>
      <TaskPanel tasks={tasks} open={panel} />
      <main>
        <ChatHistory
          messages={
            outgoing ? [...timeline, { role: "user", content: outgoing.content }] : timeline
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
              placeholder="有什么要记下的？"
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
