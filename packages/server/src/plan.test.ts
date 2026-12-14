import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agent from "@vesper/agent";
import { localDay } from "@vesper/core";
import { migrate, openDatabase, SCORE_SETTING_KEYS, SettingsRepo } from "@vesper/db";
import { MemorySecretStore } from "@vesper/models";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type App, createApp } from "./app.ts";
import { allowedIpadRoute } from "./ipad.ts";

const headers = { host: "127.0.0.1:4321", "x-vesper-token": "test" };
const start = "2030-12-16";
const url = "/api/plan?from=2030-12-16&to=2030-12-22";
const path = "计划/2030-12/2030-12-第3周-周计划.md";
const original =
  "\uFEFF# 计划（12/16–12/22）\r\n## 本周任务\r\n### 数学\r\n- [ ] 12/16 行列式\r\n### 英语\r\n- [ ] 每日 150 词  ";
const edit = { op: "update", line: 3, raw: "- [ ] 12/16 行列式", done: true };
let app: App;
let db: ReturnType<typeof openDatabase>;
let settings: SettingsRepo;
let dir: string;
let root: string;
let file: string;
let backup: string;
const get = () => app.fastify.inject({ url, headers });
const post = (name: string, payload: Record<string, unknown>) =>
  app.fastify.inject({ method: "POST", url: `/api/${name}`, headers, payload });
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "vesper-plan-server-"));
  root = join(dir, "vault");
  file = join(root, path);
  backup = join(dir, "plan-backups", localDay(), path);
  mkdirSync(join(root, "计划", "2030-12"), { recursive: true });
  writeFileSync(file, original);
  db = openDatabase(":memory:");
  migrate(db.sqlite);
  settings = new SettingsRepo(db.db);
  await settings.set("notes.vaultPath", root);
  await settings.set(SCORE_SETTING_KEYS.examDate, "2031-12-21");
  app = await createApp({
    database: db,
    secrets: new MemorySecretStore(),
    token: "test",
    dev: true,
    dataDir: dir,
  });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await app.fastify.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
it("读取阶段，已配对设备不能读写，目录未配置返回 400", async () => {
  expect((await get()).json()).toMatchObject({
    examDate: "2031-12-21",
    stages: expect.arrayContaining([{ name: "基础奠基", from: "2030-09-01", to: "2030-12-31" }]),
    weeks: [{ path, start }],
  });
  expect(allowedIpadRoute("GET", "/api/plan")).toBe(false);
  for (const n of ["edit", "week", "undo"])
    expect(allowedIpadRoute("POST", `/api/plan/${n}`)).toBe(false);
  await settings.set("notes.vaultPath", "");
  const response = await get();
  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ error: "还没设笔记库" });
});
it("首次编辑前备份，今日页和计划页共用，撤销只一次且不覆盖后续修改", async () => {
  const { undo } = (await post("plan/edit", { path, edits: [edit] })).json();
  expect(undo).toBeTruthy();
  expect(readFileSync(backup, "utf8")).toBe(original);
  const after = readFileSync(file, "utf8");
  expect(after).toContain(`✅ ${localDay()}`);
  const second = (
    await post("plan/edit", { path, edits: [{ op: "reflect", field: "next", text: "甲" }] })
  ).json();
  expect((await post("plan/undo", { undo })).statusCode).toBe(409);
  expect(readFileSync(file, "utf8")).toContain("甲");
  expect((await post("plan/undo", { undo: second.undo })).statusCode).toBe(200);
  expect(readFileSync(file, "utf8")).toBe(after);
  expect((await post("plan/undo", { undo })).statusCode).toBe(200);
  expect((await post("plan/undo", { undo })).statusCode).toBe(400);
  expect(readFileSync(file, "utf8")).toBe(original);
  expect((await post("today/task", { path, ...edit })).statusCode).toBe(200);
  expect(readFileSync(file, "utf8")).toBe(after);
  expect(readFileSync(backup, "utf8")).toBe(original);
});
it("备份失败、文件版本过期都不覆盖原文", async () => {
  const version = (await get()).json().weeks[0].version;
  writeFileSync(file, `${original}外部改动`);
  const edits = [{ op: "reflect", field: "done", text: "复盘" }];
  expect((await post("plan/edit", { path, version, edits })).statusCode).toBe(409);
  expect(existsSync(backup)).toBe(false);
  writeFileSync(join(dir, "plan-backups"), "不能建目录");
  expect((await post("plan/edit", { path, edits })).statusCode).toBe(400);
  expect(readFileSync(file, "utf8")).toBe(`${original}外部改动`);
});
it("每日任务逐日读写，省略日期默认今天，改名后旧键仍在，不改笔记", async () => {
  const key = "英语|每日 150 词  ";
  for (const date of [start, "2030-12-17"])
    expect((await post("today/daily", { key, date, done: true })).statusCode).toBe(200);
  const single = await app.fastify.inject({ url: `/api/plan?date=${start}`, headers });
  expect(single.json().dailyDone).toEqual([{ date: start, key }]);
  await post("today/daily", { key, date: start, done: false });
  expect((await get()).json().dailyDone).toEqual([{ date: "2030-12-17", key }]);
  expect((await post("today/daily", { key, date: "2030-02-30", done: true })).statusCode).toBe(400);
  await post("today/daily", { key: "今天", done: true });
  expect(db.sqlite.prepare("SELECT date FROM daily_done WHERE task_key=?").get("今天")?.date).toBe(
    localDay(),
  );
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(existsSync(backup)).toBe(false);
  await post("plan/edit", {
    path,
    edits: [{ op: "update", line: 5, raw: original.split("\r\n")[5], text: "每日 200 词" }],
  });
  expect((await get()).json().dailyDone).toEqual([{ date: "2030-12-17", key }]);
});
it("只保留最近 50 个撤销编号，不可跨库撤销", async () => {
  const ids: string[] = [];
  for (let i = 0; i < 51; i++)
    ids.push(
      (
        await post("plan/edit", {
          path,
          edits: [{ op: "reflect", field: "done", text: String(i) }],
        })
      ).json().undo,
    );
  expect((await post("plan/undo", { undo: ids[0] })).statusCode).toBe(400);
  await settings.set("notes.vaultPath", dir);
  expect((await post("plan/undo", { undo: ids[50] })).statusCode).toBe(400);
  await settings.set("notes.vaultPath", root);
  expect((await post("plan/undo", { undo: ids[50] })).statusCode).toBe(200);
});
it("新建不能覆盖，拒绝无效日期和伪造操作", async () => {
  expect((await post("plan/week", { start: "2030-12-23" })).json().week.start).toBe("2030-12-23");
  expect((await post("plan/week", { start })).statusCode).toBe(400);
  for (const e of [
    { op: "未知" },
    { ...edit, done: "是" },
    { ...edit, subject: "\n###" },
    { op: "reflect", field: "错", text: "甲" },
  ])
    expect((await post("plan/edit", { path, edits: [e] })).statusCode).toBe(400);
  expect(readFileSync(file, "utf8")).toBe(original);
});

const reviewWeek = "2030-12-23";
const reviewPath = `weekly/${reviewWeek}`;
const current =
  "# 12/23–12/29\n## 本周任务\n### 其他\n- [ ] 12/29 周日小测\n## 本周复盘\n- 📌 下周调整：原有文字";
const part1 =
  "# 12/30–12/31\n## 本周任务\n### 数学\n- [ ] 12/30 跨年\n- [x] 12/31 完成\n- [ ] 12/31 看直播\n- [ ] 12/30 19:30 上课\n- [ ] 每日 口算\n- [ ] 无日期\n### 408\n- [ ] 12/30 其他科";
const part2 = "# 1/1–1/5\n## 本周任务\n### 数学\n- [ ] 1/3 周五\n- [ ] 1/4 周六";
function setupReview() {
  writeFileSync(file, current);
  const { sqlite } = db;
  const items: Record<string, object> = {};
  for (const id of ["a", "b", "c"]) {
    sqlite
      .prepare(
        "INSERT INTO questions(id,subject,source,type,stem,answer) VALUES(?,'数学','习题','单选','题目','A')",
      )
      .run(id);
    sqlite
      .prepare(
        "INSERT INTO question_points VALUES(?,'数学/线性代数/行列式/行列式的计算与展开','scored',1,'pack')",
      )
      .run(id);
    items[id] = { result: "wrong", score: 0, max: 1 };
  }
  const result = { items, answers: {}, elapsedSec: 60, got: 0, total: 3 };
  sqlite
    .prepare(
      "INSERT INTO practice_sets(id,mode,subject,title,status,started_at,result) VALUES('k','weekly','综合','周测','submitted',1,?)",
    )
    .run(JSON.stringify(result));
  for (const [i, id] of ["a", "b", "c"].entries())
    sqlite
      .prepare("INSERT INTO practice_set_items(set_id,ord,question_id) VALUES('k',?,?)")
      .run(i, id);
  sqlite.prepare("INSERT INTO weekly_reviews(week_start,set_id) VALUES(?,'k')").run(reviewWeek);
  mkdirSync(join(root, "计划/2031-01"), { recursive: true });
  return {
    left: join(root, "计划/2030-12/前周计划.md"),
    right: join(root, "计划/2031-01/后周计划.md"),
    state: () => sqlite.prepare("SELECT applied,applied_at FROM weekly_reviews").get(),
    list: async () =>
      (await app.fastify.inject({ headers, url: "/api/plan?from=2030-12-30&to=2031-01-05" })).json()
        .weeks as import("@vesper/agent").WeekPlan[],
    apply: async () => {
      const r = await app.fastify.inject({ headers, url: `/api/${reviewPath}/review` });
      const a = r.json().adjustments[0];
      expect(a.shift).toEqual({ subject: "数学", days: 2 });
      return post(`${reviewPath}/apply`, { ids: [a.id] });
    },
  };
}

it("跨年顺延、固定时间和溢出，重复写入只执行一次，撤销先核对全部文件", async () => {
  const { left, right, apply, state } = setupReview();
  writeFileSync(left, `${part1}\n### 数学\n- [x] 12/30 补弱：行列式的计算与展开（同考法 5 题）`);
  const before = readFileSync(left, "utf8");
  writeFileSync(right, part2);
  const [one, two] = await Promise.all([apply(), apply()]);
  expect(one.statusCode, one.body).toBe(200);
  const { undo } = one.json();
  expect(undo).toBeTruthy();
  expect(two.json()).toEqual({ undo });
  expect(readFileSync(backup, "utf8")).toBe(current);
  expect(readFileSync(file, "utf8")).toContain("  - 原有文字\n  - 数学新课顺延 2 天，先补：");
  const after = readFileSync(left, "utf8");
  expect(after).not.toContain("跨年");
  expect(after.match(/12\/30 补弱/g)).toHaveLength(1);
  expect(after).toContain("12/31 补弱");
  for (const line of part1.split("\n").slice(4)) expect(after).toContain(line);
  const later = readFileSync(right, "utf8");
  expect(later).toContain("1/1 跨年");
  expect(later).toContain("- [ ] 周五\n- [ ] 周六");
  writeFileSync(right, `${later}外部`);
  expect((await post("plan/undo", { undo })).statusCode).toBe(409);
  expect(readFileSync(left, "utf8")).toBe(after);
  expect(state()?.applied_at).toBeTruthy();
  writeFileSync(right, later);
  expect((await post("plan/undo", { undo })).statusCode).toBe(200);
  expect(readFileSync(file, "utf8")).toBe(current);
  expect(readFileSync(left, "utf8")).toBe(before);
  expect(readFileSync(right, "utf8")).toBe(part2);
  expect(state()).toEqual({ applied: null, applied_at: null });
});

it.each(["整周", "前半周", "后半周"])("缺%s会补建，撤销只移除新建的文件", async (missing) => {
  const { left, right, apply, list } = setupReview();
  if (missing === "前半周") writeFileSync(right, part2);
  if (missing === "后半周") writeFileSync(left, part1);
  const before = await list();
  const r = await apply();
  expect(r.statusCode, r.body).toBe(200);
  const weeks = await list();
  expect(weeks[0]?.start).toBe("2030-12-30");
  expect(weeks.at(-1)?.end).toBe("2031-01-05");
  expect(weeks[0]?.tasks.some((t) => t.text.startsWith("补弱"))).toBe(true);
  if (missing === "后半周")
    expect(weeks[1]?.tasks.some((t) => t.text === "跨年" && t.date === "2031-01-01")).toBe(true);
  expect((await post("plan/undo", r.json())).statusCode).toBe(200);
  expect(await list()).toEqual(before);
  expect(readFileSync(file, "utf8")).toBe(current);
});

it("数据库写入出错时恢复本周、原半周并删除刚补的半周", async () => {
  const { left, apply, state, list } = setupReview();
  writeFileSync(left, part1);
  const before = await list();
  db.sqlite.exec(
    "CREATE TRIGGER fail BEFORE UPDATE OF applied ON weekly_reviews BEGIN SELECT RAISE(ABORT,'故障'); END",
  );
  const r = await apply();
  expect(r.json().error).toContain("故障");
  expect(await list()).toEqual(before);
  expect(readFileSync(file, "utf8")).toBe(current);
  expect(state()?.applied).toBeNull();
});

it.each(["周日", "周一", "外部修改", "移走"])(
  "%s交卷按开卷时的计划版本勾周日小测",
  async (mode) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2030, 11, mode === "周一" ? 30 : 29, 12));
    const next = join(root, "计划/2030-12/下周计划.md");
    const other = "# 12/30–1/5\n## 本周任务\n### 其他\n- [ ] 1/5 周日小测";
    const source = current.replace("周日小测", "周日小测：行列式");
    writeFileSync(file, source);
    writeFileSync(next, other);
    const { sqlite } = db;
    sqlite
      .prepare(
        "INSERT INTO questions(id,subject,source,type,stem,answer,options) VALUES('x','数学','习题','单选','题目','A',?)",
      )
      .run(
        JSON.stringify([
          { key: "A", text: "甲" },
          { key: "B", text: "乙" },
        ]),
      );
    sqlite.exec(`INSERT INTO question_points VALUES('x','数学/线性代数/行列式/行列式的计算与展开','scored',1,'pack');
    INSERT INTO question_difficulty VALUES('x',2,1,'user',1)`);
    const status = async () => (await app.fastify.inject({ headers, url: "/api/weekly" })).json();
    expect(await status()).toMatchObject({
      weekStart: reviewWeek,
      isDue: true,
      minutes: 5,
      isMakeup: mode === "周一",
    });
    expect(sqlite.prepare("SELECT * FROM weekly_reviews").all()).toHaveLength(0);
    expect(
      (await app.fastify.inject({ headers, url: `/api/${reviewPath}/review` })).statusCode,
    ).toBe(400);
    const r = await post("weekly/start", {});
    expect(r.statusCode, r.body).toBe(200);
    const { id } = r.json();
    if (mode === "外部修改") writeFileSync(file, `${source}改`);
    if (mode === "移走") rmSync(file);
    const apiPath = `practice/${id}`;
    const read = async () => (await app.fastify.inject({ headers, url: `/api/${apiPath}` })).json();
    expect((await read()).questions[0]).not.toHaveProperty("answer");
    expect((await read()).questions[0]).not.toHaveProperty("analysis");
    expect(
      (await post(`${apiPath}/submit`, { draft: { answers: { x: { choice: "A" } } } })).statusCode,
    ).toBe(200);
    await vi.waitFor(async () => expect((await read()).status).toBe("submitted"));
    if (mode === "外部修改") expect(readFileSync(file, "utf8")).toBe(`${source}改`);
    else if (mode === "移走") expect(existsSync(file)).toBe(false);
    else {
      expect(readFileSync(file, "utf8")).toContain(`- [x] 12/29 周日小测：行列式 ✅ ${localDay()}`);
      expect(readFileSync(join(dir, "plan-backups", localDay(), path), "utf8")).toBe(source);
    }
    if (mode === "周一")
      expect(await status()).toMatchObject({ makeup: reviewWeek, makeupWordsDone: true });
    expect(readFileSync(next, "utf8")).toBe(other);
    expect(
      (await app.fastify.inject({ headers, url: "/api/plan?from=2030-12-23&to=2030-12-29" })).json()
        .submitted,
    ).toBe(true);
  },
);

it("自动保底记到当天，计时后不会自动切回，显式恢复优先，两个键互斥", async () => {
  const today = async () =>
    (await app.fastify.inject({ headers, url: "/api/effort/today" })).json();
  expect((await today()).minimum).toBe(false);
  db.sqlite
    .prepare(
      "INSERT INTO study_logs (id,subject,label,started_at,ended_at,seconds,status) VALUES ('l','数学','复习',?,?,60,'verified')",
    )
    .run(Date.now() - 3 * 86400000 - 60000, Date.now() - 3 * 86400000);
  expect((await today()).minimum).toBe(true);
  const { id } = (await post("study-logs", { subject: "数学", label: "数学" })).json();
  expect(await today()).toMatchObject({
    minimum: true,
    keys: ["@保底日"],
    running: { id },
    quietDays: 0,
  });
  await post("today/daily", { key: "@完整计划", done: true });
  await app.fastify.inject({ headers, method: "DELETE", url: `/api/study-logs/${id}` });
  expect(await today()).toMatchObject({
    minimum: false,
    keys: ["@完整计划"],
    running: null,
    quietDays: 3,
  });
  await post("today/daily", { key: "@保底日", done: true });
  expect(await today()).toMatchObject({ minimum: true, keys: ["@保底日"] });
});

it.each(["写入", "撤销"])(
  "%s途中第二个文件被外部改动，第一份恢复且保留外部修改",
  async (action) => {
    const { left, right, apply, state } = setupReview();
    writeFileSync(left, part1);
    writeFileSync(right, part2);
    const undo = action === "撤销" ? (await apply()).json().undo : null;
    if (action === "撤销") expect(undo).toBeTruthy();
    const originalLeft = readFileSync(left, "utf8");
    const originalRight = readFileSync(right, "utf8");
    const before = readFileSync(file, "utf8");
    const record = state();
    const stage = agent.stageNoteWrite;
    let published = false;
    vi.spyOn(agent, "stageNoteWrite").mockImplementation((...args) => {
      const staged = stage(...args);
      if (!args[1].endsWith("后周计划.md")) return staged;
      return {
        ...staged,
        commit() {
          published = readFileSync(left, "utf8") !== originalLeft;
          writeFileSync(right, `${originalRight}手改`);
          return staged.commit();
        },
      };
    });
    const response = undo ? await post("plan/undo", { undo }) : await apply();
    expect(published).toBe(true);
    expect(response.statusCode, response.body).toBe(409);
    expect(state()).toEqual(record);
    expect(readFileSync(left, "utf8")).toBe(originalLeft);
    expect(readFileSync(right, "utf8")).toBe(`${originalRight}手改`);
    expect(readFileSync(file, "utf8")).toBe(before);
    if (undo) {
      writeFileSync(right, originalRight);
      vi.restoreAllMocks();
      expect((await post("plan/undo", { undo })).statusCode).toBe(200);
    }
  },
);
