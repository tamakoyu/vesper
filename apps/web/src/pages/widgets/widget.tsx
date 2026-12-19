/**
 * 会话里的控件（plan.md 5.2）：选择 / 多选 / 填空 / 解答（打字 / 手写 / 拍照）/ 确认问题 / 批改表。
 * 样子照 docs/m3-sample.html，交互照 docs/motion.md。
 * 控件是会话里唯一带框的东西。作答走 WebSocket（widget.answer），判分结果由服务端推回来；AI 判的分可以纠正。
 */

import { LEVELS } from "@vesper/core";
import { isLanClient } from "../../api.ts";
import { useQuestion } from "../../data.ts";
import { InlineRich } from "../../rich-text.tsx";
import { solutionQuestionId, type WidgetView } from "../../session-model.ts";
import { QuestionCard, ViewAnswerButton } from "../question-card.tsx";
import { hasScopeContent, scopeCount } from "../scope-map.tsx";
import { ArrangementWidget } from "./arrangement.tsx";
import { Blank } from "./blank.tsx";
import { Choice } from "./choice.tsx";
import { Confirm } from "./confirm.tsx";
import { Essay, IpadEssay } from "./essay.tsx";
import { Grading } from "./grading.tsx";
import { NoteDraftView, noteSide } from "./note-draft.tsx";
import { Scope } from "./scope.tsx";
import { Settle, settleSide } from "./settle.tsx";
import type { WidgetActions } from "./types.ts";

const KIND_NAME: Record<WidgetView["kind"], string> = {
  choice: "选择题",
  multi: "多选题",
  blank: "填空题",
  essay: "解答题",
  confirm: "确认一下",
  grading: "批改表",
  arrangement: "学习安排",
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
  const pending =
    w.status === "open" && !w.eventId && !w.state?.pending && !w.state?.result && !w.state?.skipped;
  const { data: q } = useQuestion(pending ? w.questionId : null);
  const current =
    pending && q
      ? { ...w, payload: { ...w.payload, stem: q.stem, ...(q.options && { options: q.options }) } }
      : w;
  return <WidgetBody w={current} {...actions} />;
}

function WidgetBody({ w, act, onViewAnswer }: WidgetProps) {
  if (w.kind === "arrangement") {
    const a = w.state?.arrangement;
    if (!a) return null;
    return (
      <ArrangementWidget
        a={a}
        actions={act.arrangement}
        direct={!!w.payload.direct}
        expired={w.status === "expired"}
      />
    );
  }
  if (w.kind === "scope" && !hasScopeContent(w)) return null;
  const grading = act.arrangement?.current;
  const label =
    w.payload.purpose === "learning" ? "学习路线" : w.payload.step ? "你来一步" : KIND_NAME[w.kind];
  const level = w.payload.difficulty ? LEVELS[w.payload.difficulty - 1]?.name : undefined;
  const side =
    w.kind === "grading" && grading?.gradingId === w.id && grading.gradingWaitMs != null
      ? `${w.payload.stem} · 判卷 ${Math.ceil(grading.gradingWaitMs / 1000)} 秒`
      : w.kind === "confirm"
        ? w.status === "answered"
          ? "已回答"
          : ""
        : w.kind === "scope"
          ? w.payload.purpose !== "learning" && w.status === "answered"
            ? "已确认"
            : scopeCount(w)
              ? `${scopeCount(w)} 个知识点`
              : ""
          : w.kind === "settle"
            ? settleSide(w)
            : w.kind === "note"
              ? noteSide(w)
              : [w.payload.source, level].filter(Boolean).join(" · ");
  // 插卷期间，原学习尚未作答的控件保留原位，接回后才能继续。
  const paused =
    !!act.arrangement &&
    !!w.payload.arrangementId &&
    (w.payload.arrangementId !== act.arrangement.current.id || !!act.arrangement.current.paused);
  const open = w.status === "open" && act.canAnswer && !paused;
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
        snapshot={w.status === "answered" ? w.payload : undefined}
        label={label}
        header={header}
        onNavigate={onViewAnswer}
      >
        {body}
      </QuestionCard>
    );
  }
  return (
    <section className="ctl" aria-label={label}>
      {header}
      {body}
    </section>
  );
}
