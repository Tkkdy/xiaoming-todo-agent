import { useState } from "react";
export interface Item {
  id: string;
  title: string;
  done: boolean;
  dueDate?: string | null;
  remindAt?: number;
}
const filters = ["全部", "未完成", "今天到期", "即将到期", "已逾期", "已完成"];
export function TaskPanel({ tasks, open }: { tasks: Item[] | null; open: boolean }) {
  const [filter, setFilter] = useState("全部");
  const fmt = new Intl.DateTimeFormat("sv-SE", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const now = new Date(),
    today = fmt.format(now);
  now.setDate(now.getDate() + 7);
  const horizon = fmt.format(now);
  const visible = (tasks ?? [])
    .filter((t) => {
      switch (filter) {
        case "未完成":
          return !t.done;
        case "已完成":
          return t.done;
        case "今天到期":
          return !t.done && t.dueDate === today;
        case "即将到期":
          return !t.done && t.dueDate && t.dueDate > today && t.dueDate <= horizon;
        case "已逾期":
          return !t.done && t.dueDate && t.dueDate < today;
        default:
          return true;
      }
    })
    .sort((a, b) =>
      (a.dueDate || "~").localeCompare(b.dueDate || "~", "en", { ignorePunctuation: false }),
    );
  return (
    <aside aria-label="实际清单" className={open ? "open" : ""}>
      <h2>
        我的待办 <small>{tasks?.length ?? "…"}</small>
      </h2>
      <nav aria-label="清单筛选">
        {filters.map((f) => (
          <button key={f} aria-pressed={f === filter} onClick={() => setFilter(f)}>
            {f}
          </button>
        ))}
      </nav>
      <div className="task-scroll">
        {[true, false].map((dated) => {
          const rows = visible.filter((t) => Boolean(t.dueDate) === dated);
          return (
            rows.length > 0 && (
              <section key={String(dated)}>
                <h3>{dated ? "按截止日期" : "无截止日期"}</h3>
                <ul>
                  {rows.map((t) => (
                    <li key={t.id} className={t.done ? "done" : ""}>
                      <span className="check" aria-label={t.done ? "已完成" : "未完成"}>
                        {t.done ? "✓" : ""}
                      </span>
                      <div>
                        <b>{t.title}</b>
                        {t.dueDate && (
                          <small className={!t.done && t.dueDate < today ? "late" : ""}>
                            {t.dueDate === today ? "今天" : t.dueDate}到期
                          </small>
                        )}
                        {t.remindAt && (
                          <small className="bell">
                            提醒 ·{" "}
                            {new Intl.DateTimeFormat("zh-CN", {
                              month: "short",
                              day: "numeric",
                              hour: "2-digit",
                              minute: "2-digit",
                            }).format(t.remindAt)}
                          </small>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            )
          );
        })}
        {!visible.length && (
          <p className="empty">
            {tasks === null
              ? "正在读取清单…"
              : filter === "全部"
                ? "清单还是空的。"
                : "没有符合条件的待办。"}
          </p>
        )}
      </div>
    </aside>
  );
}
