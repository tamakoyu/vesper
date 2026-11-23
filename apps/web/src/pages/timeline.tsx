/**
 * 会话的消息流（主线和支线共用）：AI 回复、学生气泡、阶段切换、工具调用、控件、并入的支线结论。
 */
import { Link } from "@tanstack/react-router";
import { Component, type ReactNode, type RefObject, useLayoutEffect, useRef } from "react";
import type { Conversation } from "../conversation.ts";
import { imagesFrom } from "../images.ts";
import { Thumbs } from "../lightbox.tsx";
import { InlineRich, RichText } from "../rich-text.tsx";
import { type BranchSummary, type Item, PHASE_NAMES, type WidgetView } from "../session-model.ts";
import { Widget, type WidgetActions } from "./widgets.tsx";

export interface ThreadExtras {
  /** 主线：每条 AI 回复下面列出从它开出去的支线 */
  branchesFrom?: (messageId: string) => BranchSummary[];
  /** 打开一条支线（侧栏） */
  openBranch?: (branchId: string) => void;
}

/** 在底部时跟着新内容走；往上翻了就不拽回来 */
export function useStickToBottom(conv: Conversation) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const last = conv.live?.items.at(-1);
  const growth = `${conv.items.length}:${last?.k === "ai" ? last.text.length : 0}:${conv.live?.error ?? ""}:${conv.live?.thinking}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: growth / widgets 是滚动的触发条件
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [growth, conv.widgets]);
  return {
    ref: ref as RefObject<HTMLDivElement>,
    stick,
    onScroll: (e: React.UIEvent<HTMLElement>) => {
      const el = e.currentTarget;
      stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    },
  };
}

/** 读出来的内容 + 这一回合的流式内容 + 等待光标 + 错误 */
export function Thread({ conv, extras = {} }: { conv: Conversation; extras?: ThreadExtras }) {
  const { live, busy, phase } = conv;
  const waiting = busy && (live?.items.at(-1)?.k !== "ai" || live.thinking);
  const body = (it: Item, streaming: boolean) => (
    <ItemGuard key={it.key}>
      <ItemBody
        it={it}
        streaming={streaming}
        widget={it.k === "widget" ? conv.widgets.get(it.widgetId) : undefined}
        act={conv.act}
        extras={extras}
      />
    </ItemGuard>
  );
  return (
    <>
      {conv.history.map((it) => body(it, false))}
      {(live?.user || live?.images?.length) && (
        <div className="m me">
          <div className="bub">
            <Thumbs images={live.images ?? []} />
            {live.user}
          </div>
        </div>
      )}
      {live?.items.map((it, i, all) => body(it, busy && i === all.length - 1))}
      {waiting && (
        <div className="m ai">
          <div className="who">夕星{phase ? ` · ${PHASE_NAMES[phase]}` : ""}</div>
          <span className="caret" role="status" aria-label="正在回复" />
        </div>
      )}
      {live?.error && (
        <p className="err" role="alert">
          {live.error}
          {/主模型|Key|登录|auth|401|unauthor/i.test(live.error) && (
            <>
              {" "}
              <Link to="/settings" className="link">
                打开设置
              </Link>
            </>
          )}
        </p>
      )}
    </>
  );
}

/**
 * 一条消息显示出错（多半是旧数据格式不对）时只坏这一条：显示一行说明，整个会话页照常能用。
 */
class ItemGuard extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    console.error("会话里有一条显示不了：", error);
  }
  render() {
    if (this.state.error)
      return (
        <p className="item-broken" role="note">
          这一条显示不了（{this.state.error.message}）
        </p>
      );
    return this.props.children;
  }
}

function ItemBody({
  it,
  streaming,
  widget,
  act,
  extras,
}: {
  it: Item;
  streaming: boolean;
  widget: WidgetView | undefined;
  act: WidgetActions;
  extras: ThreadExtras;
}) {
  switch (it.k) {
    case "user":
      return (
        <div className="m me" data-mid={it.mid}>
          <div className="bub">
            <Thumbs images={it.images} />
            {it.text}
          </div>
        </div>
      );
    case "ai": {
      const branches = it.mid ? (extras.branchesFrom?.(it.mid) ?? []) : [];
      return (
        <div className="m ai" data-mid={it.mid || undefined}>
          <div className="who">夕星{it.phase ? ` · ${PHASE_NAMES[it.phase]}` : ""}</div>
          <RichText text={it.text} streaming={streaming} />
          {branches.length > 0 && extras.openBranch && (
            <div className="branch-links">
              {branches.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  className="branch-link"
                  onClick={() => extras.openBranch?.(b.id)}
                >
                  <span className="lb">支线</span>
                  {b.title}
                  {b.mergedAt && <span className="lb"> · 已并入</span>}
                </button>
              ))}
            </div>
          )}
        </div>
      );
    }
    case "phase":
      return (
        <div className="phase-sw" data-mid={it.mid || undefined}>
          <span>
            进入 <b>{PHASE_NAMES[it.phase] ?? it.phase}</b>
            {it.reason && ` · ${it.reason}`}
          </span>
        </div>
      );
    case "quote":
      return (
        <section className="merged" data-mid={it.mid} aria-label="并入主线的支线结论">
          <div className="who">
            <span>支线结论 · 已并入主线</span>
            {extras.openBranch && (
              <button
                type="button"
                className="btn txt sm"
                onClick={() => extras.openBranch?.(it.branchId)}
              >
                打开支线
              </button>
            )}
          </div>
          {it.quote && <Quote text={it.quote} max={160} />}
          <RichText text={it.text} />
        </section>
      );
    case "tool":
      return <ToolLine it={it} />;
    case "widget":
      return widget ? (
        <div data-mid={it.mid || undefined}>
          <Widget w={widget} act={act} />
        </div>
      ) : null;
  }
}

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** 截短一段带公式的文字：不留半截 $…$ */
export function clipTex(s: string, n: number) {
  if (s.length <= n) return s;
  let cut = s.slice(0, n);
  if ((cut.match(/(?<!\\)\$/g) ?? []).length % 2 === 1) cut = cut.slice(0, cut.lastIndexOf("$"));
  return `${cut.trimEnd()}…`;
}

/** 选中的那段（支线的引用）：公式照样渲染 */
export function Quote({ text, max }: { text: string; max: number }) {
  return (
    <blockquote className="quote">
      <InlineRich text={clipTex(text, max)} />
    </blockquote>
  );
}

/** 工具调用：默认收起成一行，点开看参数和结果（流式时还没有参数，只显示一行） */
function ToolLine({ it }: { it: Extract<Item, { k: "tool" }> }) {
  const state = it.status === "running" ? " …" : it.status === "error" ? " · 出错了" : "";
  if (it.input === undefined && it.output === undefined)
    return (
      <div
        className="tool"
        data-mid={it.mid || undefined}
        role={it.status === "running" ? "status" : undefined}
      >
        {it.summary}
        {state}
      </div>
    );
  const args = it.input && typeof it.input === "object" ? JSON.stringify(it.input, null, 1) : "";
  return (
    <details className="tool" data-mid={it.mid || undefined}>
      <summary>
        {it.summary}
        {state}
      </summary>
      <pre>
        {`${it.name}(${clip(args.replace(/\n\s*/g, " "), 400)})`}
        {it.output !== undefined && `\n→ ${clip(it.output, 800)}`}
      </pre>
    </details>
  );
}

/** 输入框：回车发送，Shift + 回车换行；输入法选词时的回车不算 */
export interface Attachments {
  pics: { file: File; url: string }[];
  add: (files: File[]) => void;
  remove: (url: string) => void;
  /** 正在上传 */
  uploading: boolean;
}

export function Composer({
  conv,
  draft,
  setDraft,
  onSend,
  placeholder,
  label,
  autoFocus,
  note,
  attach,
}: {
  conv: Conversation;
  draft: string;
  setDraft: (s: string) => void;
  onSend: () => void;
  placeholder: string;
  label: string;
  autoFocus?: boolean;
  note?: React.ReactNode;
  /** 可以带图片（主线：发卷子照片进入讲题） */
  attach?: Attachments;
}) {
  const pick = useRef<HTMLInputElement>(null);
  const canSend = !!draft.trim() || !!attach?.pics.length;
  return (
    <>
      {attach && attach.pics.length > 0 && (
        <div className="shot pick-shot tray">
          {attach.pics.map((p, i) => (
            <span key={p.url}>
              <img src={p.url} alt="" />
              <button
                type="button"
                className="x"
                aria-label={`去掉第 ${i + 1} 张`}
                onClick={() => attach.remove(p.url)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: 拖图片进来；输入框和按钮各自可以用键盘 */}
      <div
        className="box"
        onDragOver={attach ? (e) => e.preventDefault() : undefined}
        onDrop={
          attach
            ? (e) => {
                const files = imagesFrom(e.dataTransfer);
                if (!files.length) return;
                e.preventDefault();
                attach.add(files);
              }
            : undefined
        }
      >
        <textarea
          rows={1}
          placeholder={placeholder}
          aria-label={label}
          value={draft}
          // biome-ignore lint/a11y/noAutofocus: 点了「追问」就是要打字
          autoFocus={autoFocus}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={
            attach
              ? (e) => {
                  const files = imagesFrom(e.clipboardData);
                  if (!files.length) return;
                  e.preventDefault();
                  attach.add(files);
                }
              : undefined
          }
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onSend();
            }
          }}
        />
        {attach && (
          <>
            <button className="btn txt sm" type="button" onClick={() => pick.current?.click()}>
              照片
            </button>
            <input
              ref={pick}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(e) => {
                attach.add(imagesFrom(e.currentTarget.files));
                e.currentTarget.value = "";
              }}
            />
          </>
        )}
        {conv.busy ? (
          <button className="btn sec sm" type="button" onClick={conv.stop}>
            停止
          </button>
        ) : (
          <button
            className="btn sec sm"
            type="button"
            onClick={onSend}
            disabled={!canSend}
            aria-busy={attach?.uploading || undefined}
          >
            {attach?.uploading ? "上传中…" : "发送"}
          </button>
        )}
      </div>
      {note && <div className="note">{note}</div>}
    </>
  );
}
