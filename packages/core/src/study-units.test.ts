import { expect, it } from "vitest";
import { type StudyUnitDraft, validateStudyUnits } from "./study-units.ts";

const scope = { pointIds: ["代数#定义"], leaves: ["代数", "几何"], materials: ["笔记/定义"] };
const unit = (id: string, patch: Partial<StudyUnitDraft> = {}): StudyUnitDraft => ({
  id,
  kind: "lesson",
  goal: `理解${id}`,
  pointIds: ["代数#定义"],
  leaves: ["代数"],
  materials: ["笔记/定义"],
  required: [],
  optional: [],
  additions: { intro: "定义", solid: "计算", deep: "变式", advanced: "综合" },
  completion: "能独立说明",
  ...patch,
});

it("不改写草稿，保留并列顺序，只提前所需前置", () => {
  const list = [unit("甲", { required: ["丙"] }), unit("乙"), unit("丙"), unit("丁"), unit("戊")];
  const copy = structuredClone(list);
  expect(validateStudyUnits(list, scope).map((u) => u.id)).toEqual(["丙", "甲", "乙", "丁", "戊"]);
  expect(list).toEqual(copy);
});

it("拒绝重复 id、换名复制、重复前置和缺失前置", () => {
  const a = unit("甲");
  for (const b of [a, { ...a, id: "乙" }, unit("乙", { required: ["甲"], optional: ["甲"] })])
    expect(() => validateStudyUnits([a, b], scope)).toThrow(/重复/);
  for (const b of [unit("乙", { required: ["丙"] }), unit("乙", { optional: ["丙"] })])
    expect(() => validateStudyUnits([a, b], scope)).toThrow(/缺少前置/);
});

it("自环、间接依赖和可选前置的环均拒绝", () => {
  expect(() => validateStudyUnits([unit("甲", { required: ["甲"] })], scope)).toThrow(/循环/);
  for (const edge of [{ required: ["甲"] }, { optional: ["甲"] }])
    expect(() =>
      validateStudyUnits(
        [unit("甲", { required: ["乙"] }), unit("乙", { required: ["丙"] }), unit("丙", edge)],
        scope,
      ),
    ).toThrow(/循环/);
});

it("逐项检查材料、细点及所属考点，材料题可不挂计分点", () => {
  for (const patch of [
    { materials: ["笔记/定义", "其他"] },
    { pointIds: ["代数#未知"] },
    { leaves: ["未知"] },
    { leaves: ["几何"] },
    { pointIds: [], leaves: [], materials: [] },
  ])
    expect(() => validateStudyUnits([unit("甲", patch)], scope)).toThrow(/范围|考点/);
  expect(validateStudyUnits([unit("题", { pointIds: [], leaves: [] })], scope)).toHaveLength(1);
});

it("有必要前置的低档不能漏掉该单元，高档可以单独增加新单元", () => {
  const advanced = unit("丙", { additions: { advanced: "综合应用" } });
  expect(() => validateStudyUnits([unit("甲", { required: ["丙"] }), advanced], scope)).toThrow(
    /低档/,
  );
  expect(validateStudyUnits([unit("甲", { optional: ["丙"] }), advanced], scope)).toHaveLength(2);
  for (const patch of [
    { id: " " },
    { goal: "" },
    { completion: "" },
    { additions: {} },
    { additions: { intro: "a", deep: "b" } },
    { complexity: 0 },
    { complexity: NaN },
  ])
    expect(() => validateStudyUnits([unit("甲", patch)], scope)).toThrow();
});
