import { noteTrace, POINT_BY_ID } from "@vesper/core";
import type { Database } from "@vesper/db";
import { matchesNote, noteTokens, retrieveNotes } from "./note-retrieval.ts";
import { checkVault, cleanNotePath, hashText } from "./notes.ts";
import type { Arrangement } from "./study-arrangement.ts";

type Reference = { path: string; version: string; start?: number; end?: number };
type RecordRef = Omit<Reference, "path"> & { key: string };
type Receipt = { unit: string; cost: number; refs: RecordRef[] };
const key = (root: string, path: string) => hashText(`${root}\0${path}`);

export function sessionVault(db: Database) {
  try {
    const value = db.sqlite
      .prepare("SELECT value FROM settings WHERE key='notes.vaultPath'")
      .get()?.value;
    return checkVault(JSON.parse(String(value)));
  } catch {
    return;
  }
}

/** 自动资料只登记库与路径的摘要、版本和位置。随成功回复生效，重试删除回复时一同失效。 */
export function noteHistory(db: Database, id: string, root: string, turnStart = Infinity) {
  const rows = db.sqlite
    .prepare(`SELECT m.seq,p.value AS part FROM messages m,json_each(m.parts) p
 WHERE m.session_id=? AND m.role IN ('assistant','tool') AND
 (p.value->>'$.noteReceipt' IS NOT NULL OR (p.value->>'$.type' IN ('tool_call','tool_result') AND p.value->>'$.name' IN ('notes_search','notes_read')))
 ORDER BY m.seq`)
    .iterate(id);
  const calls = new Map<string, unknown>();
  const refs: RecordRef[] = [];
  const units = new Map<string, { receipt: Receipt; current: boolean }>();
  const paths = new Set<string>();
  const versions = new Map<string, string>();
  let cost = 0;
  for (const row of rows) {
    const p = JSON.parse(String(row.part));
    const current = Number(row.seq) > turnStart;
    if (p.noteReceipt) {
      const receipt: Receipt = p.noteReceipt;
      if (current) cost += receipt.cost;
      units.set(receipt.unit, { receipt, current });
      refs.push(...receipt.refs);
      for (const r of receipt.refs) versions.set(r.key, r.version);
      continue;
    }
    if (p.type === "tool_call") {
      calls.set(p.id, p.input);
      continue;
    }
    if (current) cost += noteTokens(p.output);
    if (p.isError || (p.noteVault && p.noteVault !== hashText(root))) continue;
    const trace = noteTrace(p.name, calls.get(p.id), p.output);
    if (trace?.status !== "hit" && trace?.status !== "partial") continue;
    for (const source of trace.sources) paths.add(cleanNotePath(source.path));
    try {
      const data = typeof p.output === "string" ? JSON.parse(p.output) : p.output;
      for (const r of Array.isArray(data) ? data : (data.blocks ?? [data])) {
        if (!r.version) continue;
        const path = r.path ?? trace.sources[0]?.path;
        if (typeof path !== "string") continue;
        versions.set(key(root, cleanNotePath(path)), r.version);
        if (typeof r.start !== "number") continue;
        refs.push({ key: key(root, path), version: r.version, start: r.start, end: r.end });
      }
    } catch {
      /* 旧记录没有可核对的位置 */
    }
  }
  return {
    cost,
    units,
    refs,
    paths,
    versionOf: (path: string) => versions.get(key(root, cleanNotePath(path))),
    known: (path: string) => {
      const k = key(root, path);
      return paths.has(path) || refs.some((r) => r.key === k);
    },
  };
}

export function restrictedNote(db: Database, id: string) {
  const rows = db.sqlite
    .prepare(`SELECT p.value->>'$.text' AS text FROM messages m,json_each(m.parts) p
 WHERE m.session_id=? AND m.role='user' AND p.value->>'$.type'='text' ORDER BY m.seq DESC`)
    .iterate(id);
  for (const row of rows) {
    const text = String(row.text)
      .replace(/^\s*>.*$/gm, "")
      .replace(/```[\s\S]*?(?:```|$)/g, "");
    if (/可以(?:再)?(?:查|看|用)(?:其他|其它|别的)|不限这篇/.test(text)) return;
    const m =
      /(?<!不|不要|别|不能|不是|不用|不止|不想)只(?:能)?(?:读|查|看|用|参考|依据|按)(?:一下)?(?:我的)?(?:[这那]一?篇(?:笔记)?|本篇|这份|《([^》]+)》|([^，。：:\s]+\.md))/i.exec(
        text,
      );
    if (!m) continue;
    const named = text.replace(m[0], "").match(/[^\s，。：:、《》`]+\.md/i)?.[0];
    return m[1] ?? m[2] ?? named ?? true;
  }
}

type Delivery = { text: string; receipt?: Receipt };
export class NoteTurn {
  remaining = 2400;
  private sent = new Map<string, Delivery>();
  private history: ReturnType<typeof noteHistory>;
  refresh(db: Database, id: string) {
    this.history = noteHistory(db, id, this.root, this.turnStart);
  }
  readonly strict: string | boolean | undefined;
  constructor(
    db: Database,
    id: string,
    private root: string,
    private turnStart: number,
  ) {
    this.history = noteHistory(db, id, root, turnStart);
    this.remaining -= this.history.cost;
    const scope = restrictedNote(db, id);
    this.strict =
      scope === true && this.history.paths.size === 1 ? [...this.history.paths][0] : scope;
  }
  private deliver(unit: string, text: string, refs: Reference[], cost: number) {
    const prev = this.history.units.get(unit);
    this.remaining -= cost - (prev?.current ? prev.receipt.cost : 0);
    const receipt = {
      unit,
      cost,
      refs: refs.map(({ path, version, start, end }) => ({
        key: key(this.root, path),
        version,
        ...(start !== undefined && end !== undefined ? { start, end } : {}),
      })),
    };
    this.history.refs.push(...receipt.refs);
    const delivery = { text, ...(!prev?.current ? { receipt } : {}) };
    this.sent.set(unit, { text });
    return delivery;
  }
  opening(brief: string, budget: number): Delivery {
    const saved = this.sent.get("opening");
    if (saved) return saved;
    const data = JSON.parse(brief);
    if (!Array.isArray(data.笔记)) return { text: brief };
    const refs: Reference[] = data.笔记.flatMap(
      (r: Reference & { 重点: [number, string, string?][] }) => [
        r,
        ...r.重点.flatMap(([start, , raw]) =>
          raw ? [{ path: r.path, version: r.version, start, end: start + raw.length }] : [],
        ),
      ],
    );
    const cost = noteTokens(data.笔记);
    const previous = this.history.units.get("opening");
    if (
      cost >
        Math.min(1200, budget, this.remaining + (previous?.current ? previous.receipt.cost : 0)) ||
      this.strict
    ) {
      delete data.笔记;
      return { text: JSON.stringify(data) };
    }
    return this.deliver("opening", brief, refs, cost);
  }
  forUnit(a: Arrangement, subject: string, budget: number): Delivery {
    const u = a.units.find((n) => n.id === a.active);
    const none = { text: "" };
    if (
      !u ||
      a.paused ||
      !a.confirmed ||
      a.done.includes(u.id) ||
      a.mode === "explain" ||
      a.mode === "paper-review" ||
      a.probeOnly
    )
      return none;
    const unit = `${a.id}/${u.id}`;
    const saved = this.sent.get(unit);
    if (saved) return saved;
    const prev = this.history.units.get(unit);
    if (prev && !prev.current) return none;
    const paths = u.materials.filter(
      (path) =>
        /\.md$/i.test(path) &&
        this.history.known(path) &&
        (typeof this.strict !== "string" || matchesNote(path, this.strict)),
    );
    if (this.strict && paths.length !== 1) return none;
    if (!paths.length && u.materials.some((path) => /\.md$/i.test(path))) return none;
    const pointNames = u.pointIds.flatMap((id) => POINT_BY_ID.get(id)?.name ?? []);
    const goal = `${u.goal} ${u.completion} ${u.additions[a.selected] ?? ""}`;
    const specific =
      goal.match(
        /(?:二阶|2阶|2\s*[×x*]\s*2)\s*(?:的)?行列式|ad\s*[-−]\s*bc|范德蒙德|广义积分|泰勒/gi,
      ) ?? [];
    const terms = [
      ...new Set([
        ...specific,
        u.goal,
        u.completion,
        ...pointNames,
        ...u.leaves.flatMap((l) => l.split("/")[2] ?? ""),
      ]),
    ];
    const label = "【本单元笔记原文，仅作参考】";
    const available = Math.min(400, budget, this.remaining + (prev?.receipt.cost ?? 0));
    const keys = new Map<string, string>();
    const labelCost = noteTokens(label);

    if (available < 70) return none;
    try {
      const result = retrieveNotes(
        this.root,
        {},
        {
          subject,
          terms,
          context: [u.goal, u.completion, u.additions[a.selected] ?? ""],
          paths,
          limit: 2,
          budget: available - labelCost,
          strict: !!this.strict,
          skip: (path, version, b) => {
            const k = keys.get(path) ?? key(this.root, path);
            keys.set(path, k);
            const overlaps = (r: RecordRef) =>
              r.key === k &&
              r.version === version &&
              r.start !== undefined &&
              r.end !== undefined &&
              r.start < b.end &&
              r.end > b.start;
            return prev ? !prev.receipt.refs.some(overlaps) : this.history.refs.some(overlaps);
          },
        },
      );
      const data = result.output;
      if (typeof data === "string" || !("blocks" in data)) return none;
      const text = label + JSON.stringify(data);
      return this.deliver(unit, text, data.blocks, noteTokens(data) + labelCost);
    } catch {
      return none;
    }
  }
}
