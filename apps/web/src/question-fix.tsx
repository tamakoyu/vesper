import "./question-fix.css";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError } from "./api.ts";
import { aiFixQuestion, refreshQuestion, undoTypo } from "./data.ts";
import { selectedQuestion } from "./question-selection.ts";

type Picked = NonNullable<ReturnType<typeof selectedQuestion>> & { range: Range };
type Status = { text: string; fixId?: string; busy?: boolean };

export function QuestionFix() {
  const [picked, setPicked] = useState<Picked | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const running = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const opts = { signal: controller.signal };
    function select() {
      if (running.current || box.current?.contains(document.activeElement)) return;
      const sel = getSelection();
      const range = sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
      const hit = range && selectedQuestion(range);
      if (hit && range) {
        setStatus(null);
        setPicked({ ...hit, range: range.cloneRange() });
      } else if (!status) setPicked(null);
    }
    document.addEventListener("selectionchange", select, opts);
    document.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape" && box.current && !running.current) {
          e.preventDefault();
          e.stopPropagation();
          setPicked(null);
          setStatus(null);
        } else if (picked && e.key === "Tab" && !box.current?.contains(document.activeElement)) {
          const button = box.current?.querySelector("button");
          if (button) {
            e.preventDefault();
            button.focus({ preventScroll: true });
          }
        } else if (e.shiftKey && e.key === "F10" && e.target instanceof Element) {
          const host =
            e.target.closest("[data-typo-field]") ??
            e.target.closest("button.opt")?.querySelector("[data-typo-field]");
          if (!host || running.current) return;
          e.preventDefault();
          const r = document.createRange();
          r.selectNodeContents(host);
          const hit = selectedQuestion(r);
          if (hit) {
            setStatus(null);
            setPicked({ ...hit, range: r });
          }
        }
      },
      { ...opts, capture: true },
    );
    document.addEventListener(
      "pointerdown",
      (e) => {
        if (!box.current?.contains(e.target as Node) && !running.current) {
          setPicked(null);
          setStatus(null);
        }
      },
      opts,
    );
    // 结束拖选时浏览器也可能派发 click，不能同时把选项交出去。
    document.addEventListener(
      "click",
      (e) => {
        const target = e.target instanceof Element ? e.target.closest("button.opt") : null;
        const sel = getSelection();
        if (
          target &&
          sel?.rangeCount &&
          !sel.isCollapsed &&
          target.contains(sel.anchorNode) &&
          selectedQuestion(sel.getRangeAt(0))
        ) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      { ...opts, capture: true },
    );
    return () => controller.abort();
  }, [picked, status]);

  useLayoutEffect(() => {
    if (!picked) return;
    const { host, id, input, range } = picked;
    function position() {
      const el = box.current;
      if (!el) return;
      if (
        !host.isConnected ||
        host.dataset.questionId !== id ||
        host.dataset.typoField !== input.field ||
        !host.getClientRects().length ||
        host.closest("[inert], [hidden]")
      ) {
        setPicked(null);
        return;
      }
      let rect = range.getBoundingClientRect();
      if (!rect.height) {
        const piece = Array.from(host.querySelectorAll<HTMLElement>("[data-to]")).find(
          (n) => Number(n.dataset.to) > input.start,
        );
        rect = (piece ?? host).getBoundingClientRect();
      }
      const { offsetWidth: w, offsetHeight: h } = el;
      el.style.left = `${Math.max(6, Math.min(innerWidth - w - 6, rect.left + (rect.width - w) / 2))}px`;
      const below = rect.bottom + 6;
      el.style.top = `${Math.max(6, Math.min(innerHeight - h - 6, below + h + 6 <= innerHeight ? below : rect.top - h - 6))}px`;
      const hidden = rect.bottom < 0 || rect.top > innerHeight;
      if (el.hidden !== hidden) el.hidden = hidden;
    }
    position();
    const observer = new MutationObserver(position);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["inert", "hidden", "data-question-id"],
    });
    addEventListener("resize", position);
    document.addEventListener("scroll", position, true);
    return () => {
      observer.disconnect();
      removeEventListener("resize", position);
      document.removeEventListener("scroll", position, true);
    };
  }, [picked]);

  if (!picked) return null;
  const { id, input, host } = picked;
  async function submit(fixId?: string) {
    if (running.current) return;
    running.current = true;
    setStatus({ text: fixId ? "正在撤销…" : "正在纠错…", busy: true });
    getSelection()?.removeAllRanges();
    try {
      if (fixId) {
        await undoTypo(id, fixId);
        await refreshQuestion(id);
        setStatus({ text: "已撤销" });
      } else {
        const result = await aiFixQuestion(id, input);
        setStatus(
          result.changed ? { text: "已纠正", fixId: result.fixId } : { text: "没找到要改的地方" },
        );
      }
    } catch (e) {
      setStatus({ text: (e as Error).message });
      if (e instanceof ApiError && e.status === 409) await refreshQuestion(id);
    } finally {
      running.current = false;
    }
  }
  return createPortal(
    <div
      ref={box}
      className="ask question-fix"
      role="toolbar"
      aria-label="题面纠错"
      onPointerDown={(e) => e.preventDefault()}
    >
      {status ? (
        <>
          <span role="status" aria-busy={status.busy}>
            {status.text}
          </span>
          {status.fixId && (
            <button className="btn txt sm" type="button" onClick={() => void submit(status.fixId)}>
              撤销
            </button>
          )}
        </>
      ) : (
        <button className="btn txt sm" type="button" onClick={() => void submit()}>
          纠错
        </button>
      )}
    </div>,
    host.closest("dialog") ?? document.body,
  );
}
