import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createSession } from "./session.ts";
import { openRepository } from "./sqlite.ts";

test("旧 JSON 只导入一次，扩展字段保留", () => {
  const dir = mkdtempSync(join(tmpdir(), "xiaoming-import-"));
  const item = { id: "a", title: "旧记录", done: false, priority: 3 };
  const file = join(dir, "tasks.json");
  writeFileSync(file, JSON.stringify([item]));
  try {
    let repo = openRepository(dir);
    try {
      assert.deepEqual(repo.tasks.list(), [item]);
      repo.tasks.remove("a");
    } finally {
      repo.close();
    }
    repo = openRepository(dir);
    try {
      assert.deepEqual(repo.tasks.list(), []);
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), [item]);
    } finally {
      repo.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("并发重发、提交后重启、相同文字的新消息和 ID 冲突", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xiaoming-replay-"));
  let repo = openRepository(dir);
  let calls = 0;
  const decide = async () => {
    calls++;
    return { steps: [{ action: "create", title: "买邮票", source: "买邮票" }] };
  };
  const input = { requestId: "one", content: "买邮票", timeZone: "Asia/Shanghai" };
  try {
    let session = createSession(repo, decide);
    const [first, second] = await Promise.all([session.submit(input), session.submit(input)]);
    assert.deepEqual(first, second);
    assert.equal(calls, 1);
    const tasks = repo.tasks.list();
    assert.equal(tasks.length, 1);
    repo.close();
    repo = openRepository(dir);
    session = createSession(repo, decide);
    assert.deepEqual(await session.submit(input), first);
    assert.deepEqual(repo.tasks.list(), tasks);
    assert.equal(session.history().length, 1);
    assert.equal(calls, 1);
    await assert.rejects(session.submit({ ...input, content: "另一件事" }), { status: 409 });
    await session.submit({ ...input, requestId: "two" });
    assert.equal(calls, 2);
    assert.equal(repo.tasks.list().length, 2);
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("会话回执写盘失败，撤销已执行的任务；原请求可安全再投", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xiaoming-fail-"));
  const repo = openRepository(dir);
  const control = new DatabaseSync(join(dir, "xiaoming.sqlite"));
  try {
    const session = createSession(repo, async () => ({
      steps: [{ action: "create", source: "取件", title: "取件" }],
    }));
    const input = { requestId: "retry", content: "取件" };
    control.exec(
      "CREATE TRIGGER fail BEFORE INSERT ON turns BEGIN SELECT RAISE(ABORT,'test'); END",
    );
    await assert.rejects(session.submit(input));
    assert.deepEqual(repo.tasks.list(), []);
    assert.deepEqual(session.history(), []);
    control.exec("DROP TRIGGER fail");
    await session.submit(input);
    assert.equal(repo.tasks.list().length, 1);
    assert.equal(session.history().length, 1);
  } finally {
    control.close();
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
