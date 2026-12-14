import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addWords, listVocab } from "./english.ts";
import { pushWords, syncMomo } from "./momo.ts";

/** 假的墨墨开放接口：按请求的接口名回数据 */
function fakeMomo() {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: { body: string }) => {
      const name = url.split("/study/")[1] ?? "";
      calls.push(name);
      const body = JSON.parse(init.body) as Record<string, unknown>;
      const ok = (data: unknown) =>
        new Response(JSON.stringify({ success: true, data }), { status: 200 });
      if (name === "query_study_records" && body.as_count) return ok({ count: 2 });
      if (name === "query_study_records")
        return ok({
          records: [
            {
              voc_id: "1",
              voc_spelling: "blaze",
              last_study_date: "2030-01-01T00:00:00Z",
              next_study_date: "2030-01-05T00:00:00Z",
              study_count: 3,
            },
            {
              voc_id: "2",
              voc_spelling: "curb",
              last_study_date: "2030-01-02T00:00:00Z",
              next_study_date: "2030-02-01T00:00:00Z",
              study_count: 1,
              tags: ["STICKING"],
            },
          ],
        });
      if (name === "get_study_progress")
        return ok({ progress: { finished: 40, total: 120, study_time: 123000 } });
      if (name === "../vocabulary/query") return ok({ voc: [{ id: "v9", spelling: "mandate" }] });
      if (name === "add_words") return ok({ added_count: (body.words as unknown[]).length });
      return new Response("{}", { status: 404 });
    }),
  );
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("墨墨", () => {
  it("同步：学习记录整表换进 momo_words，今日进度进设置", async () => {
    const d = openDatabase(":memory:");
    migrate(d.sqlite);
    const settings = new SettingsRepo(d.db);
    fakeMomo();
    const r = await syncMomo(d.sqlite, settings, "t", { force: true });
    expect(r.words).toBe(2);
    expect(d.sqlite.prepare("SELECT finished,total,seconds FROM momo_days").all()).toEqual([
      { finished: 40, total: 120, seconds: 123 },
    ]);
    expect(
      d.sqlite
        .prepare("SELECT spelling, study_count, sticky FROM momo_words ORDER BY spelling")
        .all(),
    ).toEqual([
      { spelling: "blaze", study_count: 3, sticky: 0 },
      { spelling: "curb", study_count: 1, sticky: 1 },
    ]);
    expect(await settings.get("momo.sync")).toMatchObject({
      progress: { finished: 40, total: 120 },
      error: "",
    });
    // 进度没变时会提前返回，也应更新同一天，不能重复累计。
    d.sqlite.exec("UPDATE momo_days SET seconds=0");
    await settings.set("momo.sync", {
      at: r.at,
      progress: r.progress,
      error: "",
      checkedAt: Date.now() - 11 * 60000,
    });
    expect((await syncMomo(d.sqlite, settings, "t")).refreshed).toBeUndefined();
    expect(d.sqlite.prepare("SELECT seconds FROM momo_days").all()).toEqual([{ seconds: 123 }]);
    // 没 token：不发请求，告诉原因
    expect((await syncMomo(d.sqlite, settings, undefined)).error).toMatch(/token/);
  }, 20_000);

  it("推送生词：墨墨里已有的记 exists，查得到的加进去，查不到的是 notfound；进了墨墨的记推送时间", async () => {
    const d = openDatabase(":memory:");
    migrate(d.sqlite);
    d.sqlite.prepare("INSERT INTO momo_words (spelling, study_count) VALUES ('blaze', 1)").run();
    addWords(d.sqlite, [{ word: "blaze" }, { word: "mandate" }, { word: "peter out" }], "合成文章");
    fakeMomo();
    const r = await pushWords(d.sqlite, "t", ["blaze", "mandate", "peter out"]);
    expect(r.result).toEqual({ blaze: "exists", mandate: "added", "peter out": "notfound" });
    expect(r.added).toBe(1);
    const pushed = Object.fromEntries(listVocab(d.sqlite).map((w) => [w.word, !!w.pushedAt]));
    expect(pushed).toEqual({ blaze: true, mandate: true, "peter out": false });
    await expect(pushWords(d.sqlite, undefined, ["x"])).rejects.toThrow(/token/);
  }, 20_000);
});
