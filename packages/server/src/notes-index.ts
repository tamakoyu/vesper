import { type FSWatcher, lstatSync, watch } from "node:fs";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { missingFile, NoteFileError, readNoteFile, vaultNotes } from "@vesper/agent";
import { noteResolver, noteTitle, parseWikiLinks, splitNoteSource } from "@vesper/core";

interface IndexedNote {
  path: string;
  mtime: number;
  size: number;
  hash: string;
  ctime: number | null;
  vault: string | null;
  links: string | null;
}

export interface NoteMatch {
  path: string;
  snippet: string;
}

function excerpt(text: string, at: number, length: number) {
  const from = Math.max(0, at - 26);
  const to = at + length + 62;
  return `${from ? "…" : ""}${text.slice(from, to).replace(/\s+/g, " ").trim()}${to < text.length ? "…" : ""}`;
}

const escapeLike = (text: string) => text.replace(/[\\%_]/g, "\\$&");
const quoteFts = (text: string) => `"${text.replace(/"/g, '""')}"`;

export class NotesIndex {
  private watcher?: FSWatcher;
  private timer?: ReturnType<typeof setTimeout>;
  private poll?: ReturnType<typeof setInterval>;
  private readonly changedFiles = new Set<string>();
  private force = false;
  private healthy = true;
  private filesByName = new Map<string, string[]>();
  private readonly trigram: boolean;

  constructor(
    private readonly sqlite: DatabaseSync,
    readonly root: string,
    readonly id: string,
    private readonly changed: () => void,
    private readonly onError: (error: unknown) => void,
  ) {
    this.trigram = /tokenize\s*=\s*'trigram'/i.test(
      String(sqlite.prepare("SELECT sql FROM sqlite_master WHERE name = 'notes_fts'").get()?.sql),
    );
  }

  start() {
    this.refresh();
    if (process.platform !== "linux") {
      try {
        this.watcher = watch(
          this.root,
          { recursive: true, persistent: false },
          (_event, filename) => {
            if (filename) {
              const path = filename.replace(/\\/g, "/");
              if (path.split("/").some((name) => name.startsWith("."))) return;
              if (/\.md$/i.test(path)) this.changedFiles.add(path);
            } else this.force = true;
            clearTimeout(this.timer);
            this.timer = setTimeout(() => this.update(), 100);
            this.timer.unref();
          },
        );
        this.watcher.on("error", (error) => {
          this.onError(error);
          this.watcher?.close();
          this.startPolling(1200);
        });
      } catch (error) {
        this.onError(error);
      }
    }
    // 轮询也兜底处理系统合并或漏报的文件事件。
    this.startPolling(this.watcher ? 15_000 : 1200);
  }

  private startPolling(interval: number) {
    clearInterval(this.poll);
    this.poll = setInterval(() => this.update(), interval);
    this.poll.unref();
  }

  stop() {
    clearTimeout(this.timer);
    clearInterval(this.poll);
    this.watcher?.close();
  }

  update() {
    try {
      this.refresh();
      if (!this.healthy) this.changed();
      this.healthy = true;
    } catch (error) {
      if (this.healthy) {
        this.onError(error);
        this.changed();
      }
      this.healthy = false;
    }
  }

  rows() {
    return this.sqlite
      .prepare("SELECT path, mtime, size, hash, ctime, vault, links FROM notes")
      .all() as unknown as IndexedNote[];
  }

  refresh() {
    const old = this.rows();
    const remaining = new Map(
      old.filter((note) => note.vault === this.id).map((note) => [note.path, note]),
    );
    const removed = old.filter((note) => note.vault !== this.id).map((note) => note.path);
    const updates: { note: IndexedNote; body: string; reindex: boolean }[] = [];
    const filesByName = new Map<string, string[]>();
    for (const path of vaultNotes(this.root, "", false)) {
      if (!/\.md$/i.test(path)) {
        const name = basename(path).normalize("NFC").toLowerCase();
        const matches = filesByName.get(name) ?? [];
        matches.push(path);
        filesByName.set(name, matches);
        continue;
      }
      const previous = remaining.get(path);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(join(this.root, path));
      } catch (error) {
        if (missingFile(error)) continue;
        throw error;
      }
      if (!st.isFile()) continue;
      if (
        !this.force &&
        !this.changedFiles.has(path) &&
        previous &&
        previous.mtime === st.mtimeMs &&
        previous.size === st.size &&
        previous.ctime === st.ctimeMs
      ) {
        remaining.delete(path);
        continue;
      }
      try {
        const file = readNoteFile(this.root, path);
        if (!file) continue;
        const reindex = file.version.hash !== previous?.hash;
        const body = reindex ? splitNoteSource(file.text).body : "";
        updates.push({
          note: {
            path,
            mtime: file.version.mtime,
            size: file.size,
            ctime: file.ctime,
            hash: file.version.hash,
            vault: this.id,
            links: reindex
              ? JSON.stringify([
                  ...new Set(
                    parseWikiLinks(body)
                      .map((link) => link.path)
                      .filter(Boolean),
                  ),
                ])
              : (previous?.links ?? null),
          },
          body,
          reindex,
        });
        remaining.delete(path);
      } catch (error) {
        if (!(error instanceof NoteFileError && [400, 409, 422].includes(error.statusCode)))
          throw error;
        // 文件正在写入时保留旧索引，下一次扫描再读；编码无效的文件跳过。
        if (error.statusCode === 409) remaining.delete(path);
      }
    }
    this.filesByName = filesByName;
    removed.push(...remaining.keys());
    this.changedFiles.clear();
    this.force = false;
    if (!removed.length && !updates.length) return;
    const removeNote = this.sqlite.prepare("DELETE FROM notes WHERE path = ?");
    const removeText = this.sqlite.prepare(
      "DELETE FROM notes_fts WHERE rowid = (SELECT rowid FROM notes WHERE path = ?)",
    );
    const upsert = this.sqlite.prepare(`
      INSERT INTO notes(path, title, mtime, size, hash, links, indexed_at, ctime, vault)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET mtime = excluded.mtime, size = excluded.size,
        hash = excluded.hash, links = excluded.links, indexed_at = excluded.indexed_at,
        ctime = excluded.ctime, vault = excluded.vault
      RETURNING rowid
    `);
    const addText = this.sqlite.prepare(
      "INSERT INTO notes_fts(rowid, path, title, body) VALUES (?, ?, ?, ?)",
    );
    this.sqlite.exec("BEGIN");
    try {
      for (const path of removed) {
        removeText.run(path);
        removeNote.run(path);
      }
      for (const { note, body, reindex } of updates) {
        if (reindex) removeText.run(note.path);
        const title = noteTitle(note.path);
        const row = upsert.get(
          note.path,
          title,
          note.mtime,
          note.size,
          note.hash,
          note.links,
          Date.now(),
          note.ctime,
          note.vault,
        );
        if (reindex) addText.run(Number(row?.rowid), note.path, title, body);
      }
      this.sqlite.exec("COMMIT");
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
    this.changed();
  }

  uniqueAttachment(name: string) {
    const matches = this.filesByName.get(basename(name).normalize("NFC").toLowerCase());
    return matches?.length === 1 ? matches[0] : undefined;
  }

  search(input: string): NoteMatch[] {
    const terms = [...new Set(input.trim().toLowerCase().split(/\s+/).filter(Boolean))].slice(
      0,
      12,
    );
    if (!terms.length) return [];
    const fts = this.trigram
      ? terms.filter((term) => [...term].length >= 3 && !term.includes("\0"))
      : [];
    const short = terms.filter((term) => !fts.includes(term));
    const clauses = short.map(() => "(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')");
    const params = short.flatMap((term) => Array(2).fill(`%${escapeLike(term)}%`) as string[]);
    if (fts.length) {
      clauses.unshift("notes_fts MATCH ?");
      params.unshift(fts.map(quoteFts).join(" AND "));
    }
    const rows = this.sqlite
      .prepare(`
      SELECT path, title, body FROM notes_fts WHERE ${clauses.join(" AND ")}
      ORDER BY CASE WHEN title LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END,
        ${fts.length ? "bm25(notes_fts, 0, 5, 1)," : ""} title, path LIMIT 100
    `)
      .all(...params, `%${escapeLike(input.trim())}%`) as { path: string; body: string }[];
    return rows.map(({ path, body }) => {
      const lower = body.toLowerCase();
      const term = terms.find((part) => lower.includes(part));
      return { path, snippet: term ? excerpt(body, lower.indexOf(term), term.length) : "" };
    });
  }

  backlinks(path: string): NoteMatch[] {
    const rows = this.rows();
    const resolve = noteResolver(rows.map((note) => note.path));
    const bodyFor = this.sqlite.prepare(
      "SELECT body FROM notes_fts WHERE rowid = (SELECT rowid FROM notes WHERE path = ?)",
    );
    return rows
      .flatMap((note) => {
        if (
          note.path === path ||
          !note.links ||
          !(JSON.parse(note.links) as string[]).some((link) => resolve(note.path, link) === path)
        )
          return [];
        const body = String(bodyFor.get(note.path)?.body ?? "");
        const link = parseWikiLinks(body).find((link) => resolve(note.path, link.path) === path);
        return link
          ? [{ path: note.path, snippet: excerpt(body, link.from, link.to - link.from) }]
          : [];
      })
      .sort((a, b) => a.path.localeCompare(b.path, "zh"));
  }
}
