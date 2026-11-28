/**
 * 划词追问（plan.md 5.5）：选中 AI 回复里的一段 → 浮出「追问 / 复制」→ 右栏开一条支线对话，不打断主线。
 * 支线就是一个子会话（parent_id），上下文是选中的那段 + 主线最近的对话；支线里做的题照样记分。
 * 支线的结论可以「并入主线」（作为一条引用消息插回去，提示条可撤销）。
 */
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, isLanClient } from "../api.ts";
import { useConversation } from "../conversation.ts";
import { toast } from "../motion.tsx";
import { queryClient } from "../queries.ts";
import { InlineRich } from "../rich-text.tsx";
import { type BranchSummary, lastContentAt } from "../session-model.ts";
import { Composer, clipTex, Quote, Thread, useStickToBottom } from "./timeline.tsx";

/** 右栏支线那一页在看什么：支线列表 / 刚选了一段、还没发出去的新支线 / 某条支线 */
export type BranchTarget =
  | { kind: "list" }
  | { kind: "draft"; key: string; quote: string; fromMessageId?: string | undefined }
  /** key：从草稿建出来的支线沿用草稿的 key，组件不重装，正在流式输出的回复不丢 */
  | { kind: "open"; id: string; key?: string };

/* ───────── 选中文字 → 追问 ───────── */

/** 选区里的文字：KaTeX 公式换回 $…$，免得复制出三遍字（MathML、HTML 各一份） */
function selectionText(range: Range): string {
  const r = range.cloneRange();
  const edge = (n: Node) => (n instanceof Element ? n : n.parentElement)?.closest(".katex");
  const a = edge(r.startContainer);
  const b = edge(r.endContainer);
  if (a) r.setStartBefore(a.closest(".katex-display") ?? a);
  if (b) r.setEndAfter(b.closest(".katex-display") ?? b);
  const frag = r.cloneContents();
  for (const k of frag.querySelectorAll(".katex")) {
    const tex = k.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? "";
    const display = !!k.closest(".katex-display");
    (k.closest(".katex-display") ?? k).replaceWith(display ? `\n$$${tex}$$\n` : `$${tex}$`);
  }
  return (frag.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}

export function AskPopup({
  scope,
  enabled,
  onAsk,
}: {
  /** 只认这个区域里 AI 回复中的选区（主线的消息流） */
  scope: RefObject<HTMLElement | null>;
  enabled: boolean;
  onAsk: (quote: string, fromMessageId: string | undefined) => void;
}) {
  const [at, setAt] = useState<{ x: number; top: number; bottom: number } | null>(null);
  const picked = useRef<{ quote: string; mid: string | undefined }>({ quote: "", mid: undefined });
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!enabled) {
      setAt(null);
      return;
    }
    const onSel = () => {
      const sel = getSelection();
      const root = scope.current;
      if (!sel || sel.isCollapsed || !sel.rangeCount || !root) return setAt(null);
      const inAi = (n: Node | null) => {
        const el = n instanceof Element ? n : n?.parentElement;
        return el && root.contains(el) ? el.closest(".m.ai .rich") : null;
      };
      const host = inAi(sel.anchorNode);
      // 两头都在同一条 AI 回复里才算
      if (!host || inAi(sel.focusNode) !== host) return setAt(null);
      const range = sel.getRangeAt(0);
      const quote = selectionText(range);
      if (!quote) return setAt(null);
      picked.current = {
        quote: quote.slice(0, 4000),
        mid: host.closest<HTMLElement>("[data-mid]")?.dataset.mid,
      };
      const r = range.getBoundingClientRect();
      setAt({ x: r.left + r.width / 2, top: r.top, bottom: r.bottom });
    };
    const hide = () => setAt(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };
    document.addEventListener("selectionchange", onSel);
    document.addEventListener("keydown", onKey);
    const root = scope.current;
    root?.addEventListener("scroll", hide, { passive: true });
    return () => {
      document.removeEventListener("selectionchange", onSel);
      document.removeEventListener("keydown", onKey);
      root?.removeEventListener("scroll", hide);
    };
  }, [enabled, scope]);

  // 量了自己的大小再摆：选区上方居中，贴边时往里收；上方放不下就放到下方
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
  // 按下时不让选区丢掉
  const keep = (e: React.MouseEvent) => e.preventDefault();
  const keepTouch = (e: React.PointerEvent) => {
    if (isLanClient && e.pointerType !== "mouse") e.preventDefault();
  };
  return (
    <div className="ask" ref={box} role="toolbar" aria-label="选中的文字">
      <button
        className="btn txt sm"
        type="button"
        onMouseDown={keep}
        onPointerDown={keepTouch}
        onClick={() => {
          const { quote, mid } = picked.current;
          setAt(null);
          getSelection()?.removeAllRanges();
          onAsk(quote, mid);
        }}
      >
        追问
      </button>
      <button
        className="btn txt sm"
        type="button"
        onMouseDown={keep}
        onPointerDown={keepTouch}
        onClick={() => {
          const { quote } = picked.current;
          if (navigator.clipboard) {
            void navigator.clipboard.writeText(quote).then(
              () => toast("已复制"),
              () => toast("没复制成功"),
            );
          } else {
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
          setAt(null);
        }}
      >
        复制
      </button>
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
        <Thread conv={conv} />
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
