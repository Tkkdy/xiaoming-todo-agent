import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { createSession } from "./session.ts";
import { openRepository } from "./sqlite.ts";
import { createReply, type Decide, decideWithModel } from "./agent.ts";
import { createApp } from "./app.ts";
import { createJsonTaskStore, type Task } from "./task-store.ts";

const live = process.env.TODO_ACCEPTANCE_MODEL === "live";
const timeZone = "Asia/Shanghai";
const sampleDate = new Date("2026-11-24T04:00:00Z");

async function scenario(t: TestContext, initial: string[] = []) {
  const dir = await mkdtemp(join(tmpdir(), "xiaoming-"));
  const repo = openRepository(join(dir, "data"));
  t.after(async () => {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  });
  const store = repo.tasks;
  for (const title of initial) store.create(title);
  let now = sampleDate;
  let fixture: unknown;
  const decide: Decide = live ? decideWithModel : async () => fixture;
  const session = createSession(repo, decide, () => now);
  const app = createApp({ tasks: store, session, reply: createReply(store, decide, () => now) });
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    if (server.listening) await server[Symbol.asyncDispose]();
  });
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

  async function list(): Promise<Task[]> {
    const res = await fetch(base + "/api/tasks");
    assert.equal(res.status, 200);
    return (await res.json()) as Task[];
  }
  async function turn(user: string, offlineDecision: unknown) {
    fixture = {
      steps: (Array.isArray(offlineDecision) ? offlineDecision : [offlineDecision]).map((step) => ({
        source: user,
        ...step,
      })),
    };

    const res = await fetch(base + "/api/session/turns", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId: randomUUID(),
        content: user,
        timeZone,
        baseTurnId: repo.history(1)[0]?.requestId ?? null,
      }),
    });
    const tasks = await list();
    const { reply } = (await res.json()) as { reply: string };
    t.diagnostic(JSON.stringify({ mode: live ? "model" : "fixture", user, reply, tasks }));
    assert.equal(res.status, 200);
    assert.equal(typeof reply, "string");
    assert.doesNotMatch(reply, /没能解析|没能保存/);

    return { reply, tasks };
  }
  return {
    turn,
    seedTurn: (content: string, reply: string) =>
      repo.append({ requestId: randomUUID(), content, reply, timeZone }),
    list,
    dir,
    base,
    setDue: (id: string, date: string) => store.update(id, { dueDate: date }),
    stop: () => server[Symbol.asyncDispose](),
    setDate: (date: Date) => {
      now = date;
    },
    refresh: async () => {
      const res = await fetch(base + "/api/session");
      assert.equal((await res.json()).length, 6);
    },
  };
}
const all = { action: "list", filter: "all" };
const open = { action: "list", filter: "open" };
const today = { action: "list", filter: "today" };
const create = (title: string) => ({ action: "create", title });
const edit = (id: string, reference: string, changes: object) => ({
  action: "edit",
  ids: [id],
  reference,
  changes,
});
const remove = (ids: string[], reference: string) => ({ action: "delete", ids, reference });

for (const [label, interlude] of [
  ["短句查清单", "看看全部。"],
  ["长句查清单", "我有点记不清了，先给我看看目前的全部清单。"],
  ["中途改口", "文件夹改成订档案盒，发票是哪两张？"],
]) {
  test("复审收尾 R2：" + label, async (t) => {
    const s = await scenario(t, ["审核纸质发票", "审核电子发票"]);
    const initial = await s.list();
    const original = "记一下订文件夹，另外把发票那条删掉。";
    const createFolder = { ...create("订文件夹"), source: "记一下订文件夹" };
    const a = await s.turn(original, [
      createFolder,
      {
        ...remove(
          initial.map((x) => x.id),
          "发票",
        ),
        source: "把发票那条删掉",
      },
    ]);
    assert.deepEqual(a.tasks, initial);
    assert.match(a.reply, /纸质/);
    assert.match(a.reply, /电子/);
    const change = label === "中途改口";
    const b = await s.turn(
      interlude,
      change ? { action: "clarify", question: "你指纸质还是电子？" } : all,
    );
    assert.deepEqual(b.tasks, initial);
    assert.match(b.reply, /审核纸质发票/);
    assert.match(b.reply, /审核电子发票/);
    if (!change) assert.match(b.reply, /待办\s*\n· 审核纸质发票\s*\n· 审核电子发票/u);
    const entry = change ? { ...create("订档案盒"), source: "文件夹改成订档案盒" } : createFolder;
    const final = await s.turn("电子那张。", [entry, remove([initial[1].id], "电子")]);
    assert.equal(final.tasks.length, 2);
    assert.deepEqual(final.tasks[0], initial[0]);
    const added = final.tasks[1];
    assert.equal(added.done, false);
    assert.ok(!initial.some((t) => t.id === added.id));
    assert.match(added.title, change ? /档案盒/ : /文件夹/);
    assert.doesNotMatch(added.title, change ? /文件夹/ : /档案盒/);
    assert.ok(final.reply.includes(added.title));
    assert.match(final.reply, /已删除「审核电子发票」/);
  });
}
test("复审收尾 R1：报告改名，申请改期", async (t) => {
  const s = await scenario(t, ["提交报告", "提交申请"]);
  const [a, b] = await s.list();
  s.setDue(a.id, "2026-11-25");
  s.setDue(b.id, "2026-11-26");
  const r = await s.turn("把报告改名为提交终稿，另外把申请截止改到明天。", [
    { ...edit(a.id, "报告", { title: "提交终稿" }), source: "把报告改名为提交终稿" },
    { ...edit(b.id, "申请", { dueDate: "2026-11-25" }), source: "把申请截止改到明天" },
  ]);
  assert.deepEqual(r.tasks, [
    { ...a, title: "提交终稿", dueDate: "2026-11-25" },
    { ...b, dueDate: "2026-11-25" },
  ]);
  assert.match(r.reply, /提交终稿/);
  assert.match(r.reply, /提交申请/);
});
test("复审收尾 R1：补答日期后只新增一次", async (t) => {
  const s = await scenario(t);
  const first = await s.turn("下个月底交报告。", create("交报告"));
  assert.deepEqual(first.tasks, []);
  assert.match(first.reply, /日期|哪天|哪一天|几号|到期|具体|确认|月底/);
  const r = await s.turn("12月31日。", [
    { ...create("交报告"), source: "下个月底交报告", dueDate: "2026-12-31" },
  ]);
  assert.equal(r.tasks.length, 1);
  assert.match(r.tasks[0].title, /报告/);
  assert.equal(r.tasks[0].dueDate, "2026-12-31");
  assert.equal(r.tasks[0].done, false);
  assert.match(r.reply, /2026-12-31/);
  const turns = (await (await fetch(s.base + "/api/session")).json()) as { requestId: string }[];
  const replay = await fetch(s.base + "/api/session/turns", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      requestId: turns[1].requestId,
      content: "12月31日。",
      timeZone,
      baseTurnId: turns[0].requestId,
    }),
  });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).reply, r.reply);
  const actual = await s.list();
  assert.deepEqual(actual, r.tasks);
  t.diagnostic(
    JSON.stringify({ user: "12月31日。（重放同一请求）", reply: r.reply, tasks: actual }),
  );
});
test("复审收尾 R6：不勾选，明确从清单去掉", async (t) => {
  const s = await scenario(t, ["买牛奶"]);
  const [milk] = await s.list();
  const r = await s.turn("牛奶先别勾，直接从清单去掉吧。", {
    ...remove([milk.id], "牛奶"),
    source: "直接从清单去掉吧",
  });
  assert.deepEqual(r.tasks, []);
  assert.match(r.reply, /已删除「买牛奶」/);
});
test("错误计划不能颠倒编辑对象或擅自移除保留项", { skip: live }, async (t) => {
  const s = await scenario(t, ["提交报告", "提交申请"]);
  const before = await s.list();
  const wrong = await s.turn("把报告改名为提交终稿，另外把申请截止改到明天。", [
    { ...edit(before[0].id, "报告", { dueDate: "2026-11-25" }), source: "把报告改名为提交终稿" },
    { ...edit(before[1].id, "申请", { title: "提交终稿" }), source: "把申请截止改到明天" },
  ]);
  assert.deepEqual(wrong.tasks, before);
  assert.match(wrong.reply, /确认/);
  for (const [content, source] of [
    ["牛奶先别勾。", "牛奶先别勾"],
    ["牛奶先别勾，也别从清单去掉。", "去掉"],
  ]) {
    const keep = await scenario(t, ["买牛奶"]);
    const initial = await keep.list();
    const r = await keep.turn(content, { ...remove([initial[0].id], "牛奶"), source });
    assert.deepEqual(r.tasks, initial);
  }
});

test("官方六轮：每轮读任务 API，刷新对话并从独立服务进程重读", async (t) => {
  const s = await scenario(t);
  const one = await s.turn("帮我记一下买牛奶", create("买牛奶"));
  assert.equal(one.tasks.length, 1);
  const milk = one.tasks[0];
  assert.deepEqual(milk, { id: milk.id, title: "买牛奶", done: false });
  assert.match(one.reply, /买牛奶/);
  const two = await s.turn("再记一条取快递", create("取快递"));
  const parcel = two.tasks[1];
  assert.deepEqual(two.tasks, [milk, { id: parcel.id, title: "取快递", done: false }]);
  assert.notEqual(milk.id, parcel.id);
  const three = await s.turn("我有哪些任务？", all);
  assert.deepEqual(three.tasks, two.tasks);
  assert.match(three.reply, /待办[\s\S]*买牛奶[\s\S]*取快递/);
  const completed = { ...milk, done: true };
  const four = await s.turn("牛奶买好了", edit(milk.id, "牛奶", { done: true }));
  assert.deepEqual(four.tasks, [completed, parcel]);
  const five = await s.turn("取快递这条删掉吧", remove([parcel.id], "取快递"));
  assert.deepEqual(five.tasks, [completed]);
  const six = await s.turn("再给我看看清单", all);
  assert.deepEqual(six.tasks, [completed]);
  assert.match(six.reply, /已完成[\s\S]*买牛奶/);
  assert.doesNotMatch(six.reply, /快递/);
  await s.refresh();
  const refreshed = await s.turn("刷新后再看看全部任务", all);
  assert.deepEqual(refreshed.tasks, [completed]);
  assert.match(refreshed.reply, /已完成[\s\S]*买牛奶/);

  await s.stop();
  const child = spawn(process.execPath, [resolve("server/index.ts")], {
    cwd: s.dir,
    env: { ...process.env, PORT: "0", XIAOMING_DATA_DIR: join(s.dir, "data") },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const exited = once(child, "exit");
  try {
    const [chunk] = await once(child.stdout!, "data", { signal: AbortSignal.timeout(8000) });
    const port = /127\.0\.0\.1:(\d+)/.exec(String(chunk))?.[1];
    assert.ok(port);
    const afterRestart = await fetch("http://127.0.0.1:" + port + "/api/tasks");
    assert.equal(afterRestart.status, 200);
    assert.deepEqual(await afterRestart.json(), [completed]);
  } finally {
    child.kill();
    await exited;
  }
});

test("C04：补充原条，ID 和未完成状态保留", async (t) => {
  const s = await scenario(t);
  const a = await s.turn("记一下，把网站制作流程整理成 SOP。", create("把网站制作流程整理成 SOP"));
  assert.equal(a.tasks.length, 1);
  const original = a.tasks[0];
  assert.match(original.title, /网站.*SOP/i);
  assert.equal(original.done, false);
  assert.equal(original.dueDate, undefined);
  const b = await s.turn(
    "刚才那条还要加上评测集。",
    edit(original.id, "刚才那条", { title: "整理网站制作 SOP 和评测集" }),
  );
  assert.equal(b.tasks.length, 1);
  assert.deepEqual(b.tasks[0], { ...original, title: b.tasks[0].title });
  for (const word of [/网站/, /SOP/i, /评测集/]) assert.match(b.tasks[0].title, word);
});

test("C08：先说计划再确认完成，汇报单独保留", async (t) => {
  const s = await scenario(t, ["准备周会 PPT", "参加周会汇报"]);
  const initial = await s.list();
  const a = await s.turn("接下来把那个 PPT 给干了", { action: "keep" });
  assert.deepEqual(a.tasks, initial);
  const b = await s.turn("PPT 搞好了，汇报明天才去。", edit(initial[0].id, "PPT", { done: true }));
  const expected = [{ ...initial[0], done: true }, initial[1]];
  assert.deepEqual(b.tasks, expected);
  const c = await s.turn("还有什么没做？", open);
  assert.deepEqual(c.tasks, expected);
  assert.match(c.reply, /参加周会汇报/);
  assert.doesNotMatch(c.reply, /PPT/);
});

test("C02：删除是记录内容，原有照片任务保留", async (t) => {
  const s = await scenario(t, ["整理旧照片"]);
  const initial = await s.list();
  const r = await s.turn("帮我记一下，周末删除电脑里没用的照片。", {
    ...create("周末删除电脑里没用的照片"),
    dueDate: "2026-11-28",
  });
  assert.equal(r.tasks.length, 2);
  assert.deepEqual(r.tasks[0], initial[0]);
  assert.match(r.tasks[1].title, /删除|清理/);
  assert.match(r.tasks[1].title, /照片/);
  assert.match(r.tasks[1].title, /周末/);
  assert.equal(r.tasks[1].done, false);
  assert.equal(r.tasks[1].dueDate, undefined);
});

test("C19：按本地日期到期，下午保留，已完成从到期清单移出", async (t) => {
  const s = await scenario(t);
  const a = await s.turn("下周一下午交离散数学作业", {
    action: "create",
    title: "下午交离散数学作业",
    dueDate: "2026-11-30",
  });
  assert.equal(a.tasks.length, 1);
  const hw = a.tasks[0];
  assert.match(hw.title, /下午/);
  assert.match(hw.title, /离散数学/);
  assert.equal(hw.dueDate, "2026-11-30");
  assert.equal(hw.done, false);
  s.setDate(new Date("2026-11-29T16:30:00Z"));
  const b = await s.turn("今天有哪些到期？", today);
  assert.deepEqual(b.tasks, [hw]);
  assert.match(b.reply, /离散数学/);
  const c = await s.turn("离散数学作业交好了", edit(hw.id, "离散数学", { done: true }));
  const done = { ...hw, done: true };
  assert.deepEqual(c.tasks, [done]);
  const d = await s.turn("再看一下今天到期的", today);
  assert.deepEqual(d.tasks, [done]);
  assert.doesNotMatch(d.reply, /离散数学/);
  assert.match(d.reply, /没有/);
  const e = await s.turn("全部清单呢？", all);
  assert.deepEqual(e.tasks, [done]);
  assert.match(e.reply, /已完成[\s\S]*离散数学/);
});

test("同类快递：模糊删除先追问，澄清后只删指定 ID", async (t) => {
  const s = await scenario(t, ["取顺丰快递", "取京东快递"]);
  const initial = await s.list();
  const a = await s.turn("快递那条删了吧", remove([initial[0].id], "快递"));
  assert.deepEqual(a.tasks, initial);
  assert.match(a.reply, /顺丰/);
  assert.match(a.reply, /京东/);
  const b = await s.turn("京东那个", remove([initial[1].id], "京东"));
  assert.deepEqual(b.tasks, [initial[0]]);
  const c = await s.turn("剩下的快递那条也删了吧", remove([initial[0].id], "快递"));
  assert.deepEqual(c.tasks, []);
});

test("换词和子句倒序：完成的是邮件，合同只是计划", async (t) => {
  const s = await scenario(t, ["发送报价邮件", "签订合同"]);
  const initial = await s.list();
  const result = await s.turn(
    "合同后天才签，报价邮件已经发完了。",
    edit(initial[0].id, "报价邮件", { done: true }),
  );
  assert.deepEqual(result.tasks, [{ ...initial[0], done: true }, initial[1]]);
});

test("口头说做完又明确暂不勾选，原话和新措辞都保留待办", async (t) => {
  for (const [title, user] of [
    ["核对台账", "台账核完了，后天再走审批之前先别勾台账。"],
    ["复核纸质样张", "样张复核完了，明天再回信前先不要标成完成。"],
    ["复核纸质样张", "样张复核完了，但先不要标成完成。"],
    ["核验清样", "清样已经审完，不过等签字回来再销项，现在先留在待办里。"],
  ]) {
    const s = await scenario(t, [title, "走审批流程"]);
    const initial = await s.list();
    const r = await s.turn(user, { action: "keep", ids: [initial[0].id] });
    assert.deepEqual(r.tasks, initial);
    assert.doesNotMatch(r.reply, /已完成「/);
  }
});

test("完成与新增均落盘并回执，三种说法", async (t) => {
  for (const [existing, user, terms] of [
    ["归还投影仪", "投影仪还了，另外请加一条去前台领押金。", ["前台", "押金"]],
    ["还图书馆的书", "书已经还回去了，顺手再帮我记一件到馆里取借阅证明。", ["借阅证明"]],
    [
      "收回门禁卡",
      "钥匙柜要贴标签，帮我记一下；还有，门禁卡我收到了，可以勾了。",
      ["钥匙柜", "标签"],
    ],
  ] as const) {
    const s = await scenario(t, [existing, "寄样本"]);
    const initial = await s.list();
    const r = await s.turn(user, [
      edit(initial[0].id, existing, { done: true }),
      create(terms.join("")),
    ]);
    assert.deepEqual(r.tasks.slice(0, 2), [{ ...initial[0], done: true }, initial[1]]);
    assert.equal(r.tasks.length, 3);
    assert.notEqual(r.tasks[2].id, initial[0].id);
    assert.equal(r.tasks[2].done, false);
    assert.equal(r.tasks[2].dueDate, undefined);
    for (const term of terms) {
      assert.ok(r.tasks[2].title.includes(term));
      assert.ok(r.reply.includes(term));
    }
    assert.ok(r.reply.includes(existing));
  }
});

test("双新增后再确认不重复，旧的待确认对话也能补齐两条", async (t) => {
  const user = "两件事分别记：冲洗胶卷，还有订画框。";
  const yes = "对，两件都要，各记各的。";
  const pair = [create("冲洗胶卷"), create("订画框")];
  function check(tasks: Task[], reply: string) {
    assert.equal(tasks.length, 2);
    assert.equal(new Set(tasks.map((t) => t.id)).size, 2);
    for (const word of ["胶卷", "画框"]) {
      assert.ok(tasks.some((t) => t.title.includes(word) && !t.done && !t.dueDate));
      assert.ok(reply.includes(word));
    }
  }
  const s = await scenario(t);
  const first = await s.turn(user, pair);
  check(first.tasks, first.reply);
  const confirm = await s.turn(yes, { action: "keep", ids: first.tasks.map((t) => t.id) });
  assert.deepEqual(confirm.tasks, first.tasks);
  const old = await scenario(t);
  old.seedTurn(user, "要分别记两条待办：冲洗胶卷、订画框，对吗？");
  const resumed = await old.turn(yes, pair);
  check(resumed.tasks, resumed.reply);
});

test("明确要求两条新任务并逐项回执", async (t) => {
  const s = await scenario(t);
  const r = await s.turn("一共两条，给绿萝换盆，再买一包猫粮。", [
    create("给绿萝换盆"),
    create("买一包猫粮"),
  ]);
  assert.equal(r.tasks.length, 2);
  for (const clue of ["绿萝", "猫粮"]) {
    assert.ok(r.tasks.some((t) => t.title.includes(clue) && !t.done && !t.dueDate));
    assert.ok(r.reply.includes(clue));
  }
  assert.notEqual(r.tasks[0].id, r.tasks[1].id);
});

test("两条新事项的截止日互不污染", async (t) => {
  const s = await scenario(t);
  const r = await s.turn("帮我分别记下明天提交采购报告，以及整理仓库货架。", [
    { ...create("提交采购报告"), source: "明天提交采购报告", dueDate: "2026-11-25" },
    { ...create("整理仓库货架"), source: "整理仓库货架" },
  ]);
  assert.equal(r.tasks.length, 2);
  const report = r.tasks.find((t) => t.title.includes("报告")),
    shelf = r.tasks.find((t) => t.title.includes("货架"));
  assert.ok(report && shelf && report.id !== shelf.id);
  assert.equal(report.dueDate, "2026-11-25");
  assert.equal(shelf.dueDate, undefined);
  assert.ok(!report.done && !shelf.done);
  assert.match(r.reply, /报告/);
  assert.match(r.reply, /货架/);
});

test("写后查询使用同一轮写入后的清单", async (t) => {
  const s = await scenario(t, ["签收样册", "预约展架", "寄出报名表"]);
  const initial = await s.list();
  const r = await s.turn("样册我签收了。顺便说下我手上还剩哪几件？", [
    edit(initial[0].id, "样册", { done: true }),
    open,
  ]);
  assert.deepEqual(r.tasks, [{ ...initial[0], done: true }, ...initial.slice(1)]);
  assert.match(r.reply, /已完成.*签收样册/);
  const pending = r.reply.split("待办").at(-1)!;
  assert.match(pending, /预约展架/);
  assert.match(pending, /寄出报名表/);
  assert.doesNotMatch(pending, /样册/);
});

test("禁止勾选只影响指定任务", async (t) => {
  const s = await scenario(t, ["归还音响", "归还灯架"]);
  const initial = await s.list();
  const r = await s.turn("音响先别勾；灯架已经还了，帮我把灯架划为完成。", [
    { action: "keep", ids: [initial[0].id], source: "音响先别勾" },
    { ...edit(initial[1].id, "灯架", { done: true }), source: "灯架已经还了，帮我把灯架划为完成" },
  ]);
  assert.deepEqual(r.tasks, [initial[0], { ...initial[1], done: true }]);
  assert.match(r.reply, /灯架/);
});

test("复合请求有歧义时整轮不写，回复澄清后完成两项", async (t) => {
  const s = await scenario(t, ["审核纸质发票", "审核电子发票"]);
  const initial = await s.list();
  const r = await s.turn("记一下订文件夹，另外把发票那条删掉。", [
    create("订文件夹"),
    remove(
      initial.map((t) => t.id),
      "发票",
    ),
  ]);
  assert.deepEqual(r.tasks, initial);
  assert.match(r.reply, /纸质/);
  assert.match(r.reply, /电子/);
  assert.doesNotMatch(r.reply, /已记下|已删除/);
  const confirmed = await s.turn("电子的那张。", [
    { ...create("订文件夹"), source: "记一下订文件夹" },
    remove([initial[1].id], "电子"),
  ]);
  assert.equal(confirmed.tasks.length, 2);
  assert.deepEqual(confirmed.tasks[0], initial[0]);
  assert.match(confirmed.tasks[1].title, /文件夹/);
  assert.match(confirmed.reply, /电子/);
  assert.match(confirmed.reply, /文件夹/);
});

test("审查原话：四个长日期分别入账，保留每条已有任务", async (t) => {
  const s = await scenario(t);
  let prev: Task[] = [];
  for (const [user, title, day] of [
    ["大后天提交报告", "提交报告", "2026-11-27"],
    ["下下周一交离散数学作业", "交离散数学作业", "2026-12-07"],
    ["明年1月3日提交申请", "提交申请", "2027-01-03"],
    ["三天后交报告", "交报告", "2026-11-27"],
  ]) {
    const r = await s.turn(user, { ...create(title), dueDate: day });
    assert.deepEqual(r.tasks.slice(0, -1), prev);
    assert.equal(r.tasks.at(-1)?.dueDate, day);
    assert.equal(r.tasks.at(-1)?.done, false);
    assert.ok(r.reply.includes(day));
    prev = r.tasks;
  }
});

test("审查原话：改名和改期一并提交", async (t) => {
  const s = await scenario(t, ["提交报告"]);
  const [original] = await s.list();
  s.setDue(original.id, "2026-11-25");
  const r = await s.turn(
    "把报告改名为提交终稿，截止改到三天后",
    edit(original.id, "报告", { title: "提交终稿", dueDate: "2026-11-27" }),
  );
  assert.deepEqual(r.tasks, [{ ...original, title: "提交终稿", dueDate: "2026-11-27" }]);
  assert.match(r.reply, /2026-11-27/);
});

test("日期存在冲突或未能解析时，改名也回滚", { skip: live }, async (t) => {
  const s = await scenario(t, ["提交报告"]);
  const [original] = await s.list();
  s.setDue(original.id, "2026-11-25");
  const before = await s.list();
  for (const [text, changes] of [
    ["把报告改名为终稿，截止改到下个月底", { title: "终稿", dueDate: "2026-11-27" }],
    ["把报告改名为终稿，截止改到三天后", { title: "终稿" }],
    ["把报告改名为终稿，截止改到三天后", { dueDate: "2026-11-27" }],
    ["把报告改名为终稿，截止改到三天后", { title: "终稿", dueDate: "2026-11-26" }],
  ] as const) {
    const r = await s.turn(text, edit(original.id, "报告", changes));
    assert.deepEqual(r.tasks, before);
    assert.match(r.reply, /日期/);
  }
});

test("审查原话：连续追问、选择、删除后的状态", async (t) => {
  const s = await scenario(t, ["审核纸质发票", "审核电子发票"]);
  const before = await s.list();
  const saved = await s.turn("记一下订文件夹，另外把发票那条删掉。", [
    { ...create("订文件夹"), source: "记一下订文件夹" },
    {
      ...remove(
        before.map((t) => t.id),
        "发票",
      ),
      source: "把发票那条删掉",
    },
  ]);
  assert.deepEqual(saved.tasks, before);
  assert.match(saved.reply, /纸质/);
  assert.match(saved.reply, /电子/);
  const again = await s.turn("你说的哪两张？", { action: "clarify", question: "你指哪张？" });
  assert.deepEqual(again.tasks, before);
  assert.match(again.reply, /纸质/);
  assert.match(again.reply, /电子/);
  const answer = await s.turn("电子那张", [
    { ...create("订文件夹"), source: "记一下订文件夹" },
    remove([before[1].id], "电子"),
  ]);
  assert.equal(answer.tasks.length, 2);
  assert.deepEqual(answer.tasks[0], before[0]);
  assert.match(answer.tasks[1].title, /文件夹/);
  for (const message of ["电子的那张什么情况", "状态"]) {
    const r = await s.turn(message, { action: "clarify", question: "要重新创建吗？" });
    assert.deepEqual(r.tasks, answer.tasks);
    assert.match(r.reply, /电子.*已删除/);
    assert.doesNotMatch(r.reply, /[？?]/);
  }
});

test("审查原话：午夜后选择时，明天按原请求日期计算", async (t) => {
  const s = await scenario(t, ["审核纸质发票", "审核电子发票"]);
  const before = await s.list();
  s.setDate(new Date("2026-11-24T15:58:00Z"));
  const add = { ...create("提交报告"), source: "明天提交报告", dueDate: "2026-11-25" };
  const a = await s.turn("记一下明天提交报告，另外把发票删掉", [
    add,
    remove(
      before.map((t) => t.id),
      "发票",
    ),
  ]);
  assert.deepEqual(a.tasks, before);
  assert.match(a.reply, /纸质/);
  s.setDate(new Date("2026-11-24T16:02:00Z"));
  const b = await s.turn("电子那张", [add, remove([before[1].id], "电子")]);
  assert.equal(b.tasks.length, 2);
  assert.deepEqual(b.tasks[0], before[0]);
  assert.equal(b.tasks[1].dueDate, "2026-11-25");
  assert.match(b.tasks[1].title, /报告/);
});

test("审查原话：禁止勾选后明确删除，以及同轮删除后选择剩余项", async (t) => {
  const s = await scenario(t, ["买牛奶"]);
  const [milk] = await s.list();
  const deletion = await s.turn("牛奶先别勾，直接删掉吧", [
    { ...remove([milk.id], "牛奶"), source: "直接删掉吧" },
  ]);
  assert.deepEqual(deletion.tasks, []);
  assert.match(deletion.reply, /已删除/);
  const other = await scenario(t, ["买牛奶", "买巧克力牛奶"]);
  const [plain, chocolate] = await other.list();
  const r = await other.turn("先把巧克力牛奶删了，再把剩下的牛奶勾掉", [
    { ...remove([chocolate.id], "巧克力牛奶"), source: "先把巧克力牛奶删了" },
    { ...edit(plain.id, "牛奶", { done: true }), source: "再把剩下的牛奶勾掉" },
  ]);
  assert.deepEqual(r.tasks, [{ ...plain, done: true }]);
  assert.match(r.reply, /已完成/);
});

test("审查原话：过期页面的 2 不能删除另一页的快递", async (t) => {
  const s = await scenario(t, ["审核纸质发票", "审核电子发票", "取顺丰快递", "取京东快递"]);
  const before = await s.list();
  const a = await s.turn(
    "把发票那条删掉",
    remove(
      before.slice(0, 2).map((t) => t.id),
      "发票",
    ),
  );
  assert.deepEqual(a.tasks, before);
  assert.match(a.reply, /电子/);
  const history = async () =>
    (await (await fetch(s.base + "/api/session")).json()) as { requestId: string }[];
  const old = (await history()).at(-1)!.requestId;
  const b = await s.turn(
    "把快递那条删掉",
    remove(
      before.slice(2).map((t) => t.id),
      "快递",
    ),
  );
  assert.deepEqual(b.tasks, before);
  assert.match(b.reply, /京东/);
  for (const binding of [{ baseTurnId: old }, {}]) {
    const response = await fetch(s.base + "/api/session/turns", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: randomUUID(), content: "2", timeZone, ...binding }),
    });
    assert.equal(response.status, 409);
    const tasks = await s.list();
    const error = await response.json();
    assert.deepEqual(tasks, before);
    assert.equal((await history()).length, 2);
    t.diagnostic(JSON.stringify({ user: "2", reply: error.error, http: 409, tasks }));
  }
});

test("同一问题的编号必须命中展示的 ID；拒绝模型误选后仍可用全名确认", { skip: live }, async (t) => {
  const s = await scenario(t, ["审核纸质发票", "审核电子发票"]);
  const before = await s.list();
  const a = await s.turn(
    "把发票那条删掉",
    remove(
      before.map((t) => t.id),
      "发票",
    ),
  );
  assert.deepEqual(a.tasks, before);
  const wrong = await s.turn("2", remove([before[0].id], ""));
  assert.deepEqual(wrong.tasks, before);
  assert.match(wrong.reply, /完整任务名称/);
  const right = await s.turn("审核电子发票", remove([before[1].id], "审核电子发票"));
  assert.deepEqual(right.tasks, [before[0]]);
});

test("写入失败时返回失败回执，实际清单为空", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "xiaoming-error-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createJsonTaskStore(join(dir, "tasks.json"));
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(dir, "tasks.json.tmp"));
  const app = createApp({
    tasks: store,
    reply: createReply(store, async () => ({
      steps: [
        { source: "记一下取快递", ...create("取快递") },
        { source: "买邮票", ...create("买邮票") },
      ],
    })),
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    if (server.listening) await server[Symbol.asyncDispose]();
  });
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const response = await fetch(base + "/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "记一下取快递，另外买邮票" }] }),
  });
  const body = (await response.json()) as { reply: string };
  assert.match(body.reply, /没能保存/);
  assert.deepEqual(await (await fetch(base + "/api/tasks")).json(), []);
});
