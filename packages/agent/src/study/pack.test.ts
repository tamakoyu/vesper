import { migrate, openDatabase } from "@vesper/db";
import { describe, expect, it } from "vitest";
import { exportPack, importPack, previewPack, removeImported } from "./pack.ts";

const P1 = "数学/高等数学/函数、极限、连续/极限的计算#等价无穷小替换";
const P2 = "数学/高等数学/函数、极限、连续/极限的计算#幂指型极限";

function fresh() {
  const d = openDatabase(":memory:");
  migrate(d.sqlite);
  return d.sqlite;
}

function seed(sqlite: ReturnType<typeof fresh>) {
  const q = sqlite.prepare(
    "INSERT INTO questions (id, subject, source, paper, year, number, type, stem, answer, adapted_from, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  );
  q.run("a1", "数学", "真题", "2030 数学一", 2030, "1", "单选", "合成题一", "B", null, 1);
  q.run("a2", "数学", "真题", "2030 数学一", 2030, "2", "填空", "合成题二", "1", null, 1);
  q.run(
    "s1",
    "数学",
    "会话",
    null,
    null,
    null,
    "填空",
    "改编题",
    "2",
    JSON.stringify({ source: "2030 数学一 第1", originalId: "a1", change: "换数据" }),
    1,
  );
  const l = sqlite.prepare(
    "INSERT INTO question_labels (question_id, part, ord, tested, methods, pattern, status, reason, version, model, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  );
  l.run(
    "a1",
    "整题",
    0,
    JSON.stringify([P2]),
    JSON.stringify([P1]),
    "求幂指型极限",
    "已复核",
    "人工复核：采用甲",
    3,
    "人工",
    1,
  );
  l.run(
    "a2",
    "整题",
    0,
    JSON.stringify([P1]),
    "[]",
    "等价替换求极限",
    "需复核",
    "低把握",
    3,
    "m",
    1,
  );
}

describe("题库包往返", () => {
  it("新库导入：题、标注、复核状态和改编出处都在", () => {
    const src = fresh();
    seed(src);
    const { data, counts } = exportPack(src, undefined, {
      subjects: ["数学"],
      labels: true,
      adapted: true,
    });
    expect(counts).toMatchObject({ questions: 3, labels: 2, adapted: 1 });

    const dst = fresh();
    expect(previewPack(dst, data)).toMatchObject({ questions: 3, added: 3, existing: 0 });
    const r = importPack(dst, undefined, data);
    expect(r).toMatchObject({ added: 3, labels: 2, adapted: 1 });
    const a1 = dst
      .prepare("SELECT id FROM questions WHERE paper = ? AND number = '1'")
      .get("2030 数学一") as { id: string };
    const labels = dst
      .prepare("SELECT status, tested FROM question_labels WHERE question_id = ?")
      .all(a1.id) as { status: string; tested: string }[];
    expect(labels).toEqual([{ status: "已复核", tested: JSON.stringify([P2]) }]);
    const s1 = dst.prepare("SELECT adapted_from FROM questions WHERE stem = '改编题'").get() as {
      adapted_from: string;
    };
    // 原题 id 换成了本机的 id
    expect(JSON.parse(s1.adapted_from)).toEqual({
      source: "2030 数学一 第1",
      originalId: a1.id,
      change: "换数据",
    });

    // 撤销导入：新加的题都删掉，标注跟着删
    expect(removeImported(dst, r.packId)).toBe(3);
    expect((dst.prepare("SELECT count(*) n FROM question_labels").get() as { n: number }).n).toBe(
      0,
    );
  });

  it("已有的题按卷和题号对上；本机复核过的标注不被覆盖", () => {
    const src = fresh();
    seed(src);
    // 包里 a1 的标注换成别的
    src
      .prepare("UPDATE question_labels SET tested = ?, status = '草稿' WHERE question_id = 'a1'")
      .run(JSON.stringify([P1]));
    const { data } = exportPack(src, undefined, {
      subjects: ["数学"],
      labels: true,
      adapted: false,
    });

    const dst = fresh();
    seed(dst);
    expect(previewPack(dst, data)).toMatchObject({
      questions: 2,
      existing: 2,
      added: 0,
      keepReviewed: 1,
    });
    const r = importPack(dst, undefined, data);
    expect(r).toMatchObject({ added: 0, existing: 2, keepReviewed: 1 });
    const a1 = dst
      .prepare("SELECT tested, status FROM question_labels WHERE question_id = 'a1'")
      .get();
    expect(a1).toEqual({ tested: JSON.stringify([P2]), status: "已复核" });
    // 没复核过的换成包里的
    const a2 = dst.prepare("SELECT status FROM question_labels WHERE question_id = 'a2'").get();
    expect(a2).toEqual({ status: "需复核" });
  });

  it("习题书按章重新编号：同书同题号、不同章的题都能导出导入，重复导入不加题", () => {
    const src = fresh();
    const q = src.prepare(
      "INSERT INTO questions (id, subject, source, paper, book, number, type, stem, answer, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    );
    q.run("b1", "数学", "习题", "合成书 第1章", "合成习题书", "1", "单选", "第一章第一题", "A", 1);
    q.run("b2", "数学", "习题", "合成书 第2章", "合成习题书", "1", "单选", "第二章第一题", "B", 1);
    const { data } = exportPack(src, undefined, {
      subjects: ["数学"],
      labels: true,
      adapted: true,
    });
    const dst = fresh();
    expect(importPack(dst, undefined, data).added).toBe(2);
    expect(importPack(dst, undefined, data).existing).toBe(2);
    const stems = dst.prepare("SELECT stem FROM questions ORDER BY stem").all();
    expect(stems.map((r) => r.stem)).toEqual(["第一章第一题", "第二章第一题"]);
  });

  it("不是题库包就报错", () => {
    expect(() => previewPack(fresh(), Buffer.from("hello"))).toThrow(/zip/);
  });
});
