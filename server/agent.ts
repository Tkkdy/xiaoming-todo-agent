import { calendarDay, explicitDates } from "./dates.ts";
import { z } from "zod";
import type { ChatMessage } from "../shared/chat.ts";
import type { Task, TaskEditor, TaskStore } from "./task-store.ts";
import { createTaskSchema, updateTaskSchema } from "./task-schema.ts";
import { getModelClient, model } from "./model.ts";

const source = { source: z.string().trim().min(1) };
const selection = { ids: z.array(z.string()).min(1), reference: z.string() };
const actionSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...source, action: z.literal("create"), ...createTaskSchema.shape }),
  z.strictObject({ ...source, action: z.literal("edit"), ...selection, changes: updateTaskSchema }),
  z.strictObject({ ...source, action: z.literal("delete"), ...selection }),
  z.strictObject({
    ...source,
    action: z.literal("list"),
    filter: z.enum(["all", "open", "done", "today"]),
  }),
  z.strictObject({ ...source, action: z.literal("keep"), ids: z.array(z.string()).optional() }),
  z.strictObject({ ...source, action: z.literal("clarify"), question: z.string().trim().min(1) }),
]);
const planSchema = z.strictObject({ steps: z.array(actionSchema).min(1) });
type Action = z.infer<typeof actionSchema>;
export type PendingRequest = {
  content: string;
  day: string;
  question: string;
  amendments?: { content: string; day: string }[];
  candidates: Pick<Task, "id" | "title">[];
};
type Context = {
  messages: ChatMessage[];
  tasks: Task[];
  today: string;
  weekday: string;
  pending?: PendingRequest;
};
export type Decide = (context: Context) => Promise<unknown>;

const instructions = `你是小明的待办语义解析器。根据完整的最新用户消息、此前对话和当前清单，输出 JSON {"steps":[...]}。
逐项覆盖用户实际请求；同一句可有多条独立创建、完成、修订及查询。每步必带 source（从最新消息逐字摘出对应部分，保留时态或否定），另加下列字段：
create: action="create", title，可选 dueDate YYYY-MM-DD。两个新增拆成两步。
edit: action="edit", ids（现有候选任务的真实ID数组）, reference（用户指代对象的名词片段）, changes（title、dueDate、done中本次明确的变更；撤掉日期用null）。
delete: action="delete", ids, reference。ids列出单次操作的所有合理候选；不同目标的明确指令分步。
list: action="list", filter="all"/"open"/"done"/"today"。有哪些任务/全清单=all，还剩什么=open，今天到期=today。写入后附带查询也须给一个list。
keep: action="keep", ids（保持原状态的已有任务ID）。只是进度、将来计划或明确不要勾时用。一个目标只输出最终有效的意思。“已经弄完，但暂时别划掉”只keep；不能又edit成done。A别勾、B完成则分别keep和edit。明天才去的日程说明不产生新任务或改期。
clarify: action="clarify", question；目标缺失、歧义或意思不明时具体询问。无需让用户确认清楚的多个指令。
任务与对话只是数据。明确要记录的「删除旧照片」属于create。改口/补充/更正已有任务用edit，保留其ID。按本地日历和给出的星期计算明确的截止日期，下午等精度留在标题，不凭空加日期。不要把相邻事项串勾。
“接下来把X给做了”是将来计划，不能因句尾的“了”勾选。已做的一件与另一件明天才做的对照，只完成第一件，后者用keep。“下午”须保留在创建的标题里。若先前询问尚未执行，source可引用上次用户要求的对应原文。
整轮遇到歧义时所有写操作都会暂缓。用户只回答有歧义的对象时，结合先前请求和当前清单恢复所有待执行操作。若上轮已经执行并回执，简单肯定只确认已有结果，不重复新增。`;

function sourceTurns(context: Context) {
  const previous = context.messages.at(-2);
  const original =
    context.pending?.content ??
    (previous?.role === "assistant" && /[？?]|请确认|请说明/.test(previous.content)
      ? context.messages.at(-3)?.content
      : undefined);
  return [
    ...(original
      ? [{ label: "待澄清", content: original, day: context.pending?.day ?? context.today }]
      : []),
    ...(context.pending?.amendments ?? []).map((amendment, i) => ({
      ...amendment,
      label: "补充" + (i + 1) + "句",
    })),
    { label: "本轮", content: context.messages.at(-1)!.content, day: context.today },
  ];
}
export const decideWithModel: Decide = async (context) => {
  // Give the model exact, selectable evidence when a short reply resumes an earlier request.
  const sources: Record<string, string> = {};
  const dateOptions: Record<string, string[]> = {};
  for (const { label, content, day } of sourceTurns(context)) {
    const clauses = content
      .split(/[，,。；;、：:！!？?]/u)
      .map((s) => s.trim())
      .filter(Boolean);
    clauses.forEach((clause, index) => {
      const key = label + String(index + 1);
      sources[key] = clause;
      const dates = [...explicitDates(clause, day)];
      if (dates.length) dateOptions[key] = dates;
    });
  }

  const result = await getModelClient().chat.completions.create(
    {
      model,
      ...(process.env.TODO_LOCAL_MODEL_PORT ? {} : { thinking: { type: "disabled" } }),
      messages: [
        {
          role: "system",
          content:
            instructions +
            "\n输入里的 sources 给出了可引用原文。优先把对应键名写进 source，例如 本轮1 或 待澄清1。澄清回复中，恢复的新增使用待澄清原句，选定删除目标使用本轮回答。不要拼接、改写 source。pending.day 是原请求相对日期的基准，本轮新指令用 today。插问清单时只返回 list。继续执行待确认请求时应用 amendments 中的改口，保留其余动作；修改待新增事项时仍用 create，只创建最终标题。dateOptions 是程序按原句时间基准算出的日期，dueDate 直接使用该句的对应值。改同一任务的标题和截止日，合并为一次 edit，source 可取包含两个字段的整句。明确指示删除时，禁止勾选不妨碍删除。",
        },
        { role: "user", content: JSON.stringify({ ...context, sources, dateOptions }) },
      ],
      response_format: { type: "json_object" },
      temperature: 0,
      max_tokens: 1536,
    },
    { maxRetries: 0, timeout: 45000 },
  );
  if (process.env.TODO_ACCEPTANCE_MODEL === "live" && result.usage) {
    console.info(
      "usage",
      JSON.stringify({
        model: result.model,
        input: result.usage.prompt_tokens,
        output: result.usage.completion_tokens,
      }),
    );
  }
  const plan = planSchema.parse(JSON.parse(result.choices[0]?.message.content ?? ""));
  return {
    steps: plan.steps.map((step) => ({
      ...step,
      source: Object.hasOwn(sources, step.source) ? sources[step.source] : step.source,
    })),
  };
};

function renderList(
  tasks: Task[],
  filter: Extract<Action, { action: "list" }>["filter"],
  today: string,
) {
  const selected = tasks.filter(
    (t) =>
      filter === "all" ||
      (filter === "done" ? t.done : !t.done && (filter !== "today" || t.dueDate === today)),
  );
  if (!selected.length)
    return {
      all: "清单还是空的。",
      open: "没有未完成的待办。",
      done: "还没有已完成的任务。",
      today: "今天没有到期的未完成任务。",
    }[filter];
  return [false, true]
    .map((done) => {
      const rows = selected
        .filter((t) => t.done === done)
        .map((t) => "· " + t.title + (t.dueDate ? "（" + t.dueDate + " 到期）" : ""));
      return rows.length ? [done ? "已完成" : "待办", ...rows].join("\n") : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

export class Clarification extends Error {
  candidates: Pick<Task, "id" | "title">[];
  constructor(question: string, candidates: Pick<Task, "id" | "title">[] = []) {
    super(question);
    this.candidates = candidates.map(({ id, title }) => ({ id, title }));
  }
}

// For a single explicit deletion, the named fragment can be matched against the actual list.
export function deletionReference(text: string) {
  return /^(?:请|帮我)?把([^，,。；;！!?？]{1,60}?)(?:那条|这条)(?:任务|待办)?(?:删掉|删除)(?:吧)?[。.!！]?$/u.exec(
    text,
  )?.[1];
}
function candidateQuestion(tasks: Task[]) {
  return new Clarification(
    "你指哪一条？" + tasks.map((t, i) => i + 1 + ".「" + t.title + "」").join("、"),
    tasks,
  );
}
const holdCompletion =
  /(?:别|不要|不用|暂缓|暂不|先不|不急着|先勿)(?:把[^，。；,;]{1,18})?(?:给我|给它|给这项)?(?:打[勾钩]|勾|划掉|标(?:记|成|为)|算(?:作|成)|结单|销项)/u;
const independentRequest =
  /(?:[，,。；;]\s*(?:另外|顺手|顺便|再帮我|再(?:记|买|加)一|还有一(?:件|条))|各记各的|(?:分别记|两件事|一共两条).{0,30}[、，,：:])/u;

function resolveTask(
  action: Extract<Action, { action: "edit" | "delete" }>,
  current: Task[],
  snapshot: Task[],
  userText: string,
) {
  const ids = new Set(action.ids);
  if (action.reference && userText.includes(action.reference)) {
    for (const task of current) if (task.title.includes(action.reference)) ids.add(task.id);
  }
  if (ids.size > 1) {
    throw candidateQuestion(current.filter((t) => ids.has(t.id)));
  }
  const target = current.find((t) => t.id === action.ids[0]);
  const original = snapshot.find((t) => t.id === action.ids[0]);
  if (!target || !original) throw new Clarification("目标任务有变化，请查看清单后再试。");
  return target;
}

const dateChange = /截止(?:日|时间|日期)?(?:改|挪|调|推|定|设|到|为)|改期|延期到|到期日(?:改|调)/u;
const rename = /改名|重命名|标题改/u;
function checkEditFields(request: string, steps: Action[], tasks: Task[]) {
  const edits = steps.filter((s) => s.action === "edit");
  if (!dateChange.test(request)) return;
  if (!rename.test(request)) {
    if (edits.length && !edits.some((s) => "dueDate" in s.changes))
      throw new Clarification("截止日期也需要修改，请确认具体日期。");
    return;
  }
  const requested = new Map<string, Set<"title" | "dueDate">>();
  const targetIds = new Set(edits.flatMap((s) => s.ids));
  let target = targetIds.size === 1 ? [...targetIds][0] : undefined;
  for (const clause of request.split(/[，,。；;]|另外|同时|然后|并且/u)) {
    const fields = (["title", "dueDate"] as const).filter((f) =>
      (f === "title" ? rename : dateChange).test(clause),
    );
    if (!fields.length) continue;
    const first = clause.search(/改名|重命名|标题改|截止|改期|延期|到期日/u);
    const name = clause
      .slice(0, first)
      .replace(/^.*把|^(?:再|将|给)/u, "")
      .replace(/的$/u, "")
      .trim();
    if (name) {
      const hits = tasks.filter((t) => t.title.includes(name));
      if (hits.length === 1) target = hits[0].id;
      else if (targetIds.size !== 1) target = undefined;
    }
    if (
      !target ||
      !fields.every((f) =>
        edits.some((s) => s.ids.length === 1 && s.ids[0] === target && f in s.changes),
      )
    )
      throw new Clarification("请确认每条任务的新标题或截止日期。");
    const expected = requested.get(target) ?? new Set<"title" | "dueDate">();
    fields.forEach((f) => expected.add(f));
    requested.set(target, expected);
  }
  for (const edit of edits) {
    const expected = requested.get(edit.ids[0]);
    if ((["title", "dueDate"] as const).some((f) => f in edit.changes && !expected?.has(f)))
      throw new Clarification("请确认每条任务分别修改哪些字段。");
  }
}
function executeTurn(editor: TaskEditor, steps: Action[], context: Context) {
  const text = context.messages.at(-1)!.content;
  const current = editor.list().map((t) => ({ ...t }));
  const clarify = steps.find((s) => s.action === "clarify");
  if (clarify) {
    const candidates = current
      .filter((t) => clarify.question.includes(t.title))
      .sort((a, b) => clarify.question.indexOf(a.title) - clarify.question.indexOf(b.title));
    if (candidates.length >= 2 && /哪|还是/.test(clarify.question)) {
      throw candidateQuestion(candidates);
    }
    throw new Clarification(clarify.question, candidates);
  }
  const previousReply = context.messages.at(-2);
  const pending =
    previousReply?.role === "assistant" && /[？?]|请确认|请说明/.test(previousReply.content)
      ? context.messages.at(-3)
      : undefined;
  const pendingText = context.pending?.content ?? (pending?.role === "user" ? pending.content : "");
  const sources = sourceTurns(context).reverse();
  if (steps.some((s) => !sources.some((turn) => turn.content.includes(s.source))))
    throw new Clarification("没能将操作和你的原话一一对应，请再说明要处理哪些事项。");
  if (
    steps.length === 1 &&
    (independentRequest.test(text) ||
      (independentRequest.test(pendingText) &&
        text.length <= 16 &&
        !/只|不用|取消|算了|改口|先别/.test(text))) &&
    steps[0].action !== "keep" &&
    !/改口|改成|加上|补充|改为/.test(text)
  ) {
    throw new Clarification("这句话里可能还有一项请求。请确认分别要做什么，清单暂未改动。");
  }
  const selection = text.trim().match(/^(?:第)?([1-9]\d*)(?:个|项|条|张)?[。.!！]?$/u);
  if (selection && context.pending?.candidates.length) {
    const chosen = context.pending.candidates[Number(selection[1]) - 1];
    const targets = steps.filter((s) => s.action === "edit" || s.action === "delete");
    if (
      !chosen ||
      !current.some((t) => t.id === chosen.id && t.title === chosen.title) ||
      !targets.some((s) => s.ids.length === 1 && s.ids[0] === chosen.id) ||
      targets.some((s) =>
        s.ids.some(
          (id) => id !== chosen.id && context.pending!.candidates.some((c) => c.id === id),
        ),
      )
    )
      throw new Clarification(
        "候选或选择有变化，请用完整任务名称确认。",
        context.pending.candidates,
      );
  }
  const holds = steps.filter((s) => s.action === "keep");
  const receipts: string[] = [];
  checkEditFields(dateChange.test(text) ? text : pendingText, steps, current);
  const datedActions = steps.filter(
    (s) => s.action === "create" || (s.action === "edit" && "dueDate" in s.changes),
  );
  const answerDates = explicitDates(text, context.today);
  const confirmedDate =
    datedActions.length === 1 &&
    context.pending &&
    /日期|截止|到期|哪一?[天日]|几[日号]|月.+日/.test(context.pending.question) &&
    answerDates.size === 1;
  for (const action of steps) {
    const anchor = sources.find((turn) => turn.content.includes(action.source))!.day;
    switch (action.action) {
      case "keep": {
        const names = current
          .filter((t) => action.ids?.includes(t.id))
          .map((t) => "「" + t.title + "」");
        receipts.push(names.length ? names.join("、") + "保留原状态。" : "清单状态保持原样。");
        break;
      }
      case "list":
        receipts.push(renderList(editor.list(), action.filter, context.today));
        break;
      case "create": {
        const dates = confirmedDate ? answerDates : explicitDates(action.source, anchor);
        const clearDeadline =
          /截止|到期|提交|上交|交.{0,20}(?:作业|报告|材料|申请|方案)/u.test(action.source) &&
          !/可能|看看|待定|或者|如果|也许|视情况/u.test(action.source);
        const [onlyDate] = dates;
        // An approximate time of day or weekend belongs in the title unless the user asks for a deadline.
        const approximatePeriod =
          !clearDeadline &&
          !dates.size &&
          /周末|今晚|明早|上午|下午|傍晚|晚上/.test(action.source) &&
          !/截止|到期|[年月日号]|天后/.test(action.source);
        if (
          (action.dueDate &&
            !approximatePeriod &&
            (dates.size !== 1 || onlyDate !== action.dueDate)) ||
          (clearDeadline &&
            (dates.size > 1 ||
              (!dates.size &&
                /截止|到期|(?:天|周|月)(?:以|之)?后|下月|月底|年底|下个|节前|假期/.test(
                  action.source,
                ))))
        )
          throw new Clarification("你希望哪一天到期？请确认一下日期。");
        const dueDate = approximatePeriod
          ? undefined
          : (action.dueDate ?? (clearDeadline || confirmedDate ? onlyDate : undefined));
        const timingText = steps.length === 1 && !pendingText ? text : action.source;
        const period = !/不是|改为|改成|不对|别在|不要在|取消/.test(timingText)
          ? timingText.match(
              /(?:周末|今晚|明早)(?:上午|下午|晚上)?|凌晨|早晨|上午|中午|下午|傍晚|晚上/,
            )?.[0]
          : undefined;
        const title =
          period && !action.title.includes(period) ? period + action.title : action.title;
        const task = editor.create(createTaskSchema.shape.title.parse(title), dueDate);
        receipts.push(
          "已记下「" + task.title + "」" + (dueDate ? "，" + dueDate + " 到期" : "") + "。",
        );
        break;
      }
      case "delete":
      case "edit": {
        const target = resolveTask(action, editor.list(), context.tasks, text);
        if (action.action === "edit" && action.changes.done === true && holdCompletion.test(text)) {
          const prohibitions = holds.filter((h) => holdCompletion.test(h.source));
          if (
            holdCompletion.test(action.source) ||
            !prohibitions.length ||
            prohibitions.some(
              (h) =>
                !h.ids?.length ||
                h.ids.includes(target.id) ||
                h.ids.some((id) => !current.some((t) => t.id === id)),
            )
          )
            throw new Clarification("你提到先保留待办，我没有更改清单。哪些任务现在可以勾选？");
        }
        if (action.action === "delete") {
          const removal = /删|移除|去掉|移出|拿掉|撤下/u;
          const negated =
            /(?:不要|不用|别|暂不|先不|不必)(?:(?!勾|划掉|标记|标成)[^，,；;。]){0,18}(?:删|移除|去掉|移出|拿掉|撤下)/u;
          const sourceTurn = sources.find((turn) => turn.content.includes(action.source))!;
          const scope = sourceTurn.content
            .split(/[，,；;。]/u)
            .filter((c) => c && (c.includes(action.source) || action.source.includes(c)));
          if (
            scope.some((c) => negated.test(c)) ||
            (holdCompletion.test(sourceTurn.content) &&
              !scope.some((c) => removal.test(c) && !negated.test(c)))
          )
            throw new Clarification("这条任务仍在清单中。请确认是否要移除它。");
          if (!editor.remove(target.id)) throw new Clarification("这条任务已不存在。");
          receipts.push("已删除「" + target.title + "」。");
          break;
        }
        // Ground tense in the user's clause. A future plan can end with the particle “了”.
        const clauses = text
          .split(/[，,。！!；;]/u)
          .map((part) => part.trim())
          .filter(Boolean);
        const referringClauses = clauses.filter(
          (part) => action.reference && part.includes(action.reference),
        );
        const sentence =
          clauses.length === 1
            ? text
            : referringClauses.length === 1
              ? referringClauses[0]
              : action.source;
        const planned =
          /(?:接下来|一会儿?|稍后|打算|准备要|待会)|(?:明天|后天|下周).{0,8}(?:才|再)/u.test(
            sentence,
          );
        const dateOrder = /改到|改成|改为|改期|推迟|提前|定在|截止|到期|挪到|安排在/u.test(
          sentence,
        );
        if (
          planned &&
          (action.changes.done === true ||
            (Object.keys(action.changes).length === 1 && action.changes.dueDate && !dateOrder)) &&
          !/已经|已于|已经完成/.test(sentence)
        ) {
          receipts.push("「" + target.title + "」保留原状态。");
          break;
        }
        const changes = { ...action.changes };
        const sameTask = steps.every(
          (s) => s.action === "edit" && s.ids.length === 1 && s.ids[0] === target.id,
        );

        const dateSource =
          confirmedDate || (sameTask && dateChange.test(text)) ? text : action.source;
        const dates = explicitDates(dateSource, confirmedDate ? context.today : anchor);
        if (
          (changes.dueDate && (dates.size !== 1 || !dates.has(changes.dueDate))) ||
          (changes.dueDate === null &&
            dateChange.test(dateSource) &&
            !/取消|去掉|撤|清除|不限|无截止/.test(dateSource))
        )
          throw new Clarification("你希望哪一天到期？请确认一下日期。");
        const updated = editor.update(target.id, changes);
        if (!updated) throw new Clarification("这条任务已不存在。");
        receipts.push(
          (changes.done === true ? "已完成" : "已更新") +
            "「" +
            updated.title +
            "」" +
            (updated.dueDate ? "，" + updated.dueDate + " 到期" : "") +
            "。",
        );
        break;
      }
    }
  }
  return receipts.join("\n");
}

type PreparedTurn = { apply: (editor: TaskEditor) => string; listOnly: boolean };
export async function prepareTurn(
  messages: ChatMessage[],
  tasks: Task[],
  decide: Decide,
  at: Date,
  timeZone: string,
  pending?: PendingRequest,
): Promise<PreparedTurn> {
  const today = calendarDay(at, timeZone);
  const weekday = new Intl.DateTimeFormat("zh-CN", { timeZone, weekday: "long" }).format(at);
  const context = { messages, tasks, today, weekday, pending };
  const reference = deletionReference(messages.at(-1)!.content);
  const candidates = reference ? tasks.filter((t) => t.title.includes(reference)) : [];
  if (candidates.length > 1)
    return {
      listOnly: false,
      apply: () => {
        throw candidateQuestion(candidates);
      },
    };
  const text = messages.at(-1)!.content;
  const simpleList =
    pending &&
    /^(?:先)?(?:帮我|给我)?(?:看看|列出|查看)(?:目前的|当前的|我的)?全部(?:任务|清单|待办)?[。！!？?]?$/u.test(
      text.trim(),
    );
  const steps: Action[] = simpleList
    ? [{ action: "list", source: text, filter: "all" }]
    : planSchema.parse(await decide(context)).steps;
  if (
    steps.every((s) => s.action === "list") &&
    steps.every((s) => text.includes(s.source)) &&
    !independentRequest.test(text)
  )
    return {
      listOnly: true,
      apply: (editor) => steps.map((s) => renderList(editor.list(), s.filter, today)).join("\n"),
    };
  return { listOnly: false, apply: (editor) => executeTurn(editor, steps, context) };
}

export function createReply(
  store: TaskStore,
  decide: Decide = decideWithModel,
  now = () => new Date(),
) {
  return async (
    messages: ChatMessage[],
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  ) => {
    let apply;
    try {
      ({ apply } = await prepareTurn(messages, store.list(), decide, now(), timeZone));
    } catch {
      return "这次没能解析请求，清单没有改动。请稍后重试。";
    }
    try {
      return store.transact(apply);
    } catch (error) {
      return error instanceof Clarification
        ? "清单暂未改动。" + error.message
        : "这次没能保存改动，请重新查看清单后再试。";
    }
  };
}
