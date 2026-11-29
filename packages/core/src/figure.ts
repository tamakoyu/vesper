/** 模型提供数据和公式，界面用同一套校验和表达式求值绘图。 */
export type Scalar = number | string;
export type FigureRange = [Scalar, Scalar];
export type FigurePoint = [Scalar, Scalar];
export type Point2 = [number, number];
type Style = { label?: string; hi?: boolean; line?: "solid" | "dashed" };
export type PlotElement = Style &
  (
    | { type: "func"; expr: string; domain?: FigureRange }
    | { type: "param"; x: string; y: string; domain: FigureRange }
    | { type: "polar"; r: string; domain: FigureRange }
    | { type: "seq"; expr: string; n: FigureRange }
    | {
        type: "region";
        axis: "x" | "y" | "polar";
        lower: string;
        upper: string;
        domain: FigureRange;
      }
    | { type: "polygon"; points: FigurePoint[] }
    | { type: "point"; at: FigurePoint; open?: boolean }
    | { type: "segment"; from: FigurePoint; to: FigurePoint; arrow?: boolean }
    | { type: "hline" | "vline"; at: Scalar }
    | { type: "label"; at: FigurePoint; label: string }
  );
export type PlotSpec = {
  type: "plot";
  x: FigureRange;
  y?: FigureRange;
  equal?: boolean;
  elements: PlotElement[];
};
export type GraphNode = {
  id: string;
  label: string;
  hi?: boolean;
  dim?: boolean;
  at?: FigurePoint;
};
export type GraphEdge = {
  from: string;
  to: string;
  label?: string;
  hi?: boolean;
  side?: "L" | "R";
};
export type GraphSpec = {
  type: "graph";
  layout: "tree" | "layered" | "circle" | "manual";
  directed?: boolean;
  nodes: GraphNode[];
  edges: GraphEdge[];
};
export type FigureSpec = PlotSpec | GraphSpec;
export type FigureBlock = { type: "figure"; figure: FigureSpec; caption: string };

export const DRAW_FIGURE = "draw_figure";
export const DRAW_LABEL = "画图讲一下";
export const DRAW_REQUEST = "【画图】";
export const figureCaption = (caption: string) => `〔图：${caption.replace(/\s+/g, " ").trim()}〕`;
export const allowsFigureRequest = (subject: string | null | undefined) =>
  subject !== "英语" && subject !== "政治";

const functions = new Map<string, (x: number) => number>([
  ["sin", Math.sin],
  ["cos", Math.cos],
  ["tan", Math.tan],
  ["cot", (x) => 1 / Math.tan(x)],
  ["sec", (x) => 1 / Math.cos(x)],
  ["csc", (x) => 1 / Math.sin(x)],
  ["arcsin", Math.asin],
  ["arccos", Math.acos],
  ["arctan", Math.atan],
  ["sinh", Math.sinh],
  ["cosh", Math.cosh],
  ["tanh", Math.tanh],
  ["exp", Math.exp],
  ["ln", Math.log],
  ["log", Math.log10],
  ["sqrt", Math.sqrt],
  ["abs", Math.abs],
  ["sgn", Math.sign],
  ["floor", Math.floor],
]);
const MAX_EXPRESSION = 180;
type Formula = (value: number) => number;

export function parseFigureExpression(
  source: string,
  variable?: "x" | "y" | "t" | "theta" | "n",
): Formula {
  if (!source.trim() || source.length > MAX_EXPRESSION)
    throw new Error("表达式必须有 1–180 个字符");
  const tokens =
    source.match(/(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|[a-zA-Z_][a-zA-Z_0-9]*|[^\s]/g) ?? [];
  let index = 0;
  const peek = () => tokens[index];
  function take(token: string) {
    if (peek() !== token) return false;
    index++;
    return true;
  }
  function expect(token: string) {
    if (!take(token)) throw new Error(`缺少「${token}」，位置在第 ${index + 1} 个记号`);
  }
  function atom(): Formula {
    if (take("(")) {
      const expr = sum();
      expect(")");
      return expr;
    }
    const token = tokens[index++];
    if (!token) throw new Error("表达式意外结束");
    if (token === variable) return (x) => x;
    if (token === "pi") return () => Math.PI;
    if (token === "e") return () => Math.E;
    const fn = functions.get(token);
    if (fn) {
      expect("(");
      const arg = sum();
      expect(")");
      return (x) => fn(arg(x));
    }
    if (/^[\d.]/.test(token) && Number.isFinite(Number(token))) {
      const value = Number(token);
      return () => value;
    }
    throw new Error(`不支持的记号「${token}」`);
  }
  // 幂右结合，且比一元负号优先：-x^2 = -(x^2)，2^-1 合法。
  function unary(): Formula {
    if (take("+")) return unary();
    if (take("-")) {
      const arg = unary();
      return (x) => -arg(x);
    }
    const base = atom();
    if (!take("^")) return base;
    const power = unary();
    return (x) => base(x) ** power(x);
  }
  function product(): Formula {
    let expr = unary();
    while (peek() === "*" || peek() === "/") {
      const op = tokens[index++];
      const left = expr;
      const right = unary();
      expr = op === "*" ? (x) => left(x) * right(x) : (x) => left(x) / right(x);
    }
    return expr;
  }
  function sum(): Formula {
    let expr = product();
    while (peek() === "+" || peek() === "-") {
      const op = tokens[index++];
      const left = expr;
      const right = product();
      expr = op === "+" ? (x) => left(x) + right(x) : (x) => left(x) - right(x);
    }
    return expr;
  }
  const result = sum();
  if (peek()) throw new Error(`多余的记号「${peek()}」，乘法请写 *`);
  return result;
}

export function figureValue(value: Scalar): number {
  return typeof value === "number" ? value : parseFigureExpression(value)(0);
}

export function figurePair(pair: FigureRange): Point2 {
  return [figureValue(pair[0]), figureValue(pair[1])];
}

type Schema = {
  type?: "object" | "array" | "number" | "string" | "boolean";
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: false;
  items?: Schema;
  anyOf?: Schema[];
  enum?: string[];
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
};
const string = (maxLength: number): Schema => ({ type: "string", minLength: 1, maxLength });
const bool: Schema = { type: "boolean" };
const choice = (...values: string[]): Schema => ({ type: "string", enum: values });
const array = (items: Schema, minItems: number, maxItems: number): Schema => ({
  type: "array",
  items,
  minItems,
  maxItems,
});
const object = (properties: Record<string, Schema>, required: string[]): Schema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const either = (...anyOf: Schema[]): Schema => ({ anyOf });
const expr = (variable: string): Schema => ({
  ...string(MAX_EXPRESSION),
  description: `表达式，变量 ${variable}；常数 pi、e，乘法写 *，幂写 ^，例如 sin(${variable})。`,
});
const scalar: Schema = {
  ...either({ type: "number" }, string(MAX_EXPRESSION)),
  description: "数字或只含常数的表达式，例如 2*pi。",
};
const pair = array(scalar, 2, 2);
const domain = { ...pair, description: "递增的两个端点。" };
const label = { ...string(120), description: "标签，行内公式用 $…$。" };
const id = string(40);
const style = { label, hi: bool, line: choice("solid", "dashed") };
const element = (type: string[], fields: Record<string, Schema>, ...required: string[]) =>
  object({ type: choice(...type), ...style, ...fields }, ["type", ...required]);

export const FIGURE_SCHEMA = either(
  object(
    {
      type: choice("plot"),
      x: domain,
      y: { ...domain, description: "省略时按采样自动取范围。" },
      equal: bool,
      elements: array(
        either(
          element(["func"], { expr: expr("x"), domain }, "expr"),
          element(["param"], { x: expr("t"), y: expr("t"), domain }, "x", "y", "domain"),
          element(["polar"], { r: expr("theta"), domain }, "r", "domain"),
          element(
            ["seq"],
            { expr: expr("n"), n: { ...pair, description: "含两端的整数下标范围。" } },
            "expr",
            "n",
          ),
          element(
            ["region"],
            {
              axis: choice("x", "y", "polar"),
              lower: {
                ...string(MAX_EXPRESSION),
                description: "下、左或内侧边界；变量分别为 x、y、theta。",
              },
              upper: { ...string(MAX_EXPRESSION), description: "上、右或外侧边界，变量同 lower。" },
              domain,
            },
            "axis",
            "lower",
            "upper",
            "domain",
          ),
          element(["polygon"], { points: array(pair, 3, 120) }, "points"),
          element(["point"], { at: pair, open: bool }, "at"),
          element(["segment"], { from: pair, to: pair, arrow: bool }, "from", "to"),
          element(["hline", "vline"], { at: scalar }, "at"),
          element(["label"], { at: pair }, "at", "label"),
        ),
        1,
        12,
      ),
    },
    ["type", "x", "elements"],
  ),
  object(
    {
      type: choice("graph"),
      layout: choice("tree", "layered", "circle", "manual"),
      directed: bool,
      nodes: array(
        object(
          {
            id,
            label,
            hi: bool,
            dim: bool,
            at: { ...pair, description: "manual 布局必填的 [x, y]。" },
          },
          ["id", "label"],
        ),
        1,
        40,
      ),
      edges: array(
        object(
          {
            from: id,
            to: id,
            label,
            hi: bool,
            side: { ...choice("L", "R"), description: "tree 布局的左或右孩子。" },
          },
          ["from", "to"],
        ),
        0,
        1600,
      ),
    },
    ["type", "layout", "nodes", "edges"],
  ),
);

function checkShape(schema: Schema, value: unknown, path: string): void {
  function fail(message: string): never {
    throw new Error(`${path}：${message}`);
  }
  if (schema.anyOf) {
    const discriminated = schema.anyOf.some((candidate) => candidate.properties?.type);
    const tag = (value as { type?: string } | null)?.type;
    const candidate = schema.anyOf.find((option) =>
      discriminated
        ? !!tag && option.properties?.type?.enum?.includes(tag)
        : typeof value === option.type,
    );
    if (!candidate) fail(discriminated ? `不支持的 type「${tag ?? ""}」` : "必须是数字或表达式");
    checkShape(candidate, value, path);
    return;
  }
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) fail("必须是对象");
    const fields = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!Object.hasOwn(fields, key)) fail(`缺少 ${key}`);
    for (const [key, field] of Object.entries(fields)) {
      if (!schema.properties || !Object.hasOwn(schema.properties, key)) fail(`未知字段 ${key}`);
      const prop = schema.properties[key];
      if (prop) checkShape(prop, field, `${path}.${key}`);
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) fail("必须是数组");
    const min = schema.minItems ?? 0;
    const max = schema.maxItems ?? Infinity;
    if (value.length < min || value.length > max)
      fail(min === max ? `需要恰好 ${max} 项` : `需要 ${min}–${max} 项`);
    for (const [i, item] of value.entries())
      if (schema.items) checkShape(schema.items, item, `${path}[${i}]`);
  } else {
    if (typeof value !== schema.type) fail(`类型必须是 ${schema.type}`);
    if (typeof value === "string") {
      if (schema.enum && !schema.enum.includes(value)) fail(`可取值为 ${schema.enum.join("、")}`);
      if (
        value.trim().length < (schema.minLength ?? 0) ||
        value.length > (schema.maxLength ?? Infinity)
      )
        fail(`需要 1–${schema.maxLength} 个字符`);
    }
  }
}

function formula(
  source: string,
  path: string,
  variable?: Parameters<typeof parseFigureExpression>[1],
) {
  try {
    return parseFigureExpression(source, variable);
  } catch (error) {
    throw new Error(`${path}「${source}」：${(error as Error).message}`);
  }
}

function checkValue(value: Scalar, path: string) {
  const n = typeof value === "number" ? value : formula(value, path)(0);
  // 约束用于坐标变换的数值，防止区间宽度或投影位置溢出。
  if (!Number.isFinite(n) || Math.abs(n) > 1e12)
    throw new Error(`${path}「${value}」：必须是有限数，绝对值不能超过 10^12`);
  return n;
}

function checkPair(pair: FigureRange, path: string, mode: "at" | "domain" | "index" = "at") {
  const a = checkValue(pair[0], `${path}[0]`);
  const b = checkValue(pair[1], `${path}[1]`);
  if (mode === "domain" && (!(a < b) || b - a < 1e-12))
    throw new Error(`${path}：端点要递增，区间宽度至少为 10^-12`);
  if (mode === "index" && (!Number.isInteger(a) || !Number.isInteger(b) || a > b))
    throw new Error(`${path}：需要递增或相等的整数端点`);
}

function checkElement(element: PlotElement, i: number) {
  const path = `figure.elements[${i}]`;
  if ("domain" in element && element.domain) checkPair(element.domain, `${path}.domain`, "domain");
  switch (element.type) {
    case "func":
      formula(element.expr, `${path}.expr`, "x");
      break;
    case "param":
      formula(element.x, `${path}.x`, "t");
      formula(element.y, `${path}.y`, "t");
      break;
    case "polar":
      formula(element.r, `${path}.r`, "theta");
      break;
    case "seq":
      checkPair(element.n, `${path}.n`, "index");
      formula(element.expr, `${path}.expr`, "n");
      break;
    case "region": {
      const variable = element.axis === "polar" ? "theta" : element.axis;
      formula(element.lower, `${path}.lower`, variable);
      formula(element.upper, `${path}.upper`, variable);
      break;
    }
    case "polygon":
      for (const [j, p] of element.points.entries()) checkPair(p, `${path}.points[${j}]`);
      break;
    case "segment":
      checkPair(element.from, `${path}.from`);
      checkPair(element.to, `${path}.to`);
      break;
    case "hline":
    case "vline":
      checkValue(element.at, `${path}.at`);
      break;
    case "label":
    case "point":
      checkPair(element.at, `${path}.at`);
      break;
  }
}

/** 有向无环图的分层坐标：一个节点在所有前驱的右侧（树布局时是下方）。 */
export function graphLevels(graph: GraphSpec) {
  const levels = new Map(graph.nodes.map((n) => [n.id, 0]));
  const indegree = new Map(levels);
  const children = new Map<string, GraphEdge[]>();
  for (const edge of graph.edges) {
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
    const row = children.get(edge.from) ?? [];
    row.push(edge);
    children.set(edge.from, row);
  }
  const queue = graph.nodes.filter((n) => !indegree.get(n.id)).map((n) => n.id);
  for (const id of queue) {
    for (const edge of children.get(id) ?? []) {
      const left = (indegree.get(edge.to) ?? 1) - 1;
      indegree.set(edge.to, left);
      levels.set(edge.to, Math.max(levels.get(edge.to) ?? 0, (levels.get(id) ?? 0) + 1));
      if (!left) queue.push(edge.to);
    }
  }
  return { levels, children, acyclic: queue.length === graph.nodes.length };
}

function checkGraph(graph: GraphSpec) {
  const ids = new Set<string>();
  graph.nodes.forEach((n, i) => {
    if (ids.has(n.id)) throw new Error(`figure.nodes[${i}].id：节点「${n.id}」重复`);
    ids.add(n.id);
    if (n.at) checkPair(n.at, `figure.nodes[${i}].at`);
    else if (graph.layout === "manual")
      throw new Error(`figure.nodes[${i}].at：manual 布局需要坐标`);
  });
  const parents = new Set<string>();
  const sides = new Map<string, Set<string>>();
  graph.edges.forEach((e, i) => {
    if (!ids.has(e.from) || !ids.has(e.to))
      throw new Error(`figure.edges[${i}]：from 和 to 必须引用已定义节点`);
    if (graph.layout !== "tree") return;
    if (parents.has(e.to)) throw new Error(`figure.edges[${i}].to：树节点只能有一个父节点`);
    parents.add(e.to);
    if (e.side) {
      const used = sides.get(e.from) ?? new Set();
      if (used.has(e.side))
        throw new Error(`figure.edges[${i}].side：同一父节点的 ${e.side} 已被占用`);
      used.add(e.side);
      sides.set(e.from, used);
    }
  });
  if (graph.layout !== "tree" && graph.layout !== "layered") return;
  const { acyclic, children } = graphLevels(graph);
  if (!acyclic)
    throw new Error(`figure.edges：${graph.layout} 布局不能有环，带环的图可用 circle 或 manual`);
  for (const [id, edges] of children)
    if (sides.has(id) && edges.length > 2)
      throw new Error(`figure.edges：节点「${id}」使用 side 时最多有两个孩子`);
}

export function validateFigure(input: unknown): FigureSpec {
  checkShape(FIGURE_SCHEMA, input, "figure");
  const figure = input as FigureSpec;
  if (figure.type === "plot") {
    checkPair(figure.x, "figure.x", "domain");
    if (figure.y) checkPair(figure.y, "figure.y", "domain");
    figure.elements.forEach(checkElement);
  } else checkGraph(figure);
  return figure;
}

/**
 * 按可见跨度估计弯曲程度。一条曲线返回一个点，区域成对返回内外边界的点。
 * 深入细分仍有可见突跳时断开路径，避免跨过极点、跳跃或无定义区间连线。
 */
export function sampleFigureCurve(
  domain: Point2,
  evaluate: (t: number) => Point2[] | undefined,
  span: Point2,
): Point2[][][] {
  const paths: Point2[][][] = [];
  let path: Point2[][] | undefined;
  const point = (t: number) => {
    const points = evaluate(t);
    return points?.length && points.every((p) => p.every(Number.isFinite)) ? points : undefined;
  };
  const connect = (a: Point2[], b: Point2[]) => {
    if (!path) {
      path = [a];
      paths.push(path);
    }
    path.push(b);
  };
  const distance = (from: Point2[], to: Point2[], middle?: Point2[], fraction = 0.5) =>
    Math.max(
      ...from.map(([x, y], i) => {
        const end = to[i];
        if (!end) return Infinity;
        const target = middle?.[i];
        const dx = end[0] - x;
        const dy = end[1] - y;
        return target
          ? Math.hypot(
              (target[0] - x - dx * fraction) / span[0],
              (target[1] - y - dy * fraction) / span[1],
            )
          : Math.hypot(dx / span[0], dy / span[1]);
      }),
    );
  function refine(
    lo: number,
    hi: number,
    a: Point2[] | undefined,
    b: Point2[] | undefined,
    depth: number,
  ) {
    const mid = lo + (hi - lo) / 2;
    const m = point(mid);
    if (a && b && m) {
      // 非对称的额外探针可以识别恰好和中点成一条直线的摆动或极点。
      const q = point(lo + (hi - lo) * 0.31);
      const bend = q ? Math.max(distance(a, b, m), distance(a, b, q, 0.31)) : Infinity;
      if (bend < 0.0025 || (depth === 0 && q && distance(a, b) < 0.012)) {
        connect(a, b);
        return;
      }
    }
    if (depth > 0 && (a || b || m)) {
      refine(lo, mid, a, m, depth - 1);
      refine(mid, hi, m, b, depth - 1);
    } else path = undefined;
  }

  const [lo, hi] = domain;
  if (!(lo < hi)) return [];
  const segments = 64;
  let start = lo;
  let a = point(lo);
  for (let i = 1; i <= segments; i++) {
    const end = i === segments ? hi : lo + ((hi - lo) * i) / segments;
    const b = point(end);
    refine(start, end, a, b, 6);
    start = end;
    a = b;
  }
  return paths;
}
