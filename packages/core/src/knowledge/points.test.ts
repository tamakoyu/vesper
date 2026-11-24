// 知识点目录和大纲对照的校验（移植自插件 tools/check-knowledge.cjs）。改了科目包数据跑这个。
import { describe, expect, it } from "vitest";
import {
  EXTENSION_POINTS,
  exactPoints,
  leafWeights,
  OUTLINE_ITEMS,
  POINTS,
  POINTS_BY_LEAF,
  SYLLABUS_LEAVES,
  validPointIds,
} from "./points.ts";

describe("科目包：考点和细知识点", () => {
  it("同一科目里知识点不重名、名字里没有分隔符", () => {
    const names = new Map<string, string>();
    for (const p of POINTS) {
      const key = `${p.subject}|${p.name}`;
      expect(names.has(key), `重名知识点：${key}`).toBe(false);
      names.set(key, p.leaf);
      expect(p.name).not.toMatch(/[,|]/);
    }
  });

  it("每个大纲条目都对应到存在的知识点", () => {
    for (const item of OUTLINE_ITEMS) {
      expect(item.points.length, `${item.subject} ${item.item}`).toBeGreaterThan(0);
      expect(item.missing, `${item.subject} ${item.item}`).toEqual([]);
    }
  });

  it("数学和 408 的每个计分考点都有知识点", () => {
    for (const l of SYLLABUS_LEAVES)
      expect(POINTS_BY_LEAF.get(l.id)?.length, l.id).toBeGreaterThan(0);
  });

  it("规模和插件导出时一致", () => {
    expect(SYLLABUS_LEAVES.length).toBe(178);
    expect(POINTS.length).toBe(816);
    expect(OUTLINE_ITEMS.length).toBe(498);
    expect(EXTENSION_POINTS.length).toBeGreaterThan(0);
  });
});

describe("知识点查找", () => {
  const p = POINTS.find((x) => x.aliases.length) as (typeof POINTS)[number];

  it("别名、大小写和空白都能对上", () => {
    expect(exactPoints(p.subject, [` ${p.aliases[0]?.toUpperCase()} `]).map((x) => x.id)).toContain(
      p.id,
    );
    expect(exactPoints("政治", [p.name])).toEqual([]);
  });

  it("validPointIds 去重、只留这一科的", () => {
    expect(validPointIds([p.id, p.id, "不存在#x"], p.subject)).toEqual([p.id]);
    expect(validPointIds([p.id], "英语")).toEqual([]);
  });

  it("leafWeights 同一考点合并、权重按个数", () => {
    const [a, b] = POINTS_BY_LEAF.get(p.leaf) ?? [];
    const other = POINTS.find((x) => x.leaf !== p.leaf) as (typeof POINTS)[number];
    if (!a || !b) throw new Error("考点下知识点太少");
    expect(leafWeights([a.id, b.id, other.id])).toEqual([
      { id: p.leaf, w: 2 / 3 },
      { id: other.leaf, w: 1 / 3 },
    ]);
  });
});

describe("guessPoints：没给 id 时按文字猜知识点", () => {
  it("考点描述里出现的知识点名字", async () => {
    const { guessPoints, pointsFor } = await import("./points.ts");
    const got = guessPoints("数学", "极坐标下的二重积分计算，缺面积元 r").map((p) => p.name);
    expect(got).toContain("极坐标下的二重积分");
    expect(pointsFor(["不存在#x"], "数学", "极坐标下的二重积分").length).toBeGreaterThan(0);
    expect(guessPoints("数学", "随便说点什么")).toEqual([]);
  });
});
