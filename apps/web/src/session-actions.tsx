import type { SessionFootprint, SessionSummary } from "@vesper/server";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { queryClient } from "./queries.ts";

export interface SessionMenu {
  session: SessionSummary;
  anchor: HTMLElement;
  x: number;
  y: number;
}

export function SessionActions({
  menu,
  closeMenu,
  onDeleted,
}: {
  menu: SessionMenu | null;
  closeMenu: () => void;
  onDeleted: (id: string) => void;
}) {
  const [action, setAction] = useState<{ kind: "rename" | "delete"; menu: SessionMenu } | null>(
    null,
  );
  const [title, setTitle] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  // 删除时：这次会话记了多少学习记录，要不要一起回退（默认不回退，和以前一样只删对话）
  const [footprint, setFootprint] = useState<SessionFootprint | null>(null);
  const [rollback, setRollback] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const renameInput = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const el = popup.current;
    if (!menu || !el) return;
    el.style.left = `${Math.max(8, Math.min(menu.x, innerWidth - el.offsetWidth - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(menu.y, innerHeight - el.offsetHeight - 8))}px`;
    el.querySelector("button")?.focus({ preventScroll: true });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onPointer = (e: PointerEvent) => {
      if (!popup.current?.contains(e.target as Node)) closeMenu();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        menu.anchor.focus({ preventScroll: true });
      } else if (e.key === "Tab") {
        closeMenu();
        menu.anchor.focus({ preventScroll: true });
      }
    };
    addEventListener("pointerdown", onPointer);
    addEventListener("keydown", onKey, true);
    addEventListener("resize", closeMenu);
    addEventListener("scroll", closeMenu, true);
    return () => {
      removeEventListener("pointerdown", onPointer);
      removeEventListener("keydown", onKey, true);
      removeEventListener("resize", closeMenu);
      removeEventListener("scroll", closeMenu, true);
    };
  }, [menu, closeMenu]);

  useLayoutEffect(() => {
    if (!action) return;
    dialog.current?.showModal();
    if (action.kind === "rename") renameInput.current?.select();
    else cancel.current?.focus();
  }, [action]);

  const choose = (kind: "rename" | "delete") => {
    if (!menu) return;
    setTitle(menu.session.title);
    setError("");
    setFootprint(null);
    setRollback(false);
    setAction({ kind, menu });
    closeMenu();
    if (kind === "delete")
      api<SessionFootprint>(`/api/sessions/${encodeURIComponent(menu.session.id)}/footprint`)
        .then(setFootprint)
        .catch(() => setFootprint(null));
  };
  const dismiss = () => {
    dialog.current?.close();
    action?.menu.anchor.focus({ preventScroll: true });
    setAction(null);
  };
  const save = async () => {
    if (!action || pending) return;
    const { session } = action.menu;
    const path = `/api/sessions/${encodeURIComponent(session.id)}`;
    setPending(true);
    setError("");
    try {
      if (action.kind === "rename") {
        const result = await api<{ title: string }>(path, { method: "PATCH", body: { title } });
        queryClient.setQueryData<SessionSummary[]>(["sessions"], (items) =>
          items?.map((item) => (item.id === session.id ? { ...item, title: result.title } : item)),
        );
        void queryClient.invalidateQueries({ queryKey: ["session", session.id] });
      } else {
        await api(rollback ? `${path}?rollback=1` : path, { method: "DELETE" });
        onDeleted(session.id);
        queryClient.setQueryData<SessionSummary[]>(["sessions"], (items) =>
          items?.filter((item) => item.id !== session.id),
        );
        queryClient.removeQueries({ queryKey: ["session", session.id] });
      }
      void queryClient.invalidateQueries({ queryKey: ["sessions"] });
      dismiss();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      {menu && (
        <div className="session-menu" ref={popup} role="menu" aria-label="会话操作">
          {(["rename", "delete"] as const).map((kind) => (
            <button
              key={kind}
              role="menuitem"
              type="button"
              className={kind === "delete" ? "danger" : undefined}
              tabIndex={-1}
              onClick={() => choose(kind)}
              onKeyDown={(e) => {
                if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                e.preventDefault();
                const other = kind === "rename" ? "last-child" : "first-child";
                popup.current?.querySelector<HTMLButtonElement>(`button:${other}`)?.focus();
              }}
            >
              {kind === "rename" ? "重命名" : "删除会话"}
            </button>
          ))}
        </div>
      )}
      {action && (
        <dialog
          ref={dialog}
          className="session-action"
          aria-labelledby="session-action-title"
          onKeyDown={(e) => {
            if (e.key === "Escape") e.stopPropagation();
          }}
          onCancel={(e) => {
            e.preventDefault();
            if (!pending) dismiss();
          }}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <h2 id="session-action-title">
              {action.kind === "rename" ? "重命名会话" : "删除会话"}
            </h2>
            {action.kind === "rename" ? (
              <input
                className="input"
                aria-label="会话名称"
                ref={renameInput}
                value={title}
                maxLength={120}
                required
                disabled={pending}
                onChange={(e) => setTitle(e.target.value)}
              />
            ) : (
              <>
                <p>
                  「{action.menu.session.title}」及其支线里的对话将被删除。
                  {rollback ? "" : "已记录的作答和结算会保留。"}
                </p>
                {footprint && hasRecords(footprint) && (
                  <>
                    <label className="opt-row">
                      <input
                        type="checkbox"
                        className="chk"
                        checked={rollback}
                        disabled={pending}
                        onChange={(e) => setRollback(e.target.checked)}
                      />
                      同时回退这次会话的学习记录
                    </label>
                    <p className="rollback-note">
                      {recordsText(footprint)}
                      {rollback
                        ? "。拾星按剩下的记录重算；别处也错过的题留在错题本里。回退后不能恢复。"
                        : "。不勾选就保留，拾星和错题本不变。"}
                    </p>
                  </>
                )}
              </>
            )}
            {error && (
              <p className="err" role="alert">
                {error}
              </p>
            )}
            <div className="session-action-buttons">
              <button
                className="btn sec"
                type="button"
                ref={cancel}
                onClick={dismiss}
                disabled={pending}
              >
                取消
              </button>
              <button
                className={action.kind === "delete" ? "btn sec danger" : "btn pri"}
                type="submit"
                disabled={pending || (action.kind === "rename" && !title.trim())}
              >
                {action.kind === "rename" ? "保存" : "确认删除"}
              </button>
            </div>
          </form>
        </dialog>
      )}
    </>
  );
}

const hasRecords = (f: SessionFootprint) => f.answers + f.mistakes + f.settlements + f.taught > 0;

/** 「作答 3 条、错题 1 道（移出错题本）、结算 1 次、讲过的知识点 2 个」 */
function recordsText(f: SessionFootprint) {
  return [
    f.answers ? `作答 ${f.answers} 条` : "",
    f.mistakes ? `错题 ${f.mistakes} 道（移出错题本）` : "",
    f.settlements ? `结算 ${f.settlements} 次` : "",
    f.taught ? `讲过的知识点 ${f.taught} 个` : "",
  ]
    .filter(Boolean)
    .join("、");
}
