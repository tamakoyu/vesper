import { useQuery } from "@tanstack/react-query";
import { noteFigureLinks } from "@vesper/core";
import { useCallback, useMemo, useState } from "react";
import { api } from "../../api.ts";
import { Dialog } from "../../dialog.tsx";
import { fileUrl } from "../../images.ts";
import { SubmitButton, toast } from "../../motion.tsx";
import { RichText } from "../../rich-text.tsx";
import type { WidgetView } from "../../session-model.ts";
import { changePreviews, type Draft } from "./note-changes.ts";
import { hhmm } from "./time.ts";
import type { WidgetActions } from "./types.ts";

/* ───────── 整理到笔记：草稿，确认后才写进笔记库 ───────── */

export function noteSide(w: WidgetView) {
  const st = w.state?.note;
  if (st?.writtenAt) return `已写入笔记库 · ${hhmm(st.writtenAt)}`;
  if (st?.discarded) return "已放弃";
  return "草稿 · 还没写进笔记库";
}

/** 预览时去掉开头的 YAML（tags、source……），正文照常渲染 */
const stripFrontmatter = (md: string) => md.replace(/^---\n[\s\S]*?\n---\n?/, "");

export function NoteDraftView({ w, act }: { w: WidgetView; act: WidgetActions }) {
  const notes = w.payload.notes ?? [];
  const st = w.state?.note ?? {};
  const [moving, setMoving] = useState<string | null>(null);
  const written = st.written ?? [];
  const resultOf = (path: string) => written.find((x) => x.path === path);
  const done = !!st.writtenAt;

  if (st.discarded)
    return (
      <div className="ctl-f">
        <span>放弃了这份草稿，笔记库没动</span>
        <span className="sp" />
        <button
          className="btn txt sm"
          type="button"
          onClick={async () => {
            const r = await act.noteAction(w, { action: "restore" });
            if (typeof r === "string") toast(r);
          }}
        >
          恢复草稿
        </button>
      </div>
    );

  // 写成了的（重试时已经从草稿里拿掉）也列出来
  // key 用草稿里的位置（换位置后路径变了，按钮不重建，弹层关掉时焦点能回来）
  const shown = [
    ...written
      .filter((x) => x.ok && !notes.some((n) => n.path === x.path))
      .map((x) => ({ path: x.path, gone: true, key: `w:${x.path}` })),
    ...notes.map((n, i) => ({ path: n.path, gone: false, key: `n:${i}` })),
  ];

  return (
    <>
      {shown.map(({ path, gone, key }) => {
        const n = notes.find((x) => x.path === path);
        const r = resultOf(path);
        return (
          <div className="ctl-b note-one" key={key}>
            <div className="note-path">
              <span>{n?.action === "create" ? "新建" : "修改"}</span>
              <code>{path.replace(/\.md$/, "")}</code>
              {n?.kind && <span className="faint">{n.kind}</span>}
              <span className="sp" />
              {r?.ok ? (
                <button className="btn txt sm" type="button" onClick={() => act.openNote(path)}>
                  {act.notesInApp ? "打开笔记" : "在 Obsidian 里打开"}
                </button>
              ) : (
                n?.action === "create" &&
                !done && (
                  <button className="btn txt sm" type="button" onClick={() => setMoving(path)}>
                    换位置
                  </button>
                )
              )}
            </div>
            {n?.reason && <p className="note-reason">{n.reason}</p>}
            {n?.warn
              ?.split(/\r?\n/)
              .filter(Boolean)
              .map((warning) => (
                <p className="note-warn" key={warning}>
                  {warning}
                </p>
              ))}
            {r && (
              <p className={r.ok ? "note-ok" : "note-bad"} role={r.ok ? undefined : "alert"}>
                {r.ok ? "✓ 已写入" : `✗ 没写：${r.error}`}
              </p>
            )}
            {!gone &&
              n &&
              (n.action === "update" && n.changes?.length ? (
                <Changes key={path} content={n.content} changes={n.changes} />
              ) : (
                <FullNote content={n.content} />
              ))}
          </div>
        );
      })}
      <div className="ctl-f">
        {done && <span>已写进笔记库</span>}
        <span className="sp" />
        {!done && (
          <button
            className="btn txt sm"
            type="button"
            onClick={async () => {
              const next = await act.noteAction(w, { action: "discard" });
              if (typeof next === "string") return toast(next);
              toast("已放弃笔记草稿", {
                undo: () => {
                  act.noteAction(w, { action: "restore" }).then((r) => {
                    if (typeof r === "string") toast(`没撤销成功：${r}`);
                  });
                },
              });
            }}
          >
            放弃
          </button>
        )}
        <SubmitButton
          className="btn sec sm"
          label="写入笔记库"
          doneLabel="已写入"
          done={done}
          ready={!done && notes.length > 0}
          run={async () => {
            const next = await act.noteAction(w, { action: "write" });
            if (typeof next === "string") {
              toast(`没写进去：${next}`);
              return "bad";
            }
            const res = next.state?.note?.written ?? [];
            const ok = res.filter((x) => x.ok);
            const first = ok[0];
            if (first)
              toast(`已写入 ${ok.length} 篇笔记`, {
                action: { label: "打开", run: () => act.openNote(first.path) },
              });
            return next.state?.note?.writtenAt ? "ok" : "bad";
          }}
        />
      </div>
      {moving && (
        <MoveNote
          from={moving}
          onClose={() => setMoving(null)}
          onMove={async (to) => {
            const r = await act.noteAction(w, { action: "move", from: moving, to });
            return typeof r === "string" ? r : null;
          }}
        />
      )}
    </>
  );
}

/** 先把图片双链从普通双链解析里取出，排好 Markdown 后在原地换回图片，引用块不会断开。 */
function DraftText({ text }: { text: string }) {
  const preview = useMemo(() => {
    const links = noteFigureLinks(text);
    let from = 0;
    let source = "";
    for (const [i, l] of links.entries()) {
      source += `${text.slice(from, l.from)}\ufdd0${i}\ufdd1`;
      from = l.to;
    }
    return { links, source: source + text.slice(from) };
  }, [text]);
  const decorate = useCallback(
    (host: HTMLElement) => {
      if (!preview.links.length) return;
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      const nodes: Text[] = [];
      while (walker.nextNode()) nodes.push(walker.currentNode as Text);
      for (const node of nodes) {
        if (!node.data.includes("\ufdd0")) continue;
        const out = document.createDocumentFragment();
        let from = 0;
        for (const m of node.data.matchAll(/\ufdd0(\d+)\ufdd1/g)) {
          const link = preview.links[Number(m[1])];
          if (!link) continue;
          const img = document.createElement("img");
          img.className = "note-image";
          img.alt = link.path;
          img.width = Number(link.alias);
          img.src = fileUrl(`note-figures/${link.path}`);
          out.append(node.data.slice(from, m.index), img);
          from = m.index + m[0].length;
        }
        out.append(node.data.slice(from));
        node.replaceWith(out);
      }
    },
    [preview],
  );
  return <RichText text={preview.source} decorate={decorate} />;
}

function FullNote({ content }: { content: string }) {
  return (
    <div className="note-draft">
      <DraftText text={stripFrontmatter(content)} />
    </div>
  );
}

function FragmentPreview({ text, raw }: { text: string; raw?: boolean }) {
  return raw ? <pre>{text}</pre> : <DraftText text={text} />;
}

function Changes({
  content,
  changes,
}: {
  content: string;
  changes: NonNullable<Draft["changes"]>;
}) {
  const [all, setAll] = useState(false);
  const [full, setFull] = useState(false);
  const previews = useMemo(() => changePreviews(content, changes), [content, changes]);
  return (
    <div className="note-changes">
      <p>改了 {changes.length} 处，其余没动</p>
      {previews.slice(0, all ? undefined : 5).map(({ number, section, before, after }) => {
        const rewrite = before.text && after.text;
        return (
          <section className="note-change" key={number}>
            <h4>
              <b>{!before.text ? "新增" : !after.text ? "删除" : "改写"}</b>
              {section.replaceAll(" / ", " › ")}
            </h4>
            {before.text && (
              <div className="note-before">
                {rewrite && <span>原来</span>}
                <FragmentPreview {...before} />
              </div>
            )}
            {after.text && (
              <div className="note-after">
                {rewrite && <span>改成</span>}
                <FragmentPreview {...after} />
              </div>
            )}
          </section>
        );
      })}
      {!all && changes.length > 5 && (
        <button type="button" className="btn txt sm" onClick={() => setAll(true)}>
          再看 {changes.length - 5} 处
        </button>
      )}
      <button
        type="button"
        className="btn txt sm"
        aria-expanded={full}
        onClick={() => setFull(!full)}
      >
        {full ? "收起全文" : "看全文"}
      </button>
      {full && <FullNote content={content} />}
    </div>
  );
}

/** 换位置：笔记库里的路径，补全已有的文件夹 */
function MoveNote({
  from,
  onClose,
  onMove,
}: {
  from: string;
  onClose: () => void;
  /** 换成功返回 null，不行返回原因 */
  onMove: (to: string) => Promise<string | null>;
}) {
  const [to, setTo] = useState(from.replace(/\.md$/, ""));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const { data: all = [] } = useQuery({
    queryKey: ["notes-list"],
    queryFn: () => api<string[]>("/api/notes/list"),
  });
  const folders = [...new Set(all.map((p) => p.split("/").slice(0, -1).join("/")).filter(Boolean))];
  const name = to.split("/").pop() ?? "";
  return (
    <Dialog title="换个位置" onClose={onClose}>
      {(close) => (
        <form
          className="dlg-body"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy || !to.trim()) return;
            setBusy(true);
            const why = await onMove(to.trim());
            setBusy(false);
            if (why) setErr(why);
            else close();
          }}
        >
          <label className="dlg-field">
            <span>笔记库里的路径（.md 可以不写）</span>
            <input
              className="input"
              list="note-folders"
              value={to}
              spellCheck={false}
              aria-invalid={!!err || undefined}
              aria-describedby={err ? "move-err" : undefined}
              onChange={(e) => {
                setTo(e.target.value);
                setErr("");
              }}
            />
            <datalist id="note-folders">
              {folders.map((f) => (
                <option key={f} value={`${f}/${name}`} />
              ))}
            </datalist>
          </label>
          {err ? (
            <p className="err" id="move-err" role="alert">
              {err}
            </p>
          ) : (
            <p className="faint">要放在 数学 / 408 / 英语 / 政治 下面；已经有同名笔记的不行。</p>
          )}
          <div className="dlg-acts">
            <button className="btn txt sm" type="button" onClick={close}>
              取消
            </button>
            <button className="btn sec sm" type="submit" aria-busy={busy || undefined}>
              换到这里
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
