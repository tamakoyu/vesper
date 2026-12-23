import type { Answer } from "@vesper/agent";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { socket } from "./api.ts";
import { type LivePracticeSet, saveDraft } from "./data.ts";
import type { Stroke } from "./ink.ts";
import { paperSize } from "./pages/paper.tsx";
import {
  acknowledgeEdits,
  mergePracticeDraft,
  type PracticeEdits,
  practiceDraftPatch,
} from "./practice-draft.ts";

const pendingSaves = new Set<() => Promise<void>>();
export async function flushPracticeDrafts() {
  await Promise.all([...pendingSaves].map((save) => save()));
}

export function usePracticeDraft(set: LivePracticeSet, busy: boolean) {
  const state = useRef({
    remote: set.draft,
    elapsedSec: set.draft?.elapsedSec ?? 0,
    savedElapsedSec: set.draft?.elapsedSec ?? 0,
    edits: { answers: {}, ink: {} } as PracticeEdits,
    inkSize: set.draft?.inkSize ?? paperSize,
  });
  const [draft, setDraft] = useState(() =>
    mergePracticeDraft(
      set.draft,
      state.current.edits,
      state.current.elapsedSec,
      state.current.inkSize,
    ),
  );
  const latest = useRef(draft);
  const mounted = useRef(true);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const render = useCallback(() => {
    const { remote, edits, elapsedSec, inkSize } = state.current;
    latest.current = mergePracticeDraft(remote, edits, elapsedSec, inkSize);
    if (mounted.current) setDraft(latest.current);
  }, []);

  useLayoutEffect(() => {
    const local = state.current;
    if ((set.draft?.revision ?? 0) < (local.remote?.revision ?? 0)) return;
    local.remote = set.draft;
    local.elapsedSec = Math.max(local.elapsedSec, set.draft?.elapsedSec ?? 0);
    local.inkSize = set.draft?.inkSize ?? local.inkSize;
    render();
  }, [set.draft, render]);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    const save = queue.current
      .catch(() => {})
      .then(async () => {
        const local = state.current;
        const sent = { ...local.edits };
        const patch = practiceDraftPatch(
          sent,
          local.elapsedSec,
          Math.max(local.savedElapsedSec, local.remote?.elapsedSec ?? 0),
          local.inkSize,
        );
        if (!Object.keys(patch).length) return;
        const { revision } = await saveDraft(set.id, patch);
        local.edits = {
          answers: acknowledgeEdits(local.edits.answers, sent.answers, revision),
          ink: acknowledgeEdits(local.edits.ink, sent.ink, revision),
        };
        local.savedElapsedSec = Math.max(local.savedElapsedSec, patch.elapsedSec ?? 0);
        render();
      });
    queue.current = save;
    return save;
  }, [set.id, render]);

  function scheduleSave() {
    render();
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (!busyRef.current) void flush().catch(() => {});
    }, 1500);
  }

  function setAnswer(id: string, patch: Partial<Answer>) {
    if (busyRef.current) return;
    const edits = state.current.edits;
    edits.answers = {
      ...edits.answers,
      [id]: { value: { ...latest.current.answers[id], ...patch } },
    };
    scheduleSave();
  }

  function setInk(id: string, strokes: Stroke[]) {
    if (busyRef.current) return;
    const edits = state.current.edits;
    edits.ink = { ...edits.ink, [id]: { value: strokes } };
    scheduleSave();
  }

  useEffect(() => {
    mounted.current = true;
    pendingSaves.add(flush);
    const tick = setInterval(() => {
      if (busyRef.current) return;
      state.current.elapsedSec++;
      render();
    }, 1000);
    const save = setInterval(() => {
      if (!busyRef.current) void flush().catch(() => {});
    }, 30_000);
    const unsubscribe = socket.on((message) => {
      if (message.type === "hello" && !busyRef.current) void flush().catch(() => {});
    });
    return () => {
      pendingSaves.delete(flush);
      mounted.current = false;
      clearInterval(tick);
      clearInterval(save);
      unsubscribe();
      void flush().catch(() => {});
    };
  }, [flush, render]);

  return { draft, flush, setAnswer, setInk };
}
