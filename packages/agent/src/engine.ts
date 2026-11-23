/**
 * 学习会话引擎（plan.md 第 5 节）：一种会话、多个阶段，AI 用工具切阶段、出题、记录。
 *
 * 一回合 = 学生说一句话（或在控件里作答）→ 模型回复 → 有工具调用就并行执行、把结果交回模型 → 直到模型不再调工具，
 * 或者出了控件（终止工具）要等学生作答。所有消息按块存进 messages，助手消息另存模型原样返回的消息，下一回合原样交回。
 */
import type { AssistantMessage, Context, Message, Tool, ToolCall } from "@earendil-works/pi-ai";
import { type AnswerResult, classifySubject, localDay, newId } from "@vesper/core";
import {
  type Database,
  type MessagePart,
  messages,
  SCORE_SETTING_KEYS,
  type SettingsRepo,
  sessions,
  widgets,
} from "@vesper/db";
import type { ModelService, SlotConfig } from "@vesper/models";
import { and, asc, eq, max } from "drizzle-orm";
import { buildSystemPrompt } from "./prompt.ts";
import { buildTools, loadPlan } from "./tools.ts";
import type {
  Phase,
  PlanView,
  SessionEvent,
  ToolContext,
  ToolDef,
  ToolResult,
  WidgetView,
} from "./types.ts";
import { answerWidget, correctWidget, listWidgets, type WidgetAnswer } from "./widgets.ts";

/** 用第一句话当会话标题：最多 24 个字，不留半截公式。 */
export function sessionTitle(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= 24) return flat;
  let cut = flat.slice(0, 24);
  if ((cut.match(/\$/g) ?? []).length % 2 === 1) cut = cut.slice(0, cut.lastIndexOf("$"));
  return `${cut.trimEnd()}…`;
}

export interface EngineDeps {
  database: Database;
  models: ModelService;
  settings: SettingsRepo;
  now?: () => number;
  /** 一回合里最多调几轮模型（防止工具调用停不下来），默认 12 */
  maxSteps?: number;
}

export interface RunOptions {
  signal?: AbortSignal;
}

type ViewPart = Exclude<MessagePart, { type: "provider_message" | "tool_call" }>;

export interface SessionMessageView {
  id: string;
  seq: number;
  role: "user" | "assistant" | "tool" | "system";
  /** 工具调用多带一行给界面看的说明（和流式推的 tool 事件里的 summary 一样） */
  parts: (
    | ViewPart
    | { type: "tool_call"; id: string; name: string; input: unknown; summary: string }
  )[];
  phase: Phase | null;
  createdAt: number;
}

export interface SessionView {
  id: string;
  title: string;
  subject: string | null;
  phase: Phase | null;
  readOnly: boolean;
  messages: SessionMessageView[];
  widgets: WidgetView[];
  plan: PlanView | null;
}

const outputText = (o: ToolResult["output"]) => (typeof o === "string" ? o : JSON.stringify(o));

export class SessionEngine {
  private readonly tools: ToolDef[];
  private readonly byName: Map<string, ToolDef>;
  private readonly now: () => number;

  constructor(private readonly deps: EngineDeps) {
    this.tools = buildTools();
    this.byName = new Map(this.tools.map((t) => [t.name, t]));
    this.now = deps.now ?? (() => Date.now());
  }

  private get db() {
    return this.deps.database.db;
  }

  /** 学生发一句话。新会话会先推一个 session 事件交回会话 id。 */
  async *send(
    input: { sessionId?: string | undefined; text: string; subject?: string },
    opts: RunOptions = {},
  ): AsyncGenerator<SessionEvent> {
    const text = input.text.trim();
    if (!text) return yield { type: "error", message: "消息是空的" };
    const ready = await this.checkModel();
    if (ready) return yield ready;
    let sessionId = input.sessionId;
    if (sessionId) {
      const s = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
      if (!s) return yield { type: "error", message: "会话不存在" };
      if (s.archivedFrom) return yield { type: "error", message: "这是只读的存档会话，不能接着聊" };
    } else {
      sessionId = newId(this.now());
      const at = new Date(this.now());
      const subject = input.subject ?? classifySubject(text);
      await this.db
        .insert(sessions)
        .values({
          id: sessionId,
          title: sessionTitle(text),
          subject: subject === "其他" ? null : subject,
          createdAt: at,
          updatedAt: at,
        })
        .run();
      yield { type: "session", sessionId };
    }
    await this.append(sessionId, "user", [{ type: "text", text }]);
    yield* this.run(sessionId, opts);
  }

  /** 学生在控件里作答：服务端先记录（选择题直接判），再接着让模型讲评。 */
  async *answer(
    widgetId: string,
    answer: WidgetAnswer,
    opts: RunOptions = {},
  ): AsyncGenerator<SessionEvent> {
    const ready = await this.checkModel();
    if (ready) return yield ready;
    let res: Awaited<ReturnType<typeof answerWidget>>;
    try {
      res = await answerWidget(this.deps.database, widgetId, answer, this.now());
    } catch (err) {
      return yield { type: "error", message: (err as Error).message };
    }
    yield { type: "widget", widget: res.widget };
    const sessionId = await this.sessionOfWidget(widgetId);
    await this.append(sessionId, "user", [{ type: "answer", widgetId, text: res.note }]);
    yield* this.run(sessionId, opts);
  }

  /** 学生纠正判分：改作答记录和错题本，留一句话给模型下一回合看到。不马上调用模型。 */
  async correct(widgetId: string, result: AnswerResult): Promise<WidgetView> {
    const { widget, note } = await correctWidget(this.deps.database, widgetId, result, this.now());
    if (note)
      await this.append(await this.sessionOfWidget(widgetId), "user", [
        { type: "answer", widgetId, text: note },
      ]);
    return widget;
  }

  /** 会话页要的全部：消息（按块）、控件、计划图、当前阶段。 */
  async getSession(sessionId: string): Promise<SessionView | null> {
    const s = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    if (!s) return null;
    const rows = await this.db
      .select()
      .from(messages)
      .where(eq(messages.sessionId, sessionId))
      .orderBy(asc(messages.seq))
      .all();
    return {
      id: s.id,
      title: s.title,
      subject: s.subject,
      phase: s.phase,
      readOnly: !!s.archivedFrom,
      messages: rows.map((r) => ({
        id: r.id,
        seq: r.seq,
        role: r.role,
        parts: r.parts.flatMap((p): SessionMessageView["parts"] =>
          p.type === "provider_message"
            ? []
            : p.type === "tool_call"
              ? [
                  {
                    ...p,
                    summary: this.summary({
                      type: "toolCall",
                      id: p.id,
                      name: p.name,
                      arguments: (p.input ?? {}) as ToolCall["arguments"],
                    }),
                  },
                ]
              : [p],
        ),
        phase: r.phase,
        createdAt: r.createdAt.getTime(),
      })),
      widgets: await listWidgets(this.deps.database, sessionId),
      plan: await loadPlan(this.deps.database, sessionId),
    };
  }

  /* ───────── 内部 ───────── */

  private async checkModel(): Promise<SessionEvent | null> {
    const ref = (await this.deps.settings.get<SlotConfig>("models.slots", {})).main;
    if (!ref || !this.deps.models.getModel(ref))
      return {
        type: "error",
        message: "还没选主模型。去「设置 → 模型」登录或填 API Key，再选一个主模型。",
      };
    return null;
  }

  private async sessionOfWidget(widgetId: string): Promise<string> {
    const w = await this.db
      .select({ s: widgets.sessionId })
      .from(widgets)
      .where(eq(widgets.id, widgetId))
      .get();
    if (!w) throw new Error("找不到这个控件");
    return w.s;
  }

  /** 跑一回合：模型 → 工具 → 模型 …… 直到不再调工具，或出了控件要等作答。 */
  private async *run(sessionId: string, opts: RunOptions): AsyncGenerator<SessionEvent> {
    const ref = (await this.deps.settings.get<SlotConfig>("models.slots", {})).main;
    if (!ref) return;
    const maxSteps = this.deps.maxSteps ?? 12;
    const usage = { input: 0, output: 0 };
    const pending: SessionEvent[] = [];
    const tools: Tool[] = this.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));

    for (let step = 0; step < maxSteps; step++) {
      const context: Context = {
        systemPrompt: await this.systemPrompt(sessionId),
        messages: await this.history(sessionId),
        tools,
      };
      let final: AssistantMessage | undefined;
      let failed = false;
      for await (const ev of this.deps.models.stream(ref, context, {
        ...(opts.signal ? { signal: opts.signal } : {}),
        onMessage: (m) => {
          final = m;
        },
      })) {
        if (ev.type === "text" || ev.type === "thinking") yield ev;
        else if (ev.type === "error") {
          yield ev;
          failed = true;
        }
      }
      if (!final || final.stopReason === "error" || final.stopReason === "aborted") {
        // 出错或中断：已经生成的文字照样存下来，但不放回上下文（没有原始消息），免得半句话干扰模型
        const text =
          final?.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("") ?? "";
        if (text) await this.append(sessionId, "assistant", [{ type: "text", text }]);
        if (!failed) yield { type: "error", message: "模型没有返回" };
        return;
      }
      usage.input += final.usage.input;
      usage.output += final.usage.output;

      const calls = final.content.filter((c): c is ToolCall => c.type === "toolCall");
      const parts: MessagePart[] = [];
      for (const c of final.content) {
        if (c.type === "thinking" && c.thinking)
          parts.push({ type: "reasoning", text: c.thinking });
        else if (c.type === "text" && c.text) parts.push({ type: "text", text: c.text });
        else if (c.type === "toolCall")
          parts.push({ type: "tool_call", id: c.id, name: c.name, input: c.arguments });
      }
      parts.push({ type: "provider_message", message: final });
      const messageId = await this.append(sessionId, "assistant", parts, {
        model: `${ref.provider}/${ref.model}`,
        inputTokens: final.usage.input,
        outputTokens: final.usage.output,
      });
      if (!calls.length) break;

      // 同一轮的工具调用并行执行；工具推的事件（控件、阶段、计划图）先攒着，执行完一起推
      const ctx: ToolContext = {
        database: this.deps.database,
        sessionId,
        messageId,
        now: this.now,
        emit: (e) => pending.push(e),
      };
      for (const c of calls)
        yield { type: "tool", id: c.id, name: c.name, summary: this.summary(c), status: "running" };
      const results = await Promise.all(calls.map((c) => this.exec(ctx, c)));
      for (const [i, c] of calls.entries())
        yield {
          type: "tool",
          id: c.id,
          name: c.name,
          summary: this.summary(c),
          status: results[i]?.isError ? "error" : "done",
        };
      while (pending.length) yield pending.shift() as SessionEvent;
      await this.append(
        sessionId,
        "tool",
        calls.map((c, i) => ({
          type: "tool_result",
          id: c.id,
          name: c.name,
          output: outputText(results[i]?.output ?? ""),
          ...(results[i]?.isError ? { isError: true } : {}),
        })),
      );
      if (results.some((r) => r.terminal)) break;
      if (step === maxSteps - 1)
        yield { type: "error", message: "这一回合调用工具太多次，先停下了。再发一句话可以继续。" };
    }
    await this.db
      .update(sessions)
      .set({ updatedAt: new Date(this.now()) })
      .where(eq(sessions.id, sessionId))
      .run();
    yield { type: "done", usage };
  }

  private summary(c: ToolCall) {
    const t = this.byName.get(c.name);
    try {
      return t ? t.summary(c.arguments as never) : c.name;
    } catch {
      return c.name;
    }
  }

  private async exec(ctx: ToolContext, c: ToolCall): Promise<ToolResult> {
    const t = this.byName.get(c.name);
    if (!t) return { output: `没有这个工具：${c.name}`, isError: true };
    if (c.argumentsError)
      return { output: `参数不是合法的 JSON：${c.argumentsError}`, isError: true };
    try {
      return await t.run(ctx, c.arguments as never);
    } catch (err) {
      return { output: `出错了：${(err as Error).message}`, isError: true };
    }
  }

  private async systemPrompt(sessionId: string) {
    const s = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    const open = this.deps.database.sqlite
      .prepare("SELECT count(*) AS n FROM widgets WHERE session_id = ? AND status = 'open'")
      .get(sessionId) as { n: number };
    const overrides = await this.deps.settings.get<Record<string, string>>("prompts.overrides", {});
    return buildSystemPrompt(
      {
        phase: s?.phase ?? null,
        subject: s?.subject ?? null,
        plan: await loadPlan(this.deps.database, sessionId),
        today: localDay(new Date(this.now())),
        examDate: (await this.deps.settings.get<string>(SCORE_SETTING_KEYS.examDate)) ?? null,
        openWidgets: open.n,
      },
      overrides,
    );
  }

  /** 已有消息还原成模型上下文。助手消息用存下来的原始消息；出错没存原始消息的跳过。 */
  private async history(sessionId: string): Promise<Message[]> {
    const rows = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId)))
      .orderBy(asc(messages.seq))
      .all();
    const out: Message[] = [];
    let lastAssistantHadRaw = false;
    for (const r of rows) {
      const t = r.createdAt.getTime();
      if (r.role === "user") {
        const text = r.parts
          .flatMap((p) => (p.type === "text" || p.type === "answer" ? [p.text] : []))
          .join("\n\n");
        if (text) out.push({ role: "user", content: text, timestamp: t });
      } else if (r.role === "assistant") {
        const raw = r.parts.find((p) => p.type === "provider_message");
        lastAssistantHadRaw = !!raw;
        if (raw && raw.type === "provider_message") out.push(raw.message as AssistantMessage);
      } else if (r.role === "tool" && lastAssistantHadRaw) {
        for (const p of r.parts)
          if (p.type === "tool_result")
            out.push({
              role: "toolResult",
              toolCallId: p.id,
              toolName: p.name ?? "",
              content: [{ type: "text", text: String(p.output) }],
              isError: !!p.isError,
              timestamp: t,
            });
      }
    }
    return out;
  }

  private async append(
    sessionId: string,
    role: "user" | "assistant" | "tool",
    parts: MessagePart[],
    extra: { model?: string; inputTokens?: number; outputTokens?: number } = {},
  ): Promise<string> {
    const row = await this.db
      .select({ seq: max(messages.seq) })
      .from(messages)
      .where(eq(messages.sessionId, sessionId))
      .get();
    const s = await this.db
      .select({ phase: sessions.phase })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get();
    const id = newId(this.now());
    await this.db
      .insert(messages)
      .values({
        id,
        sessionId,
        seq: (row?.seq ?? -1) + 1,
        role,
        parts,
        phase: s?.phase ?? null,
        createdAt: new Date(this.now()),
        model: extra.model ?? null,
        inputTokens: extra.inputTokens ?? null,
        outputTokens: extra.outputTokens ?? null,
      })
      .run();
    return id;
  }
}
