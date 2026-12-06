/**
 * 划词追问（plan.md 5.5）：选中 AI 回复里的一段 → 浮出「追问 / 复制」→ 右栏开一条支线对话，不打断主线。
 * 支线就是一个子会话（parent_id），上下文是选中的那段 + 主线最近的对话；支线里做的题照样记分。
 * 支线的结论可以「并入主线」（作为一条引用消息插回去，提示条可撤销）。
 */
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, isLanClient } from "../api.ts";
import { useConversation } from "../conversation.ts";
import {
  clearMarkHighlights,
  type LocatedMark,
  locateMarks,
  paintMarkHighlights,
  REPLY_TEXT,
  replyMessageId,
  selectedMark,
  selectionText,
} from "../marks.ts";
import { toast } from "../motion.tsx";
import { queryClient } from "../queries.ts";
import { InlineRich } from "../rich-text.tsx";
import { type BranchSummary, lastContentAt, type SessionMark } from "../session-model.ts";
import { useReloadBlock } from "../use-reload-block.ts";
import { Composer, clipTex, Quote, Thread, useStickToBottom } from "./timeline.tsx";

/** 右栏支线那一页在看什么：支线列表 / 刚选了一段、还没发出去的新支线 / 某条支线 */
export type BranchTarget =
  | { kind: "list" }
  | { kind: "draft"; key: string; quote: string; fromMessageId?: string | undefined }
  /** key：从草稿建出来的支线沿用草稿的 key，组件不重装，正在流式输出的回复不丢 */
  | { kind: "open"; id: string; key?: string };

/* ───────── 划词追问和标注 ───────── */

type MarkInput = Pick<SessionMark, "messageId" | "quote" | "occurrence" | "kind">;
type Picked =
  | {
      kind: "selection";
      quote: string;
      mid: string | undefined;
      selection: ReturnType<typeof selectedMark>;
      overlap?: SessionMark | undefined;
    }
  | { kind: "mark"; mark: SessionMark };
const EMPTY_MARKS: SessionMark[] = [];
const CLICKABLE =
  "a, button, input, textarea, select, label, summary, .wikilink, [role=button], [role=link], [contenteditable=true]";
const opposite = (kind: SessionMark["kind"]) => (kind === "weak" ? "key" : "weak");

function copyQuote(quote: string) {
  if (navigator.clipboard) {
    void navigator.clipboard.writeText(quote).then(
      () => toast("已复制"),
      () => toast("没复制成功"),
    );
    return;
  }
  const copy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.clipboardData.setData("text/plain", quote);
    event.preventDefault();
  };
  document.addEventListener("copy", copy, { once: true });
  try {
    toast(document.execCommand("copy") ? "已复制" : "没复制成功");
  } catch {
    toast("没复制成功");
  } finally {
    document.removeEventListener("copy", copy);
  }
}

export function AskPopup({
  scope,
  enabled,
  sessionId,
  marks = EMPTY_MARKS,
  onAsk,
}: {
  /** 只认这个区域里 AI 回复中的选区（主线的消息流） */
  scope: RefObject<HTMLElement | null>;
  enabled: boolean;
  sessionId?: string | undefined;
  marks?: SessionMark[] | undefined;
  onAsk: (quote: string, fromMessageId: string | undefined) => void;
}) {
  const [at, setAt] = useState<(Picked & { x: number; top: number; bottom: number }) | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const located = useRef<LocatedMark[]>([]);

  useLayoutEffect(() => {
    const root = scope.current;
    if (!root || !sessionId || !marks.length) return;
    const paint = () => {
      located.current = locateMarks(root, marks);
      paintMarkHighlights(located.current);
    };
    paint();
    // RichText 会换掉节点；一帧内多次重绘只重定位一次。图片和公式重排时 Range 会随布局移动。
    let frame = 0;
    const observer = new MutationObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        paint();
      });
    });
    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["data-mid"],
    });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      located.current = [];
      clearMarkHighlights();
    };
  }, [scope, sessionId, marks]);

  useEffect(() => {
    const root = scope.current;
    if (!enabled || !root) {
      setAt(null);
      return;
    }
    const show = (picked: Picked, r: DOMRect) =>
      setAt({ ...picked, x: r.left + r.width / 2, top: r.top, bottom: r.bottom });
    const onSel = () => {
      const sel = getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        if (box.current?.contains(document.activeElement)) return;
        return setAt((current) => (current?.kind === "mark" ? current : null));
      }
      const inAi = (node: Node | null) => {
        const el = node instanceof Element ? node : node?.parentElement;
        return el && root.contains(el) ? el.closest(REPLY_TEXT) : null;
      };
      const host = inAi(sel.anchorNode);
      // 两头都留在同一个 rich 块内，别把控件或另一个回复也算进去。
      if (!host || inAi(sel.focusNode) !== host) return setAt(null);
      const range = sel.getRangeAt(0);
      const quote = selectionText(range, host);
      if (!quote) return setAt(null);
      const mid = replyMessageId(host);
      const selection = sessionId && mid ? selectedMark(root, host, range, mid) : undefined;
      const span = selection?.span;
      const overlapping = span
        ? located.current.filter(
            (it) => it.mark.messageId === mid && it.start < span.end && it.end > span.start,
          )
        : [];
      const overlap =
        overlapping.find((it) => it.start === span?.start && it.end === span?.end) ??
        overlapping[0];
      show(
        { kind: "selection", quote: quote.slice(0, 4000), mid, selection, overlap: overlap?.mark },
        range.getBoundingClientRect(),
      );
    };
    const hide = () => setAt(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
      const toolbar = box.current;
      if (
        e.key !== "Tab" ||
        e.defaultPrevented ||
        !toolbar ||
        toolbar.contains(document.activeElement)
      )
        return;
      // 键盘划词后直接进浮条，免得先 Tab 过消息流里剩下的链接和题目。
      const buttons = toolbar.querySelectorAll("button");
      const next = buttons[e.shiftKey ? buttons.length - 1 : 0];
      if (next) {
        e.preventDefault();
        next.focus({ preventScroll: true });
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && !box.current?.contains(e.target))
        setAt((current) => (current?.kind === "mark" ? null : current));
    };
    const onClick = (e: MouseEvent) => {
      if (!sessionId || getSelection()?.isCollapsed === false || e.defaultPrevented) return;
      if (!(e.target instanceof Element) || e.target.closest(CLICKABLE) || !root.contains(e.target))
        return;
      const host = e.target.closest(REPLY_TEXT);
      const mid = host && replyMessageId(host);
      if (!mid) return;
      // 重叠时先改短的一条，外面的标注还可以从两侧点到。
      const candidates = located.current.filter((it) => it.mark.messageId === mid);
      candidates.sort((a, b) => a.end - a.start - (b.end - b.start));
      for (const { mark, ranges } of candidates) {
        for (const range of ranges) {
          for (const rect of range.getClientRects()) {
            if (
              e.clientX < rect.left ||
              e.clientX >= rect.right ||
              e.clientY < rect.top ||
              e.clientY >= rect.bottom
            )
              continue;
            show({ kind: "mark", mark }, rect);
            return;
          }
        }
      }
    };
    document.addEventListener("selectionchange", onSel);
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("click", onClick);
    document.addEventListener("scroll", hide, { capture: true, passive: true });
    return () => {
      document.removeEventListener("selectionchange", onSel);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("click", onClick);
      document.removeEventListener("scroll", hide, true);
    };
  }, [enabled, scope, sessionId]);

  // 量了自己的大小再摆：选区上方居中，贴边时往里收；上方放不下就放到下方。
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !at) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    el.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, at.x - w / 2))}px`;
    const top = at.top - h - 8;
    const bottom = at.bottom + 8;
    el.style.top = `${(isLanClient && bottom + h <= innerHeight - 8) || top < 8 ? bottom : top}px`;
  }, [at]);

  if (!at) return null;

  const clear = () => {
    setAt(null);
    getSelection()?.removeAllRanges();
  };
  const refresh = (id: string) => queryClient.invalidateQueries({ queryKey: ["session", id] });
  const save = (id: string, mark: MarkInput) =>
    api(`/api/sessions/${id}/marks`, { method: "POST", body: mark }).then(() => refresh(id));
  const add = (kind: SessionMark["kind"]) => {
    if (!sessionId || at.kind !== "selection" || !at.selection) return;
    const { input } = at.selection;
    clear();
    void save(sessionId, { ...input, kind }).catch((e: Error) => toast(`没标注成功：${e.message}`));
  };
  const change = (mark: SessionMark) => {
    clear();
    void api(`/api/marks/${mark.id}`, { method: "PATCH", body: { kind: opposite(mark.kind) } })
      .then(() => refresh(mark.sessionId))
      .catch((e: Error) => toast(`没改成：${e.message}`));
  };
  const remove = (mark: SessionMark) => {
    clear();
    void api(`/api/marks/${mark.id}`, { method: "DELETE" })
      .then(() => {
        void refresh(mark.sessionId);
        toast("已取消标注", {
          undoKey: mark.id,
          undo: () => {
            const { sessionId, messageId, kind, quote, occurrence } = mark;
            void save(sessionId, { messageId, kind, quote, occurrence }).catch((e: Error) =>
              toast(`没撤销成功：${e.message}`),
            );
          },
        });
      })
      .catch((e: Error) => toast(`没取消成功：${e.message}`));
  };

  const button = (label: string, act: () => void) => (
    <button
      className="btn txt sm"
      type="button"
      // 按下时不让选区丢掉。局域网 iPad 继续用全局的 44px 点击区。
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => {
        if (isLanClient && e.pointerType !== "mouse") e.preventDefault();
      }}
      onClick={act}
    >
      {label}
    </button>
  );
  return (
    <div
      className="ask"
      ref={box}
      role="toolbar"
      aria-label={at.kind === "mark" ? "文字标注" : "选中的文字"}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setAt(null);
      }}
    >
      {at.kind === "mark" ? (
        <>
          {button(at.mark.kind === "weak" ? "改成重点" : "改成薄弱", () => change(at.mark))}
          {button("取消标注", () => remove(at.mark))}
        </>
      ) : (
        <>
          {button("追问", () => {
            clear();
            onAsk(at.quote, at.mid);
          })}
          {at.selection && button("薄弱", () => add("weak"))}
          {at.selection && button("重点", () => add("key"))}
          {button("复制", () => {
            copyQuote(at.quote);
            setAt(null);
          })}
          {at.overlap &&
            button("取消标注", () => {
              if (at.overlap) remove(at.overlap);
            })}
        </>
      )}
    </div>
  );
}

/* ───────── 右栏：支线 ───────── */

function when(ts: number) {
  const d = new Date(ts);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

export function BranchPane({
  parentId,
  branches,
  target,
  setTarget,
}: {
  parentId: string;
  branches: BranchSummary[];
  target: BranchTarget;
  setTarget: (t: BranchTarget) => void;
}) {
  if (target.kind === "list")
    return branches.length ? (
      <div className="branch-scroll">
        <ul className="branch-list">
          {[...branches].reverse().map((b) => (
            <li key={b.id}>
              <button type="button" onClick={() => setTarget({ kind: "open", id: b.id })}>
                <InlineRich className="q" text={clipTex(b.quote, 200)} />
                <span className="t">{b.title}</span>
                <span className="m">
                  {b.mergedAt ? "已并入主线 · " : ""}
                  {when(b.updatedAt)}
                </span>
              </button>
            </li>
          ))}
        </ul>
        <p className="side-hint">在左边的回复里选中一段文字、点「追问」，可以再开一条。</p>
      </div>
    ) : (
      <div className="branch-scroll">
        <p className="side-empty">
          还没有支线。
          <br />
          在左边的回复里选中一段文字，点「追问」，就会在这里开一条支线，不打断主线。
        </p>
      </div>
    );
  return (
    <BranchThread
      // 换一条支线就整个重来（各自的草稿、流式状态）
      key={target.key ?? (target.kind === "open" ? target.id : "")}
      parentId={parentId}
      target={target}
      branch={target.kind === "open" ? branches.find((b) => b.id === target.id) : undefined}
      setTarget={setTarget}
      hasOthers={branches.length > 0}
    />
  );
}

function BranchThread({
  parentId,
  target,
  branch,
  setTarget,
  hasOthers,
}: {
  parentId: string;
  target: Exclude<BranchTarget, { kind: "list" }>;
  branch: BranchSummary | undefined;
  setTarget: (t: BranchTarget) => void;
  hasOthers: boolean;
}) {
  const [draft, setDraft] = useState("");
  useReloadBlock(!!draft);
  const [merging, setMerging] = useState(false);
  const stickRef = useRef<() => void>(() => {});
  const conv = useConversation(target.kind === "open" ? target.id : undefined, {
    onCreated: (id) => {
      queryClient.invalidateQueries({ queryKey: ["session", parentId] });
      setTarget({ kind: "open", id, key: target.key ?? id });
    },
    onActivity: () => stickRef.current(),
  });
  const scroll = useStickToBottom(conv);
  stickRef.current = () => {
    scroll.stick.current = true;
  };
  const quote = target.kind === "draft" ? target.quote : (conv.view?.quote ?? branch?.quote ?? "");
  const hasReply = conv.history.some((it) => it.k === "ai");

  function send() {
    const ok = conv.send(
      draft,
      target.kind === "draft"
        ? {
            parentId,
            quote: target.quote,
            ...(target.fromMessageId ? { fromMessageId: target.fromMessageId } : {}),
          }
        : undefined,
    );
    if (ok) setDraft("");
  }

  async function merge() {
    if (target.kind !== "open" || merging) return;
    setMerging(true);
    try {
      const r = await api<{ parentId: string; messageId: string }>(
        `/api/sessions/${target.id}/merge`,
        { method: "POST" },
      );
      await queryClient.invalidateQueries({ queryKey: ["session", parentId] });
      toast("已把结论并入主线", {
        undo: () =>
          api(`/api/merges/${r.messageId}`, { method: "DELETE" })
            .then(() => queryClient.invalidateQueries({ queryKey: ["session", parentId] }))
            .catch((e: Error) => toast(`没撤销成功：${e.message}`)),
      });
    } catch (e) {
      toast(`没并入：${(e as Error).message}`);
    } finally {
      setMerging(false);
    }
  }

  return (
    <div className="branch">
      <div className="branch-scroll" ref={scroll.ref} onScroll={scroll.onScroll}>
        <div className="branch-top">
          <button
            className="btn txt sm back"
            type="button"
            onClick={() => setTarget({ kind: "list" })}
          >
            {hasOthers ? "← 全部支线" : "← 收起"}
          </button>
          {branch?.mergedAt && <span className="faint">已并入主线</span>}
        </div>
        <Quote text={quote} max={300} />
        {conv.isLoading && target.kind === "open" && !conv.live && (
          <div className="faint">加载中…</div>
        )}
        <Thread conv={conv} extras={{ onViewAnswer: scroll.pause }} />
        {target.kind === "open" && hasReply && !conv.busy && (
          <div className="branch-acts">
            {/* 并过的支线，之后又接着问了才能再并一次（并的是最新的回复） */}
            {(!branch?.mergedAt || lastContentAt(conv.view) > branch.mergedAt) && (
              <button className="btn sec sm" type="button" onClick={merge} aria-busy={merging}>
                {branch?.mergedAt ? "把新回复并入主线" : "并入主线"}
              </button>
            )}
            <button
              className="btn txt sm"
              type="button"
              onClick={() => setTarget({ kind: "list" })}
            >
              收起支线
            </button>
          </div>
        )}
      </div>
      <div className="composer branch-composer">
        <Composer
          conv={conv}
          draft={draft}
          setDraft={setDraft}
          onSend={send}
          label="追问"
          autoFocus={target.kind === "draft"}
        />
      </div>
    </div>
  );
}
