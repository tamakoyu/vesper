import { describe, expect, it } from "vitest";
import {
  figurePair,
  graphLevels,
  type PlotElement,
  parseFigureExpression,
  sampleFigureCurve,
  validateFigure,
} from "./figure.ts";

describe("讲解图表达式", () => {
  it.each([
    ["-2^2 + 2^3^2 / 2", 252],
    ["2^-3 + (+2)", 2.125],
    ["sin(pi/2)+cos(0)+tan(pi/4)+cot(pi/4)+sec(0)+csc(pi/2)", 6],
    ["arcsin(1)+arccos(0)+arctan(1)", 1.25 * Math.PI],
    ["sinh(0)+cosh(0)+tanh(0)+exp(0)+ln(e)+log(100)", 5],
    ["sqrt(4)+abs(-3)+sgn(-4)+floor(2.9)+.5+1e-3", 6.501],
  ] as const)("计算 %s", (source, expected) => {
    expect(parseFigureExpression(source)(0)).toBeCloseTo(expected);
  });

  it("变量按元素作用域解析，端点只接受常数", () => {
    expect(parseFigureExpression("x^2+1", "x")(3)).toBe(10);
    expect(figurePair(["-pi/2", "2*pi"])).toEqual([-Math.PI / 2, 2 * Math.PI]);
    expect(() => parseFigureExpression("y+1", "x")).toThrow("不支持的记号「y」");
  });

  it.each(["", "x()", "2x", "sin x", "x;1", "Math.sin(x)", "(x+2", "1e400", "x ".repeat(100)])(
    "拒绝非法表达式 %s",
    (source) => expect(() => parseFigureExpression(source, "x")).toThrow(),
  );
});

function plot(...elements: PlotElement[]) {
  return { type: "plot", x: ["-pi", "2*pi"], elements };
}

describe("讲解图校验", () => {
  it("接受各种坐标元素和三种区域", () => {
    const input = plot(
      { type: "func", expr: "sqrt(x)", domain: [0, "pi"] },
      { type: "param", x: "cos(t)", y: "sin(t)", domain: [0, "2*pi"] },
      { type: "polar", r: "1+cos(theta)", domain: [0, "2*pi"] },
      { type: "seq", expr: "1/n", n: [1, 20] },
      { type: "region", axis: "x", lower: "x*x", upper: "x", domain: [0, 1] },
      { type: "region", axis: "y", lower: "y", upper: "sqrt(y)", domain: [0, 1] },
      { type: "region", axis: "polar", lower: "0", upper: "2*cos(theta)", domain: [0, "pi/2"] },
      {
        type: "polygon",
        points: [
          [0, 0],
          [1, 0],
          [0, 1],
        ],
      },
      { type: "point", at: [0, 1], open: true },
      { type: "segment", from: [0, 0], to: [1, 1], arrow: true },
      { type: "vline", at: "pi/2", line: "dashed" },
      { type: "label", label: "$y=x$", at: [1, 1], hi: true },
    );
    expect(validateFigure(input)).toEqual(input);
  });

  it("指出非法元素、表达式、端点或超限字段", () => {
    expect(() => validateFigure(plot({ type: "func", expr: "a(x)" }))).toThrow(
      "figure.elements[0].expr「a(x)」：不支持的记号「a」",
    );
    expect(() => validateFigure(plot({ type: "point", at: ["1/0", 0] }))).toThrow(
      /elements\[0\]\.at\[0\].*有限数/,
    );
    expect(() => validateFigure({ ...plot(), x: ["x", 1] })).toThrow("figure.elements");
    expect(() =>
      validateFigure({
        ...plot({ type: "func", expr: "x", domain: [1, 0] }),
        x: ["sqrt(-1)", 1],
      }),
    ).toThrow(/figure\.x\[0\].*有限数/);
    expect(() => validateFigure(plot({ type: "func", expr: "x", domain: [2, 1] }))).toThrow(
      /elements\[0\]\.domain.*递增/,
    );
    expect(() => validateFigure(plot({ type: "seq", expr: "n", n: [0.5, 1000] }))).toThrow(
      "整数端点",
    );
    expect(() =>
      validateFigure(
        plot(...Array.from({ length: 13 }, (): PlotElement => ({ type: "hline", at: 0 }))),
      ),
    ).toThrow("figure.elements：需要 1–12 项");
    expect(() => validateFigure({ ...plot({ type: "hline", at: 0 }), svg: "<svg/>" })).toThrow(
      "未知字段 svg",
    );
  });

  it("校验节点和有序二叉树的边，支持稠密图的节点上限", () => {
    const nodes = Array.from({ length: 40 }, (_, i) => ({ id: String(i), label: `节点 ${i}` }));
    const edges = [{ from: "0", to: "1", side: "R" }];
    const tree = validateFigure({ type: "graph", layout: "tree", directed: true, nodes, edges });
    expect(tree.type).toBe("graph");
    if (tree.type === "graph") expect(graphLevels(tree).levels.get("1")).toBe(1);
    const graph = { type: "graph", layout: "tree", nodes, edges };
    expect(() =>
      validateFigure({ ...graph, nodes: [...nodes, { id: "40", label: "超额" }] }),
    ).toThrow("1–40");
    expect(() =>
      validateFigure({ ...graph, edges: [...edges, { from: "0", to: "2", side: "R" }] }),
    ).toThrow("R 已被占用");
    expect(() => validateFigure({ ...graph, edges: [{ from: "0", to: "40" }] })).toThrow(
      "引用已定义节点",
    );
    expect(() => validateFigure({ ...graph, edges: [...edges, { from: "1", to: "0" }] })).toThrow(
      "不能有环",
    );
    expect(() => validateFigure({ ...graph, layout: "manual" })).toThrow("nodes[0].at");
  });
});

describe("坐标曲线的自适应采样", () => {
  for (const [expr, range, poles] of [
    ["1/x", [-1, 1], [0]],
    ["1/(x-0.123)^2", [-1, 1], [0.123]],
    ["tan(x)", [-Math.PI, Math.PI], [-Math.PI / 2, Math.PI / 2]],
    ["sgn(x-0.17)", [-1, 1], [0.17]],
  ] as const) {
    it(`在 ${expr} 的间断处断开`, () => {
      const f = parseFigureExpression(expr, "x");
      const parts = sampleFigureCurve([...range], (x) => [[x, f(x)]], [range[1] - range[0], 10]);
      expect(parts.length).toBeGreaterThan(poles.length);
      for (const path of parts) {
        const from = path[0]?.[0]?.[0];
        const to = path.at(-1)?.[0]?.[0];
        expect(from).toBeDefined();
        expect(to).toBeDefined();
        expect(poles.some((pole) => (from ?? 0) < pole && (to ?? 0) > pole)).toBe(false);
        expect(path.flat(2).every(Number.isFinite)).toBe(true);
      }
    });
  }

  it("保留光滑的曲线，并加密弯曲处的采样", () => {
    const line = sampleFigureCurve([-1, 1], (x) => [[x, x]], [2, 2]);
    const curved = sampleFigureCurve([-1, 1], (x) => [[x, Math.sin(33 * x)]], [2, 2]);
    expect(line).toHaveLength(1);
    expect(curved).toHaveLength(1);
    expect(curved[0]?.length).toBeGreaterThan(line[0]?.length ?? 0);
    const sqrt = sampleFigureCurve([-1, 1], (x) => [[x, Math.sqrt(x)]], [2, 2]);
    expect(sqrt[0]?.[0]).toEqual([[0, 0]]);
  });
});

describe("矩阵图示", () => {
  const grid = {
    type: "grid",
    cells: [
      [1, 2],
      [3, 4],
    ],
  };
  const check = (...panels: unknown[]) => validateFigure({ type: "matrix", panels });
  it("支持三幅六阶矩阵，容许一行或一列", () => {
    const cells = Array.from({ length: 6 }, () => [1, 2, 3, 4, 5, 6]);
    expect(
      check(
        { ...grid, cells, focus: [[6, 6]] },
        { ...grid, cells: [[1, 2]], cutCol: 2 },
        { ...grid, cells: [[3], [4]], cutRow: 1 },
      ),
    ).toHaveProperty("panels.length", 3);
    expect(check({ ...grid, cells: [[1]], frame: "paren" })).toHaveProperty("panels.length", 1);
  });
  it("尺寸、位置和外部标记错误能定位", () => {
    expect(() => check()).toThrow("1–3");
    expect(() => check(grid, grid, grid, grid)).toThrow("1–3");
    for (const [props, reason] of [
      [{ cells: [Array(7).fill(1)] }, "1–6"],
      [{ cells: Array(7).fill([2]) }, "1–6"],
      [{ cells: [[1, 2], [1]] }, "第 2 行"],
      [{ focus: [[0, 1]] }, "focus 行号"],
      [
        {
          path: [
            [1, 1],
            [2, 3],
          ],
        },
        "path 列号",
      ],
      [{ cutCol: 1.5 }, "cutCol 列号"],
      [{ cutRow: 3 }, "cutRow 行号"],
      [{ splitRows: [2] }, "splitRows"],
      [{ splitCols: [0] }, "splitCols"],
      [{ arrow: "$r_2-2r_1$" }, "箭头后"],
      [{ cells: [["<svg/>"]] }, "HTML"],
      [{ caption: "<img src=x>" }, "HTML"],
      [{ cells: [["$a$"]] }, "去掉 $"],
      [{ svg: "<svg/>" }, "未知字段"],
    ] as const)
      expect(() => check({ ...grid, ...props })).toThrow(reason);
    const seq = { type: "sequence", numbers: [2, 3, 1] };
    expect(() => check({ ...seq, arcs: [[1, 4]] })).toThrow("终点序号");
    expect(() => check({ ...seq, arcs: [[2, 2]] })).toThrow("不同位置");
  });
});
