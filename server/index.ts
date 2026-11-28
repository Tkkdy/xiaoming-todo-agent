import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, join } from "node:path";
import { createApp } from "./app.ts";
import { createSession } from "./session.ts";
import { openRepository } from "./sqlite.ts";

const directory = resolve(
  process.env.XIAOMING_DATA_DIR || join(process.env.LOCALAPPDATA || homedir(), "XiaomingTodo"),
);
const instance = createHash("sha256").update(directory.toLowerCase()).digest("hex");
const port = Number(process.env.PORT || 3000);
const desktop = process.argv.includes("--desktop");
async function start() {
  const local = "http://127.0.0.1:" + port;
  const openBrowser = async () => {
    if (!desktop || process.env.XIAOMING_NO_BROWSER === "1") return;
    const { spawn } = await import("node:child_process");
    spawn("rundll32.exe", ["url.dll,FileProtocolHandler", local], {
      windowsHide: true,
      stdio: "ignore",
      detached: true,
    }).unref();
  };
  async function reuse() {
    if (!desktop) return false;
    try {
      const response = await fetch(local + "/api/health", { signal: AbortSignal.timeout(1500) });
      return (await response.json()).instance === instance;
    } catch {
      return false;
    }
  }
  if (await reuse()) {
    await openBrowser();
    return;
  }
  const legacy = join(directory, "tasks.json");
  const repo = openRepository(
    directory,
    existsSync(legacy) ? legacy : resolve("data", "tasks.json"),
  );
  const session = createSession(repo);
  const app = createApp({
    tasks: repo.tasks,
    session,
    instance,
    reply: async (messages, timeZone, id) =>
      (
        await session.submit(
          { requestId: id ?? randomUUID(), content: messages.at(-1)!.content, timeZone },
          messages.slice(0, -1),
        )
      ).reply,
  });
  const server = app.listen(port, "127.0.0.1", async (error?: Error) => {
    if (error) {
      repo.close();
      if (await reuse()) {
        await openBrowser();
        return;
      }
      console.error("无法启动，请检查端口是否已被占用。");
      process.exitCode = 1;
      return;
    }
    const tick = () => {
      try {
        repo.deliverDue(Date.now());
      } catch {
        console.error("提醒调度暂时失败，下轮重试。");
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    timer.unref();
    server.once("close", () => {
      clearInterval(timer);
      repo.close();
    });
    const address = server.address();
    if (address && typeof address === "object")
      console.log("小明智能体已启动：http://127.0.0.1:" + address.port);
    await openBrowser();
  });
}
start().catch(() => {
  console.error("启动失败，请检查数据目录的权限和旧清单格式。");
  process.exitCode = 1;
});
