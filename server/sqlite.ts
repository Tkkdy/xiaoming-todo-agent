import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createJsonTaskStore, type Task, type TaskStore } from "./task-store.ts";

import type { PendingRequest } from "./agent.ts";

export interface Turn {
  requestId: string;
  content: string;
  reply: string;
  timeZone: string;
}
export function openRepository(directory: string, legacy = join(directory, "tasks.json")) {
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, "xiaoming.sqlite"));
  function transaction<T>(work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
    transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS turns(seq INTEGER PRIMARY KEY, requestId TEXT UNIQUE NOT NULL, content TEXT NOT NULL, reply TEXT NOT NULL, timeZone TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS notices(id INTEGER PRIMARY KEY, afterTurn INTEGER NOT NULL, title TEXT NOT NULL, scheduled INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS migrations(version INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS pending_request(singleton INTEGER PRIMARY KEY CHECK(singleton=1), payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS deleted_tasks(id TEXT PRIMARY KEY,title TEXT NOT NULL);
        CREATE TRIGGER IF NOT EXISTS remember_deleted_task AFTER DELETE ON tasks BEGIN
          INSERT OR REPLACE INTO deleted_tasks(id,title) VALUES(old.id,json_extract(old.payload,'$.title')); END;`);
      if (!db.prepare("SELECT 1 FROM migrations WHERE version=1").get()) {
        const insert = db.prepare("INSERT INTO tasks VALUES (?,?)");
        for (const task of createJsonTaskStore(legacy).list())
          insert.run(task.id, JSON.stringify(task));
        db.exec("INSERT INTO migrations VALUES (1)");
      }
      if (!db.prepare("SELECT 1 FROM migrations WHERE version=2").get()) {
        const insert = db.prepare("INSERT OR IGNORE INTO deleted_tasks VALUES(?,?)");
        for (const row of db
          .prepare("SELECT seq,reply FROM turns WHERE reply LIKE '%已删除「%'")
          .iterate()) {
          if (String(row.reply).startsWith("清单暂未改动。")) continue;
          for (const m of String(row.reply).matchAll(/^已删除「([^「」\n]+)」。$/gmu))
            insert.run("legacy-" + row.seq + "-" + m.index, m[1]);
        }
        db.exec("INSERT INTO migrations VALUES(2)");
      }
    });
  } catch (error) {
    db.close();
    throw error;
  }
  const tasks: TaskStore = {
    list: () =>
      db
        .prepare("SELECT payload FROM tasks ORDER BY rowid")
        .all()
        .map((row) => JSON.parse(String(row.payload)) as Task),
    create(title, dueDate) {
      const task = { id: randomUUID(), title, done: false, ...(dueDate ? { dueDate } : {}) };
      db.prepare("INSERT INTO tasks VALUES (?,?)").run(task.id, JSON.stringify(task));
      return task;
    },
    update(id, changes) {
      return tasks.transact(() => {
        const row = db.prepare("SELECT payload FROM tasks WHERE id=?").get(id);
        if (!row) return undefined;
        const task = { ...JSON.parse(String(row.payload)), ...changes } as Task;
        if (task.done) delete task.remindAt;
        db.prepare("UPDATE tasks SET payload=? WHERE id=?").run(JSON.stringify(task), id);
        return task;
      });
    },
    remove: (id) => Boolean(db.prepare("DELETE FROM tasks WHERE id=?").run(id).changes),
    transact(work) {
      db.exec("SAVEPOINT task_edit");
      try {
        const result = work(tasks);
        db.exec("RELEASE task_edit");
        return result;
      } catch (error) {
        db.exec("ROLLBACK TO task_edit; RELEASE task_edit");
        throw error;
      }
    },
  };
  function history(limit = -1): Turn[] {
    return db
      .prepare(
        "SELECT requestId,content,reply,timeZone FROM (SELECT * FROM turns ORDER BY seq DESC LIMIT ?) ORDER BY seq",
      )
      .all(limit) as unknown as Turn[];
  }
  return {
    tasks,
    history,
    notices: () => db.prepare("SELECT * FROM notices ORDER BY id").all(),
    deliverDue(now: number) {
      const due = db.prepare(
        "SELECT id,json_extract(payload,'$.title') title,json_extract(payload,'$.remindAt') scheduled FROM tasks WHERE json_extract(payload,'$.done')=0 AND json_extract(payload,'$.remindAt')<=? ORDER BY scheduled,rowid",
      );
      if (!due.get(now)) return;
      transaction(() => {
        for (const task of due.all(now)) {
          db.prepare(
            "INSERT INTO notices(afterTurn,title,scheduled) SELECT count(*),?,? FROM turns",
          ).run(task.title, task.scheduled);
          db.prepare("UPDATE tasks SET payload=json_remove(payload,'$.remindAt') WHERE id=?").run(
            task.id,
          );
        }
      });
    },
    getPending(): PendingRequest | undefined {
      const row = db.prepare("SELECT payload FROM pending_request WHERE singleton=1").get();
      return row ? JSON.parse(String(row.payload)) : undefined;
    },
    setPending(value?: PendingRequest) {
      if (value)
        db.prepare("INSERT OR REPLACE INTO pending_request VALUES(1,?)").run(JSON.stringify(value));
      else db.exec("DELETE FROM pending_request");
    },
    deletedTitles(): string[] {
      return db
        .prepare("SELECT DISTINCT title FROM deleted_tasks")
        .all()
        .map((r) => String(r.title));
    },
    transaction,
    close: () => db.close(),
    receipt: (id: string) => {
      const row = db
        .prepare("SELECT requestId,content,reply,timeZone FROM turns WHERE requestId=?")
        .get(id);
      return row ? ({ ...row } as unknown as Turn) : undefined;
    },
    append: (turn: Turn) =>
      db
        .prepare("INSERT INTO turns(requestId,content,reply,timeZone) VALUES (?,?,?,?)")
        .run(turn.requestId, turn.content, turn.reply, turn.timeZone),
  };
}
export type Repository = ReturnType<typeof openRepository>;
