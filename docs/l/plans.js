// 仅供样板使用的合成材料。时间按整段切分，判卷等待单列。
const topics = {
  行列式: [
    "二阶行列式",
    "三阶行列式",
    "排列与逆序数",
    "按定义展开",
    "行列互换",
    "行变换",
    "化三角形",
    "按行展开",
    "递推法",
    "加边法",
  ],
  变上限积分: [
    "积分上限求导",
    "积分下限求导",
    "复合上限",
    "上下限都变",
    "奇偶性",
    "单调性",
    "极值",
    "分段积分",
    "参数讨论",
  ],
  定积分: ["几何意义", "积分区间", "变量代换", "分部积分", "奇偶性", "对称性", "周期性", "面积计算"],
};
const modes = {
  learn: {
    name: "从零学习",
    topic: "行列式",
    text: "带我学一下行列式，按笔记的顺序讲。",
    labels: ["入门", "扎实", "深入", "综合"],
    costs: [9, 15, 22, 30],
    minutes: 120,
    more: [
      "看懂定义，跟着算一遍例题",
      "每个方法再独立做一道基础题",
      "换一种题面，辨别相近方法",
      "把几种方法用在同一道综合题里",
    ],
  },
  review: {
    name: "复习查漏",
    topic: "定积分",
    text: "定积分学过了，看看哪里还不会。",
    labels: ["快速回顾", "重点查漏", "全面复习", "综合巩固"],
    costs: [4, 7, 11, 16],
    minutes: 60,
    more: [
      "回忆公式和适用条件",
      "补上卡住的步骤，换题复验",
      "逐项复习，再做易错变式",
      "连起几个考点，独立解综合题",
    ],
  },
  advanced: {
    name: "拔高训练",
    topic: "定积分",
    text: "想练几道定积分的难题。",
    labels: ["拆关键步骤", "独立攻题", "变式迁移", "跨章综合"],
    costs: [12, 20, 30, 45],
    minutes: 60,
    more: [
      "先找突破口，分步推到结果",
      "独立做完整题，再对照解法",
      "改变条件，重新选方法",
      "加上极限和导数，联立求解",
    ],
    units: ["对称换元", "分段构造", "周期函数积分", "含参积分"],
  },
  drill: {
    name: "专项练习",
    topic: "定积分",
    text: "出十道定积分换元法的题，练半小时。",
    labels: ["基础", "标准", "强化", "混合挑战"],
    costs: [3, 4.5, 7, 11],
    minutes: 30,
    more: [
      "直接换元，练熟基本公式",
      "加上换限和符号判断",
      "自己找代换，处理多步计算",
      "混合分部积分与对称换元",
    ],
  },
  explain: {
    name: "题目讲解",
    topic: "定积分",
    text: "第 3 题怎么做？换元之后我就卡住了。",
    labels: ["只讲原题", "讲透同类", "再加变式", "延伸难题"],
    minutes: 30,
    more: [
      "从换元后卡住的那一步讲起",
      "再归纳同类题的换元条件",
      "换一个积分区间，自己试一次",
      "再做一道需要两次换元的题",
    ],
    units: ["第 3 题", "同类题的换元条件", "变式练习", "二次换元难题"],
    costs: [10, 8, 11, 16],
  },
  grade: {
    name: "批改讲评",
    topic: "定积分小测",
    text: "这份定积分小测做完了，帮我打分讲评。",
    labels: ["只批改", "重点讲错题", "全部讲评", "讲评并巩固"],
    minutes: 30,
    more: [
      "保留批改结果，结束本次学习",
      "从出错的第一步讲起",
      "再对照做对的题，比较解法",
      "讲完错题，每个错因再练一道",
    ],
  },
};
const probes = ["直接复习", "快速查漏", "全面摸底"];
const duration = (n) =>
  n === null
    ? "不限"
    : n < 60
      ? n + " 分钟"
      : Math.floor(n / 60) + " 小时" + (n % 60 ? " " + (n % 60) + " 分钟" : "");
const isScoreOnly = (p) => p.mode === "grade" && p.depth === 0;
const label = (p) => (p.testOnly ? "只做摸底" : modes[p.mode].labels[p.depth]);
const headline = (p) =>
  ["数学一", modes[p.mode].name, label(p), isScoreOnly(p) ? "" : duration(p.minutes)]
    .filter(Boolean)
    .join(" · ");

function newPlan(mode, overrides = {}) {
  const data = modes[mode];
  const topic = overrides.topic || data.topic;
  const units = data.units || topics[topic] || [];
  return {
    mode,
    topic,
    text: data.text,
    depth: 1,
    recommended: 1,
    minutes: data.minutes,
    probe: 1,
    custom: false,
    count: 10,
    testOnly: false,
    byCause: false,
    selected: null,
    scope: units.slice(),
    completed: 0,
    used: 0,
    ...overrides,
  };
}

// 对于选题讲评，默认随批改结果更新。手选题号只影响当前档。
function gradeSelection(p, rows) {
  if (p.depth === 0) return [];
  return rows.filter((r) => (p.selected ? p.selected.includes(r.no) : p.depth === 2 || r.tone !== "ok"));
}
function gradeUnits(p, rows) {
  const units = [];
  const selected = gradeSelection(p, rows);
  const groups = new Map();
  for (const row of selected) {
    const key = row.tone === "ok" ? "正确题" : row.reason;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
    if (!p.byCause) units.push({ title: "第 " + row.no + " 题", cost: row.tone === "ok" ? 3 : row.cost });
  }
  for (const [key, group] of groups) {
    if (p.byCause)
      units.push({
        title: key,
        cost: Math.max(...group.map((r) => (r.tone === "ok" ? 3 : r.cost))) + group.length - 1,
      });
  }
  if (p.depth === 3) {
    for (const key of groups.keys()) if (key !== "正确题") units.push({ title: key + "巩固", cost: 6 });
  }
  return units;
}
function work(p, rows) {
  const { mode, depth, scope, probe, count } = p;
  const { costs, units } = modes[mode];
  if (mode === "grade") return gradeUnits(p, rows);
  if (mode === "drill")
    return Array.from({ length: count }, (_, i) => ({ title: "第 " + (i + 1) + " 题", cost: costs[depth] }));
  if (mode === "explain") return units.slice(0, depth + 1).map((title, i) => ({ title, cost: costs[i] }));
  const list = scope.map((title) => ({ title, cost: costs[depth] }));
  if (mode !== "review" || !probe) return list;
  const base = scope.length * costs[p.recommended];
  const n =
    probe === 1 ? Math.min(6, scope.length, Math.floor(((p.minutes ?? base) * 0.15) / 2)) : scope.length;
  const test = Array.from({ length: n }, (_, i) => ({
    title: "摸底第 " + (i + 1) + " 题",
    cost: 2,
    test: true,
  }));
  return p.testOnly ? test : test.concat(list);
}

function estimate(p, rows) {
  const tasks = work(p, rows);
  const left = tasks.slice(p.completed);
  const ratio = p.mode === "drill" ? 0.05 : 0.1;
  // 收尾只预留一次。完整预计与一键延长使用同一口径。
  const used = Math.ceil(p.used / 60);
  const finish = (minutes) => {
    const target = Math.ceil(minutes / (1 - ratio));
    return Math.ceil(minutes + Math.min(15, Math.max(2, Math.round(target * ratio))));
  };
  const cost = (list) => list.reduce((n, t) => n + t.cost, 0);
  const total = left.length ? finish(used + cost(left)) : used;
  const minimum = left.length ? finish(used + left[0].cost) : used;
  const budget = p.minutes ?? total;
  const available = budget - Math.min(15, Math.max(2, Math.round(budget * ratio))) - used;
  let now = 0,
    spent = 0;
  for (const t of left) {
    if (spent + t.cost > available) break;
    now++;
    spent += t.cost;
  }
  const next = left[now];
  const remaining = Math.ceil(cost(left.slice(now)));
  const tests = left.slice(0, now).filter((t) => t.test).length;
  return {
    total,
    minimum,
    now,
    remaining,
    end: left[now - 1]?.title,
    next: next?.title,
    later: left.length - now,
    tests,
    tasks,
    done: p.completed,
  };
}

function phases(p) {
  switch (p.mode) {
    case "learn":
      return ["计划", "讲解", "练习", "结算"];
    case "review":
      return p.testOnly
        ? ["测底", "结算"]
        : [...(estimate(p, []).tests ? ["测底"] : []), "计划", "讲解", "练习", "结算"];
    case "advanced":
    case "drill":
      return ["练习", "讲解", "结算"];
    case "explain":
      return p.depth < 2 ? ["讲解", "结算"] : ["讲解", "练习", "结算"];
    case "grade":
      return p.depth === 3 ? ["批改", "练习", "结算"] : ["批改", "结算"];
  }
}
