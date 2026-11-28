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
  execFileSync("tar.exe", ["-xf", resolve("dist/Xiaoming-Final-Windows-x64.zip"), "-C", root]);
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
  await page.getByRole("complementary", { name: "实际清单" }).waitFor();
  assert.match(await page.getByRole("complementary", { name: "实际清单" }).innerText(), /档案盒/);
  // Exercise the release using browser input and the same SQLite task API that serves the panel.
  const mutate = async (path, method, body) => {
    const res = await fetch(base + "/api/tasks" + path, {
      method,
      headers: { "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    assert.ok(res.ok);
    return res.status === 204 ? null : res.json();
  };
  const day = (delta) => {
    const d = new Date();
    d.setDate(d.getDate() + delta);
    return new Intl.DateTimeFormat("sv-SE", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
  };
  const names = ["提交离散数学作业", "准备组会 PPT", "领取资料", "预约体检", "买牛奶"];
  const seeded = [];
  for (const [i, offset] of [3, 0, -1, 10, 0].entries())
    seeded.push(await mutate("", "POST", { title: names[i], dueDate: day(offset) }));
  await mutate("/" + seeded[4].id, "PATCH", { done: true });
  const panel = page.getByRole("complementary");
  await panel.getByText(names[0], { exact: true }).waitFor();
  const beforeFilter = await read("/api/tasks");
  for (const [name, expected] of [
    ["未完成", 6],
    ["今天到期", 1],
    ["即将到期", 1],
    ["已逾期", 1],
    ["已完成", 1],
    ["全部", 7],
  ]) {
    await panel.getByRole("button", { name, exact: true }).click();
    assert.equal(await panel.locator("li").count(), expected);
    if (["今天到期", "即将到期", "已逾期", "已完成"].includes(name))
      assert.equal(
        await panel.locator("li b").innerText(),
        { 今天到期: names[1], 即将到期: names[0], 已逾期: names[2], 已完成: names[4] }[name],
      );
  }
  assert.deepEqual(await panel.locator("section").first().locator("li b").allTextContents(), [
    names[2],
    names[1],
    names[4],
    names[0],
    names[3],
  ]);
  assert.deepEqual(await read("/api/tasks"), beforeFilter);
  const chat = async (content) => {
    await page.getByRole("textbox", { name: "消息" }).fill(content);
    await page.getByRole("button", { name: "发送消息" }).click();
    await page.waitForFunction(() => !document.querySelector("textarea").readOnly);
    const turns = await read("/api/session");
    assert.equal(turns.at(-1).content, content);
    evidence.push({ user: content, reply: turns.at(-1).reply, tasks: await read("/api/tasks") });
    return turns.at(-1).reply;
  };
  assert.match(await chat("明天上午九点提醒我提交离散数学作业"), /提醒你/);
  let task = (await read("/api/tasks")).find((t) => t.id === seeded[0].id);
  assert.equal(task.dueDate, day(3));
  assert.ok(task.remindAt > Date.now());
  assert.match(await chat("把提交离散数学作业的提醒改到明天下午三点"), /提醒你/);
  assert.notEqual((await read("/api/tasks")).find((t) => t.id === task.id).remindAt, task.remindAt);
  await page.screenshot({ path: "dist/xiaoming-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "查看清单" }).click();
  await panel.getByText(names[0], { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: "dist/xiaoming-mobile-list.png" });
  await page.getByRole("button", { name: "收起清单" }).click();
  assert.match(await chat("取消提交离散数学作业的提醒"), /已取消/);
  assert.equal((await read("/api/tasks")).find((t) => t.id === task.id).remindAt, undefined);
  await chat("2秒后提醒我检查打印机");
  await page
    .getByRole("log")
    .getByText(/提醒时间到了 · 检查打印机/)
    .waitFor();
  assert.equal((await read("/api/notices")).length, 1);
  await chat("5秒后提醒我准备组会 PPT");
  await chat("5秒后提醒我领取资料");
  await mutate("/" + seeded[1].id, "PATCH", { done: true });
  await mutate("/" + seeded[2].id, "DELETE");
  await chat("3秒后提醒我交接钥匙");
  await stop();
  await delay(5200);
  await start();
  await page.reload();
  await page
    .getByRole("log")
    .getByText(/提醒时间到了 · 交接钥匙/)
    .waitFor();
  await stop();
  await start();
  await page.reload();
  await page
    .getByRole("log")
    .getByText(/提醒时间到了 · 交接钥匙/)
    .waitFor();
  assert.deepEqual(
    (await read("/api/notices")).map((n) => n.title),
    ["检查打印机", "交接钥匙"],
  );
  assert.equal(
    await page
      .getByRole("log")
      .getByText(/提醒时间到了 · 交接钥匙/)
      .count(),
    1,
  );
  await page.screenshot({ path: "dist/xiaoming-mobile-reminder.png" });
  assert.match(await chat("帮我记一下，明天下午交离散数学作业，上午提醒我一下。"), /几点提醒/);
  await page.reload();
  assert.match(await chat("九点吧。"), /09:00/);
  const assignment = (await read("/api/tasks")).filter((t) => t.title === "交离散数学作业");
  assert.equal(assignment.length, 1);
  assert.equal(assignment[0].dueDate, day(1));
  assert.ok(assignment[0].remindAt > Date.now());
  await page.setViewportSize({ width: 1280, height: 850 });
  await panel.getByText("交离散数学作业", { exact: true }).waitFor();
  await page.getByRole("textbox", { name: "消息" }).blur();
  await page.screenshot({ path: "dist/xiaoming-followup.png" });
  evidence.push({
    filters: 6,
    sorted: true,
    reminders: await read("/api/notices"),
    tasks: await read("/api/tasks"),
  });
  mkdirSync("dist", { recursive: true });
  writeFileSync(
    "dist/final-windows-smoke-" + (live ? "live" : "offline") + ".json",
    JSON.stringify({ mode: live ? "DeepSeek" : "fixture", evidence }, null, 2),
  );
  console.log("通过：无模型、重复启动、刷新、重启接续澄清、丢回执重试、二次重启重放及实际清单。");
} finally {
  await browser?.close();
  await stop();
  await new Promise((r) => fixture.close(r));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
