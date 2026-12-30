import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { noteTitle, type WikiLink } from "@vesper/core";
import { type MouseEvent, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { resourceToken } from "../api.ts";
import { noteKey } from "../notes-draft.ts";
import {
  isNoteImage,
  type MarkdownBlock,
  noteBlocks,
  noteImagePaths,
  notePreview,
  previewMarker,
} from "../notes-markdown.ts";
import { RichText } from "../rich-text.tsx";

export const headingKey = (heading: string) => heading.normalize("NFC").trim().toLowerCase();

function SourceEditor({
  text,
  onEdit,
  onLeave,
}: {
  text: string;
  onEdit: (value: string) => void;
  onLeave: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const callbacks = useRef({ onEdit, onLeave, text });
  useLayoutEffect(() => {
    callbacks.current = { onEdit, onLeave, text };
  }, [onEdit, onLeave, text]);

  useLayoutEffect(() => {
    if (!container.current) return;
    const doc = callbacks.current.text;
    let blurFrame = 0;
    const view = new EditorView({
      parent: container.current,
      state: EditorState.create({
        doc,
        selection: { anchor: doc.length },
        extensions: [
          markdown(),
          history(),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ "aria-label": "编辑这一段", spellcheck: "false" }),
          keymap.of([
            {
              key: "Escape",
              run: () => {
                callbacks.current.onLeave();
                return true;
              },
            },
            ...defaultKeymap,
            ...historyKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) callbacks.current.onEdit(update.state.doc.toString());
          }),
          EditorView.domEventHandlers({
            blur: () => {
              // 等本次点击完成，再重切段落。这样点击下一段、链接或工具按钮不会丢。
              blurFrame = requestAnimationFrame(() => {
                if (!view.hasFocus) callbacks.current.onLeave();
              });
            },
          }),
        ],
      }),
    });
    view.focus();
    return () => {
      cancelAnimationFrame(blurFrame);
      view.destroy();
    };
  }, []);

  return <div className="nsrc" ref={container} />;
}

interface PreviewProps {
  vault: string;
  path: string;
  source: string;
  block: MarkdownBlock;
  resolveLink: (source: string, target: string) => string | undefined;
  onLink: (link: WikiLink) => void;
  onTask: (offset: number, done: boolean) => void;
  onEdit: () => void;
}

function PreviewBlock({
  vault,
  path,
  source,
  block,
  resolveLink,
  onLink,
  onTask,
  onEdit,
}: PreviewProps) {
  const preview = useMemo(() => notePreview(source), [source]);
  const decorate = useCallback(
    (host: HTMLElement) => {
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      const nodes: Text[] = [];
      while (walker.nextNode()) nodes.push(walker.currentNode as Text);
      for (const node of nodes) {
        if (node.parentElement?.closest("code, .katex")) continue;
        const parts = [...node.data.matchAll(previewMarker)];
        if (!parts.length) continue;
        const fragment = document.createDocumentFragment();
        let from = 0;
        for (const match of parts) {
          const item = preview.items[Number(match[1])];
          if (!item) continue;
          fragment.append(node.data.slice(from, match.index));
          from = match.index + match[0].length;
          if (item.kind === "task") {
            const input = document.createElement("input");
            input.type = "checkbox";
            input.checked = item.done;
            input.className = "chk";
            input.dataset.noteItem = match[1];
            input.setAttribute("aria-label", "完成");
            const li = node.parentElement?.closest("li");
            li?.classList.add("task-li");
            if (item.done) li?.classList.add("done");
            fragment.append(input);
            continue;
          }
          const link = item.kind === "wiki" ? item.link : undefined;
          const src =
            item.kind === "image"
              ? item.path
              : link?.embed && isNoteImage(link.path)
                ? link.path
                : "";
          if (src) {
            const paths = noteImagePaths(path, src, !!link);
            const first = paths.shift();
            if (first) {
              const img = document.createElement("img");
              img.className = "note-image";
              const width = link && /^\d+$/.test(link.alias) ? link.alias : undefined;
              if (width) img.width = Number(width);
              img.alt =
                item.kind === "image"
                  ? item.alt
                  : width
                    ? noteTitle(src)
                    : link?.alias || noteTitle(src);
              img.loading = "lazy";
              img.referrerPolicy = "no-referrer";
              const token = resourceToken().replace(/^\?/, "&");
              const suffix = new URLSearchParams();
              for (const candidate of paths) suffix.append("candidate", candidate);
              if (link) suffix.set("wiki", "1");
              img.src = `/api/notes/image?${noteKey(vault, first)}&${suffix}${token}`;
              fragment.append(img);
              continue;
            }
          }
          if (link) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = resolveLink(path, link.path) ? "wikilink" : "wikilink missing";
            button.dataset.noteItem = match[1];
            button.textContent =
              link.alias || (link.path ? noteTitle(link.path.replace(/\\/g, "/")) : link.anchor);
            if (button.classList.contains("missing")) button.title = "还没有这篇，点一下新建";
            fragment.append(button);
          } else fragment.append(src);
        }
        fragment.append(node.data.slice(from));
        node.replaceWith(fragment);
      }
    },
    [path, preview, resolveLink, vault],
  );

  function click(event: MouseEvent<HTMLElement>) {
    const target = event.target instanceof Element ? event.target : null;
    const control = target?.closest<HTMLElement>("[data-note-item]");
    if (control) {
      const item = preview.items[Number(control.dataset.noteItem)];
      if (item?.kind === "wiki") onLink(item.link);
      if (item?.kind === "task") onTask(block.from + item.offset, !item.done);
    } else if (!target?.closest("a, button") && !window.getSelection()?.toString()) onEdit();
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: 段落正文可点选；键盘使用同一段的原生编辑按钮。
    <div className="nb-blk rich" data-note-block={block.from} onClick={click}>
      <button className="note-edit-key" type="button" onClick={onEdit}>
        编辑这一段
      </button>
      {block.code !== undefined ? (
        <pre>
          <code>{block.code}</code>
        </pre>
      ) : (
        <RichText
          text={
            block.heading
              ? `${"#".repeat(block.heading.level)} ${notePreview(block.heading.text).text}`
              : preview.text
          }
          decorate={decorate}
        />
      )}
    </div>
  );
}

function Properties({ prefix }: { prefix: string }) {
  const yaml = prefix
    .replace(/^\uFEFF?/, "")
    .split(/\r?\n/)
    .slice(1);
  while (yaml.at(-1) === "") yaml.pop();
  yaml.pop();
  if (!yaml.length) return null;
  const rows = yaml.flatMap((line) => {
    const pair = /^(\S[^:]*):\s*(.*)$/.exec(line);
    return pair ? [{ key: pair[1] ?? "", value: pair[2] ?? "" }] : [];
  });
  return rows.length ? (
    <dl className="props">
      {rows.map(({ key, value }, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 静态属性，YAML 里可能有同名字段。
        <div key={i}>
          <dt>{key}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  ) : null;
}

export function NoteContent({
  vault,
  path,
  body,
  prefix,
  resolveLink,
  onLink,
  onEdit,
}: {
  vault: string;
  path: string;
  body: string;
  prefix: string;
  resolveLink: PreviewProps["resolveLink"];
  onLink: PreviewProps["onLink"];
  onEdit: (body: string) => void;
}) {
  const [editing, setEditing] = useState<{
    original: string;
    from: number;
    to: number;
    join: string;
  }>();
  const lastEdited = useRef<number | "append" | null>(null);
  const shown = editing?.original ?? body;
  const blocks = useMemo(() => noteBlocks(shown), [shown]);
  function leave(focus = false) {
    // 上一段的失焦回调可能和打开下一段发生在同一帧。
    setEditing((current) => (current === editing ? undefined : current));
    if (focus)
      requestAnimationFrame(() => {
        const offset = lastEdited.current;
        const target =
          offset === "append" ? ".nend" : `[data-note-block="${offset}"] .note-edit-key`;
        (
          document.querySelector<HTMLElement>(target) ??
          document.querySelector<HTMLElement>(".nend")
        )?.focus();
      });
  }
  function edit(block: MarkdownBlock) {
    const shift = editing && block.from >= editing.to ? body.length - editing.original.length : 0;
    lastEdited.current = block.from + shift;
    setEditing({ original: body, from: block.from + shift, to: block.to + shift, join: "" });
  }
  function append() {
    lastEdited.current = "append";
    const join = !body.trim() || body.endsWith("\n\n") ? "" : body.endsWith("\n") ? "\n" : "\n\n";
    setEditing({ original: body, from: body.length, to: body.length, join });
  }

  const source = editing && (
    <SourceEditor
      key={`${editing.from}:${editing.to}`}
      text={editing.original.slice(editing.from, editing.to)}
      onEdit={(value) =>
        onEdit(
          editing.original.slice(0, editing.from) +
            (value ? editing.join + value : "") +
            editing.original.slice(editing.to),
        )
      }
      onLeave={() => leave(document.activeElement?.closest(".nsrc") != null)}
    />
  );

  return (
    <div className="nin rich">
      <Properties prefix={prefix} />
      {blocks.map((block, index) =>
        editing && editing.from === block.from && editing.to === block.to ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: 预览按段落位置复用，避免失焦重绘时打断另一段的点击。
          <div key={index} data-note-block={block.from}>
            {source}
          </div>
        ) : (
          <PreviewBlock
            // biome-ignore lint/suspicious/noArrayIndexKey: 同一段落位置在自动保存期间需要保留焦点。
            key={index}
            vault={vault}
            path={path}
            source={shown.slice(block.from, block.to)}
            block={block}
            resolveLink={resolveLink}
            onLink={onLink}
            onEdit={() => edit(block)}
            onTask={(offset, done) => {
              if (editing) {
                // 活动段落可能改变了后续偏移，换算到当前草稿再切换复选框。
                if (offset >= editing.to) offset += body.length - editing.original.length;
                leave();
              }
              onEdit(body.slice(0, offset) + (done ? "x" : " ") + body.slice(offset + 1));
            }}
          />
        ),
      )}
      {editing?.from === editing?.to && editing ? (
        source
      ) : (
        <button className="nend" type="button" onClick={append}>
          新增一段
        </button>
      )}
    </div>
  );
}
