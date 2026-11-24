/**
 * 教学层：给高频考法写教学卡（解法路线、前置、错因）和配套练习（单步诊断 + 无提示迁移）。
 * 练习答案要过两关才收：模型在新对话里独立重做一遍、答案一致；给了数值核对式的，算出来也要一致。
 */
import { runInNewContext } from "node:vm";

const CARD_TEMPLATE = `你在为考研数学一写教学卡。输入是一个考法、它的代表真题（题干、答案、解析）和细知识点目录。
输出 JSON（不要别的文字）：
{
  "targets": ["P012"],                       // 这个考法要检验的主考细点，1–2 个
  "routes": [{"signal":"看到什么特征走这条路","methods":["P..."],"requires":["P..."],"steps":["关键步骤",...]}],
  "probes": [{"observation":"答卷上能看见的错误现象","check":"怎样用一道小题区分"}],
  "drills": [{
    "observation": "对应上面某条 probes 的现象",
    "point": "P...",                          // 这组练习单测的细点
    "probe":    {"stem":"单步诊断题，只考这一步","answer":"最简答案","analysis":"一步一行的解答","change":"相对原题保留了什么、改了什么","check":"可选：一个只用 Math 的 JS 表达式，数值上等于答案"},
    "transfer": {"stem":"无提示迁移题，换条件但同一考法","answer":"...","analysis":"...","change":"...","check":"..."}
  }]
}
要求：
- routes 只写真正可行、考生常用的解法，一般 1–2 条；methods 和 requires 只用目录编号。
- probes 写 2–3 条，都要是答卷上能直接看到的现象，不写“概念不清”这种猜测。
- drills 写 1–2 组，针对最容易卡住、又最容易和别的错因混淆的那一步。题目要能一个数或一个式子作答，不出证明题。
- 迁移题不能把单步题考的那一步直接写在题面上（比如不给出本该自己求出的函数值）。
- answer 写成最简形式，分数写 a/b，根号写 sqrt(…)，e 写 e，π 写 pi。
- check 写一个纯 JS 数值表达式，例如求极限时取 x=1e-4 代入；没法数值验证就留空。`;

export const SOLVE_SYSTEM =
  '你是考研数学老师。独立解下面这道题，只输出 JSON：{"answer":"最简答案"}。分数写 a/b，根号写 sqrt(…)，e 写 e，π 写 pi。';

/** 408 的练习：计算题答一个数（带单位时只写数），概念辨析题答一个短词或短句，不出选择题和证明题。 */
const CARD_408_RULES = `
- 这是 408（数据结构、组成原理、操作系统、计算机网络）。练习写成能用一个数或一个短词、短句作答的题：计算题只写数值（单位写在题面里），概念辨析题问“是什么 / 哪一个 / 会不会”，答案不超过 15 个字。不出选择题、证明题和写代码的题。`;

export function cardSystem(subject: string) {
  if (subject === "数学") return CARD_TEMPLATE;
  return CARD_TEMPLATE.replace("考研数学一", `考研 ${subject}`).replace(
    "- check 写一个纯 JS 数值表达式",
    `${CARD_408_RULES.trim()}\n- check 写一个纯 JS 数值表达式`,
  );
}
export const CARD_SYSTEM = cardSystem("数学");

export function solveSystem(subject: string) {
  return subject === "数学"
    ? SOLVE_SYSTEM
    : `你是考研 ${subject} 老师。独立解下面这道题，只输出 JSON：{"answer":"最简答案"}。计算题只写数值，概念题写一个短词或短句。`;
}

/** 把答案写法统一后转成数值；转不了返回 undefined。 */
export function answerValue(answer: string): number | undefined {
  const expr = answer
    .replace(/\s|\$/g, "")
    .replace(/^[a-zA-Z]'?\(?[\d.]*\)?=/, "")
    .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, "($1)/($2)")
    .replace(/\\sqrt\{([^{}]+)\}/g, "sqrt($1)")
    .replace(/\\pi|π/g, "pi")
    .replace(/\\mathrm\{e\}/g, "e")
    .replace(/−/g, "-")
    .replace(/\^/g, "**")
    .replace(/(\d)(pi|e|sqrt)/g, "$1*$2")
    .replace(/(\d|\))\(/g, "$1*(");
  if (!/^[-+*/().\d\s]*(?:(?:pi|e|sqrt|ln)[-+*/().\d\s]*)*$/.test(expr)) return undefined;
  return evalNumber(
    expr
      .replace(/\bpi\b/g, "Math.PI")
      .replace(/\be\b/g, "Math.E")
      .replace(/\bsqrt\b/g, "Math.sqrt")
      .replace(/\bln\b/g, "Math.log"),
  );
}

/** 只给 Math，跑 0.5 秒；不是有限数返回 undefined。 */
export function evalNumber(js: string): number | undefined {
  try {
    const v = runInNewContext(js, { Math: globalThis.Math }, { timeout: 500 });
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

const close = (a: number, b: number) => Math.abs(a - b) <= 1e-3 * Math.max(1, Math.abs(b));
const normText = (s: string) =>
  s
    .replace(/\s|\$|\\left|\\right|\\,|\\!|\^\{?t\}?$|\^\{?T\}?$/g, "")
    .replace(/−/g, "-")
    .replace(/\\int/g, "∫")
    .replace(/\\infty/g, "∞")
    .replace(/\+∞/g, "∞")
    .replace(/\\(?:mathrm|text)\{([^{}]*)\}/g, "$1")
    .replace(/[{]/g, "(")
    .replace(/[}]/g, ")")
    .replace(/([_^])\(([^()]+)\)/g, "$1$2")
    .replace(/，/g, ",")
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/[。.]$/, "")
    .toLowerCase();

/** 不等式写成区间：x>a → (a,∞)，a<x<b → (a,b)；a>b 统一写成 b<a。 */
const canonical = (s: string) => {
  const t = normText(s);
  const both = /^(-?[\w.∞]+)<(?:=|≤)?x<(-?[\w.∞]+)$/.exec(t);
  if (both) return `(${both[1]},${both[2]})`;
  const gt = /^x>(-?[\w.]+)$/.exec(t);
  if (gt) return `(${gt[1]},∞)`;
  const lt = /^x<(-?[\w.]+)$/.exec(t);
  if (lt) return `(-∞,${lt[1]})`;
  const flip = /^([^<>]+)>([^<>]+)$/.exec(t);
  if (flip) return `${flip[2]}<${flip[1]}`;
  return t;
};

/** 只含数的答案：按出现顺序取出全部数值（“a=2,b=2”和“(2,2)”相同）。 */
const numbers = (s: string) => {
  const t = normText(s).replace(/[a-z]\w*=/g, "");
  if (/[\u4e00-\u9fa5]/.test(t.replace(/阶$/, ""))) return undefined;
  const parts = t
    .replace(/^\(|\)$/g, "")
    .replace(/阶$/, "")
    .split(",");
  const vals = parts.map((p) => answerValue(p));
  return vals.every((v) => v !== undefined) ? (vals as number[]) : undefined;
};

/** 两种写法是否是同一个答案。文字答案互相包含时也算，但“不”的有无必须一致。 */
/** 只含变量 x 的式子，代两个值比较。 */
const atX = (s: string, x: number) => {
  const t = s.replace(/\s|\$/g, "");
  if (!/x/.test(t) || /[a-df-oq-wyz]/i.test(t.replace(/sqrt|pi|ln/g, ""))) return undefined;
  return answerValue(t.replace(/x/g, `(${x})`));
};

export function sameAnswer(a: string, b: string) {
  const va = answerValue(a);
  const vb = answerValue(b);
  if (va !== undefined && vb !== undefined) return close(va, vb);
  const xs = [0.37, 1.3].map((x) => [atX(a, x), atX(b, x)]);
  if (xs.every(([p, q]) => p !== undefined && q !== undefined))
    return xs.every(([p, q]) => close(p as number, q as number));
  const na = numbers(a);
  const nb = numbers(b);
  if (na && nb) return na.length === nb.length && na.every((x, i) => close(x, nb[i] as number));
  const ca = canonical(a);
  const cb = canonical(b);
  if (ca === cb) return true;
  const [short, long] = ca.length <= cb.length ? [ca, cb] : [cb, ca];
  return (
    short.length >= 2 &&
    /[\u4e00-\u9fa5]/.test(short) &&
    long.includes(short) &&
    short.includes("不") === long.includes("不")
  );
}

/** 练习答案是否通过：重做答案一致（数值相等或写法相同），且给了核对式时核对式也一致。 */
export function verifyDrill(item: { answer: string; check?: string }, resolved: string) {
  const target = answerValue(item.answer);
  if (!sameAnswer(item.answer, resolved))
    return { ok: false, reason: `重做得到 ${resolved}，与 ${item.answer} 不一致` };
  if (item.check?.trim() && target !== undefined) {
    const v = evalNumber(item.check);
    if (v === undefined) return { ok: false, reason: "核对式算不出数" };
    if (!close(v, target)) return { ok: false, reason: `核对式得 ${v.toPrecision(6)}，与答案不符` };
  }
  return { ok: true as const, numeric: target !== undefined };
}

/** 题面相似度：去掉公式命令和数字后按相邻两字计 Jaccard。迁移题和单步题太像（≥0.6）就重写。 */
export function stemSimilarity(a: string, b: string) {
  const grams = (s: string) => {
    const t = s.replace(/\\[a-zA-Z]+|[\d\s${}()[\]^_,.，。]/g, "");
    const out = new Set<string>();
    for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
    return out;
  };
  const x = grams(a);
  const y = grams(b);
  const inter = [...x].filter((g) => y.has(g)).length;
  return inter / Math.max(1, x.size + y.size - inter);
}

export const MORE_DRILLS_SYSTEM = `你在为考研数学教学卡补写练习。输入是教学卡（考法、主考细点、解法路线、错因）、它的代表真题和已有练习，以及细知识点目录。
再写 2 组新练习，针对与已有练习不同的错因（从教学卡的 probes 里选）。输出 JSON：{"drills":[{"observation":"…","point":"P…","probe":{"stem","answer","analysis","change","check"},"transfer":{…}}]}，字段要求同教学卡：
单步题只考一步；迁移题换条件、换函数类型或换问法，不能只改数字，也不能把单步题考的那一步直接写在题面上。答案最简，分数写 a/b，根号写 sqrt(…)，e 写 e，π 写 pi。check 是只用 Math 的 JS 数值表达式，没法数值验证就留空。`;

export const REWRITE_TRANSFER_SYSTEM = `下面是一组考研数学练习：单步诊断题和无提示迁移题，但迁移题和单步题太像，起不到迁移的作用。
重写迁移题：保留要检验的能力，换条件、换函数类型或换问法（不能只改数字），不提示单步题考的那一步，能用一个数或一个式子作答。
只输出 JSON：{"stem","answer","analysis","change","check"}。答案最简，分数写 a/b，根号写 sqrt(…)，e 写 e，π 写 pi；check 是只用 Math 的 JS 数值表达式，没法数值验证就留空。`;
