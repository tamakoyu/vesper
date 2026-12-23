import { noteSourceWithBody } from "@vesper/core";
import type { NoteDocument } from "@vesper/server";
import { ApiError, api, socket } from "./api.ts";
import { queryClient } from "./queries.ts";

export const noteKey = (vault: string, path: string) =>
  new URLSearchParams({ vault, path }).toString();
export const normalBody = (text: string) => text.replace(/\r\n?/g, "\n");

interface DraftState {
  base: NoteDocument | null | undefined;
  body: string;
  saving: boolean;
  conflict: boolean;
  outside: NoteDocument | null | undefined;
  error: string;
  generation: number;
}

const drafts = new Map<string, NoteDraft>();

export const notesChanged = () => queryClient.invalidateQueries({ queryKey: ["notes"] });
socket.on((message) => {
  if (
    message.type === "hello" ||
    (message.type === "data.changed" && message.what.includes("notes"))
  ) {
    if (message.type === "hello") void notesChanged();
    for (const draft of drafts.values()) if (draft.observed) void draft.load();
  }
});

export const hasUnsavedNotes = () => [...drafts.values()].some((draft) => draft.dirty);

window.addEventListener("beforeunload", (event) => {
  if (hasUnsavedNotes()) event.preventDefault();
});

export class NoteDraft {
  private state: DraftState = {
    base: undefined,
    body: "",
    saving: false,
    conflict: false,
    outside: undefined,
    error: "",
    generation: 0,
  };
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private request: Promise<void> | undefined;
  private epoch = 0;
  private readOrder = 0;

  constructor(
    readonly vault: string,
    readonly path: string,
  ) {}

  get dirty() {
    return (
      !!this.state.base &&
      (this.state.body !== normalBody(this.state.base.body) || this.state.saving)
    );
  }

  get observed() {
    return this.listeners.size > 0;
  }

  getSnapshot = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    drafts.set(noteKey(this.vault, this.path), this);
    return () => {
      this.listeners.delete(listener);
      if (!this.observed && this.dirty && !this.state.conflict && !this.state.error)
        void this.flush();
      this.release();
    };
  };

  private release() {
    if (!this.observed && !this.dirty) {
      const key = noteKey(this.vault, this.path);
      if (drafts.get(key) === this) drafts.delete(key);
    }
  }

  private set(change: Partial<DraftState>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  private fetch() {
    return api<NoteDocument | null>(`/api/notes/document?${noteKey(this.vault, this.path)}`);
  }

  replace = (document: NoteDocument | null) => {
    clearTimeout(this.timer);
    this.epoch++;
    this.set({
      base: document,
      body: normalBody(document?.body ?? ""),
      error: "",
      conflict: false,
      outside: undefined,
      generation: this.state.generation + 1,
    });
  };

  async load(afterConflict = false) {
    if (this.request && !afterConflict) return;
    const epoch = this.epoch;
    const order = ++this.readOrder;
    try {
      const file = await this.fetch();
      if (epoch !== this.epoch || order !== this.readOrder) return;
      const base = this.state.base;
      if (
        this.state.conflict ||
        (this.dirty &&
          (base?.version.hash !== file?.version.hash ||
            base?.version.mtime !== file?.version.mtime))
      ) {
        clearTimeout(this.timer);
        this.set({ conflict: true, outside: file, error: "" });
      } else if (
        !base ||
        base.version.hash !== file?.version.hash ||
        base.version.mtime !== file?.version.mtime
      ) {
        if (base === null && file === null && !this.state.error) return;
        this.replace(file);
      } else if (this.state.error && !this.dirty) this.set({ error: "" });
    } catch (error) {
      if (epoch === this.epoch && order === this.readOrder)
        this.set({ error: (error as Error).message });
    }
  }

  edit = (body: string) => {
    if (!this.state.base || this.state.body === body) return;
    this.set({ body, error: "" });
    clearTimeout(this.timer);
    if (!this.state.conflict && this.dirty) this.timer = setTimeout(() => void this.flush(), 700);
  };

  async flush(): Promise<boolean> {
    clearTimeout(this.timer);
    if (this.request) await this.request;
    const { base, body, conflict } = this.state;
    if (conflict) return false;
    if (!base || body === normalBody(base.body)) return true;
    if (!this.request) {
      this.epoch++;
      this.set({ saving: true, error: "" });
      this.request = this.save(base, body).finally(() => {
        this.request = undefined;
        this.set({ saving: false });
        this.release();
      });
    }
    await this.request;
    if (this.state.conflict || this.state.error) return false;
    return !this.dirty || this.flush();
  }

  private async save(base: NoteDocument, body: string) {
    try {
      const file = await api<NoteDocument>("/api/notes/document", {
        method: "PUT",
        body: { vault: this.vault, path: this.path, version: base.version, body },
      });
      const saved = normalBody(file.body);
      if (this.state.body === body && saved !== body) this.replace(file);
      else this.set({ base: file });
      void notesChanged();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        this.set({ conflict: true });
        await this.load(true);
      } else this.set({ error: (error as Error).message });
    }
  }

  async takeOutside() {
    const file = await this.fetch();
    this.replace(file);
  }

  sourceForCopy() {
    const { base, body } = this.state;
    const original = (base?.prefix ?? "") + (base?.body ?? "");
    const crlf = original.match(/\r\n/g)?.length ?? 0;
    const lf = (original.match(/\n/g)?.length ?? 0) - crlf;
    const newline = crlf > lf ? "\r\n" : "\n";
    const prefix = base?.prefix ?? "";
    const source = noteSourceWithBody(prefix, body);
    return prefix + source.slice(prefix.length).replace(/\n/g, newline);
  }
}

export function noteDraft(vault: string, path: string) {
  const key = noteKey(vault, path);
  const existing = drafts.get(key);
  if (existing) return existing;
  const draft = new NoteDraft(vault, path);
  drafts.set(key, draft);
  return draft;
}
