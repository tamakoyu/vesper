import { useEffect, useState } from "react";
import { isLanClient } from "../../api.ts";
import { KeyboardIcon, PenIcon } from "../../icons.tsx";
import { type ImageRef, uploadImage } from "../../images.ts";
import { Thumbs } from "../../lightbox.tsx";
import { type Outcome, SubmitButton, toast } from "../../motion.tsx";
import { InlineRich } from "../../rich-text.tsx";
import { solutionQuestionId, type WidgetView } from "../../session-model.ts";
import { useReloadBlock } from "../../use-reload-block.ts";
import { ViewAnswerButton } from "../question-card.tsx";
import { QuestionActions, StepActionResult } from "./answer-buttons.tsx";
import { InkPad, inkData, inkToBlob, type Pt } from "./ink-pad.tsx";
import { PaperButton, PaperPanel, usePaper } from "./paper.tsx";
import type { InkData, WidgetActions } from "./types.ts";
import { Verdict } from "./verdict.tsx";

/* ───────── 选择 / 多选 ───────── */

/** 选择题最后一项「不会」，和真选项（字母）区分开 */
const UNKNOWN = "?";
const UNKNOWN_OPTION = { key: UNKNOWN, text: "不会" };

export function Choice({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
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
  useReloadBlock(w.status === "open" && (!!thinking || (multi && picked.length > 0)));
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
              <StepActionResult w={w} />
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
              <QuestionActions w={w} open={open} act={act} />
              <span className="sp" />
              <PaperButton
                paper={paper}
                open={open}
                primary={!multi || !picked.length}
                onSend={toPaper}
              />
            </>
          )}
          {multi &&
            !st?.stepAction &&
            w.status !== "expired" &&
            (!isLanClient || answered || picked.length > 0) && (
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
