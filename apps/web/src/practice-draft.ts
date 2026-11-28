import type { Answer, Draft } from "@vesper/agent";
import type { PracticeDraft } from "@vesper/server";
import type { Stroke } from "./ink.ts";

interface Edit<T> {
  value: T;
  revision?: number;
}

type Edits<T> = Record<string, Edit<T>>;

export interface PracticeEdits {
  answers: Edits<Answer>;
  ink: Edits<Stroke[]>;
}

function valuesWhere<T>(edits: Edits<T>, keep: (edit: Edit<T>) => boolean): Record<string, T> {
  return Object.fromEntries(
    Object.entries(edits)
      .filter(([, edit]) => keep(edit))
      .map(([id, edit]) => [id, edit.value]),
  );
}

export function practiceDraftPatch(
  edits: PracticeEdits,
  elapsedSec: number,
  remoteElapsedSec: number,
  inkSize: NonNullable<Draft["inkSize"]>,
): Partial<Draft> {
  const pending = (edit: Edit<unknown>) => edit.revision === undefined;
  const answers = valuesWhere(edits.answers, pending);
  const ink = valuesWhere(edits.ink, pending);
  return {
    ...(Object.keys(answers).length ? { answers } : {}),
    ...(Object.keys(ink).length ? { ink, inkSize } : {}),
    ...(elapsedSec > remoteElapsedSec ? { elapsedSec } : {}),
  };
}

/** 读取对端草稿时覆盖未保存的字段，并防止已经确认的写入被较旧的响应覆盖。 */
export function mergePracticeDraft(
  remote: PracticeDraft | null,
  edits: PracticeEdits,
  elapsedSec: number,
  inkSize: NonNullable<Draft["inkSize"]>,
): Draft {
  const newer = (edit: Edit<unknown>) =>
    edit.revision === undefined || edit.revision > (remote?.revision ?? 0);
  return {
    answers: { ...remote?.answers, ...valuesWhere(edits.answers, newer) },
    ink: { ...remote?.ink, ...valuesWhere(edits.ink, newer) },
    elapsedSec: Math.max(elapsedSec, remote?.elapsedSec ?? 0),
    inkSize,
  };
}

export function acknowledgeEdits<T>(latest: Edits<T>, sent: Edits<T>, revision: number) {
  const next = { ...latest };
  for (const [id, edit] of Object.entries(sent)) {
    if (edit.revision === undefined && edit === latest[id]) next[id] = { ...edit, revision };
  }
  return next;
}
