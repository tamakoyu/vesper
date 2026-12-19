import { useRef, useState } from "react";
import { isLanClient } from "../../api.ts";
import { KeyboardIcon, PenIcon } from "../../icons.tsx";
import { type ImageRef, uploadImage } from "../../images.ts";
import { Thumbs } from "../../lightbox.tsx";
import { type Outcome, SubmitButton, toast } from "../../motion.tsx";
import { InlineRich } from "../../rich-text.tsx";
import { solutionQuestionId, type WidgetView } from "../../session-model.ts";
import { useReloadBlock } from "../../use-reload-block.ts";
import { ViewAnswerButton } from "../question-card.tsx";
import { QuestionActions, StepActionResult, UnknownButton } from "./answer-buttons.tsx";
import { InkPad, inkData, inkToBlob, type Pt } from "./ink-pad.tsx";
import { PaperButton, PaperPanel, usePaper } from "./paper.tsx";
import type { WidgetActions } from "./types.ts";
import { GradedFoot, Judging } from "./verdict.tsx";

/* ───────── 填空 ───────── */

export function Blank({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const st = w.state;
  const answered = w.status === "answered";
  const [text, setText] = useState("");
  // 默认打字；右边的笔切到白板手写（公式不好打的时候）
  const [ink, setInk] = useState(false);
  const [strokes, setStrokes] = useState<Pt[][]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const paper = usePaper(w, open, act);
  useReloadBlock(w.status === "open" && !!text);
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
        <Judging w={w} act={act} />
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
      ) : st?.stepAction || solutionQuestionId(w) ? (
        <div className="ctl-f">
          <StepActionResult w={w} />
          {w.payload.step && <QuestionActions w={w} open={open} act={act} />}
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
          <QuestionActions w={w} open={open} act={act} />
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
