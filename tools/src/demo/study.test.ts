import {
  listUnfinishedRoutes,
  previewArrangement,
  readArrangement,
  SessionEngine,
  studyContinuation,
  submitArrangement,
} from "@vesper/agent";
import { displayStudyMinutes } from "@vesper/core";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { FAUX_PROVIDER, MemorySecretStore, ModelService } from "@vesper/models";
import { expect, it } from "vitest";
import { demoFauxReply } from "./faux.ts";
import { seedKnownReview } from "./study.ts";

const cases = [
  ["learn", "演示行列式，数学一，从零学习行列式"],
  ["refresh", "演示求导，数学一，复习复合函数求导"],
  ["refresh", "演示已会，数学一，复习复合函数求导"],
  ["refresh", "演示已会，数学一，复习复合函数求导，切到全面"],
  ["refresh", "演示已会，数学一，复习复合函数求导，切到全面再选纯测"],
  ["challenge", "演示极值，数学一，拔高训练参数与极值"],
  ["practice", "演示换元，数学一，出十道定积分换元法的题，30 分钟"],
  ["explain", "演示配方，数学一，这道题怎么做？求 x²−6x+11 的最小值"],
  ["paper-review", "演示批改，数学一，批改导数小测，第 1 题我写 4，第 2 题写 6"],
  ["learn", "演示插卷，数学一，从零学习行列式"],
  ["learn", "演示续学，数学一，从零学习行列式"],
  ["learn", "演示续学，数学一，从零学习行列式，点继续"],
  ["learn", "演示出错，数学一，从零学习行列式"],
] as const;
it.each(cases)("演示开场 %s %s", async (mode, text) => {
  const database = openDatabase(":memory:");
  try {
    migrate(database.sqlite);
    if (text.includes("演示已会")) seedKnownReview(database);
    const settings = new SettingsRepo(database.db);
    await settings.set("models.slots", { main: { provider: FAUX_PROVIDER, model: "faux-echo" } });
    const models = new ModelService({
      secrets: new MemorySecretStore(),
      withFaux: { tokensPerSecond: 0 },
      fauxReply: demoFauxReply,
    });
    const engine = new SessionEngine({ database, settings, models });
    let id = "";
    const eventsSeen: string[] = [];
    const run = async (events: ReturnType<typeof engine.send>, fail = false) => {
      const errors: string[] = [];
      try {
        for await (const e of events) {
          eventsSeen.push(
            e.type === "widget"
              ? e.widget.kind
              : e.type === "phase"
                ? (e.reason ?? e.phase)
                : e.type,
          );
          if (e.type === "session") id = e.sessionId;
          if (e.type === "error") errors.push(e.message);
        }
      } catch (e) {
        errors.push((e as Error).message);
      }
      if (fail) {
        expect(errors.join("")).toContain("未能读取笔记");
        return;
      }
      expect(errors).toEqual([]);
      const view = await engine.getSession(id);
      const failed = view?.messages.flatMap((m) =>
        m.parts.flatMap((p) => (p.type === "tool_result" && p.isError ? [p.output] : [])),
      );
      expect(failed).toEqual([]);
    };
    const error = text.includes("演示出错");
    await run(engine.send({ text, setup: { version: 2, mode }, supportsArrangement: true }), error);
    if (error) {
      expect(await engine.prepareResume(id)).toBeFalsy();
      await run(engine.resume(id));
    }
    const start = async () => {
      const a = readArrangement(database, id);
      expect(a?.confirmed).toBe(false);
      if (!a) throw new Error("缺学习安排");
      const full = text.includes("切到全面");
      const probeOnly = text.includes("纯测");
      const change = {
        version: a.version,
        ...(full ? { probe: "full" as const, minutes: 30, probeOnly } : {}),
      };
      const preview = previewArrangement(database, id, change);
      const result = submitArrangement(database, id, change);
      expect(result.continueTurn).toBe(true);
      if (text.includes("演示已会")) {
        expect(a.source.map((u) => u.tier)).toEqual(["known", "known", "known", "known"]);
        expect(Object.values(a.levels).every((level) => level.minutes > 0)).toBe(true);
        const { intro, solid, deep, advanced } = a.levels;
        expect([intro, solid, deep, advanced].map((l) => displayStudyMinutes(l.minutes))).toEqual([
          14, 14, 43, 56,
        ]);
        expect(intro.minutes).toBe(solid.minutes);
        expect(deep.minutes).toBeGreaterThan(solid.minutes);
        expect(advanced.minutes).toBeGreaterThan(deep.minutes);
        if (full) {
          expect(preview.levels.solid.probe.count).toBe(1);
          expect(preview.levels.solid.now).toEqual(probeOnly ? [] : ["u1", "u2", "u3", "u4"]);
        } else expect(preview.levels).toEqual(a.levels);
        expect(result.arrangement.levels).toEqual(preview.levels);
        expect(result.arrangement.targetMinutes).toBe(preview.targetMinutes);
      }
      await run(engine.resume(id));
    };
    await start();
    if (text.includes("点继续")) {
      const btn = (await engine.getSession(id))?.widgets.find((w) => w.payload.continueStudy);
      if (!btn) throw new Error("没有继续控件");
      await run(engine.answer(btn.id, { choice: ["继续"] }));
    } else if (text.includes("演示续学")) {
      const c = listUnfinishedRoutes(database)[0]?.continuation;
      if (!c) throw new Error("缺续学专题");
      expect(c.widgetId).toBeUndefined();
      const result = submitArrangement(database, id, {
        version: c.version,
        resume: { arrangementId: c.arrangementId, unitId: c.unitId },
      });
      expect(result.continueTurn).toBe(true);
      await run(engine.resume(id));
    }
    if (text.includes("演示插卷")) {
      expect((await engine.getSession(id))?.widgets.some((w) => w.payload.continueStudy)).toBe(
        true,
      );
      await run(engine.send({ sessionId: id, text: "批改新试卷，第 1 题写 4，第 2 题写 6" }));
      await start();
      const a = readArrangement(database, id);
      expect(a?.previousId).toBeTruthy();
      expect(
        submitArrangement(database, id, { version: a?.version ?? 0, restore: true }).applied,
      ).toBe(true);
      await run(engine.resume(id));
    }
    const view = await engine.getSession(id);
    if (mode === "paper-review") {
      expect(eventsSeen).toContain("批改提交的作答");
      expect(view?.widgets.find((w) => w.kind === "grading")?.state?.gradingSummary?.unknown).toBe(
        1,
      );
      expect(view?.phase).toBe("settle");
    } else {
      const q = view?.widgets.find((w) => w.questionId && w.status === "open");
      expect(q).toBeTruthy();
      if (text.includes("切到全面") && q) {
        expect(view?.phase).toBe("diagnose");
        const restored = new SessionEngine({ database, settings, models });
        const watched = await restored.getSession(id);
        expect(
          watched?.widgets.filter((w) => w.questionId && w.status === "open").map((w) => w.id),
        ).toEqual([q.id]);
        await run(restored.answer(q.id, { text: "12" }));
        const next = await restored.getSession(id);
        expect(next?.phase).toBe(text.includes("纯测") ? "settle" : "teach");
        expect(
          next?.widgets.filter((w) => w.questionId && w.payload.phase === "diagnose"),
        ).toHaveLength(1);
      }
      if (mode === "learn") {
        expect(studyContinuation(database, id)?.widgetId).toBe(q?.id);
        expect(listUnfinishedRoutes(database)[0]?.continuation?.widgetId).toBe(q?.id);
      }
    }
  } finally {
    database.close();
  }
});
