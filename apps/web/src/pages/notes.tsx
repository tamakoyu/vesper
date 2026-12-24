import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import {
  isSupportNote,
  noteDir,
  noteRelativePath,
  noteResolver,
  noteTitle,
  type WikiLink,
} from "@vesper/core";
import type { NoteDocument, NoteMatch, NoteRename, NoteTree } from "@vesper/server";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ApiError, api } from "../api.ts";
import { prefersReduced, Tabs, toast } from "../motion.tsx";
import { type NoteDraft, normalBody, noteDraft, noteKey, notesChanged } from "../notes-draft.ts";
import { noteBlocks, outsideChanges } from "../notes-markdown.ts";
import { openSettings } from "../settings-dialog.tsx";
import { headingKey, NoteContent } from "./note-content.tsx";

const documentApi = "/api/notes/document";
const errorText = (error: unknown) => (error as Error).message;
type Drawer = "tree" | "side";

interface Folder {
  folders: Map<string, Folder>;
  files: string[];
}
const folder = (): Folder => ({ folders: new Map(), files: [] });
function fileTree(paths: string[]) {
  const root = folder();
  for (const path of paths) {
    let dir = root;
    for (const name of noteDir(path).split("/").filter(Boolean)) {
      const child = dir.folders.get(name) ?? folder();
      dir.folders.set(name, child);
      dir = child;
    }
    dir.files.push(path);
  }
  return root;
}

function FileTree({
  dir,
  prefix = "",
  selected,
  expanded,
  toggle,
  open,
}: {
  dir: Folder;
  prefix?: string;
  selected: string | undefined;
  expanded: Set<string>;
  toggle: (folder: string) => void;
  open: (path: string) => void;
}) {
  return (
    <ul className="note-tree-list">
      {[...dir.folders].map(([name, child]) => {
        const path = `${prefix}${name}`;
        const shown = expanded.has(path);
        return (
          <li key={path}>
            <button
              className="nt-row dir"
              type="button"
              aria-expanded={shown}
              onClick={() => toggle(path)}
            >
              <i className="tw" aria-hidden="true" />
              <span>{name}</span>
            </button>
            {shown && (
              <FileTree
                dir={child}
                prefix={`${path}/`}
                selected={selected}
                expanded={expanded}
                toggle={toggle}
                open={open}
              />
            )}
          </li>
        );
      })}
      {dir.files.map((path) => (
        <li key={path}>
          <button
            className="nt-row file"
            type="button"
            aria-current={path === selected ? "true" : undefined}
            onClick={() => open(path)}
            title={noteTitle(path)}
          >
            <span>{noteTitle(path)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function snippet(text: string, query = "") {
  const plain = text
    .replace(/!?\[\[([^\]|]+)(?:\\?\|([^\]]+))?\]\]/g, (_all, path, alias) => alias ?? path)
    .replace(/\[!\w+\]|[#>*=`]/g, "");
  const at = query ? plain.toLowerCase().indexOf(query.toLowerCase()) : -1;
  return at < 0 ? (
    plain
  ) : (
    <>
      {plain.slice(0, at)}
      <mark>{plain.slice(at, at + query.length)}</mark>
      {plain.slice(at + query.length)}
    </>
  );
}

const ChangeVault = ({ className = "btn txt sm" }: { className?: string }) => (
  <button type="button" className={className} onClick={() => openSettings("notes")}>
    换位置
  </button>
);

function NoteEditor({
  draft,
  renameOnOpen,
  resolveLink,
  links,
  drawer,
  toggleDrawer,
  closeDrawer,
  open,
  openWiki,
  create,
}: {
  renameOnOpen: boolean;
  draft: NoteDraft;
  resolveLink: (source: string, target: string) => string | undefined;
  links: {
    data: NoteMatch[] | undefined;
    isPending: boolean;
    isError: boolean;
    refetch: () => void;
  };
  drawer: Drawer | undefined;
  toggleDrawer: (drawer: Drawer) => void;
  closeDrawer: () => void;
  open: (path: string, anchor?: string) => void;
  openWiki: (path: string, link: WikiLink) => void;
  create: (path: string, unique?: boolean, source?: string) => Promise<NoteDocument>;
}) {
  const s = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
  const [tab, setTab] = useState<"back" | "outline">("back");
  const [name, setName] = useState(renameOnOpen ? noteTitle(draft.path) : undefined);
  const [busy, setBusy] = useState(false);
  const [diff, setDiff] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const renameField = useRef<HTMLInputElement>(null);
  const lastBusy = useRef(false);
  const title = noteTitle(draft.path);
  const headings = useMemo(() => noteBlocks(s.body).filter((b) => b.heading), [s.body]);
  useEffect(() => {
    void draft.load();
    const poll = setInterval(() => void draft.load(), 3000);
    return () => clearInterval(poll);
  }, [draft]);

  useEffect(() => {
    if (!renameOnOpen) return;
    renameField.current?.focus();
    renameField.current?.select();
  }, [renameOnOpen]);

  function jump(offset: number) {
    const target = document.querySelector<HTMLElement>(`[data-note-block="${offset}"]`);
    target?.scrollIntoView({ behavior: prefersReduced() ? "auto" : "smooth", block: "start" });
    if (drawer) closeDrawer();
  }

  function editName() {
    setName(title);
    requestAnimationFrame(() => {
      renameField.current?.focus();
      renameField.current?.select();
    });
  }

  async function perform(run: () => Promise<void>) {
    if (lastBusy.current) return;
    lastBusy.current = true;
    setBusy(true);
    try {
      await run();
    } catch (error) {
      toast(errorText(error));
    } finally {
      lastBusy.current = false;
      setBusy(false);
    }
  }

  async function rename(value: string) {
    if (value.trim() === title || !value.trim()) {
      setName(undefined);
      return;
    }
    await perform(async () => {
      if (!(await draft.flush())) return;
      const current = draft.getSnapshot().base;
      if (!current) return;
      let result: NoteRename;
      try {
        result = await api<NoteRename>("/api/notes/rename", {
          method: "POST",
          body: { vault: draft.vault, path: draft.path, name: value, version: current.version },
        });
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) void draft.load();
        throw error;
      }
      setName(undefined);
      if (!result.undo) return;
      noteDraft(draft.vault, result.note.path).replace(result.note);
      draft.replace(null);
      void notesChanged();
      open(result.note.path);
      toast(result.links ? `改名了，${result.links} 处链接一起改了` : "改名了", {
        undo: () => {
          void (async () => {
            const renamed = noteDraft(draft.vault, result.note.path);
            if (renamed.dirty) throw new Error("改名后的笔记有未保存的修改");
            const restored = await api<NoteDocument>("/api/notes/rename/undo", {
              method: "POST",
              body: { vault: draft.vault, undo: result.undo },
            });
            renamed.replace(null);
            noteDraft(draft.vault, restored.path).replace(restored);
            void notesChanged();
            open(restored.path);
            toast("已撤销改名");
          })().catch((error) => toast(errorText(error)));
        },
      });
    });
  }

  async function keepBoth() {
    await perform(async () => {
      const dir = noteDir(draft.path);
      const path = `${dir ? `${dir}/` : ""}${title}（我的修改）.md`;
      const copy = await create(path, true, draft.sourceForCopy());
      await draft.takeOutside();
      setDiff(false);
      toast(`我的修改存成了「${noteTitle(copy.path)}」`);
    });
  }

  const doc = s.base;
  const backing = links.data ?? [];
  const saved = s.conflict ? "未保存" : s.error ? "保存失败" : draft.dirty ? "保存中…" : "已保存";

  return (
    <>
      <section className="ndoc" aria-label="笔记正文">
        <header className="chead">
          <div className="r1">
            <button
              className="hbtn only-narrow-n"
              type="button"
              aria-expanded={drawer === "tree"}
              aria-controls="notes-tree"
              onClick={() => toggleDrawer("tree")}
            >
              文件
            </button>
            {doc && <h2 className="sr">笔记</h2>}
            {doc && name !== undefined ? (
              <form
                className="note-rename"
                onSubmit={(e) => {
                  e.preventDefault();
                  void rename(name);
                }}
              >
                <input
                  ref={renameField}
                  className="input ren"
                  aria-label="笔记名"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  readOnly={busy}
                  onBlur={() => {
                    if (!lastBusy.current) void rename(name);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setName(undefined);
                      requestAnimationFrame(() =>
                        document.querySelector<HTMLElement>(".note-title")?.focus(),
                      );
                    }
                  }}
                />
              </form>
            ) : (
              <h1>
                {doc ? (
                  <button
                    className="note-title"
                    type="button"
                    onClick={editName}
                    disabled={busy || s.conflict}
                    title="点一下改名"
                  >
                    {title}
                  </button>
                ) : (
                  "笔记"
                )}
              </h1>
            )}
            <span className="sp" />
            {doc && (
              <div className="head-acts note-actions">
                <button
                  className="hbtn only-mid"
                  type="button"
                  aria-expanded={drawer === "side"}
                  aria-controls="notes-side"
                  onClick={() => toggleDrawer("side")}
                >
                  反向链接 {backing.length}
                </button>
                <button
                  className="hbtn note-rename-button"
                  type="button"
                  onClick={editName}
                  disabled={busy || s.conflict}
                >
                  改名
                </button>
                <button
                  className="hbtn"
                  type="button"
                  onClick={() => setDeleteOpen((x) => !x)}
                  aria-expanded={deleteOpen}
                  disabled={busy || s.conflict}
                >
                  删除
                </button>
              </div>
            )}
          </div>
          {doc && (
            <div className="meta">
              {noteDir(draft.path) && <>{noteDir(draft.path)} · </>}
              <output>{saved}</output>
            </div>
          )}
        </header>

        {deleteOpen && doc && (
          <div className="nconf">
            <span>将「{title}」移到笔记库的 .trash</span>
            <span className="sp" />
            <button className="btn txt sm" type="button" onClick={() => setDeleteOpen(false)}>
              取消
            </button>
            <button
              className="btn sec sm"
              type="button"
              onClick={() =>
                void perform(async () => {
                  if (!(await draft.flush())) return;
                  const current = draft.getSnapshot().base;
                  if (!current) return;
                  await api(documentApi, {
                    method: "DELETE",
                    body: {
                      vault: draft.vault,
                      path: draft.path,
                      version: current.version,
                    },
                  });
                  draft.replace(null);
                  setDeleteOpen(false);
                  void notesChanged();
                  toast("笔记已移到 .trash");
                })
              }
            >
              移到废纸篓
            </button>
          </div>
        )}

        {s.conflict && (
          <div className="nconf" role="alert">
            <b>{s.outside === null ? "这篇在外面被移走了" : "这篇在外面被改过"}</b>
            <span className="sp" />
            <button
              className="btn txt sm"
              type="button"
              disabled={s.outside === undefined}
              onClick={() => setDiff((x) => !x)}
            >
              {diff ? "收起" : "看改了什么"}
            </button>
            <button
              className="btn sec sm"
              type="button"
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  await draft.takeOutside();
                  setDiff(false);
                })
              }
            >
              用外面的版本
            </button>
            <button
              className="btn sec sm"
              type="button"
              disabled={busy}
              onClick={() => void keepBoth()}
            >
              两份都留
            </button>
            {diff && s.outside !== undefined && (
              <pre className="nconf-diff">
                {outsideChanges(
                  normalBody((doc?.prefix ?? "") + (doc?.body ?? "")),
                  normalBody((s.outside?.prefix ?? "") + (s.outside?.body ?? "")),
                ) || "正文和属性相同，文件时间或换行已变化。"}
              </pre>
            )}
          </div>
        )}

        {s.error && (
          <div className="note-error" role="alert">
            <p>{s.error}</p>
            <button
              className="btn sec sm"
              type="button"
              onClick={() => {
                if (s.conflict || !draft.dirty) void draft.load();
                else void draft.flush();
              }}
            >
              重试
            </button>
          </div>
        )}
        <div className="nbody">
          {doc ? (
            <NoteContent
              key={s.generation}
              vault={draft.vault}
              path={draft.path}
              body={s.body}
              prefix={doc.prefix}
              resolveLink={resolveLink}
              onLink={(link) => openWiki(draft.path, link)}
              onEdit={(body) => {
                if (!lastBusy.current) draft.edit(body);
              }}
            />
          ) : (
            !s.error && (
              <div className="note-empty" role="status">
                {doc === null ? "这篇笔记已移走" : "正在读…"}
              </div>
            )
          )}
        </div>
      </section>

      {doc && (
        <aside
          id="notes-side"
          className={`rside nside${drawer === "side" ? " open" : ""}`}
          aria-label="笔记旁栏"
          onKeyDown={(e) => {
            if (e.key === "Escape" && drawer === "side") closeDrawer();
          }}
        >
          <Tabs
            label="笔记旁栏"
            value={tab}
            onChange={setTab}
            tabs={[
              {
                id: "back",
                label: (
                  <>
                    反向链接<span className="count">{backing.length}</span>
                  </>
                ),
                controls: "notes-pane",
              },
              { id: "outline", label: "大纲", controls: "notes-pane" },
            ]}
            end={
              <button className="btn txt sm only-mid" type="button" onClick={closeDrawer}>
                收起
              </button>
            }
          />
          <div
            className="body"
            id="notes-pane"
            role="tabpanel"
            aria-label={tab === "back" ? "反向链接" : "大纲"}
          >
            {tab === "back" ? (
              links.isError ? (
                <div role="alert">
                  <p className="side-empty">读不到反向链接</p>
                  <button className="btn txt sm" type="button" onClick={links.refetch}>
                    重试
                  </button>
                </div>
              ) : links.isPending ? (
                <p className="side-empty" role="status">
                  正在读…
                </p>
              ) : backing.length ? (
                backing.map(({ path, snippet: context }) => (
                  <div className="bl" key={path}>
                    <button type="button" onClick={() => open(path)}>
                      {noteTitle(path)}
                    </button>
                    <small>{noteDir(path)}</small>
                    <p className="rich">{snippet(context)}</p>
                  </div>
                ))
              ) : (
                <p className="side-empty">没有别的笔记链到这篇</p>
              )
            ) : headings.length ? (
              <ul className="outline">
                {headings.map(
                  (block) =>
                    block.heading && (
                      <li
                        key={block.from}
                        style={{ paddingInlineStart: `${(block.heading.level - 1) * 7}px` }}
                      >
                        <button type="button" onClick={() => jump(block.from)}>
                          {block.heading.text}
                        </button>
                      </li>
                    ),
                )}
              </ul>
            ) : (
              <p className="side-empty">这篇没有小标题</p>
            )}
          </div>
        </aside>
      )}
    </>
  );
}

export function NotesPage() {
  const { path: target } = useSearch({ from: "/notes" });
  const tree = useQuery({
    queryKey: ["notes", "tree"],
    queryFn: () => api<NoteTree | null>("/api/notes/tree"),
    refetchInterval: 3000,
    staleTime: 0,
  });

  return (
    <VaultPage
      key={tree.data?.id ?? ""}
      tree={tree.data}
      isPending={tree.isPending}
      error={tree.error}
      retry={() => void tree.refetch()}
      target={target}
    />
  );
}

function VaultPage({
  tree,
  isPending,
  error,
  retry,
  target,
}: {
  tree: NoteTree | null | undefined;
  isPending: boolean;
  error: Error | null;
  retry: () => void;
  /** 从会话里点过来要看的那篇 */
  target: string | undefined;
}) {
  const [selected, select] = useState<string>();
  const [renameOnOpen, setRenameOnOpen] = useState<string>();
  const [folders, setFolders] = useState<Set<string>>(new Set());
  const [drawer, setDrawer] = useState<Drawer>();
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const [creating, setCreating] = useState(false);
  const [anchor, setAnchor] = useState<{ path: string; label: string }>();
  const paths = tree?.paths;
  const shown = useMemo(() => (paths ?? []).filter((p) => !isSupportNote(p)), [paths]);
  const path = selected ?? (target && paths?.includes(target) ? target : shown[0]);
  const id = tree?.id ?? "";
  const resolver = useMemo(() => noteResolver(paths ?? []), [paths]);
  const files = useMemo(() => fileTree(shown), [shown]);
  const observedDraft = useMemo(() => (path && id ? noteDraft(id, path) : undefined), [id, path]);
  const backlinks = useQuery({
    queryKey: ["notes", id, "backlinks", path],
    enabled: !!path && !!id,
    queryFn: () => api<NoteMatch[]>(`/api/notes/backlinks?${noteKey(id, path ?? "")}`),
  });
  const hits = useQuery({
    queryKey: ["notes", id, "search", term],
    enabled: !!id && !!term,
    queryFn: ({ signal }) =>
      api<NoteMatch[]>(`/api/notes/search?${new URLSearchParams({ vault: id, q: term })}`, {
        signal,
      }),
    select: (found) => found.filter((hit) => !isSupportNote(hit.path)),
  });
  useEffect(() => {
    const timer = setTimeout(() => setTerm(query.trim()), 160);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!path) return;
    setFolders((previous) => {
      const next = new Set(previous);
      let dir = noteDir(path);
      while (dir) {
        next.add(dir);
        dir = noteDir(dir);
      }
      return next;
    });
  }, [path]);

  useEffect(() => {
    if (!anchor || !observedDraft || anchor.path !== observedDraft.path) return;
    const scroll = () => {
      const state = observedDraft.getSnapshot();
      if (!state.base) return;
      const block = noteBlocks(state.body).find(
        (b) => b.heading && headingKey(b.heading.text) === headingKey(anchor.label),
      );
      requestAnimationFrame(() => {
        if (block)
          document
            .querySelector(`[data-note-block="${block.from}"]`)
            ?.scrollIntoView({ block: "start" });
        setAnchor((value) => (value === anchor ? undefined : value));
      });
    };
    scroll();
    return observedDraft.subscribe(scroll);
  }, [anchor, observedDraft]);

  function toggleDrawer(next: Drawer) {
    if (drawer === next) return closeDrawer();
    setDrawer(next);
    requestAnimationFrame(() => {
      const selector = next === "tree" ? "#notes-tree input" : '#notes-side [aria-selected="true"]';
      document.querySelector<HTMLElement>(selector)?.focus();
    });
  }
  function closeDrawer() {
    setDrawer(undefined);
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLElement>(
          drawer === "tree" ? ".only-narrow-n" : ".note-actions .only-mid",
        )
        ?.focus(),
    );
  }

  function open(next: string, heading?: string) {
    setRenameOnOpen(undefined);
    select(next);
    if (drawer) closeDrawer();
    setAnchor(heading ? { path: next, label: heading } : undefined);
  }

  async function create(pathname: string, unique = false, source?: string) {
    const file = await api<NoteDocument>(documentApi, {
      method: "POST",
      body: { vault: id, path: pathname, unique, source },
    });
    noteDraft(id, file.path).replace(file);
    void notesChanged();
    return file;
  }

  async function add(pathname?: string, heading?: string) {
    if (creating || !id) return;
    setCreating(true);
    const dir = path && !isSupportNote(path) ? noteDir(path) : "";
    try {
      const file = await create(pathname ?? `${dir ? `${dir}/` : ""}未命名.md`, !pathname);
      setQuery("");
      setTerm("");
      open(file.path, heading);
      if (!pathname) setRenameOnOpen(file.path);
      else toast(`新建了「${noteTitle(file.path)}」`);
    } catch (e) {
      if (pathname && e instanceof ApiError && e.status === 409) {
        const existing = await api<NoteDocument | null>(
          `${documentApi}?${noteKey(id, pathname)}`,
        ).catch(() => null);
        if (existing) {
          open(existing.path, heading);
          return;
        }
      }
      toast(errorText(e));
    } finally {
      setCreating(false);
    }
  }

  function openWiki(source: string, link: WikiLink) {
    const resolved = resolver(source, link.path);
    if (resolved) return open(resolved, link.anchor);
    const target = link.path.replace(/\\/g, "/");
    const dir = noteDir(source);
    const relative = target.startsWith("./") || target.startsWith("../") || !target.includes("/");
    const next = relative ? noteRelativePath(dir, target) : target;
    if (!next) return toast("双链指向了笔记库外面的路径");
    void add(/\.md$/i.test(next) ? next : `${next}.md`, link.anchor);
  }

  const showEditor = !!observedDraft && !error;
  return (
    <div className={`notes${showEditor ? "" : " no-note-side"}`} data-drawer={drawer}>
      <aside
        id="notes-tree"
        className={`ntree${drawer === "tree" ? " open" : ""}`}
        aria-label="笔记库"
        onKeyDown={(e) => {
          if (e.key === "Escape" && drawer === "tree") closeDrawer();
        }}
      >
        <div className="nt-top">
          <input
            className="input search"
            placeholder="搜索笔记"
            aria-label="搜索笔记"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            disabled={!tree || !!error}
          />
          <button
            className="icon-btn"
            type="button"
            onClick={() => void add()}
            aria-label="新建笔记"
            title="新建笔记"
            disabled={!tree || !!error || creating}
          >
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <path
                d="M8 3v10M3 8h10"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>
        <div className="nt-scroll">
          {tree &&
            !error &&
            (query.trim() ? (
              term !== query.trim() || hits.isPending ? (
                <p className="nt-count" role="status">
                  正在搜索…
                </p>
              ) : hits.isError ? (
                <div role="alert">
                  <p className="nt-count">搜索失败</p>
                  <button className="btn txt sm" type="button" onClick={() => void hits.refetch()}>
                    重试
                  </button>
                </div>
              ) : (
                <>
                  <div className="nt-count" role="status">
                    {hits.data?.length ? `${hits.data.length} 篇` : "没有找到"}
                  </div>
                  {hits.data?.map((hit) => (
                    <button
                      type="button"
                      className="nt-hit"
                      key={hit.path}
                      onClick={() => open(hit.path)}
                    >
                      <b>{noteTitle(hit.path)}</b>
                      <small>{noteDir(hit.path)}</small>
                      {hit.snippet && <small>{snippet(hit.snippet, term)}</small>}
                    </button>
                  ))}
                </>
              )
            ) : (
              <FileTree
                dir={files}
                selected={path}
                expanded={folders}
                open={open}
                toggle={(dir) =>
                  setFolders((open) => {
                    const next = new Set(open);
                    if (next.has(dir)) next.delete(dir);
                    else next.add(dir);
                    return next;
                  })
                }
              />
            ))}
        </div>
        <div className="nt-foot">
          <span>{tree?.name ?? "笔记库"}</span>
          {tree && <span className="faint">{tree.kind}</span>}
          <span className="sp" />
          <ChangeVault />
        </div>
      </aside>
      {showEditor ? (
        <NoteEditor
          key={observedDraft.path}
          draft={observedDraft}
          renameOnOpen={renameOnOpen === observedDraft.path}
          resolveLink={resolver}
          links={backlinks}
          drawer={drawer}
          toggleDrawer={toggleDrawer}
          closeDrawer={closeDrawer}
          open={open}
          openWiki={openWiki}
          create={create}
        />
      ) : (
        <section className="ndoc" aria-label="笔记正文">
          <header className="chead">
            <div className="r1">
              <button
                className="hbtn only-narrow-n"
                type="button"
                aria-controls="notes-tree"
                aria-expanded={drawer === "tree"}
                onClick={() => toggleDrawer("tree")}
              >
                文件
              </button>
              <h1>笔记</h1>
            </div>
          </header>
          <div className="nbody">
            {error ? (
              <div className="note-error" role="alert">
                <p>读不到笔记库：{error.message}</p>
                <button className="btn sec sm" type="button" onClick={retry}>
                  重试
                </button>
                <ChangeVault />
              </div>
            ) : isPending ? (
              <div className="note-empty" role="status">
                正在读…
              </div>
            ) : (
              <div className="note-empty">
                <p>{tree ? "笔记库是空的" : "没有可用的笔记库"}</p>
                {tree ? (
                  <button
                    className="btn sec sm"
                    type="button"
                    onClick={() => void add()}
                    disabled={creating}
                  >
                    新建笔记
                  </button>
                ) : (
                  <ChangeVault className="btn sec sm" />
                )}
              </div>
            )}
          </div>
        </section>
      )}
      {drawer && (
        <button
          className="note-scrim"
          type="button"
          tabIndex={-1}
          aria-label="关闭抽屉"
          onClick={closeDrawer}
        />
      )}
    </div>
  );
}
