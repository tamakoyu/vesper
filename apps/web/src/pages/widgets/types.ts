import type { AnswerResult } from "@vesper/core";
import type { ImageRef } from "../../images.ts";
import type { Outcome } from "../../motion.tsx";
import type { SettleLevel, SettlePreview, WidgetView } from "../../session-model.ts";

/** 手写笔迹的矢量数据，随手写图片一起交，存进 ink 表 */
export type InkData = { strokes: number[][][]; width: number; height: number };

export interface WidgetActions {
  arrangement?: import("./arrangement.tsx").ArrangementActions;
  sessionId: string | undefined;
  /** 能不能作答：只读存档、这一回合还没结束时不能 */
  canAnswer: boolean;
  /** 这一回合还在跑。没在跑却有没判完的作答，说明判分断了 */
  busy: boolean;
  /** 接着判没判完的作答；只读存档没有 */
  regrade?: (w: WidgetView) => void;
  canExplainWithFigure: boolean;
  drawQuestion?: (w: WidgetView) => void;
  answer: (
    w: Pick<WidgetView, "id">,
    a: {
      choice?: string[];
      draw?: boolean;
      stepAction?: "explain" | "draw";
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
  correct: (w: WidgetView, to: AnswerResult, row?: string, score?: number | null) => void;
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
  /** 打开一篇笔记：笔记库是 Obsidian 仓库时用 Obsidian，否则去笔记页 */
  openNote: (path: string) => void;
  /** 笔记库不是 Obsidian 仓库，在笔记页里打开 */
  notesInApp?: boolean;
  /** 「整理到笔记」（结算表下面也有这个按钮） */
  organize?: (w: WidgetView) => void;
  hasSettleNote?: (widgetId: string) => boolean;
}
