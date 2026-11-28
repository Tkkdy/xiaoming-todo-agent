import { resolve } from "node:path";
import { TurnError, turnSchema, type createSession } from "./session.ts";
import express, { type ErrorRequestHandler } from "express";
import { chatRequestSchema, type ChatMessage } from "../shared/chat.ts";
import type { TaskStore } from "./task-store.ts";
import { taskRouter } from "./tasks.ts";

interface AppDependencies {
  reply(messages: ChatMessage[], timeZone?: string, id?: string): Promise<string>;
  session?: ReturnType<typeof createSession>;
  instance?: string;
  tasks: TaskStore;
}

export function createApp({ reply, tasks, session, instance }: AppDependencies) {
  const app = express();
  app.use((req, res, next) => {
    const host = req.get("host") ?? "";
    if (
      !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host) ||
      (req.headers.origin && req.headers.origin !== "http://" + host)
    )
      return res.sendStatus(403);
    next();
  });
  app.use("/api", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use(express.json({ limit: "1mb" }));

  if (session) {
    app.get("/api/notices", (_req, res) => res.json(session.notices()));
    app.get("/api/health", (_req, res) => res.json({ instance }));
    app.get("/api/session", (_req, res) => res.json(session.history()));
    app.post("/api/session/turns", async (req, res) => {
      const parsed = turnSchema.safeParse(req.body);
      if (!parsed.success)
        return res.status(400).json({
          error: "请提供请求编号、有效时区及 1 至 16000 字的消息。",
          outcome: "not_committed",
        });
      res.json(await session.submit(parsed.data));
    });
  }
  app.post("/api/chat", async (req, res) => {
    const input = chatRequestSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请提供对话记录，并以用户消息结尾。" });
    }
    const answer = await reply(
      input.data.messages,
      input.data.timeZone,
      req.get("Idempotency-Key"),
    );
    res.json({ reply: answer });
  });

  app.use("/api/tasks", taskRouter(tasks));
  app.use("/api", (_req, res) => res.status(404).json({ error: "接口不存在。" }));
  app.use(handleApiError);

  app.use(express.static(resolve("public")));
  app.get("/assets/chat.js", (_req, res) => res.sendFile(resolve("dist/chat.js")));
  return app;
}

const handleApiError: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof TurnError)
    return res
      .status(error.status)
      .json({ error: error.message, outcome: "not_committed", stale: error.stale });
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "请求需要使用有效的 JSON。" });
  }
  if (error.type === "entity.too.large") {
    return res.status(413).json({ error: "对话太长，请刷新后开始新的对话。" });
  }
  console.error("服务处理失败", error.code ?? error.name);
  res.status(500).json({ error: "服务暂时无法处理请求，请稍后重试。" });
};
