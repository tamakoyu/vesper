import "./question-fix.css";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError } from "./api.ts";
import { aiFixQuestion, applyFixedField, refreshQuestion, undoTypo } from "./data.ts";
import { selectedQuestion } from "./question-selection.ts";

type Picked = NonNullable<ReturnType<typeof selectedQuestion>> & { range: Range; status?: Status };
type Status = { text: string; fixId?: string; fixed?: string; busy?: boolean };

function matchesField(host: HTMLElement, { id, input }: Picked) {
  return (
    host.isConnected &&
    host.dataset.questionId === id &&
    host.dataset.typoField === input.field &&
    !host.closest("[inert],[hidden]") &&
    host.getClientRects().length > 0
  );
}

// 模型返回前同一字段可能已随题面更新而换了节点。
function resultHost(target: Picked) {
  const visible = (host: HTMLElement) => {
    if (!matchesField(host, target)) return false;
    const rect = host.getBoundingClientRect();
    return (
      rect.bottom >= 0 && rect.top <= innerHeight && rect.right >= 0 && rect.left <= innerWidth
    );
  };
  if (visible(target.host)) return target.host;
  if (!target.host.isConnected) {
    return Array.from(document.querySelectorAll<HTMLElement>("[data-typo-field]")).find(visible);
  }
}

export function QuestionFix() {
  const [picked, setPicked] = useState<Picked | null>(null);
  const status = picked?.status;
  const box = useRef<HTMLDivElement>(null);
  const running = useRef(new Set<string>());
  const pressing = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const opts = { signal: controller.signal };
    function select() {
      if (pressing.current || box.current?.contains(document.activeElement)) return;
      const sel = getSelection();
      const range = sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
      const hit = range && selectedQuestion(range);
      if (hit && range) {
        if (running.current.has(hit.id)) return;
        setPicked({ ...hit, range: range.cloneRange() });
      } else setPicked((previous) => (previous?.status ? previous : null));
    }
    document.addEventListener("selectionchange", select, opts);
    document.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape" && box.current) {
          e.preventDefault();
          e.stopPropagation();
          pressing.current = false;
          setPicked(null);
        }
      },
      { ...opts, capture: true },
    );
    document.addEventListener(
      "pointerdown",
      (e) => {
        if (!box.current?.contains(e.target as Node)) {
          pressing.current = false;
          setPicked(null);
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
  }, []);

  useLayoutEffect(() => {
    if (!picked) return;
    const target = picked;
    const { host, input, range } = target;
    function position() {
      const el = box.current;
      if (!el) return;
      if (!matchesField(host, target)) {
        setPicked(null);
        return;
      }
      let rect = host.contains(range.commonAncestorContainer)
        ? range.getBoundingClientRect()
        : null;
      if (!rect?.height) {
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
    let frame = 0;
    function schedule() {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          position();
        });
    }
    // 观察字段内容和祖先是否被替换，跳过画布旁边的百分比、尺子和工具栏。
    const observer = new MutationObserver(schedule);
    const attributes = {
      attributeFilter: ["inert", "hidden", "data-question-id", "data-typo-field", "open"],
    };
    observer.observe(host, { ...attributes, subtree: true, childList: true });
    for (let parent = host.parentElement; parent; parent = parent.parentElement) {
      observer.observe(parent, {
        attributeFilter: parent.matches(".paper-leaf")
          ? [...attributes.attributeFilter, "style"]
          : attributes.attributeFilter,
        childList: true,
      });
    }
    const scroll = (e: Event) => {
      if (e.target instanceof Node && e.target.contains(host)) schedule();
    };
    addEventListener("resize", schedule);
    document.addEventListener("scroll", scroll, true);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      removeEventListener("resize", schedule);
      document.removeEventListener("scroll", scroll, true);
    };
  }, [picked]);

  if (!picked) return null;
  const target = picked;
  const { id, input, host } = target;
  async function submit(fixId?: string) {
    pressing.current = false;
    if (running.current.has(id)) return;
    running.current.add(id);
    const pending = { ...target, status: { text: fixId ? "正在撤销…" : "正在纠错…", busy: true } };
    setPicked(pending);
    let result: Status;
    try {
      getSelection()?.removeAllRanges();
      if (fixId) {
        await undoTypo(id, fixId);
        if (status?.fixed !== undefined)
          applyFixedField(id, { ...input, baseline: status.fixed }, input.baseline);
        result = { text: "已撤销" };
      } else {
        const answer = await aiFixQuestion(id, input);
        result = answer.changed
          ? { text: "已纠正", fixId: answer.fixId, fixed: answer.fixed }
          : { text: "没找到要改的地方" };
      }
    } catch (e) {
      result = { text: (e as Error).message };
      if (e instanceof ApiError && e.status === 409) void refreshQuestion(id).catch(() => {});
    } finally {
      running.current.delete(id);
    }
    const resultField = resultHost(target);
    // 收起后可重新显示，不能覆盖随后选中的另一道题。
    setPicked((previous) => {
      if (previous && previous !== pending) return previous;
      return resultField ? { ...target, host: resultField, status: result } : null;
    });
  }
  return createPortal(
    <div
      ref={box}
      className="ask question-fix"
      role="toolbar"
      aria-label="题面纠错"
      onPointerDown={(e) => {
        // Safari 可能在 click 前折叠选区，保留按下时的 picked。
        pressing.current = true;
        e.preventDefault();
      }}
      onPointerCancel={() => {
        pressing.current = false;
      }}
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
