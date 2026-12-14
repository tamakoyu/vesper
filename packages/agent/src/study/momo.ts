/**
 * 墨墨背单词开放接口（移植自插件 momo.cjs）：拉学习记录存进 momo_words，今日进度存进设置 momo.sync；
 * 生词本里的词推到墨墨的学习计划。token 在系统钥匙串里（momo.token）。
 * 文档 https://open.maimemo.com/document（学习数据接口要在 App 里开启自动同步）。
 */
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { localDay } from "@vesper/core";
import { SCORE_SETTING_KEYS, type SettingsRepo } from "@vesper/db";

const BASE = "https://open.maimemo.com/open/api/v1/memo/study";
const DAY = 86_400_000;
export const MOMO_TOKEN = "momo.token";

class Fatal extends Error {}

// 墨墨开放接口有频率限制：每次请求之间至少隔 400ms；被限流时等久一点再试
let lastCall = 0;
async function call(
  token: string,
  name: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  let lastErr: Error | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    const wait = lastCall + 400 - Date.now();
    if (wait > 0) await pause(wait, undefined, { signal });
    lastCall = Date.now();
    try {
      const timeout = AbortSignal.timeout(60_000);
      const res = await fetch(`${BASE}/${name}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        data?: Record<string, unknown>;
        errors?: { msg?: string }[];
      } | null;
      if (res.status === 401 || res.status === 403)
        throw new Fatal("墨墨 token 无效或过期了，去「设置 → 墨墨」重新填");
      if (!res.ok || !data?.success)
        throw new Error(`墨墨接口出错：${data?.errors?.[0]?.msg ?? res.status}`);
      return data.data ?? {};
    } catch (err) {
      if (err instanceof Fatal || signal?.aborted) throw err;
      lastErr = err as Error;
      const limited = /too many|rate|429/i.test(lastErr.message);
      await pause(
        limited ? ([15_000, 45_000, 0][attempt] as number) : 1500 * (attempt + 1),
        undefined,
        { signal },
      );
    }
  }
  throw lastErr ?? new Error("连不上墨墨");
}

interface MomoRecord {
  voc_id: string;
  voc_spelling: string;
  first_study_date?: string | null;
  last_study_date?: string | null;
  next_study_date?: string | null;
  last_response?: string;
  study_count?: number;
  tags?: string[];
}
const iso = (t: number) => new Date(t).toISOString();

/** 按上次同步的「下次学习日期」分布划区间拉（每段约 600 条）；某段太多就对半拆 */
async function fetchPlanned(token: string, prev: number[], signal?: AbortSignal) {
  const ts = prev.filter(Boolean).sort((a, b) => a - b);
  if (ts.length < 50) return null;
  const LO = Date.UTC(2000, 0, 1);
  const HI = Date.UTC(2100, 0, 1);
  const cuts: number[] = [];
  for (let i = 600; i < ts.length; i += 600)
    cuts.push(Math.floor(((ts[i - 1] as number) + (ts[i] as number)) / 2));
  const edges = [LO, ...cuts, HI];
  const out = new Map<string, MomoRecord>();
  const grab = async (a: number, b: number, depth: number): Promise<void> => {
    let recs: MomoRecord[] | null = null;
    try {
      const r = await call(
        token,
        "query_study_records",
        { limit: 1000, next_study_date: { start: iso(a), end: iso(b) } },
        signal,
      );
      recs = (r.records as MomoRecord[] | undefined) ?? [];
    } catch (err) {
      if (err instanceof Fatal || signal?.aborted || depth >= 8 || b - a <= DAY) throw err;
    }
    if ((!recs || recs.length >= 950) && depth < 8 && b - a > DAY) {
      const mid = a + Math.floor((b - a) / 2);
      await grab(a, mid, depth + 1);
      await grab(mid + 1, b, depth + 1);
      return;
    }
    for (const x of recs ?? []) out.set(x.voc_id, x);
  };
  for (let i = 0; i < edges.length - 1; i++)
    await grab(i ? (edges[i] as number) + 1 : (edges[i] as number), edges[i + 1] as number, 0);
  return [...out.values()];
}

/** 没有上次的数据时：先数再分段拉（每段不超过 800 条） */
async function fetchAll(token: string, signal?: AbortSignal) {
  const out = new Map<string, MomoRecord>();
  const now = Date.now();
  const ranges: [number, number][] = [
    [Date.UTC(2000, 0, 1), now - 180 * DAY],
    [now - 180 * DAY, now + 3 * 365 * DAY],
    [now + 3 * 365 * DAY, Date.UTC(2100, 0, 1)],
  ];
  const visit = async (a: number, b: number, depth: number): Promise<void> => {
    const n = Number(
      (
        await call(
          token,
          "query_study_records",
          { as_count: true, next_study_date: { start: iso(a), end: iso(b) } },
          signal,
        )
      ).count ?? 0,
    );
    if (!n) return;
    if (n > 800 && depth < 12 && b - a > DAY) {
      const mid = a + Math.floor((b - a) / 2);
      await visit(a, mid, depth + 1);
      await visit(mid + 1, b, depth + 1);
      return;
    }
    const r = await call(
      token,
      "query_study_records",
      { limit: 1000, next_study_date: { start: iso(a), end: iso(b) } },
      signal,
    );
    for (const x of (r.records as MomoRecord[] | undefined) ?? []) out.set(x.voc_id, x);
  };
  for (const [a, b] of ranges) await visit(a, b, 0);
  return [...out.values()];
}

export interface MomoSync {
  at: number | null;
  checkedAt: number | null;
  progress: { finished: number; total: number; study_time?: number } | null;
  error: string;
  failedAt?: number;
}

/** 同步：force = false 时 10 分钟内看过就不再问，今日进度没变且不到 6 小时就不整份拉 */
export async function syncMomo(
  sqlite: DatabaseSync,
  settings: SettingsRepo,
  token: string | undefined,
  opts: { force?: boolean; signal?: AbortSignal } = {},
): Promise<MomoSync & { words: number; refreshed?: true }> {
  const cur = await settings.get<MomoSync>(SCORE_SETTING_KEYS.momoSync, {
    at: null,
    checkedAt: null,
    progress: null,
    error: "",
  });
  const count = () =>
    (sqlite.prepare("SELECT count(*) n FROM momo_words").get() as { n: number }).n;
  if (!token) return { ...cur, error: "还没填墨墨 token", words: count() };
  const now = Date.now();
  const age = (t: number | null | undefined) => (t ? now - t : Number.POSITIVE_INFINITY);
  function recordProgress(progress: MomoSync["progress"]) {
    if (!progress) return;
    sqlite
      .prepare(`INSERT INTO momo_days (date, finished, total, seconds) VALUES (?,?,?,?)
      ON CONFLICT(date) DO UPDATE SET finished=excluded.finished, total=excluded.total, seconds=excluded.seconds`)
      .run(
        localDay(new Date()),
        progress.finished,
        progress.total,
        Math.max(0, Math.round((progress.study_time ?? 0) / 1000)),
      );
  }
  let prog: MomoSync["progress"] = null;
  if (!opts.force && count() && !cur.error) {
    if (age(cur.checkedAt ?? cur.at) < 10 * 60_000) return { ...cur, words: count() };
    try {
      prog =
        ((await call(token, "get_study_progress", {}, opts.signal))
          .progress as MomoSync["progress"]) ?? null;
    } catch {
      opts.signal?.throwIfAborted();
      prog = null;
    }
    recordProgress(prog);
    const same = (a: MomoSync["progress"], b: MomoSync["progress"]) =>
      !!a &&
      !!b &&
      a.finished === b.finished &&
      a.total === b.total &&
      a.study_time === b.study_time;
    if (prog && same(prog, cur.progress) && age(cur.at) < 6 * 3_600_000) {
      const v = { ...cur, checkedAt: now };
      await settings.set(SCORE_SETTING_KEYS.momoSync, v);
      return { ...v, words: count() };
    }
  }
  try {
    const prev = (
      sqlite.prepare("SELECT next_study FROM momo_words").all() as { next_study: number | null }[]
    ).map((r) => Number(r.next_study ?? 0));
    const records =
      (await fetchPlanned(token, prev, opts.signal).catch((e) => {
        if (e instanceof Fatal || opts.signal?.aborted) throw e;
        return null;
      })) ?? (await fetchAll(token, opts.signal));
    if (!prog) {
      prog =
        ((
          await call(token, "get_study_progress", {}, opts.signal).catch(
            (): Record<string, unknown> => ({}),
          )
        ).progress as MomoSync["progress"]) ?? null;
      recordProgress(prog);
    }
    opts.signal?.throwIfAborted();
    const ms = (s: string | null | undefined) => (s ? Date.parse(s) || null : null);
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite.exec("DELETE FROM momo_words");
      const ins = sqlite.prepare(
        "INSERT OR REPLACE INTO momo_words (spelling, first_study, last_study, next_study, last_response, study_count, sticky) VALUES (?,?,?,?,?,?,?)",
      );
      for (const x of records)
        ins.run(
          x.voc_spelling,
          ms(x.first_study_date),
          ms(x.last_study_date),
          ms(x.next_study_date),
          x.last_response ?? "",
          x.study_count ?? 0,
          (x.tags ?? []).includes("STICKING") ? 1 : 0,
        );
      sqlite.exec("COMMIT");
    } catch (err) {
      sqlite.exec("ROLLBACK");
      throw err;
    }
    const v: MomoSync = { at: now, checkedAt: now, progress: prog, error: "" };
    await settings.set(SCORE_SETTING_KEYS.momoSync, v);
    return { ...v, words: records.length, refreshed: true };
  } catch (err) {
    opts.signal?.throwIfAborted();
    const v: MomoSync = { ...cur, error: (err as Error).message, failedAt: now };
    await settings.set(SCORE_SETTING_KEYS.momoSync, v);
    if (!count()) throw err;
    return { ...v, words: count() };
  }
}

/** 试一下 token：数一数墨墨里有多少个词 */
export async function testMomo(token: string) {
  const r = await call(token, "query_study_records", {
    as_count: true,
    next_study_date: { start: iso(Date.UTC(2000, 0, 1)), end: iso(Date.UTC(2100, 0, 1)) },
  });
  return { count: Number(r.count ?? 0) };
}

/**
 * 把生词加进墨墨的学习计划：按拼写查单词 id，再「添加单词」。
 * 每个词的结果：exists 墨墨里本来就在背；added 已加入；notfound 墨墨词库里查不到（多半是词组）。
 */
export async function pushWords(
  sqlite: DatabaseSync,
  token: string | undefined,
  spellings: string[],
  signal?: AbortSignal,
) {
  if (!token) throw new Error("还没填墨墨 token：去「设置 → 墨墨」填");
  const want = [...new Set(spellings.map((x) => x.trim()).filter(Boolean))];
  const result: Record<string, "exists" | "added" | "notfound"> = {};
  const have = new Set(
    (sqlite.prepare("SELECT spelling FROM momo_words").all() as { spelling: string }[]).map((w) =>
      w.spelling.toLowerCase(),
    ),
  );
  const ask: string[] = [];
  for (const w of want) {
    if (have.has(w.toLowerCase())) result[w] = "exists";
    else ask.push(w);
  }
  const idOf = new Map<string, string>();
  for (let i = 0; i < ask.length; i += 500) {
    const r = await call(
      token,
      "../vocabulary/query",
      { spellings: ask.slice(i, i + 500) },
      signal,
    );
    for (const v of (r.voc as { id: string; spelling: string }[] | undefined) ?? [])
      idOf.set(String(v.spelling).toLowerCase(), v.id);
  }
  const ids: string[] = [];
  for (const w of ask) {
    const id = idOf.get(w.toLowerCase());
    if (id) {
      ids.push(id);
      result[w] = "added";
    } else result[w] = "notfound";
  }
  let added = 0;
  for (let i = 0; i < ids.length; i += 1000) {
    const r = await call(
      token,
      "add_words",
      { words: ids.slice(i, i + 1000).map((id) => ({ id })), advance: false },
      signal,
    );
    added += Number(r.added_count ?? 0);
  }
  // 进了墨墨（或本来就在）的记一下推送时间
  const now = Date.now();
  const mark = sqlite.prepare(
    "UPDATE vocab SET pushed_to_momo_at = ? WHERE lower(word) = lower(?)",
  );
  for (const [w, st] of Object.entries(result)) if (st !== "notfound") mark.run(now, w);
  return { result, sent: ids.length, added };
}
