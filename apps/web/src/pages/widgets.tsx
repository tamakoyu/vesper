/**
 * 会话里的控件（plan.md 5.2）：选择 / 多选 / 填空 / 解答（打字 / 手写 / 拍照）/ 确认问题 / 批改表。
 * 样子照 docs/m3-sample.html，交互照 docs/motion.md。
 * 控件是会话里唯一带框的东西。作答走 WebSocket（widget.answer），判分结果由服务端推回来；AI 判的分可以纠正。
 */

import { useQuery } from "@tanstack/react-query";
import { type AnswerResult, DRAW_LABEL, LEVELS } from "@vesper/core";
import { useEffect, useRef, useState } from "react";
import { inkInput, loadDraft, usePasteImages, useSaveDraft } from "../answer-input.ts";
import { api, isLanClient } from "../api.ts";
import { useQuestion } from "../data.ts";
import { Dialog } from "../dialog.tsx";
import { KeyboardIcon, PenIcon, ReturnIcon } from "../icons.tsx";
import { fileUrl, type ImageRef, imagesFrom, uploadImage } from "../images.ts";
import { Thumbs } from "../lightbox.tsx";
import { type Outcome, Roller, SubmitButton, Tabs, toast } from "../motion.tsx";
import { useWidgetPaper } from "../paper-channel.ts";
import { InlineRich, RichText } from "../rich-text.tsx";
import {
  CORRECT_TO,
  RESULT_TEXT,
  type SettleLevel,
  type SettlePreview,
  scoreText,
  solutionQuestionId,
  type WidgetView,
} from "../session-model.ts";
import { durationText } from "../study-timer.ts";
import { QuestionCard, ViewAnswerButton } from "./question-card.tsx";
import { RouteTree } from "./route-tree.tsx";
import { ScopeLegend, ScopeMap, ScopeSummary, scopeCount } from "./scope-map.tsx";
import { openPaper, PaperDraft, SessionPaperStatus, submitPaper } from "./session-paper.tsx";

/** 手写笔迹的矢量数据，随手写图片一起交，存进 ink 表 */
export type InkData = { strokes: number[][][]; width: number; height: number };

export interface WidgetActions {
  sessionId: string | undefined;
  /** 能不能作答：只读存档、这一回合还没结束时不能 */
  canAnswer: boolean;
  canExplainWithFigure: boolean;
  drawQuestion?: (w: WidgetView) => void;
  answer: (
    w: Pick<WidgetView, "id">,
    a: {
      choice?: string[];
      draw?: boolean;
      /** 「已经会了，下一个」：不判分、不记作答 */
      skip?: boolean;
      /** 「不会」：没作答，记成没做出来 */
      unknown?: boolean;
      text?: string;
      images?: ImageRef[];
      ink?: InkData;
      paperJobId?: string;
      paperSubmissionId?: string;
      paperRevision?: number;
    },
    options?: { paper?: boolean },
  ) => Promise<Outcome>;
  /** 纠正判分；批改表带题号 */
  correct: (w: WidgetView, to: AnswerResult, row?: string) => void;
  /** 填空、解答题「给点提示」：发一句话给夕星 */
  askHelp: (w: WidgetView) => void;
  /** 结算表：改了评估，按真实数据重算拾星 */
  settlePreview: (w: WidgetView, results: SettleLevel[]) => Promise<SettlePreview>;
  /** 结算表：确认，计入拾星 */
  settleConfirm: (w: WidgetView, results: SettleLevel[]) => Promise<Outcome>;
  /** 笔记草稿：换位置 / 放弃 / 恢复 / 写入；出错时返回原因（字符串） */
  noteAction: (
    w: WidgetView,
    a: { action: "move" | "discard" | "restore" | "write"; from?: string; to?: string },
  ) => Promise<WidgetView | string>;
  /** 在 Obsidian 里打开一篇笔记 */
  openNote: (path: string) => void;
  /** 「整理到笔记」（结算表下面也有这个按钮） */
  organize?: () => void;
}

const KIND_NAME: Record<WidgetView["kind"], string> = {
  choice: "选择题",
  multi: "多选题",
  blank: "填空题",
  essay: "解答题",
  confirm: "确认一下",
  grading: "批改表",
  settle: "结算",
  note: "整理到笔记",
  scope: "测底范围",
};

interface WidgetProps {
  w: WidgetView;
  act: WidgetActions;
  onViewAnswer: () => void;
}

export function Widget(props: WidgetProps) {
  return props.w.questionId && ["choice", "multi", "blank", "essay"].includes(props.w.kind) ? (
    <BankWidget {...props} />
  ) : (
    <WidgetBody {...props} />
  );
}

function BankWidget({ w, ...actions }: WidgetProps) {
  const { data: q } = useQuestion(w.questionId);
  const current = q
    ? { ...w, payload: { ...w.payload, stem: q.stem, ...(q.options && { options: q.options }) } }
    : w;
  return <WidgetBody w={current} {...actions} />;
}

function WidgetBody({ w, act, onViewAnswer }: WidgetProps) {
  const label = w.payload.step ? "你来一步" : KIND_NAME[w.kind];
  const level = w.payload.difficulty ? LEVELS[w.payload.difficulty - 1]?.name : undefined;
  const side =
    w.kind === "confirm"
      ? w.status === "answered"
        ? "已回答"
        : ""
      : w.kind === "scope"
        ? w.status === "answered"
          ? "已确认"
          : `${scopeCount(w)} 个知识点`
        : w.kind === "settle"
          ? settleSide(w)
          : w.kind === "note"
            ? noteSide(w)
            : [w.payload.source, level].filter(Boolean).join(" · ");
  const open = w.status === "open" && act.canAnswer;
  const header = (
    <div className="ctl-h">
      <b>{label}</b>
      <span>{w.status === "expired" ? "已过期" : w.payload.step ? "" : side}</span>
    </div>
  );
  const body = w.state?.skipped ? (
    <>
      <div className="ctl-b">
        <InlineRich className="q" questionId={w.questionId} field="stem" text={w.payload.stem} />
      </div>
      <div className="ctl-f">
        <span>已经会了，跳过</span>
        <ViewAnswerButton />
      </div>
    </>
  ) : w.kind === "choice" || w.kind === "multi" ? (
    <Choice w={w} open={open} act={act} />
  ) : w.kind === "blank" ? (
    <Blank w={w} open={open} act={act} />
  ) : w.kind === "essay" ? (
    isLanClient ? (
      <IpadEssay w={w} open={open} act={act} />
    ) : (
      <Essay w={w} open={open} act={act} />
    )
  ) : w.kind === "grading" ? (
    <Grading w={w} act={act} />
  ) : w.kind === "settle" ? (
    <Settle w={w} act={act} />
  ) : w.kind === "note" ? (
    <NoteDraftView w={w} act={act} />
  ) : w.kind === "scope" ? (
    <Scope w={w} open={open} act={act} />
  ) : (
    <Confirm w={w} open={open} act={act} />
  );
  if (w.kind === "choice" || w.kind === "multi" || w.kind === "blank" || w.kind === "essay") {
    return (
      <QuestionCard
        questionId={solutionQuestionId(w)}
        label={label}
        header={header}
        onNavigate={onViewAnswer}
      >
        {body}
      </QuestionCard>
    );
  }
  return (
    <section className="ctl" aria-label={KIND_NAME[w.kind]}>
      {header}
      {body}
    </section>
  );
}

/* ───────── 选择 / 多选 ───────── */

/** 选择题最后一项「不会」，和真选项（字母）区分开 */
const UNKNOWN = "?";
const UNKNOWN_OPTION = { key: UNKNOWN, text: "不会" };

function Choice({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const multi = w.kind === "multi";
  const [picked, setPicked] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  // 思路：写不写都行，写了跟着答案一起交给老师。可以打字，也可以打草稿：
  // iPad 上点「作答」进全屏纸面，电脑上点笔切到小白板，或者发到 iPad 的纸面上写
  const [thinking, setThinking] = useState("");
  const [ink, setInk] = useState(false);
  const paper = usePaper(w, open, act);
  const [strokes, setStrokes] = useState<Pt[][]>([]);
  const st = w.state;
  const answered = w.status === "answered" && !!st;
  const mine = answered ? (st.unknown ? [UNKNOWN] : (st.choice ?? [])) : picked;
  const options = w.payload.options ?? [];
  const right = st?.correct ?? [];
  // 多选题在纸面上选的，退出后卡片上接着选
  const paperChoice = multi ? paper.job?.choice.join("") : undefined;
  useEffect(() => {
    if (paperChoice !== undefined) setPicked([...paperChoice]);
  }, [paperChoice]);
  const toPaper = () => paper.send(multi ? picked.filter((k) => k !== UNKNOWN) : undefined);

  async function submit(choice: string[]): Promise<Outcome> {
    let extra: { images?: ImageRef[]; ink?: InkData } = {};
    if (strokes.length) {
      try {
        extra = { images: [await uploadImage(await inkToBlob(strokes))], ink: inkData(strokes) };
      } catch (e) {
        toast(`草稿没传上去：${(e as Error).message}`);
        return "bad";
      }
    }
    return paper.submit({
      ...(choice[0] === UNKNOWN ? { unknown: true } : { choice }),
      ...(thinking.trim() ? { text: thinking.trim() } : {}),
      ...extra,
    });
  }

  async function pickOne(k: string) {
    if (!open || sending) return;
    setPicked([k]);
    setSending(true);
    const res = await submit([k]);
    setSending(false);
    if (res !== "ok") setPicked([]);
  }

  return (
    <>
      <div className="ctl-b">
        <InlineRich className="q" questionId={w.questionId} field="stem" text={w.payload.stem} />
        <fieldset className={`opts${answered || !open ? " answered" : ""}`} aria-label="选项">
          {/* 最后一项「不会」：选了就不猜，记成没做出来 */}
          {(answered && !st.unknown ? options : [...options, UNKNOWN_OPTION]).map((o) => {
            const isMine = mine.includes(o.key);
            const isRight = answered && right.includes(o.key);
            const mark = !answered
              ? ""
              : isMine && isRight
                ? "✓ 对"
                : isMine
                  ? o.key === UNKNOWN
                    ? "没作答"
                    : "✗ 你的答案"
                  : isRight
                    ? "✓ 正确答案"
                    : "";
            const cls = [
              "opt",
              isMine && "pick",
              isRight && "right",
              answered && isMine && !isRight && o.key !== UNKNOWN && "wrong",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <button
                key={o.key}
                type="button"
                className={cls}
                aria-pressed={isMine}
                aria-disabled={!open || undefined}
                onClick={() =>
                  multi
                    ? open &&
                      setPicked((p) =>
                        p.includes(o.key)
                          ? p.filter((x) => x !== o.key)
                          : o.key === UNKNOWN
                            ? [UNKNOWN]
                            : [...p.filter((x) => x !== UNKNOWN), o.key],
                      )
                    : pickOne(o.key)
                }
              >
                <span className="l">{o.key === UNKNOWN ? "" : o.key}</span>
                <InlineRich
                  questionId={o.key === UNKNOWN ? null : w.questionId}
                  field={`options.${o.key}`}
                  text={o.text}
                />
                <span className="r">{mark}</span>
              </button>
            );
          })}
        </fieldset>
        {answered ? (
          <>
            {st.text && (
              <div className="cfield done">
                <span className="lb">思路</span>
                <span className="txt">{st.text}</span>
              </div>
            )}
            <Thumbs images={st.images ?? []} className="shot ans-shot" />
          </>
        ) : (
          w.status !== "expired" &&
          (ink ? (
            <div className="fill-ink think-ink">
              <InkPad
                strokes={strokes}
                setStrokes={setStrokes}
                disabled={!open}
                hint="草稿 / 思路，写不写都行，交答案时一起交上去"
              />
              <button
                type="button"
                className="ret"
                aria-label="打字写思路"
                title="打字写思路"
                onClick={() => setInk(false)}
              >
                <KeyboardIcon />
              </button>
            </div>
          ) : (
            <label className="cfield">
              <span className="lb">思路</span>
              <textarea
                rows={1}
                aria-label="思路"
                value={thinking}
                readOnly={!open}
                onChange={(e) => setThinking(e.target.value)}
              />
              {!isLanClient && (
                <button
                  type="button"
                  className="ret"
                  aria-label="白板手写"
                  title="白板手写（打草稿）"
                  onClick={() => open && setInk(true)}
                >
                  <PenIcon />
                </button>
              )}
            </label>
          ))
        )}
        {w.status === "open" && <PaperPanel paper={paper} />}
      </div>
      {(answered || w.status === "expired" || multi || open || solutionQuestionId(w)) && (
        <div className="ctl-f">
          {answered ? (
            <>
              {st.result && <Verdict result={st.result} plain unknown={st.unknown} />}
              {/* 从 LearnHarness 导入的题没挂作答记录，不说「已记」 */}
              {w.eventId && (
                <span>
                  {st.result === "correct" || st.diagnosticUnknown
                    ? "已记一条作答"
                    : "已记一条作答 · 已进错题本"}
                </span>
              )}
            </>
          ) : w.status === "expired" ? (
            <span>这道题没有作答</span>
          ) : w.status === "answered" ? null : (
            <>
              {ink && strokes.length > 0 && (
                <button className="btn txt sm" type="button" onClick={() => open && setStrokes([])}>
                  清空草稿
                </button>
              )}
              <SkipButton w={w} open={open} act={act} />
              <span className="sp" />
              <PaperButton
                paper={paper}
                open={open}
                primary={!multi || !picked.length}
                onSend={toPaper}
              />
            </>
          )}
          {multi && w.status !== "expired" && (!isLanClient || answered || picked.length > 0) && (
            <>
              {answered && <span className="sp" />}
              <SubmitButton
                label="提交答案"
                doneLabel="已提交"
                done={answered}
                ready={open && picked.length > 0}
                run={() => submit(picked)}
              />
            </>
          )}
          <ViewAnswerButton />
        </div>
      )}
    </>
  );
}

/* ───────── 判分结果和纠正 ───────── */

function Verdict({
  result,
  score,
  max,
  corrected,
  plain,
  unknown,
}: {
  result: AnswerResult;
  score?: number | null | undefined;
  max?: number | null | undefined;
  corrected?: boolean | undefined;
  /** 选择题：服务端按标准答案判，说「答对 / 答错」 */
  plain?: boolean;
  /** 选了「不会」，没作答 */
  unknown?: boolean | undefined;
}) {
  const r = RESULT_TEXT[result];
  const name =
    unknown && !corrected ? "不会" : plain ? (r.tone === "ok" ? "答对" : "答错") : r.name;
  const s = scoreText(score, max);
  return (
    <span className={`vd ${r.tone}`}>
      {r.mark} {name}
      {s && ` · ${s}`}
      {corrected && "（已纠正）"}
    </span>
  );
}

/** 「纠正为：对 / 部分对 / 错 · 算了」，当前结果是按下状态；Esc 关掉 */
function Rejudge({
  current,
  onPick,
  onClose,
}: {
  current: AnswerResult;
  onPick: (r: AnswerResult) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    (ref.current?.querySelector('[aria-pressed="true"]') as HTMLElement | null)?.focus();
  }, []);
  return (
    <fieldset
      className="rj"
      ref={ref}
      aria-label="纠正判分"
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <span>纠正为</span>
      {CORRECT_TO.map((r) => (
        <button
          key={r}
          type="button"
          className="chip"
          aria-pressed={current === r}
          onClick={() => {
            onClose();
            if (r !== current) onPick(r);
          }}
        >
          {RESULT_TEXT[r].name}
        </button>
      ))}
      <span className="sp" />
      <button className="btn txt sm" type="button" onClick={onClose}>
        算了
      </button>
    </fieldset>
  );
}

/** 判完分的脚注：结果 + 说明 + 「纠正」 */
function GradedFoot({
  w,
  act,
  note,
}: {
  w: WidgetView;
  act: WidgetActions;
  note?: React.ReactNode;
}) {
  const [rj, setRj] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const st = w.state;
  if (!st?.result) return null;
  // 关掉纠正那一行时焦点回到「纠正」按钮，不丢
  const close = () => {
    setRj(false);
    btn.current?.focus();
  };
  return (
    <>
      <div className="ctl-f">
        <Verdict
          result={st.result}
          score={st.score}
          max={st.maxScore}
          corrected={st.corrected}
          unknown={st.unknown}
        />
        {note}
        <span className="sp" />
        {act.drawQuestion && w.status === "answered" && (
          <button
            type="button"
            className="btn txt sm figure-request"
            aria-disabled={!act.canAnswer || undefined}
            onClick={() => {
              if (act.canAnswer) act.drawQuestion?.(w);
            }}
          >
            {DRAW_LABEL}
          </button>
        )}
        {(w.eventId || w.payload.step) && (
          <button
            ref={btn}
            className="btn txt sm"
            type="button"
            aria-expanded={rj}
            onClick={() => setRj((v) => !v)}
          >
            纠正
          </button>
        )}
        <ViewAnswerButton />
      </div>
      {rj && <Rejudge current={st.result} onPick={(r) => act.correct(w, r)} onClose={close} />}
    </>
  );
}

/** 「已交上去，夕星在判分」：交了填空 / 解答、模型还没 grade_answer 时 */
function JudgingNote() {
  return (
    <span className="judging" role="status">
      <svg className="spin" viewBox="0 0 16 16" aria-hidden="true">
        <circle
          cx="8"
          cy="8"
          r="6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray="2.2 4"
          strokeLinecap="round"
        />
      </svg>
      已交上去，夕星在判分
    </span>
  );
}

function Judging() {
  return (
    <div className="ctl-f">
      <JudgingNote />
    </div>
  );
}

/** 题目卡片上的「已经会了，下一个」：不作答，让夕星直接讲下一个 */
function SkipButton({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const [busy, setBusy] = useState(false);
  if (w.payload.step) return null;
  return (
    <button
      className="btn txt sm"
      type="button"
      aria-disabled={!open || busy || undefined}
      onClick={async () => {
        if (!open || busy) return;
        setBusy(true);
        await act.answer(w, { skip: true });
        setBusy(false);
      }}
    >
      已经会了，下一个
    </button>
  );
}

/** 填空、解答题的「不会」：没作答，记成没做出来，夕星来讲（写了一半的一起带上） */
function UnknownButton({ open, run }: { open: boolean; run: () => Promise<Outcome> }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      className="btn txt sm"
      type="button"
      aria-disabled={!open || busy || undefined}
      onClick={async () => {
        if (!open || busy) return;
        setBusy(true);
        await run();
        setBusy(false);
      }}
    >
      不会
    </button>
  );
}

/* ───────── 全屏纸面（选择 / 填空 / 解答共用） ───────── */

type PaperState = ReturnType<typeof usePaper>;

/** 一道题的全屏纸面：只在 iPad 上打开，电脑上看实时笔迹；交的时候带上纸面的笔迹 */
function usePaper(w: WidgetView, open: boolean, act: WidgetActions) {
  const paper = useWidgetPaper(w.id);
  const [pending, setPending] = useState(false);
  const viewing = useRef(true);
  useEffect(() => {
    viewing.current = true;
    return () => {
      viewing.current = false;
    };
  }, []);
  const { sessionId } = act;

  async function send(choice?: string[]) {
    if (!open || pending || !sessionId) return;
    setPending(true);
    try {
      await openPaper(sessionId, w.id, choice);
    } catch (error) {
      toast((error as Error).message);
    } finally {
      setPending(false);
    }
  }

  return {
    job: paper?.job,
    active: !!paper?.active,
    pending,
    send: (choice?: string[]) => void send(choice),
    submit: (extra: Parameters<typeof submitPaper>[4] = {}): Promise<Outcome> =>
      sessionId && paper
        ? submitPaper(w.id, sessionId, act.answer, () => viewing.current, extra)
        : act.answer(w, extra),
  };
}

/** iPad 上点「纸上作答」进全屏纸面；电脑上没有这个按钮 */
function PaperButton({
  paper,
  open,
  primary,
  onSend,
}: {
  paper: PaperState;
  open: boolean;
  primary: boolean;
  onSend: () => void;
}) {
  if (!isLanClient) return null;
  return (
    <button
      className={`btn ${primary ? "pri" : "sec"} sm`}
      type="button"
      disabled={!open || paper.pending}
      onClick={onSend}
    >
      {paper.pending ? "正在打开…" : "纸上作答"}
    </button>
  );
}

/** 电脑上看 iPad 的实时笔迹；iPad 上退出纸面后留着草稿的样子 */
function PaperPanel({ paper: { job, active } }: { paper: PaperState }) {
  if (!job || (!job.ink.strokes.length && (isLanClient || !active))) return null;
  return isLanClient ? <PaperDraft job={job} /> : <SessionPaperStatus job={job} active={active} />;
}

/* ───────── 填空 ───────── */

function Blank({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const st = w.state;
  const answered = w.status === "answered";
  const [text, setText] = useState("");
  // 默认打字；右边的笔切到白板手写（公式不好打的时候）
  const [ink, setInk] = useState(false);
  const [strokes, setStrokes] = useState<Pt[][]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const paper = usePaper(w, open, act);
  // 纸面上写了也能交：电脑上直接提交，iPad 上在纸面里提交
  const onPaper = !isLanClient && !!paper.job?.ink.strokes.length;
  const ready = open && (onPaper || (ink ? strokes.length > 0 : !!text.trim()));

  async function submit(unknown = false): Promise<Outcome> {
    const flag = unknown ? { unknown } : {};
    if (!ink || !strokes.length)
      return paper.submit({ ...flag, ...(text.trim() ? { text: text.trim() } : {}) });
    let images: ImageRef[] = [];
    try {
      images = [await uploadImage(await inkToBlob(strokes))];
    } catch (e) {
      toast(`图片没传上去：${(e as Error).message}`);
      return "bad";
    }
    return paper.submit({ ...flag, images, ink: inkData(strokes) });
  }

  return (
    <>
      <div className="ctl-b">
        <InlineRich className="q" questionId={w.questionId} field="stem" text={w.payload.stem} />
        {answered ? (
          <>
            {st?.text && (
              <div className="cfield done">
                <InlineRich className="txt" text={`$${st.text.replace(/\$/g, "")}$`} />
              </div>
            )}
            <Thumbs images={st?.images ?? []} className="shot ans-shot" />
          </>
        ) : (
          w.status !== "expired" &&
          (ink ? (
            <div className="fill-ink">
              <InkPad strokes={strokes} setStrokes={setStrokes} disabled={!open} />
              <button
                type="button"
                className="ret"
                aria-label="打字"
                title="打字"
                onClick={() => setInk(false)}
              >
                <KeyboardIcon />
              </button>
            </div>
          ) : (
            <label className="cfield">
              <input
                ref={inputRef}
                aria-label="填空"
                autoComplete="off"
                spellCheck={false}
                readOnly={!open}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  // 回车提交：点卡片底部的「提交答案」，提交按钮自己的动画照常播
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    e.currentTarget
                      .closest(".ctl")
                      ?.querySelector<HTMLButtonElement>(".mbtn")
                      ?.click();
                  }
                }}
              />
              {!isLanClient && (
                <button
                  type="button"
                  className="ret"
                  aria-label="手写"
                  title="手写"
                  onClick={() => open && setInk(true)}
                >
                  <PenIcon />
                </button>
              )}
            </label>
          ))
        )}
        {w.status === "open" && <PaperPanel paper={paper} />}
      </div>
      {st?.pending ? (
        <Judging />
      ) : st?.result ? (
        <GradedFoot
          w={w}
          act={act}
          note={st.feedback ? <InlineRich className="fb" text={st.feedback} /> : undefined}
        />
      ) : w.status === "expired" ? (
        <div className="ctl-f">
          <span>这道题没有作答</span>
        </div>
      ) : solutionQuestionId(w) ? (
        <div className="ctl-f">
          <ViewAnswerButton />
        </div>
      ) : (
        <div className="ctl-f">
          {ink && (
            <button className="btn txt sm" type="button" onClick={() => open && setStrokes([])}>
              清空
            </button>
          )}
          <span className="sp" />
          <button
            className="btn txt sm"
            type="button"
            onClick={() => open && act.askHelp(w)}
            aria-disabled={!open || undefined}
          >
            给点提示
          </button>
          <UnknownButton open={open} run={() => submit(true)} />
          <SkipButton w={w} open={open} act={act} />
          <PaperButton paper={paper} open={open} primary={!ready} onSend={() => paper.send()} />
          {(!isLanClient || ready || answered) && (
            <SubmitButton
              className="btn pri sm"
              label="提交答案"
              doneLabel="已提交"
              done={answered}
              ready={ready}
              onNotReady={() => inputRef.current?.focus()}
              run={() => submit()}
            />
          )}
        </div>
      )}
    </>
  );
}

/* ───────── 解答：打字 / 手写 / 拍照，可以混用 ───────── */

type Pt = { x: number; y: number; p: number };

/**
 * 手写板：只认笔和鼠标（iPad 上手掌碰到是 touch，直接忽略），读压感；笔迹存成点，
 * 屏幕上用字色画，交卷时另画一张白底黑字的 PNG 给模型看（深色模式下也一样清楚）。
 */
function InkPad({
  strokes,
  setStrokes,
  disabled,
  hint,
}: {
  strokes: Pt[][];
  setStrokes: (f: (s: Pt[][]) => Pt[][]) => void;
  disabled: boolean;
  /** 还没写的时候左上角的浅色提示 */
  hint?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const drawing = useRef<Pt[] | null>(null);

  // 尺寸变了、笔迹变了都整张重画
  useEffect(() => {
    const el = box.current;
    const c = cv.current;
    if (!el || !c) return;
    const paint = () => {
      const r = el.getBoundingClientRect();
      const d = devicePixelRatio || 1;
      if (!r.width) return;
      c.width = r.width * d;
      c.height = r.height * d;
      const g = c.getContext("2d");
      if (!g) return;
      g.setTransform(d, 0, 0, d, 0, 0);
      g.strokeStyle = getComputedStyle(el).color;
      drawStrokes(g, [...strokes, ...(drawing.current ? [drawing.current] : [])]);
    };
    paint();
    const ro = new ResizeObserver(paint);
    ro.observe(el);
    return () => ro.disconnect();
  }, [strokes]);

  const pt = (e: React.PointerEvent): Pt => {
    const r = (cv.current as HTMLCanvasElement).getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, p: e.pressure || 0.5 };
  };
  return (
    <div
      className={`ink${disabled ? " off" : ""}`}
      ref={box}
      onPointerDown={(e) => {
        if (disabled || e.pointerType === "touch") return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drawing.current = [pt(e)];
      }}
      onPointerMove={(e) => {
        const cur = drawing.current;
        const c = cv.current?.getContext("2d");
        if (!cur || !c) return;
        const last = cur[cur.length - 1] as Pt;
        const next = pt(e);
        cur.push(next);
        c.strokeStyle = getComputedStyle(e.currentTarget).color;
        drawStrokes(c, [[last, next]]);
      }}
      onPointerUp={() => {
        const cur = drawing.current;
        drawing.current = null;
        if (cur && cur.length > 1) setStrokes((s) => [...s, cur]);
      }}
    >
      <canvas ref={cv} aria-label="手写板" role="img" />
      {hint && !strokes.length && <span className="hint">{hint}</span>}
    </div>
  );
}

function drawStrokes(g: CanvasRenderingContext2D, strokes: Pt[][]) {
  g.lineCap = "round";
  g.lineJoin = "round";
  for (const s of strokes)
    for (let i = 1; i < s.length; i++) {
      const a = s[i - 1] as Pt;
      const b = s[i] as Pt;
      g.lineWidth = 1.2 + b.p * 1.6;
      g.beginPath();
      g.moveTo(a.x, a.y);
      g.lineTo(b.x, b.y);
      g.stroke();
    }
}

/** 笔迹 → 白底黑字的 PNG（裁到写过的范围，留点边） */
/** 笔迹存成相对左上角的整数坐标和压感，宽高是笔迹的外框。 */
function inkData(strokes: Pt[][]): InkData {
  const pts = strokes.flat();
  const x0 = Math.min(...pts.map((p) => p.x));
  const y0 = Math.min(...pts.map((p) => p.y));
  return {
    strokes: strokes.map((s) =>
      s.map((p) => [Math.round(p.x - x0), Math.round(p.y - y0), Math.round(p.p * 100) / 100]),
    ),
    width: Math.ceil(Math.max(...pts.map((p) => p.x)) - x0),
    height: Math.ceil(Math.max(...pts.map((p) => p.y)) - y0),
  };
}

function inkToBlob(strokes: Pt[][]): Promise<Blob> {
  const pts = strokes.flat();
  const pad = 16;
  const x0 = Math.min(...pts.map((p) => p.x)) - pad;
  const y0 = Math.min(...pts.map((p) => p.y)) - pad;
  const w = Math.max(...pts.map((p) => p.x)) - x0 + pad;
  const h = Math.max(...pts.map((p) => p.y)) - y0 + pad;
  const scale = 2;
  const c = document.createElement("canvas");
  c.width = Math.ceil(w * scale);
  c.height = Math.ceil(h * scale);
  const g = c.getContext("2d") as CanvasRenderingContext2D;
  // theme-ok: 交给模型看的手写图永远白底黑字
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.setTransform(scale, 0, 0, scale, -x0 * scale, -y0 * scale);
  g.strokeStyle = "#111"; // theme-ok: 判分图固定黑笔
  drawStrokes(g, strokes);
  return new Promise((ok, no) =>
    c.toBlob((b) => (b ? ok(b) : no(new Error("手写转换失败"))), "image/png"),
  );
}

/** 解答题的照片：选好就上传（和练习、错题重做一样），最多 6 张 */
function usePhotos(initial: ImageRef[] = []) {
  const [photos, setPhotos] = useState<ImageRef[]>(initial);
  const [uploading, setUploading] = useState(0);
  const add = async (files: File[]) => {
    const take = files.slice(0, Math.max(0, 6 - photos.length - uploading));
    if (!take.length) return;
    setUploading((n) => n + take.length);
    try {
      for (const f of take) {
        const ref = await uploadImage(f);
        setPhotos((p) => [...p, ref]);
        setUploading((n) => n - 1);
      }
    } catch (e) {
      toast(`图片没传上去：${(e as Error).message}`);
      setUploading(0);
    }
  };
  return { photos, setPhotos, uploading, add };
}

/** 选好的照片缩略图，每张右上角一个 × 去掉 */
function PickedPhotos({
  photos,
  setPhotos,
}: {
  photos: ImageRef[];
  setPhotos: (f: (all: ImageRef[]) => ImageRef[]) => void;
}) {
  if (!photos.length) return null;
  return (
    <div className="shot pick-shot">
      {photos.map((p, i) => (
        <span key={p.path}>
          <img src={fileUrl(p.path)} alt="" />
          <button
            type="button"
            className="x"
            aria-label={`去掉第 ${i + 1} 张`}
            onClick={() => setPhotos((all) => all.filter((x) => x !== p))}
          >
            ×
          </button>
        </span>
      ))}
    </div>
  );
}

/**
 * iPad（局域网打开的网页）上的解答题：「作答」打开全屏纸面手写；也可以「拍照」直接开后置相机拍纸上写的，
 * 或「选照片」从相册挑。有了照片就在这里直接提交，不用进纸面。
 */
function IpadEssay({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const paper = usePaper(w, open, act);
  const state = w.state;
  const answered = w.status === "answered";
  // 刷新后照片还在：和桌面版解答题共用一份草稿
  const draftKey = `vesper-essay-${w.id}`;
  const { photos, setPhotos, uploading, add } = usePhotos(
    w.status === "open" ? (loadDraft<{ photos?: ImageRef[] }>(draftKey)?.photos ?? []) : [],
  );
  useSaveDraft(draftKey, w.status === "open" && photos.length ? { photos } : null);
  const camera = useRef<HTMLInputElement>(null);
  const album = useRef<HTMLInputElement>(null);
  const picked = (e: React.ChangeEvent<HTMLInputElement>) => {
    void add(imagesFrom(e.currentTarget.files));
    e.currentTarget.value = "";
  };
  const hasPhotos = photos.length > 0 || uploading > 0;
  const full = photos.length + uploading >= 6;
  return (
    <>
      <div className="ctl-b">
        <InlineRich className="q" questionId={w.questionId} field="stem" text={w.payload.stem} />
        {answered ? (
          <>
            {state?.text && <RichText className="ans-done" text={state.text} />}
            <Thumbs images={state?.images ?? []} className="shot ans-shot" />
          </>
        ) : (
          <PickedPhotos photos={photos} setPhotos={setPhotos} />
        )}
      </div>
      {answered && state?.feedback && (
        <div className="ctl-b judge">
          <RichText text={state.feedback} />
        </div>
      )}
      {state?.result ? (
        <GradedFoot w={w} act={act} />
      ) : (
        <div className="ctl-f">
          {answered ? (
            state?.pending || !w.questionId ? (
              <JudgingNote />
            ) : null
          ) : w.status === "expired" ? (
            <span>这道题没有作答</span>
          ) : (
            <>
              <button
                className="btn txt sm"
                type="button"
                disabled={!open}
                onClick={() => act.askHelp(w)}
              >
                给点提示
              </button>
              <UnknownButton
                open={open && !uploading}
                run={() =>
                  paper.submit({ unknown: true, ...(photos.length ? { images: photos } : {}) })
                }
              />
              <SkipButton w={w} open={open} act={act} />
              <span className="sp" />
              <button
                className="btn sec sm"
                type="button"
                disabled={!open || full}
                onClick={() => camera.current?.click()}
              >
                {uploading ? "正在上传…" : hasPhotos ? "再拍一张" : "拍照"}
              </button>
              <button
                className="btn sec sm"
                type="button"
                disabled={!open || full}
                onClick={() => album.current?.click()}
              >
                选照片
              </button>
              {/* 拍照：直接开后置相机；选照片：相册里挑，可以多选 */}
              <input
                ref={camera}
                type="file"
                accept="image/*"
                capture="environment"
                hidden
                onChange={picked}
              />
              <input ref={album} type="file" accept="image/*" multiple hidden onChange={picked} />
              {hasPhotos ? (
                <SubmitButton
                  className="btn pri sm"
                  label="提交答案"
                  doneLabel="已提交"
                  done={answered}
                  ready={open && !uploading && photos.length > 0}
                  run={() => act.answer(w, { images: photos })}
                />
              ) : (
                <PaperButton paper={paper} open={open} primary onSend={() => paper.send()} />
              )}
            </>
          )}
          <ViewAnswerButton />
        </div>
      )}
    </>
  );
}

type EssayTab = "type" | "ink" | "photo";

function Essay({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const st = w.state;
  const answered = w.status === "answered";
  const paper = usePaper(w, open, act);
  // iPad 的纸面上写了也能在这里交，和打的字、照片一起
  const onPaper = !!paper.job?.ink.strokes.length;
  // 刷新后接着写：文字和已经传上去的照片记在本机，交了就删
  const draftKey = `vesper-essay-${w.id}`;
  const [saved] = useState(() =>
    w.status === "open" ? loadDraft<{ text?: string; photos?: ImageRef[] }>(draftKey) : null,
  );
  const [tab, setTab] = useState<EssayTab>(
    saved?.photos?.length && !saved.text ? "photo" : inkInput ? "ink" : "type",
  );
  const [text, setText] = useState(saved?.text ?? "");
  const [strokes, setStrokes] = useState<Pt[][]>([]);
  // 照片选好就上传，草稿里存的是上传后的路径
  const { photos, setPhotos, uploading, add: addPhotos } = usePhotos(saved?.photos ?? []);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const pick = useRef<HTMLInputElement>(null);
  const has = {
    type: !!text.trim(),
    ink: strokes.length > 0,
    photo: photos.length > 0,
  };
  const ready = open && !uploading && (has.type || has.ink || has.photo || onPaper);
  useSaveDraft(draftKey, w.status === "open" && (has.type || has.photo) ? { text, photos } : null);
  usePasteImages(
    open && !answered,
    (files) => {
      void addPhotos(files);
      setTab("photo");
    },
    boxRef,
  );

  async function submit(unknown = false): Promise<Outcome> {
    const flag = unknown ? { unknown } : {};
    let images: ImageRef[] = [];
    try {
      images = [...(has.ink ? [await uploadImage(await inkToBlob(strokes))] : []), ...photos];
    } catch (e) {
      toast(`图片没传上去：${(e as Error).message}`);
      return "bad";
    }
    return paper.submit({
      ...flag,
      ...(text.trim() ? { text: text.trim() } : {}),
      ...(images.length ? { images } : {}),
      ...(has.ink ? { ink: inkData(strokes) } : {}),
    });
  }

  function clear() {
    if (!open) return;
    if (tab === "type") setText("");
    else if (tab === "ink") setStrokes([]);
    else setPhotos([]);
  }

  const mark = (t: EssayTab) =>
    has[t] ? (
      <>
        <span className="dot" aria-hidden="true" />
        <span className="sr">（有内容）</span>
      </>
    ) : null;
  return (
    <>
      <div className="ctl-b" ref={boxRef}>
        <InlineRich className="q" questionId={w.questionId} field="stem" text={w.payload.stem} />
        {answered ? (
          <>
            {st?.text && <RichText className="ans-done" text={st.text} />}
            <Thumbs images={st?.images ?? []} className="shot ans-shot" />
          </>
        ) : (
          <>
            <Tabs<EssayTab>
              label="作答方式"
              value={tab}
              onChange={setTab}
              tabs={
                inkInput
                  ? [
                      { id: "ink", label: <>手写{mark("ink")}</>, controls: `${w.id}-ink` },
                      { id: "photo", label: <>拍照{mark("photo")}</>, controls: `${w.id}-photo` },
                      { id: "type", label: <>打字{mark("type")}</>, controls: `${w.id}-type` },
                    ]
                  : [
                      { id: "type", label: <>打字{mark("type")}</>, controls: `${w.id}-type` },
                      { id: "photo", label: <>照片{mark("photo")}</>, controls: `${w.id}-photo` },
                    ]
              }
            />
            <div className="ans-pane" id={`${w.id}-${tab}`} role="tabpanel">
              {tab === "type" ? (
                <textarea
                  ref={areaRef}
                  className="ans-text"
                  aria-label="解答"
                  readOnly={!open}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              ) : tab === "ink" ? (
                <InkPad strokes={strokes} setStrokes={setStrokes} disabled={!open} />
              ) : (
                // biome-ignore lint/a11y/noStaticElementInteractions: 拖图片进来；里面的按钮各自可以用键盘
                <div
                  className="photo"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (open) void addPhotos(imagesFrom(e.dataTransfer));
                  }}
                >
                  <PickedPhotos photos={photos} setPhotos={setPhotos} />
                  <button
                    className="btn sec sm"
                    type="button"
                    onClick={() => open && pick.current?.click()}
                    aria-disabled={!open || undefined}
                  >
                    {uploading ? "正在上传…" : photos.length ? "再加一张" : "选照片"}
                  </button>
                  <input
                    ref={pick}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    multiple
                    hidden
                    onChange={(e) => {
                      void addPhotos(imagesFrom(e.currentTarget.files));
                      e.currentTarget.value = "";
                    }}
                  />
                </div>
              )}
            </div>
            {w.status === "open" && <PaperPanel paper={paper} />}
          </>
        )}
      </div>
      {answered && st?.feedback && (
        <div className="ctl-b judge">
          <RichText text={st.feedback} />
        </div>
      )}
      {st?.result ? (
        <GradedFoot w={w} act={act} />
      ) : w.status === "expired" ? (
        <div className="ctl-f">
          <span>这道题没有作答</span>
        </div>
      ) : (
        // 交了以后提交按钮留着播完对勾、换成「已提交」，左边换成判分中
        <div className="ctl-f">
          {answered ? (
            st?.pending || !w.questionId ? (
              <JudgingNote />
            ) : null
          ) : (
            <>
              <button
                className="btn txt sm"
                type="button"
                onClick={clear}
                aria-disabled={!open || undefined}
              >
                清空
              </button>
              <span className="sp" />
              <button
                className="btn txt sm"
                type="button"
                onClick={() => open && act.askHelp(w)}
                aria-disabled={!open || undefined}
              >
                给点提示
              </button>
              <UnknownButton open={open && !uploading} run={() => submit(true)} />
              <SkipButton w={w} open={open} act={act} />
            </>
          )}
          {answered && <span className="sp" />}
          <SubmitButton
            className="btn pri sm"
            label="提交答案"
            doneLabel="已提交"
            done={answered}
            ready={ready}
            onNotReady={() => {
              if (tab === "type") areaRef.current?.focus();
            }}
            run={() => submit()}
          />
          <ViewAnswerButton />
        </div>
      )}
    </>
  );
}

/* ───────── 批改表（讲题阶段判完卷） ───────── */

function Grading({ w, act }: { w: WidgetView; act: WidgetActions }) {
  const rows = w.payload.rows ?? [];
  const states = w.state?.rows ?? [];
  const [rj, setRj] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const resBtns = useRef(new Map<string, HTMLButtonElement>());
  const tone = (i: number) => RESULT_TEXT[states[i]?.result ?? "wrong"].tone;
  const n = (t: "ok" | "half" | "bad") => rows.filter((_, i) => tone(i) === t).length;
  const withMax = rows.some((r) => r.maxScore != null);
  const total = rows.reduce((a, r) => a + (r.maxScore ?? 0), 0);
  const got = states.reduce((a, s) => a + (s?.score ?? 0), 0);
  const next = rows.find((_, i) => tone(i) !== "ok" && !states[i]?.explained);
  const can = act.canAnswer && !asking;

  async function explain(no: string) {
    if (!can) return;
    setAsking(no);
    await act.answer(w, { choice: [no] });
    setAsking(null);
  }

  return (
    <>
      <div className="ctl-b">
        <div className="sum">
          {withMax && (
            <div>
              <b className="n">{scoreText(got, total)}</b>
              <span>得分</span>
            </div>
          )}
          <div>
            <b className="n">{n("ok")}</b>
            <span>对</span>
          </div>
          <div>
            <b className="n">{n("half")}</b>
            <span>部分对</span>
          </div>
          <div>
            <b className="n">{n("bad")}</b>
            <span>错</span>
          </div>
        </div>
        <div className="grade-wrap">
          <table className="grade">
            <thead>
              <tr>
                <th>题</th>
                <th>考点</th>
                <th>你的答案</th>
                <th>结果</th>
                <th>
                  <span className="sr">讲解</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const s = states[i];
                if (!s) return null;
                const t = RESULT_TEXT[s.result];
                const shortCorrect = r.correct.length <= 16;
                const label =
                  t.tone === "ok"
                    ? `${t.mark} ${t.name}`
                    : t.tone === "bad" && shortCorrect && r.correct
                      ? `${t.mark} 应为 ${r.correct}`
                      : `${t.mark} ${t.name}`;
                const sc = scoreText(s.score, r.maxScore);
                return (
                  <GradingRowView
                    key={r.no}
                    no={r.no}
                    done={!!s.explained}
                    open={rj === r.no}
                    cells={
                      <>
                        <td className="n">{r.no}</td>
                        <td>
                          <InlineRich text={r.point} />
                          {r.note && (
                            <small>
                              <InlineRich text={r.note} />
                            </small>
                          )}
                        </td>
                        <td>
                          {r.answer ? (
                            <InlineRich text={r.answer} />
                          ) : (
                            <span className="faint">空</span>
                          )}
                        </td>
                        <td className="res">
                          <button
                            type="button"
                            className={`res-btn ${t.tone}`}
                            aria-expanded={rj === r.no}
                            ref={(el) => {
                              if (el) resBtns.current.set(r.no, el);
                            }}
                            onClick={() => setRj((v) => (v === r.no ? null : r.no))}
                          >
                            <InlineRich text={label} />
                            {sc && t.tone === "half" && <span className="n"> · {sc}</span>}
                            {s.corrected && <span className="faint">（已纠正）</span>}
                            <span className="sr">，点一下纠正</span>
                          </button>
                        </td>
                        <td>
                          {t.tone === "ok" ? null : s.explained ? (
                            <span className="muted">讲过</span>
                          ) : (
                            <button
                              className="btn txt sm"
                              type="button"
                              aria-disabled={!can || undefined}
                              onClick={() => explain(r.no)}
                            >
                              {asking === r.no ? "…" : "讲这道"}
                            </button>
                          )}
                        </td>
                      </>
                    }
                    rejudge={
                      <Rejudge
                        current={s.result}
                        onPick={(to) => act.correct(w, to, r.no)}
                        onClose={() => {
                          setRj(null);
                          resBtns.current.get(r.no)?.focus();
                        }}
                      />
                    }
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      <div className="ctl-f">
        {n("bad") > 0 && <span>错的 {n("bad")} 道已进错题本</span>}
        <span className="sp" />
        {next && (
          <button
            className="btn sec sm"
            type="button"
            aria-disabled={!can || undefined}
            onClick={() => explain(next.no)}
          >
            从第 {next.no} 题讲起
          </button>
        )}
      </div>
    </>
  );
}

function GradingRowView({
  done,
  open,
  cells,
  rejudge,
}: {
  no: string;
  done: boolean;
  open: boolean;
  cells: React.ReactNode;
  rejudge: React.ReactNode;
}) {
  return (
    <>
      <tr className={done ? "done" : undefined}>{cells}</tr>
      {open && (
        <tr className="rjrow">
          <td colSpan={5}>{rejudge}</td>
        </tr>
      )}
    </>
  );
}

/* ───────── 结算 ───────── */

const SETTLE_ALL: SettleLevel[] = ["没懂", "勉强", "基本会", "熟练"];
const hhmm = (ms: number) =>
  new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });

function settleSide(w: WidgetView) {
  const st = w.state?.settle;
  const n = w.payload.settle?.items.length ?? 0;
  const spent = w.payload.settle?.studySeconds ?? 0;
  const time = spent >= 60 ? `用时 ${durationText(spent)} · ` : "";
  if (st?.settledAt) return `${time}已结算 · ${hhmm(st.settledAt)}`;
  const at = w.payload.settle?.coversUpTo;
  return `${time}${at ? `覆盖到 ${hhmm(at)} · ` : ""}${n} 个考点`;
}

/** 拾星变化：一位小数；不到 0.1 的写两位，免得看着像没变 */
/** 拾星的变化：很小的也写出来（总分按分值折算，讲一个考点常常只动千分位），完全没变写「不变」 */
const fmtDelta = (d: number) => {
  const a = Math.abs(d);
  if (a < 0.0005) return "不变";
  const t = a >= 0.095 ? a.toFixed(1) : a >= 0.005 ? a.toFixed(2) : a.toFixed(3);
  return `${d > 0 ? "+" : "−"}${t}`;
};

function Settle({ w, act }: { w: WidgetView; act: WidgetActions }) {
  const items = w.payload.settle?.items ?? [];
  const st = w.state?.settle;
  const settled = !!st?.settledAt;
  const [results, setResults] = useState<SettleLevel[]>(st?.results ?? []);
  const [preview, setPreview] = useState<SettlePreview | undefined>(st?.preview);
  const [busy, setBusy] = useState(false);
  // 确认之后数字才滚到新值（整个应用唯一的「主时刻」）；之前一直显示现在的总分
  const [rolled, setRolled] = useState(settled);
  const [includeNotes, setIncludeNotes] = useState(false);
  const seq = useRef(0);
  const open = w.status === "open" && act.canAnswer;

  // 服务端推来的状态（确认、刷新）比本地新
  useEffect(() => {
    if (st?.results) setResults(st.results);
    if (st?.preview) setPreview(st.preview);
  }, [st?.results, st?.preview]);

  async function change(i: number, r: SettleLevel) {
    const next = results.map((x, k) => (k === i ? r : x));
    setResults(next);
    const my = ++seq.current;
    setBusy(true);
    try {
      const p = await act.settlePreview(w, next);
      if (my === seq.current) setPreview(p);
    } catch (e) {
      toast(`没算出来：${(e as Error).message}`);
    } finally {
      if (my === seq.current) setBusy(false);
    }
  }

  const total = preview ? (rolled ? preview.after : preview.before) : null;
  const delta = preview ? preview.after - preview.before : 0;
  return (
    <>
      <div className="ctl-b">
        {w.payload.stem && <InlineRich className="settle-sum" text={w.payload.stem} />}
        <div className="sky-sum">
          <span>拾星</span>
          {total != null && <Roller value={total.toFixed(1)} animate={rolled} />}
          <span>分</span>
          <span className="pend n" aria-busy={busy || undefined}>
            {preview &&
              (settled || rolled
                ? `${fmtDelta(delta)} · 已计入`
                : fmtDelta(delta) === "不变"
                  ? "确认后不变"
                  : `确认后 ${fmtDelta(delta)} → ${preview.after.toFixed(1)}`)}
          </span>
        </div>
        {items.map((it, i) => {
          const r = results[i] ?? "勉强";
          const d = preview?.deltas[i] ?? 0;
          const levels = it.kind === "taught" ? SETTLE_ALL.slice(0, 3) : SETTLE_ALL;
          return (
            <div className="settle-row" key={it.leaf}>
              <div className="k">
                {it.name}
                <small>
                  {it.chapter}
                  {it.note && ` · ${it.note}`}
                </small>
              </div>
              {/* biome-ignore lint/a11y/noLabelWithoutControl: 下拉框就在 label 里面 */}
              <label className="r">
                {it.kind === "taught" ? "讲解" : `练习 ${it.n} 题`} ·{" "}
                {settled || !open ? (
                  <span>{r}</span>
                ) : (
                  <select
                    className="eval"
                    value={r}
                    aria-label={`${it.name} 的评估`}
                    onChange={(e) => change(i, e.target.value as SettleLevel)}
                  >
                    {levels.map((l) => (
                      <option key={l}>{l}</option>
                    ))}
                  </select>
                )}
              </label>
              <span className={`d n ${d > 0.004 ? "up" : d < -0.004 ? "down" : "zero"}`}>
                {fmtDelta(d)}
              </span>
            </div>
          );
        })}
      </div>
      <div className="ctl-f">
        <span className="sp" />
        {act.organize && !settled && w.status === "open" && (
          <label className="settle-include-notes">
            <input
              className="chk"
              type="checkbox"
              checked={includeNotes}
              disabled={!open || busy}
              onChange={(e) => setIncludeNotes(e.target.checked)}
            />
            计入笔记
          </label>
        )}
        {act.organize && (settled || w.status !== "open") && (
          <button className="btn txt sm" type="button" onClick={act.organize}>
            整理到笔记
          </button>
        )}
        {w.status !== "expired" && (
          <SubmitButton
            className="btn pri sm"
            label="确认结算"
            doneLabel="已结算"
            done={settled}
            ready={open && !busy}
            run={async () => {
              const res = await act.settleConfirm(w, results);
              if (res === "ok") {
                setRolled(true);
                if (includeNotes) act.organize?.();
              }
              return res;
            }}
          />
        )}
      </div>
    </>
  );
}

/* ───────── 整理到笔记：草稿，确认后才写进笔记库 ───────── */

function noteSide(w: WidgetView) {
  const st = w.state?.note;
  if (st?.writtenAt) return `已写入笔记库 · ${hhmm(st.writtenAt)}`;
  if (st?.discarded) return "已放弃";
  return "草稿 · 还没写进笔记库";
}

/** 预览时去掉开头的 YAML（tags、source……），正文照常渲染 */
const stripFrontmatter = (md: string) => md.replace(/^---\n[\s\S]*?\n---\n?/, "");

function NoteDraftView({ w, act }: { w: WidgetView; act: WidgetActions }) {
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
                  在 Obsidian 里打开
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
            {n?.warn && <p className="note-warn">{n.warn}</p>}
            {r && (
              <p className={r.ok ? "note-ok" : "note-bad"} role={r.ok ? undefined : "alert"}>
                {r.ok ? "✓ 已写入" : `✗ 没写：${r.error}`}
              </p>
            )}
            {!gone && n && (
              <div className="note-draft">
                <RichText text={stripFrontmatter(n.content)} />
              </div>
            )}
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

/* ───────── 确认问题 ───────── */

function Confirm({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const answered = w.status === "answered";
  const chosen = w.state?.choice?.[0];
  const [sending, setSending] = useState<{ choice: string; draw: boolean }>();
  const [text, setText] = useState("");
  const opts = (w.payload.options ?? []).map((o) => o.text);
  const usedDrawing = w.state?.draw === true;
  const selectedDraw = usedDrawing || (!answered && sending?.draw === true);
  const withDraw =
    usedDrawing || (w.status === "open" && w.payload.explain && act.canExplainWithFigure);
  const custom = answered && chosen && !usedDrawing && !opts.includes(chosen) ? chosen : undefined;

  async function pick(t: string, draw = false) {
    if (!open || sending || !t.trim()) return;
    setSending({ choice: t, draw });
    await act.answer(w, draw ? { draw: true } : { choice: [t] });
    setSending(undefined);
  }

  const options = (
    <AskRow
      opts={opts}
      chosen={selectedDraw ? undefined : answered ? chosen : sending?.choice}
      answered={answered}
      open={open}
      onPick={pick}
    />
  );
  return (
    <div className="ctl-b">
      <InlineRich className="q" text={w.payload.stem} />
      {withDraw ? (
        <div className="figure-choices">
          {options}
          <button
            type="button"
            className={selectedDraw ? "chip figure-request" : "btn txt sm figure-request"}
            aria-pressed={selectedDraw}
            aria-disabled={!open || !!sending || undefined}
            onClick={() => void pick(DRAW_LABEL, true)}
          >
            {DRAW_LABEL}
          </button>
        </div>
      ) : (
        options
      )}
      {custom ? (
        <div className="cfield done">
          <span className="txt">{custom}</span>
        </div>
      ) : (
        !answered && (
          <AskInput value={text} setValue={setText} open={open} onSend={() => pick(text.trim())} />
        )
      )}
    </div>
  );
}

/** 确认类控件的选项：第一个是推荐的，做成主按钮；其余是小块 */
function AskRow({
  opts,
  chosen,
  answered,
  open,
  onPick,
}: {
  opts: string[];
  chosen: string | undefined;
  answered: boolean;
  open: boolean;
  onPick: (t: string) => void;
}) {
  return (
    <fieldset className={`ask-row${answered || !open ? " answered" : ""}`} aria-label="选项">
      {opts.map((t, i) => (
        <button
          // biome-ignore lint/suspicious/noArrayIndexKey: 选项文字可能重复（旧数据里还有空的），带上位置
          key={`${i}:${t}`}
          type="button"
          className={i === 0 ? "btn pri sm" : "chip"}
          aria-pressed={chosen === t}
          aria-disabled={!open || undefined}
          onClick={() => onPick(t)}
        >
          <InlineRich text={t} />
        </button>
      ))}
    </fieldset>
  );
}

/** 确认类控件下面的输入框：和选项一样大，回车图标在框里 */
function AskInput({
  value,
  setValue,
  open,
  onSend,
}: {
  value: string;
  setValue: (s: string) => void;
  open: boolean;
  onSend: () => void;
}) {
  return (
    <label className="cfield ask-in">
      <textarea
        rows={1}
        aria-label="直接问"
        value={value}
        readOnly={!open}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onSend();
          }
        }}
      />
      <button
        type="button"
        className={`ret${value.trim() ? " on" : ""}`}
        aria-label="发送（回车）"
        title="发送（回车）"
        disabled={!open || !value.trim()}
        onClick={onSend}
      >
        <ReturnIcon />
      </button>
    </label>
  );
}

/* ───────── 测底范围：思维导图 + 确认 ───────── */

function Scope({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const answered = w.status === "answered";
  const chosen = w.state?.choice?.[0];
  const [sending, setSending] = useState<string>();
  const [text, setText] = useState("");
  const OK = "就测这些";

  async function pick(t: string) {
    if (!open || sending || !t.trim()) return;
    setSending(t);
    await act.answer(w, { choice: [t] });
    setSending(undefined);
  }

  return (
    <div className="ctl-b">
      {w.state?.scope?.route?.details ? (
        <RouteTree w={w} />
      ) : (
        <>
          <ScopeSummary w={w} />
          <ScopeMap w={w} />
          <ScopeLegend />
        </>
      )}
      {!answered && <InlineRich className="q scope-q" text={w.payload.stem} />}
      <AskRow
        opts={[OK]}
        chosen={answered ? (chosen === OK ? OK : undefined) : sending}
        answered={answered}
        open={open}
        onPick={pick}
      />
      {answered && chosen && chosen !== OK ? (
        <div className="cfield done">
          <span className="txt">{chosen}</span>
        </div>
      ) : (
        !answered && (
          <AskInput value={text} setValue={setText} open={open} onSend={() => pick(text.trim())} />
        )
      )}
    </div>
  );
}
