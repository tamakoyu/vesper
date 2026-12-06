import { questionMath } from "@vesper/core";
import type { AiFixEntry } from "@vesper/server";
import { InlineRich } from "../rich-text.tsx";

const STATUS_TEXT: Record<AiFixEntry["status"], string> = {
  active: "生效中",
  undone: "已撤销",
  changed: "之后又被改过",
  deleted: "题目已删除",
};
const FIELD_TEXT = { stem: "题干", answer: "答案", analysis: "解析" };
const CONTEXT = 20;

function excerpt(source: string, first: number, last: number) {
  if (!source) return "（空）";
  let start = Math.max(0, first - CONTEXT);
  let end = Math.min(source.length, last + CONTEXT);
  // 截取点碰到公式时，保留修改涉及的整式，省去只露出半截的上下文。
  for (const piece of questionMath(source).pieces) {
    if (piece.start < start && start < piece.end)
      start = first < piece.end ? piece.start : piece.end;
    if (piece.start < end && end < piece.end) end = piece.start < last ? piece.end : piece.start;
  }
  if (/[\udc00-\udfff]/.test(source[start] ?? "")) start--;
  if (/[\udc00-\udfff]/.test(source[end] ?? "")) end++;
  return `${start ? "…" : ""}${source.slice(start, end)}${end < source.length ? "…" : ""}`;
}

export function aiFixExcerpts(before: string | null, after: string | null) {
  const oldText = before ?? "";
  const newText = after ?? "";
  const length = Math.min(oldText.length, newText.length);
  let first = 0;
  while (first < length && oldText[first] === newText[first]) first++;
  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (oldEnd > first && newEnd > first && oldText[oldEnd - 1] === newText[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return [excerpt(oldText, first, oldEnd), excerpt(newText, first, newEnd)];
}

function relativeTime(at: number, now: number) {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  if (days < 365) return `${Math.floor(days / 30)} 个月前`;
  return `${Math.floor(days / 365)} 年前`;
}

function AiFixRow({ fix, now, onOpen }: { fix: AiFixEntry; now: number; onOpen: () => void }) {
  const { field } = fix;
  const name =
    field === "stem" || field === "answer" || field === "analysis"
      ? FIELD_TEXT[field]
      : `选项 ${field.slice("options.".length)}`;
  const date = new Date(fix.at);
  const [before, after] = aiFixExcerpts(fix.before, fix.after);
  const text = (
    <>
      <b>{fix.title}</b>
      <span>
        {name} · {fix.reason} ·{" "}
        <time dateTime={date.toISOString()} title={date.toLocaleString("zh-CN")}>
          {relativeTime(fix.at, now)}
        </time>{" "}
        · {STATUS_TEXT[fix.status]}
      </span>
      <span className="ai-fix-diff">
        <InlineRich className="ai-fix-excerpt" text={before} />
        <span role="img" aria-label="改为">
          →
        </span>
        <InlineRich className="ai-fix-excerpt" text={after} />
      </span>
    </>
  );
  if (fix.status === "deleted") return <div className="it ai-fix">{text}</div>;
  return (
    <button className="it ai-fix" type="button" onClick={onOpen}>
      {text}
    </button>
  );
}

export function AiFixList({
  fixes,
  loading,
  error,
  onOpen,
}: {
  fixes: AiFixEntry[] | undefined;
  loading: boolean;
  error: Error | null;
  onOpen: (id: string) => void;
}) {
  const now = Date.now();
  return (
    <div className="todo-list" aria-busy={loading}>
      {loading ? (
        <p className="faint empty" role="status">
          正在读 AI 勘误…
        </p>
      ) : error ? (
        <p className="muted empty" role="alert">
          读不了 AI 勘误
        </p>
      ) : fixes?.length ? (
        fixes.map((fix) => (
          <AiFixRow key={fix.fixId} fix={fix} now={now} onOpen={() => onOpen(fix.questionId)} />
        ))
      ) : (
        <p className="faint empty">AI 还没改过题</p>
      )}
    </div>
  );
}
