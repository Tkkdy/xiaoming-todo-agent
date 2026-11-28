import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const { chromium } = createRequire(import.meta.url)(
  process.env.XIAOMING_PLAYWRIGHT || "playwright",
);
const live = process.env.TODO_ACCEPTANCE_MODEL === "live";
const root = mkdtempSync(join(tmpdir(), "小明 独立验收-"));
const app = join(root, "Xiaoming");
const data = join(root, "用户数据");
const messages = [
  "分别记两件事：审核纸质发票、审核电子发票。",
  "记一下订文件夹，另外把发票那条删掉。",
  "电子的那张。",
];
const evidence = [];
let browser,
  child,
  capture = "";
const fixture = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const { messages: prompt } = JSON.parse(body);
  const context = JSON.parse(prompt.at(-1).content);
  const last = context.messages.at(-1).content;
  const pair = ["审核纸质发票", "审核电子发票"];
  let steps = [];
  if (last === messages[0])
    steps = pair.map((title) => ({ action: "create", title, source: title }));
  if (last === messages[1])
    steps = [
      { action: "create", title: "订文件夹", source: "订文件夹" },
      {
        action: "delete",
        reference: "发票",
        ids: context.tasks.map((t) => t.id),
        source: "把发票那条删掉",
      },
    ];
  if (
    last === messages[2] &&
    context.pending?.content === messages[1] &&
    context.pending.amendments?.some((a) => a.content.includes("订档案盒"))
  )
    steps = [
      { action: "create", title: "订档案盒", source: "文件夹改成订档案盒" },
      {
        action: "delete",
        reference: "电子",
        ids: [context.tasks.find((t) => t.title.includes("电子")).id],
        source: last,
      },
    ];
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify({ steps }) } }],
    }),
  );
});
const reserve = createServer();
const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};
const port = await listen(reserve);
await new Promise((r) => reserve.close(r));
const modelPort = await listen(fixture);
const base = "http://127.0.0.1:" + port;
const env = {
  ...process.env,
  XIAOMING_DATA_DIR: data,
  PORT: String(port),
  XIAOMING_NO_BROWSER: "1",
  PATH: process.env.SystemRoot + "\\System32",
};
delete env.DEEPSEEK_API_KEY;
delete env.TODO_LOCAL_MODEL_PORT;
function cmd(name) {
  return spawn(process.env.ComSpec, ["/d", "/c", name], {
    cwd: app,
    env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
}
async function start() {
  child = cmd("Start.cmd");
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (b) => {
      capture = (capture + b).slice(-2000);
    });
  for (let i = 0; i < 90; i++) {
    try {
      if ((await fetch(base + "/api/health")).ok) return;
    } catch {}
    if (child.exitCode !== null) break;
    await delay(150);
  }
  throw Error("启动失败 " + capture);
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const exited = once(child, "exit");
  execFileSync("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], {
    windowsHide: true,
    stdio: "ignore",
  });
  await exited;
  child = undefined;
}
async function read(path) {
  const r = await fetch(base + path);
  assert.ok(r.ok);
  return r.json();
}
async function post(input) {
  return fetch(base + "/api/session/turns", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}
try {
  execFileSync("tar.exe", ["-xf", resolve("dist/Xiaoming-Windows-x64.zip"), "-C", root]);
  await start();
  assert.deepEqual(await read("/api/tasks"), []);
  const unavailable = await post({ requestId: "missing", content: "查看清单" });
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await read("/api/session"), []);
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const unconfigured = await browser.newPage();
  await unconfigured.goto(base);
  const field = unconfigured.getByRole("textbox", { name: "消息" });
  await field.fill("帮我记一下买牛奶");
  await unconfigured.getByRole("button", { name: "发送消息" }).click();
  await unconfigured.getByRole("alert").filter({ hasText: "尚未配置模型" }).waitFor();
  assert.equal(await field.inputValue(), "帮我记一下买牛奶");
  assert.ok(await field.isEditable());
  await field.fill("把这句话改成查清单");
  await field.fill("");
  assert.deepEqual(await read("/api/tasks"), []);
  assert.deepEqual(await read("/api/session"), []);
  evidence.push({ user: "帮我记一下买牛奶", reply: "503，原文可编辑或清空", tasks: [] });
  await unconfigured.close();
  await stop();
  if (live) {
    assert.ok(process.env.DEEPSEEK_API_KEY, "验收需要已授权的模型密钥");
    env.DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;
  } else {
    const settings = cmd("Configure.cmd");
    let portSent = false;
    settings.stdout.on("data", (b) => {
      if (b.toString().includes("xiaoming-local") && !portSent) {
        portSent = true;
        settings.stdin.write(String(modelPort) + "\r\n");
      }
    });
    settings.stdin.write("2\r\n");
    for (let i = 0; i < 60 && !portSent; i++) await delay(100);
    settings.stdin.end("\r\n");
    assert.equal((await once(settings, "exit"))[0], 0);
  }
  await start();
  const second = cmd("Start.cmd");
  assert.equal((await once(second, "exit", { signal: AbortSignal.timeout(8000) }))[0], 0);

  const context = await browser.newContext();
  let page = await context.newPage();
  await page.goto(base);
  const send = async (text, count) => {
    await page.getByRole("textbox", { name: "消息" }).fill(text);
    await page.getByRole("button", { name: "发送消息" }).click();
    await page.waitForFunction((n) => document.querySelectorAll(".assistant").length === n, count, {
      timeout: 65000,
    });
    const turns = await read("/api/session"),
      tasks = await read("/api/tasks");
    evidence.push({ user: text, reply: turns.at(-1).reply, tasks });
    return tasks;
  };
  if (!live) {
    const field = page.getByRole("textbox", { name: "消息" });
    await field.fill("这句话暂时解析不了");
    await page.getByRole("button", { name: "发送消息" }).click();
    await page.getByRole("alert").filter({ hasText: "有效结果" }).waitFor();
    assert.ok(await field.isEditable());
    assert.equal(await field.inputValue(), "这句话暂时解析不了");
    assert.deepEqual(await read("/api/tasks"), []);
    assert.deepEqual(await read("/api/session"), []);
    evidence.push({ user: "这句话暂时解析不了", reply: "502，下一轮编辑并重新发送", tasks: [] });
  }
  const first = await send(messages[0], 1);
  assert.equal(first.length, 2);
  assert.ok(first.some((t) => t.title.includes("纸质") && !t.done));
  assert.ok(first.some((t) => t.title.includes("电子") && !t.done));
  const oldPage = await page.context().newPage();
  await oldPage.goto(base);
  await oldPage.waitForFunction(() => document.querySelectorAll(".assistant").length === 1);
  assert.deepEqual(await send(messages[1], 2), first);
  await oldPage.getByRole("textbox", { name: "消息" }).fill("2");
  await oldPage.getByRole("button", { name: "发送消息" }).click();
  await oldPage.getByRole("alert").filter({ hasText: "会话已变化" }).waitFor();
  assert.equal(await oldPage.getByRole("textbox", { name: "消息" }).inputValue(), "");
  assert.deepEqual(await read("/api/tasks"), first);
  assert.equal((await read("/api/session")).length, 2);
  evidence.push({ user: "过期页面选择 2", reply: "409，已显示最新问题", tasks: first });
  await oldPage.close();
  assert.deepEqual(await send("文件夹改成订档案盒，发票是哪两张？", 3), first);
  assert.deepEqual(await send("看看全部。", 4), first);
  const before = await read("/api/session");
  assert.match(before.at(-1).reply, /？|\?|哪|确认/);
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll(".assistant").length === 4);
  await page.close();
  await stop();
  await start();
  page = await browser.newPage();
  await page.goto(base);
  await page.waitForFunction(() => document.querySelectorAll(".assistant").length === 4);
  assert.deepEqual(await read("/api/session"), before);
  let lost;
  await page.route(
    "**/api/session/turns",
    async (route) => {
      lost = route.request().postDataJSON();
      const result = await route.fetch({ timeout: 60000 });
      assert.ok(result.ok());
      await route.abort("failed");
    },
    { times: 1 },
  );
  await page.getByRole("textbox", { name: "消息" }).fill(messages[2]);
  await page.getByRole("button", { name: "发送消息" }).click();
  const retry = page.getByRole("button", { name: "重试这条消息" });
  await retry.waitFor({ timeout: 65000 });
  const final = await read("/api/tasks");
  assert.equal(final.length, 2);
  assert.deepEqual(
    final.find((t) => t.title.includes("纸质")),
    first.find((t) => t.title.includes("纸质")),
  );
  assert.ok(final.some((t) => t.title.includes("档案盒") && !t.done));
  assert.ok(!final.some((t) => t.title.includes("电子")));
  await retry.click();
  await page.waitForFunction(() => document.querySelectorAll(".assistant").length === 5);
  const turns = await read("/api/session");
  assert.equal(turns.length, 5);
  evidence.push({ user: messages[2], reply: turns.at(-1).reply, tasks: final });
  await stop();
  await start();
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll(".assistant").length === 5);
  const again = await post(lost);
  assert.deepEqual(await again.json(), turns.at(-1));
  assert.deepEqual(await read("/api/tasks"), final);
  assert.deepEqual(await read("/api/session"), turns);
  await page.getByRole("button", { name: "查看清单" }).click();
  assert.match(await page.getByRole("complementary", { name: "实际清单" }).innerText(), /档案盒/);
  mkdirSync("dist", { recursive: true });
  writeFileSync(
    "dist/windows-smoke-" + (live ? "live" : "offline") + ".json",
    JSON.stringify({ mode: live ? "DeepSeek" : "fixture", evidence }, null, 2),
  );
  console.log("通过：无模型、重复启动、刷新、重启接续澄清、丢回执重试、二次重启重放及实际清单。");
} finally {
  await browser?.close();
  await stop();
  await new Promise((r) => fixture.close(r));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
