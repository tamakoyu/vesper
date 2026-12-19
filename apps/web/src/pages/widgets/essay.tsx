import { useRef, useState } from "react";
import { inkInput, loadDraft, usePasteImages, useSaveDraft } from "../../answer-input.ts";
import { type ImageRef, imagesFrom, uploadImage } from "../../images.ts";
import { Thumbs } from "../../lightbox.tsx";
import { type Outcome, SubmitButton, Tabs, toast } from "../../motion.tsx";
import { InlineRich, RichText } from "../../rich-text.tsx";
import type { WidgetView } from "../../session-model.ts";
import { useReloadBlock } from "../../use-reload-block.ts";
import { ViewAnswerButton } from "../question-card.tsx";
import { QuestionActions, StepActionResult, UnknownButton } from "./answer-buttons.tsx";
import { InkPad, inkData, inkToBlob, type Pt } from "./ink-pad.tsx";
import { PaperButton, PaperPanel, usePaper } from "./paper.tsx";
import { PickedPhotos, usePhotos } from "./photos.tsx";
import type { WidgetActions } from "./types.ts";
import { GradedFoot, JudgingNote } from "./verdict.tsx";

/* ───────── 解答：打字 / 手写 / 拍照，可以混用 ───────── */

/**
 * iPad（局域网打开的网页）上的解答题：「作答」打开全屏纸面手写；也可以「拍照」直接开后置相机拍纸上写的，
 * 或「选照片」从相册挑。有了照片就在这里直接提交，不用进纸面。
 */
export function IpadEssay({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const paper = usePaper(w, open, act);
  const state = w.state;
  const answered = w.status === "answered";
  // 刷新后照片还在：和桌面版解答题共用一份草稿
  const draftKey = `vesper-essay-${w.id}`;
  const { photos, setPhotos, uploading, add } = usePhotos(
    w.status === "open" ? (loadDraft<{ photos?: ImageRef[] }>(draftKey)?.photos ?? []) : [],
  );
  useReloadBlock(w.status === "open" && (photos.length > 0 || uploading > 0));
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
            state?.stepAction ? (
              <StepActionResult w={w} />
            ) : state?.pending || !w.questionId ? (
              <JudgingNote w={w} act={act} />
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
              <QuestionActions w={w} open={open} act={act} />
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

export function Essay({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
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
      ) : st?.stepAction ? (
        <div className="ctl-f">
          <StepActionResult w={w} />
          <ViewAnswerButton />
        </div>
      ) : (
        // 交了以后提交按钮留着播完对勾、换成「已提交」，左边换成判分中
        <div className="ctl-f">
          {answered ? (
            st?.pending || !w.questionId ? (
              <JudgingNote w={w} act={act} />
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
              <QuestionActions w={w} open={open} act={act} />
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
