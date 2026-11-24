import { expect, it } from "vitest";
import { type BankItem, batchPrompt, catalog, standardText, validateBatch } from "./core.ts";
import { compare } from "./report.ts";
import { openWork, pending, readLabels, saveFailure, saveLabels, startRun } from "./store.ts";

const cat = catalog("数学");
const code = (name: string) => {
  for (const [c, id] of cat.codes) if (id.endsWith(`#${name}`)) return c;
  throw new Error(name);
};
const item = (id: string, extra: Partial<BankItem> = {}): BankItem => ({
  id,
  subject: "数学",
  source: "习题",
  paper: null,
  book: "合成练习",
  number: "1",
  type: "填空",
  stem: "合成题：设 y=y(x) 由方程确定，求 y'(0)。",
  options: null,
  answer: "1",
  analysis: "令 x=0 得 y=1，两边对 x 求导得 y'(0)=1。",
  figures: [],
  ...extra,
});

it("规范和目录能拼进提示词，目录编号覆盖全部细点", () => {
  const std = standardText();
  expect(std.version).toBeGreaterThanOrEqual(1);
  expect(std.rules).toContain("主考点");
  expect(cat.codes.size).toBe(383);
  expect(cat.text).toContain(`${code("隐函数求导")} 隐函数求导`);
  expect(batchPrompt([item("a"), item("b")])).toContain("Q1…Q2");
});

it("逐题校验：编号、主考点数量、依据原文不符的题单独退回，其余照收", () => {
  const items = [
    item("ok"),
    item("bad-code"),
    item("too-many"),
    item("fake-quote"),
    item("missing"),
  ];
  const raw = JSON.stringify({
    items: [
      {
        id: "Q1",
        parts: [
          {
            part: "整题",
            tested: [code("隐函数求导")],
            methods: [code("隐函数的概念"), code("隐函数求导")],
            pattern: "由方程确定的函数求定点导数",
            evidence: "令 x=0 得 y=1",
            confidence: "high",
          },
        ],
      },
      { id: "Q2", parts: [{ tested: ["P999"], evidence: "令 x=0 得 y=1" }] },
      {
        id: "Q3",
        parts: [
          {
            tested: [code("隐函数求导"), code("导数的定义"), code("隐函数的概念")],
            evidence: "令 x=0 得 y=1",
          },
        ],
      },
      { id: "Q4", parts: [{ tested: [code("隐函数求导")], evidence: "由洛必达法则得" }] },
      { id: "Q9", parts: [] },
    ],
  });
  const { accepted, rejected } = validateBatch(`\`\`\`json\n${raw}\n\`\`\``, items, cat.codes);
  expect([...accepted.keys()]).toEqual(["ok"]);
  const ok = accepted.get("ok")?.[0];
  expect(ok?.tested[0]).toMatch(/#隐函数求导$/);
  expect(ok?.methods).toHaveLength(1);
  expect(rejected.get("bad-code")).toContain("P999");
  expect(rejected.get("too-many")).toContain("超过 2 个");
  expect(rejected.get("fake-quote")).toContain("找不到");
  expect(rejected.get("missing")).toContain("漏了");
  expect(validateBatch("不是 JSON", [item("x")], cat.codes).rejected.get("x")).toContain("JSON");
});

it("中断后只重做没完成的题，失败三次不再重试；两遍比较给出一致率", () => {
  const db = openWork(":memory:");
  const run = startRun(db, { subject: "数学", scope: "测试", pass: 1, model: "faux", standard: 1 });
  const part = (tested: string[]) => ({
    part: "整题",
    tested,
    methods: [],
    pattern: "",
    evidence: "x",
    confidence: "high" as const,
    figure: false,
    alt: "",
    note: "",
  });
  const [a, b] = [code("隐函数求导"), code("隐函数的概念")];
  const ids = (n: string) => cat.codes.get(n) as string;
  saveLabels(db, "q1", 1, run, [part([ids(a)])]);
  saveLabels(db, "q2", 1, run, [part([ids(a)])]);
  for (let i = 0; i < 3; i++) saveFailure(db, "q3", 1, run, "依据找不到");
  saveFailure(db, "q4", 1, run, "漏了");
  expect(pending(db, 1, ["q1", "q2", "q3", "q4", "q5"])).toEqual(["q4", "q5"]);
  saveLabels(db, "q1", 2, run, [part([ids(a)])]);
  saveLabels(db, "q2", 2, run, [part([ids(b)])]);
  const result = compare(readLabels(db, 1), readLabels(db, 2));
  expect(result.parts).toBe(2);
  expect(result.exactRate).toBe(0.5);
  expect(result.byKind.主考点不同).toBe(1);
});

it("考法归并：并入已有考法沿用 id，新考法按考点续号，漏归或重复归类都报错", async () => {
  const { applyClusters, leafCode } = await import("./cluster.ts");
  const leaf = "数学/高等数学/一元函数微分学/求导法则";
  const code = leafCode(leaf);
  const existing = [{ id: `${code}.1`, leaf, name: "由方程确定的函数求定点导数" }];
  const texts = ["方程确定的函数在一点求导", "参数方程求二阶导", "隐函数求导数值"];
  const raw = JSON.stringify({
    groups: [
      { use: "E1", members: ["D1", "D3"] },
      { use: null, name: "参数方程确定的函数求高阶导数", members: ["D2"] },
    ],
  });
  const { assign, added } = applyClusters(raw, leaf, existing, texts);
  expect(assign.get("隐函数求导数值")).toBe(`${code}.1`);
  expect(added).toEqual([{ id: `${code}.2`, leaf, name: "参数方程确定的函数求高阶导数" }]);
  expect(() =>
    applyClusters(
      JSON.stringify({ groups: [{ use: "E1", members: ["D1"] }] }),
      leaf,
      existing,
      texts,
    ),
  ).toThrow("没有归类");
  expect(() =>
    applyClusters(
      JSON.stringify({ groups: [{ use: "E1", members: ["D1", "D1", "D2", "D3"] }] }),
      leaf,
      existing,
      texts,
    ),
  ).toThrow("重复");
});

it("练习答案核对：写法不同的同一数值算一致，核对式和答案对不上就退回", async () => {
  const { answerValue, verifyDrill } = await import("./cards.ts");
  expect(answerValue("-1/e")).toBeCloseTo(-1 / Math.E);
  expect(answerValue("$-\\frac{1}{3}$")).toBeCloseTo(-1 / 3);
  expect(answerValue("2sqrt(2)")).toBeCloseTo(2 * Math.SQRT2);
  expect(answerValue("y=2x+1")).toBeUndefined();
  expect(verifyDrill({ answer: "-9/2" }, "-4.5").ok).toBe(true);
  expect(verifyDrill({ answer: "y=2x+1" }, "y = 2x + 1").ok).toBe(true);
  expect(verifyDrill({ answer: "-8" }, "8").ok).toBe(false);
  const x = 1e-4;
  const check = `(Math.log(1+3*${x})-3*${x})/(${x}*${x})`;
  expect(verifyDrill({ answer: "-9/2", check }, "-9/2").ok).toBe(true);
  expect(verifyDrill({ answer: "-3", check }, "-3").ok).toBe(false);
  expect(verifyDrill({ answer: "1", check: "require('fs')" }, "1").ok).toBe(false);
});

it("冲突组：差异落在同一组才走特征判定，规则按顺序映射，近邻组互换算一致", async () => {
  const { decide, familyOf, neighborSame, FAMILIES } = await import("./boundaries.ts");
  const id = (n: string) => cat.codes.get(code(n)) as string;
  const fam = familyOf([id("无穷小的阶的比较")], [id("加减抵消与主项匹配")]);
  expect(fam?.id).toBe("infinitesimal");
  expect(familyOf([id("无穷小的阶的比较")], [id("奇偶性")])).toBeUndefined();
  expect(familyOf([id("奇偶性")], [id("奇偶性")])).toBeUndefined();
  const inf = FAMILIES.find((f) => f.id === "infinitesimal");
  if (!inf) throw new Error("缺冲突组");
  expect(decide(inf, { params: true, cancel: true, order: true })).toBe(id("加减抵消与主项匹配"));
  expect(decide(inf, { order: true })).toBe(id("无穷小的阶的比较"));
  expect(decide(inf, { expand: true, params: true })).toBe(id("常用函数的麦克劳林公式"));
  expect(decide(inf, {})).toBe(id("等价无穷小替换"));
  expect(neighborSame([id("幂指型极限")], [id("第二重要极限")])).toBe(true);
  expect(neighborSame([id("幂指型极限")], [id("等价无穷小替换")])).toBe(false);
});

it("答案比对：单位、区间与不等式、比较方向、数值列表和文字包含都按同一答案处理", async () => {
  const { sameAnswer } = await import("./cards.ts");
  for (const [a, b] of [
    ["5", "5阶"],
    ["x>0", "(0,+∞)"],
    ["J1<J2", "J2>J1"],
    ["a=2,b=2", "(2,2)"],
    ["相似", "A与D相似"],
    ["不是", "不是极值点"],
    ["sqrt(2)x^5/20", "(sqrt(2)/20)x^5"],
    ["∫_0^1 dy∫_y^{sqrt(y)} f(x,y) dx", "∫_0^1 dy ∫_{y}^{sqrt(y)} f(x,y) dx"],
  ] as [string, string][])
    expect(sameAnswer(a, b), `${a} / ${b}`).toBe(true);
  for (const [a, b] of [
    ["是", "不是"],
    ["2/5", "5/6"],
    ["(0,1,-1)", "(0,-1,1)"],
    ["线性相关", "线性无关"],
  ] as [string, string][])
    expect(sameAnswer(a, b), `${a} / ${b}`).toBe(false);
});
