import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase } from "@vesper/db";
import { MemorySecretStore } from "@vesper/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import {
  applyTimerAction,
  applyWidgetAction,
  timeSnapshot,
  widgetSnapshot,
} from "./desktop-widget.ts";

const NOW = new Date(2030, 2, 3, 9);
const WEEK = `# 合成周计划（3/2–3/8）

## 本周任务

### 数学
- [ ] 3/3 第一章 行列式（3）（视频 39min）
- [ ] 3/3 第二章 习题（T2.1–2.7）
- [x] 3/4 第二章 矩阵 ✅ 2030-03-04

### 英语
- [ ] 每日 150 词（墨墨背单词，周日也背）
`;

let root: string;
let file: string;
let dir: string;
let database: ReturnType<typeof openDatabase>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vesper-widget-"));
  dir = join(root, "widget");
  mkdirSync(join(root, "计划", "2030-03"), { recursive: true });
  file = join(root, "计划", "2030-03", "2030-03-第1周-周计划.md");
  writeFileSync(file, WEEK);
  database = openDatabase(join(root, "vesper.db"));
  migrate(database.sqlite);
});
afterEach(() => {
  database.close();
  rmSync(root, { recursive: true, force: true });
});
const snap = () =>
  widgetSnapshot(database.sqlite, { root, theme: "sparkle", momo: null, now: NOW });

describe("系统小组件", () => {
  it("写出接下来 7 天和这两周的完成数，文字只留重点，单词带墨墨进度", () => {
    const s = snap();
    expect(s.days.map((d) => d.date)).toHaveLength(7);
    expect(s.days[0]).toMatchObject({ date: "2030-03-03" });
    expect(s.days[0]?.tasks.map((t) => [t.subject, t.text, t.done])).toEqual([
      ["数学", "行列式（3）", false],
      ["数学", "第二章 习题（T2.1–2.7）", false],
      ["英语", "150 词", false],
    ]);
    expect(s.days[1]?.tasks[0]).toMatchObject({ text: "矩阵", done: true });
    expect(s.week).toHaveLength(14);
    expect(s.week[0]?.date).toBe("2030-02-25");
    expect(s.week.find((d) => d.date === "2030-03-04")).toEqual({
      date: "2030-03-04",
      done: 1,
      total: 2,
    });
    const noted = widgetSnapshot(database.sqlite, {
      root,
      theme: undefined,
      momo: { at: NOW.getTime(), progress: { finished: 40, total: 150 } },
      now: NOW,
    });
    expect(noted.days[0]?.tasks.map((t) => t.note)).toEqual([undefined, undefined, "40/150"]);
    expect(noted.days[1]?.tasks.at(-1)?.note).toBeUndefined();
    expect(JSON.stringify(s)).not.toContain(root);
  });

  it("勾选写回周计划文件，再取消；编号不因为勾选改变", () => {
    const id = snap().days[0]?.tasks[0]?.id;
    expect(applyWidgetAction(database.sqlite, root, { id, date: "2030-03-03", done: true })).toBe(
      true,
    );
    expect(readFileSync(file, "utf8")).toMatch(/- \[x\] 3\/3 第一章 行列式（3）（视频 39min） ✅/);
    expect(snap().days[0]?.tasks[0]).toMatchObject({ id, done: true });
    // 重复点同一个状态不再写
    expect(applyWidgetAction(database.sqlite, root, { id, date: "2030-03-03", done: true })).toBe(
      false,
    );
    applyWidgetAction(database.sqlite, root, { id, date: "2030-03-03", done: false });
    expect(readFileSync(file, "utf8")).toBe(WEEK);
  });

  it("每日任务按那一天记，不影响别的日子", () => {
    const id = snap().days[0]?.tasks[2]?.id;
    applyWidgetAction(database.sqlite, root, { id, date: "2030-03-03", done: true });
    expect(snap().days[0]?.tasks[2]?.done).toBe(true);
    expect(snap().days[1]?.tasks.at(-1)?.done).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(WEEK);
  });

  it("对不上的、格式不对的勾选忽略", () => {
    for (const a of [
      { id: "没有", date: "2030-03-03", done: true },
      { id: "x", date: "../..", done: true },
      { id: "x", date: "2030-03-03", done: "yes" },
    ])
      expect(applyWidgetAction(database.sqlite, root, a)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(WEEK);
  });

  it("启动时补上应用没开时攒下的勾选，写好文件、删掉勾选、让系统重画", async () => {
    const today = new Date();
    const md = `${today.getMonth() + 1}/${today.getDate()}`;
    const ym = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}`;
    rmSync(join(root, "计划"), { recursive: true });
    mkdirSync(join(root, "计划", ym), { recursive: true });
    file = join(root, "计划", ym, `${ym}-第1周-周计划.md`);
    writeFileSync(file, `# 合成（${md}）\n\n## 本周任务\n\n### 数学\n- [ ] ${md} 极限\n`);
    const id = widgetSnapshot(database.sqlite, { root, theme: undefined, momo: null }).days[0]
      ?.tasks[0]?.id;
    const p2 = (n: number) => String(n).padStart(2, "0");
    const date = `${ym}-${p2(today.getDate())}`;
    mkdirSync(join(dir, "actions"), { recursive: true });
    writeFileSync(join(dir, "actions", "a.json"), JSON.stringify({ id, date, done: true, at: 1 }));
    writeFileSync(join(dir, "actions", "坏的.json"), "{");
    const { SettingsRepo } = await import("@vesper/db");
    await new SettingsRepo(database.db).set("notes.vaultPath", root);
    let reloads = 0;
    const { fastify } = await createApp({
      database,
      secrets: new MemorySecretStore(),
      token: "t",
      dataDir: root,
      widget: { dir, reload: () => reloads++ },
    });
    await fastify.ready();
    await expect
      .poll(() => readFileSync(file, "utf8"), { timeout: 5000 })
      .toContain(`- [x] ${md} 极限 ✅`);
    await expect.poll(() => readdirSync(join(dir, "actions")), { timeout: 5000 }).toEqual([]);
    expect(existsSync(join(dir, "today.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "today.json"), "utf8")).days[0].tasks[0].done).toBe(
      true,
    );
    expect(reloads).toBeGreaterThan(0);

    // 在应用里改了计划，小组件的文件跟着变
    writeFileSync(join(dir, "actions", "b.json"), JSON.stringify({ id, date, done: false, at: 2 }));
    await expect
      .poll(() => JSON.parse(readFileSync(join(dir, "today.json"), "utf8")).days[0].tasks[0].done, {
        timeout: 5000,
      })
      .toBe(false);
    await fastify.close();
  });
});

describe("小组件上的计时", () => {
  it("开始、换一项、停止；数字和应用里一致", () => {
    const t0 = new Date(2030, 2, 4, 9).getTime();
    const db = database.sqlite;
    expect(applyTimerAction(db, { kind: "timer", op: "start", name: "数学", at: t0 })).toBe(true);
    expect(applyTimerAction(db, { kind: "timer", op: "start", name: "数学", at: t0 + 1 })).toBe(
      false,
    );
    expect(timeSnapshot(db, new Date(t0 + 60_000)).running).toMatchObject({
      name: "数学",
      startedAt: t0,
      seconds: 0,
    });
    // 换一项：先停掉数学
    applyTimerAction(db, { kind: "timer", op: "start", name: "英语", at: t0 + 600_000 });
    const snap = timeSnapshot(db, new Date(t0 + 660_000));
    expect(snap.running?.name).toBe("英语");
    expect(snap.items.find((i) => i.name === "数学")?.seconds).toBe(600);
    expect(
      applyTimerAction(db, { kind: "timer", op: "stop", name: "数学", at: t0 + 700_000 }),
    ).toBe(false);
    expect(
      applyTimerAction(db, { kind: "timer", op: "stop", name: "英语", at: t0 + 900_000 }),
    ).toBe(true);
    const end = timeSnapshot(db, new Date(t0 + 960_000));
    expect(end.running).toBeNull();
    expect(end.items.find((i) => i.name === "英语")?.seconds).toBe(300);
    expect(
      db.prepare("SELECT count(*) n FROM study_logs WHERE status = 'unverified'").get(),
    ).toEqual({ n: 2 });
  });

  it("格式不对的计时动作忽略", () => {
    for (const a of [
      { kind: "timer", op: "start" },
      { kind: "timer", op: "pause", name: "数学" },
      { kind: "timer", op: "stop", name: "数学" },
    ])
      expect(applyTimerAction(database.sqlite, a)).toBe(false);
  });
});
