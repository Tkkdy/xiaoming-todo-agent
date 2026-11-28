import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

import { dateSchema } from "./task-schema.ts";

const storedTask = z.looseObject({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
  remindAt: z.number().optional(),
  dueDate: dateSchema.nullable().optional(),
});
const taskList = z.array(storedTask);
export type Task = z.infer<typeof storedTask>;
type TaskChanges = Partial<Pick<Task, "title" | "done" | "dueDate" | "remindAt">>;

export interface TaskEditor {
  list(): Task[];
  create(title: string, dueDate?: string): Task;
  update(id: string, changes: TaskChanges): Task | undefined;
  remove(id: string): boolean;
}

export interface TaskStore extends TaskEditor {
  transact<T>(work: (draft: TaskEditor) => T): T;
}

export function createJsonTaskStore(filename: string): TaskStore {
  function list(): Task[] {
    if (!existsSync(filename)) return [];
    return taskList.parse(JSON.parse(readFileSync(filename, "utf8")));
  }

  // 同一服务进程内同步完成读写；替换文件前，原清单始终完整可读。
  function save(tasks: Task[]) {
    mkdirSync(dirname(filename), { recursive: true });
    const temporary = filename + ".tmp";
    writeFileSync(temporary, JSON.stringify(tasks, null, 2) + "\n");
    renameSync(temporary, filename);
  }

  function transact<T>(work: (draft: TaskEditor) => T): T {
    const tasks = list();
    let dirty = false;
    const result = work({
      list: () => tasks,
      create(title, dueDate) {
        const task = { id: randomUUID(), title, done: false, ...(dueDate ? { dueDate } : {}) };
        tasks.push(task);
        dirty = true;
        return task;
      },
      update(id, changes) {
        const task = tasks.find((t) => t.id === id);
        if (!task) return undefined;
        Object.assign(task, changes);
        dirty = true;
        return task;
      },
      remove(id) {
        const index = tasks.findIndex((t) => t.id === id);
        if (index < 0) return false;
        tasks.splice(index, 1);
        dirty = true;
        return true;
      },
    });
    if (dirty) save(tasks);
    return result;
  }

  return {
    list,
    transact,
    create: (title, dueDate) => transact((editor) => editor.create(title, dueDate)),
    update: (id, changes) => transact((editor) => editor.update(id, changes)),
    remove: (id) => transact((editor) => editor.remove(id)),
  };
}
