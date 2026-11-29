/**
 * 专项：英语（按题型刷真题、复盘、AI 强化题、生词本推墨墨）。数学与 408 专项。
 */

import { useNavigate } from "@tanstack/react-router";
import type { UnitReview } from "@vesper/agent";
import { useEffect, useState } from "react";
import { isLanClient } from "../api.ts";
import {
  addVocab,
  createPractice,
  dayLabel,
  deleteVocab,
  type EnglishData,
  englishDrill,
  pushVocab,
  reviewEnglish,
  syncMomo,
  useEnglish,
  useMomo,
  useVocab,
} from "../data.ts";
import { Tabs, toast } from "../motion.tsx";
import { queryClient } from "../queries.ts";
import { RichText } from "../rich-text.tsx";
import { openSettings } from "../settings-dialog.tsx";
import { reviewTxtName, saveTextFile, vocabToReviewTxt } from "../vocab-export.ts";
import { closeQuestion } from "./question-sheet.tsx";
import { Specialty } from "./specialty.tsx";

const UNIT_NAME: Record<string, string> = {
  完形: "完形",
  Text1: "Text 1",
  Text2: "Text 2",
  Text3: "Text 3",
  Text4: "Text 4",
  新题型: "新题型",
  翻译: "翻译",
  小作文: "小作文",
  大作文: "大作文",
};
/** 从练习成绩单点「复盘」过来：打开那一套 */
export const OPEN_REVIEW = "vesper-open-review";

export function SpecialPage() {
  const [tab, setTab] = useState<"英语" | "数学" | "408">("英语");
  return (
    <div className="page">
      <div className="wrap wide">
        <div className="ph">
          <h1>专项</h1>
          <span className="sp" />
          <Tabs
            label="科目"
            value={tab}
            onChange={(value) => {
              closeQuestion();
              setTab(value);
            }}
            tabs={[
              { id: "英语", label: "英语" },
              { id: "数学", label: "数学" },
              { id: "408", label: "408" },
            ]}
          />
        </div>
        {tab === "英语" ? <English /> : <Specialty key={tab} subject={tab} />}
      </div>
    </div>
  );
}

function useStart() {
  const navigate = useNavigate();
  return async (ids: string[], title: string, minutes: number) => {
    try {
      const r = await createPractice({ mode: "quick", ids, title, subject: "英语", minutes });
      navigate({ to: "/practice/$id", params: { id: r.id } });
    } catch (e) {
      toast((e as Error).message);
    }
  };
}

/** 题型旁边的两个单独页：复盘和生词本（局域网里的 iPad 没有生词本） */
const PAGES = isLanClient ? ["复盘"] : ["复盘", "生词本"];

function English() {
  const { data, error } = useEnglish();
  // 从练习成绩单点「去复盘」过来时直接打开复盘页
  const [part, setPart] = useState(() => {
    try {
      if (sessionStorage.getItem(OPEN_REVIEW)) return "复盘";
    } catch {}
    return "Text1";
  });
  const page = PAGES.includes(part) ? part : null;
  const start = useStart();
  if (error) return <p className="muted">{(error as Error).message}</p>;
  if (!data) return <p className="faint">正在读…</p>;
  const keys = data.units.map((u) => u.key);
  // 某个题型下还没做过的单元，年份新的在前
  const fresh = (key: string) =>
    data.papers.flatMap((p) => {
      const u = p.units[key];
      return u && !u.done ? [{ paper: p.paper, u }] : [];
    });
  const freshOf = (key: string) =>
    key === "阅读"
      ? data.papers.flatMap((p) =>
          ["Text1", "Text2", "Text3", "Text4"].flatMap((k) => {
            const u = p.units[k];
            return u && !u.done ? [{ paper: p.paper, u }] : [];
          }),
        )
      : fresh(key);
  return (
    <>
      <section aria-label="按题型刷">
        <div className="chips">
          {["完形", "阅读", "新题型", "翻译", "小作文", "大作文"].map((k) => (
            <button
              key={k}
              type="button"
              className="chip"
              aria-pressed={part === k || (k === "阅读" && part.startsWith("Text"))}
              onClick={() => setPart(k === "阅读" ? "Text1" : k)}
            >
              {k}
            </button>
          ))}
          <span className="chip-sep" aria-hidden="true" />
          {PAGES.map((k) => (
            <button
              key={k}
              type="button"
              className="chip"
              aria-pressed={part === k}
              onClick={() => setPart(k)}
            >
              {k}
            </button>
          ))}
          <span className="sp" />
          {!page &&
            (() => {
              const kind = part.startsWith("Text") ? "阅读" : part;
              const list = freshOf(kind);
              const next = list[0];
              return next ? (
                <button
                  className="btn pri sm"
                  type="button"
                  onClick={() =>
                    start(
                      next.u.ids,
                      `${next.paper} ${UNIT_NAME[next.u.key] ?? next.u.key}`,
                      next.u.minutes,
                    )
                  }
                >
                  来一篇没做过的 · {next.paper.replace(/\s.*$/, "")} {UNIT_NAME[next.u.key]}
                </button>
              ) : (
                <span className="faint small">
                  {isLanClient &&
                  !data.papers.some((p) =>
                    kind === "阅读"
                      ? keys.some((k) => k.startsWith("Text") && p.units[k])
                      : p.units[kind],
                  )
                    ? "这个题型暂无真题"
                    : "这个题型的真题都做过了"}
                </span>
              );
            })()}
        </div>
      </section>
      {page === "复盘" && <Reviews data={data} />}
      {page === "生词本" && <VocabBox />}
      {!page && (
        <table className="eng" aria-label="英语真题完成情况">
          <thead>
            <tr>
              <th />
              {keys.map((k) => (
                <th key={k}>{UNIT_NAME[k]}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.papers.map((p) => (
              <tr key={p.paper}>
                <th className="n">{p.year}</th>
                {keys.map((k) => {
                  const u = p.units[k];
                  if (!u) return <td key={k} />;
                  const cls = !u.done
                    ? ""
                    : u.max && u.score / u.max >= 0.8
                      ? "ok"
                      : u.max && u.score / u.max >= 0.5
                        ? "half"
                        : "bad";
                  return (
                    <td key={k}>
                      <button
                        type="button"
                        className={`ucell ${cls}`}
                        title={`${p.paper} ${UNIT_NAME[k]} · ${u.minutes} 分钟${u.done ? ` · 上次 ${u.score}/${u.max}` : ""}`}
                        onClick={() => start(u.ids, `${p.paper} ${UNIT_NAME[k]}`, u.minutes)}
                      >
                        {u.done ? `${u.score}/${u.max}` : ""}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/* ───────── 复盘 ───────── */

function Reviews({ data }: { data: EnglishData }) {
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    try {
      const id = sessionStorage.getItem(OPEN_REVIEW);
      if (id) {
        sessionStorage.removeItem(OPEN_REVIEW);
        setOpen(id);
      }
    } catch {}
  }, []);
  return (
    <section className="eng-page" aria-label="复盘">
      <div className="rev">
        {!data.reviews.length && (
          <p className="empty faint">还没有复盘：做完一篇英语真题，在成绩单里点「去复盘」</p>
        )}
        {data.reviews.slice(0, 20).map((r) => (
          <details
            className="rr"
            key={r.setId}
            open={open === r.setId}
            onToggle={(e) => {
              if ((e.target as HTMLDetailsElement).open) setOpen(r.setId);
            }}
          >
            <summary>
              <b>{r.title}</b>
              <span>
                {dayLabel(r.at)}
                {r.reviewed ? " · 已复盘" : ""}
              </span>
              <em className="n">{r.got != null ? `${r.got} / ${r.total}` : ""}</em>
            </summary>
            {r.review && Object.keys(r.review).length ? (
              Object.entries(r.review).map(([unitId, rv]) => (
                <ReviewView key={unitId} setId={r.setId} unitId={unitId} rv={rv} />
              ))
            ) : (
              <div className="rv-empty">
                <button
                  className="btn sec sm"
                  type="button"
                  onClick={async () => {
                    setBusy(r.setId);
                    try {
                      await reviewEnglish(r.setId);
                      await queryClient.invalidateQueries({ queryKey: ["english"] });
                    } catch (e) {
                      toast((e as Error).message);
                    } finally {
                      setBusy(null);
                    }
                  }}
                >
                  {busy === r.setId ? "正在复盘…（约半分钟一篇）" : "AI 复盘"}
                </button>
              </div>
            )}
          </details>
        ))}
      </div>
    </section>
  );
}

function ReviewView({ setId, unitId, rv }: { setId: string; unitId: string; rv: UnitReview }) {
  const start = useStart();
  const navigate = useNavigate();
  const { data: have = [] } = useVocab(!isLanClient);
  const known = new Set(have.map((w) => w.word.toLowerCase()));
  const [pick, setPick] = useState<Set<string> | null>(null);
  // 已经在生词本里的词默认不勾
  const picked =
    pick ?? new Set(rv.vocab.filter((w) => !known.has(w.word.toLowerCase())).map((w) => w.word));
  const [drilling, setDrilling] = useState(false);
  const mm = (s: number | null) => (s == null ? "—" : `${Math.floor(s / 60)} 分 ${s % 60} 秒`);
  return (
    <div className="rv">
      <div className="rv-h">
        <b>
          {rv.paper} {UNIT_NAME[rv.part] ?? rv.part}
        </b>
        <span className="faint">
          限时 {Math.round(rv.limitSec / 60)} 分钟 · 用时 {mm(rv.usedSec)}
        </span>
      </div>
      <p>{rv.summary}</p>
      {rv.errorCauses.length > 0 && (
        <div className="rv-causes">
          {rv.errorCauses.map((c) => (
            <div key={c.cause}>
              <b>{c.cause}</b>
              <span className="faint n"> {c.questions.join("、")}</span>
              <p>{c.detail}</p>
            </div>
          ))}
        </div>
      )}
      {rv.teaching.length > 0 && (
        <details className="ans">
          <summary>逐题讲解（{rv.teaching.length}）</summary>
          <div className="body">
            {rv.teaching.map((t) => (
              <div key={t.number} className="rv-t">
                <b className="n">第 {t.number} 题</b>
                <RichText text={t.explain} />
              </div>
            ))}
          </div>
        </details>
      )}
      {rv.method && (
        <details className="ans" open>
          <summary>方法</summary>
          <div className="body">
            <RichText text={rv.method} />
          </div>
        </details>
      )}
      {rv.translation && (
        <details className="ans">
          <summary>全文翻译</summary>
          <div className="body">
            <RichText text={rv.translation} />
          </div>
        </details>
      )}
      {!isLanClient && rv.vocab.length > 0 && (
        <div className="rv-vocab">
          <div className="k">生词</div>
          <div className="words">
            {rv.vocab.map((w) => (
              <label key={w.word} className="word" title={w.sentence}>
                <input
                  type="checkbox"
                  className="chk"
                  checked={picked.has(w.word)}
                  onChange={(e) => {
                    const n = new Set(picked);
                    if (e.target.checked) n.add(w.word);
                    else n.delete(w.word);
                    setPick(n);
                  }}
                />
                <b>{w.word}</b>
                <span className="faint">{w.meaning}</span>
              </label>
            ))}
          </div>
          <button
            className="btn sec sm"
            type="button"
            disabled={!picked.size}
            onClick={async () => {
              const r = await addVocab(
                rv.vocab.filter((w) => picked.has(w.word)),
                `${rv.paper} ${UNIT_NAME[rv.part] ?? rv.part}`,
              );
              toast(`加进生词本 ${r.added} 个`);
            }}
          >
            加入生词本
          </button>
        </div>
      )}
      <div className="rv-next">
        {rv.drillFocus && <p>下一步：{rv.drillFocus}</p>}
        <div className="acts">
          {rv.drills.map((d) => (
            <button
              key={d.unitId}
              className="btn sec sm"
              type="button"
              onClick={() =>
                start(
                  d.ids,
                  `${d.paper} ${UNIT_NAME[d.part] ?? d.part}`,
                  d.part.startsWith("Text") ? 18 : 15,
                )
              }
            >
              做 {d.paper.replace(/\s.*$/, "")} {UNIT_NAME[d.part] ?? d.part}
            </button>
          ))}
          <button
            className="btn txt sm"
            type="button"
            onClick={async () => {
              if (drilling) return;
              setDrilling(true);
              try {
                const r = await englishDrill(setId, unitId);
                const p = await createPractice({
                  mode: "quick",
                  ids: r.ids,
                  title: r.title,
                  subject: "英语",
                });
                navigate({ to: "/practice/$id", params: { id: p.id } });
              } catch (e) {
                toast((e as Error).message);
              } finally {
                setDrilling(false);
              }
            }}
          >
            {drilling ? "正在出题…" : "AI 强化题"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ───────── 生词本 + 墨墨 ───────── */

function VocabBox() {
  const { data: words = [] } = useVocab();
  const { data: momo } = useMomo();
  const _navigate = useNavigate();
  const [busy, setBusy] = useState("");
  const unpushed = words.filter((w) => !w.pushedAt).length;
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["vocab"] });
  // 选了不用墨墨：只留生词本，不显示同步、推送和「接墨墨」
  const on = momo?.enabled !== false;
  return (
    <section className="eng-page" aria-label="生词本">
      <div className="vb-acts">
        {words.length > 0 && (
          <button
            className="btn sec sm"
            type="button"
            title="存成 txt，在单词复习助手里点「导入」选这个文件"
            onClick={() => {
              const r = vocabToReviewTxt(words);
              if (!r.count) {
                toast("没有能导出的词");
                return;
              }
              saveTextFile(reviewTxtName(), r.text);
              toast(
                `导出 ${r.count} 个词${r.skipped.length ? `，跳过 ${r.skipped.length} 个不是英文开头的` : ""}`,
              );
            }}
          >
            导出给单词复习助手
          </button>
        )}
        {on && momo?.tokenSet && (
          <>
            <button
              className="btn sec sm"
              type="button"
              disabled={!!busy}
              onClick={async () => {
                setBusy("sync");
                try {
                  const r = await syncMomo();
                  toast(`已同步墨墨 ${r.words.toLocaleString()} 个词`);
                } catch (e) {
                  toast((e as Error).message);
                } finally {
                  setBusy("");
                }
              }}
            >
              {busy === "sync" ? "同步中…" : "同步墨墨"}
            </button>
            {unpushed > 0 && (
              <button
                className="btn sec sm"
                type="button"
                disabled={!!busy}
                onClick={async () => {
                  setBusy("push");
                  try {
                    const r = await pushVocab();
                    const miss = Object.entries(r.result)
                      .filter(([, v]) => v === "notfound")
                      .map(([k]) => k);
                    toast(
                      `推到墨墨 ${r.added} 个${miss.length ? `，墨墨词库里没有：${miss.slice(0, 5).join("、")}` : ""}`,
                    );
                    refresh();
                  } catch (e) {
                    toast((e as Error).message);
                  } finally {
                    setBusy("");
                  }
                }}
              >
                {busy === "push" ? "推送中…" : `把 ${unpushed} 个没推的推到墨墨`}
              </button>
            )}
          </>
        )}
        <span className="sp" />
        <span className="side">
          {!on ? null : momo?.tokenSet ? (
            <>
              墨墨
              {momo.sync?.at ? ` · 同步于 ${dayLabel(momo.sync.at)}` : ""}
              {momo.sync?.progress
                ? ` · 今天 ${momo.sync.progress.finished}/${momo.sync.progress.total}`
                : ""}
            </>
          ) : (
            <button className="btn txt sm" type="button" onClick={() => openSettings("momo")}>
              接墨墨
            </button>
          )}
        </span>
      </div>
      <div className="vocab">
        {words.map((w) => (
          <div className="vw" key={w.id}>
            <b>{w.word}</b>
            <span className="faint">
              {w.phonetic} {w.pos}
            </span>
            <span className="mean">{w.meaning}</span>
            <span className="faint small">{w.pushedAt ? "已在墨墨" : ""}</span>
            <button
              className="btn txt sm"
              type="button"
              aria-label={`删除 ${w.word}`}
              onClick={async () => {
                await deleteVocab(w.id);
                refresh();
              }}
            >
              删除
            </button>
            {w.contexts[0]?.sentence && <p className="ctx">{w.contexts[0].sentence}</p>}
          </div>
        ))}
        {!words.length && <p className="empty faint">生词本是空的</p>}
      </div>
    </section>
  );
}
