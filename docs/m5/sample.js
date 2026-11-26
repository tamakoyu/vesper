// 普通脚本让样板在 file:// 下也能直接打开。
const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const views = {
  math: ["章节与考点", "母题与方法", "计算专项", "公式定理"],
  cs: ["考点刷题", "概念辨析"],
  notes: ["笔记库"],
};
let area = "math",
  view = views.math[0],
  lastSpecial = view;
const selected = {
  math: { course: "高等数学", point: "等价无穷小" },
  cs: { course: "数据结构", point: "出栈顺序" },
};
let method = Object.keys(methods)[0],
  formula = Object.keys(formulaCards)[0];
let compare = Object.keys(comparisons)[0],
  kind = "选择题",
  drill = "极限",
  covered = false;
const drills = { 极限: bank.等价无穷小, 积分: bank.凑微分, 行列式: bank.三角行列式 };
const attempts = new Map(),
  timing = new Map(),
  mistakeIds = new Set();
let exercise = null;
const quizDialog = $("#exercise");
function cmd(label, action, value = "", cls = "btn sec", attrs = "") {
  return `<button type="button" class="${cls}" data-action="${action}" data-value="${escapeHtml(value)}" ${attrs}>${escapeHtml(label)}</button>`;
}
function seg(list, current, action, label) {
  return `<div class="seg" role="group" aria-label="${label}">${list
    .map((v) => cmd(v, action, v, "", `aria-pressed="${v === current}"`))
    .join("")}</div>`;
}
function item(label, current, action) {
  return cmd(label, action, label, "item", `aria-pressed="${label === current}"`);
}
function tex(source) {
  return window.katex
    ? katex.renderToString(source, { throwOnError: false, trust: false })
    : escapeHtml(source);
}
function rich(source) {
  return source
    .split(/(\$[^$\n]+\$)/g)
    .map((part) =>
      part.startsWith("$") && part.endsWith("$") ? tex(part.slice(1, -1)) : escapeHtml(part),
    )
    .join("");
}
function columns(index, detail) {
  return `<div class="columns"><div class="index">${index}</div><section class="detail">${detail}</section></div>`;
}
function stat(label, value) {
  return `<div class="stat"><b>${value}</b><small>${label}</small></div>`;
}
function history(q) {
  return attempts.get(q.id) ?? q.history ?? "未做";
}
function questionRows(questions, label = "题目") {
  return questions
    .map(
      (
        q,
      ) => `<div class="row"><div class="question"><small>${q.id} · ${label}</small><p>${rich(q.stem)}</p></div>
    <span>${history(q)}　${cmd("做这题", "one", q.id, "btn txt sm")}</span></div>`,
    )
    .join("");
}
function pointsPage() {
  const isMath = area === "math";
  const courses = isMath ? mathCourses : csCourses;
  const { course, point } = selected[area];
  const chapters = Object.entries(courses[course]);
  const chapter = chapters.find(([name, points]) => name === point || points.includes(point))[0];
  const questions = activeQuestions();
  const done = questions.filter((q) => history(q) !== "未做").length;
  const wrong = questions.filter((q) => history(q) === "做错").length;
  const tree = chapters
    .map(
      ([name, points]) => `<details ${name === chapter ? "open" : ""}><summary>${name}</summary>
    ${isMath ? cmd("整章练习", "point", name, "item", `aria-pressed="${name === point}"`) : ""}
    ${points.map((p) => item(p, point, "point")).join("")}</details>`,
    )
    .join("");
  // 样板掌握度是虚构的独立读数，正式页由拾星提供。
  const mastery = { 等价无穷小: "62%", 凑微分: "74%", 出栈顺序: "78%", 分页地址转换: "42%" };
  return (
    `<div class="bar">${seg(Object.keys(courses), course, "course", "课程")}</div>` +
    columns(
      tree,
      `<div class="eyebrow">${course} / ${chapter}</div><h2>${point}</h2>
    <div class="summary">${stat("做过 / 题数", done + " / " + questions.length)}${stat("上次做错", wrong)}${point === chapter ? stat("考点数", courses[course][chapter].length) : stat("考点掌握度", mastery[point] ?? "待测")}</div>
    <div class="block"><div class="bar"><h3>${point === chapter ? "按章节" : "按考点"}刷真题</h3>${isMath ? "" : seg(["选择题", "综合题"], kind, "kind", "题型")}</div>
    ${questionRows(questions, "模拟题例")}</div><div class="block">${cmd("开始练习 · " + questions.length + " 题", "practice", "", "btn pri")}</div>`,
    )
  );
}
function methodPage() {
  const m = methods[method],
    questions = bank[m.point];
  return columns(
    Object.keys(methods)
      .map((x) => item(x, method, "method"))
      .join(""),
    `<div class="eyebrow">高等数学 / 函数与极限</div><h2>${method}</h2>
    <div class="block"><h3>识别特征</h3><p class="prose">${m.cue}</p></div>
    <div class="block"><h3>方法卡 · ${m.point}</h3><ol>${m.steps.map((s) => "<li>" + s + "</li>").join("")}</ol></div>
    <div class="block"><h3>例题与变式</h3>${questionRows(questions.slice(0, 1), "例题")}${questionRows(questions.slice(1), "变式")}</div>
    <div class="block">${cmd("练这一组 · " + questions.length + " 题", "practice", "", "btn pri")}</div>`,
  );
}
function calcPage() {
  const questions = drills[drill],
    results = timing.get(drill) ?? [];
  const total = results.reduce((n, a) => n + a.seconds, 0);
  return columns(
    Object.keys(drills)
      .map((x) => item(x, drill, "drill"))
      .join(""),
    `<div class="eyebrow">限时计算</div><h2>${drill}</h2><div class="summary">${stat("题数", questions.length)}${stat("限时", "60 秒")}</div>
    <div class="block"><h3>本组首题</h3><p class="formula">${rich(questions[0].stem)}</p>
    ${cmd("开始计时", "practice", "", "btn pri")}</div>
    <div class="block"><h3>本次样板练习记录</h3><div class="summary">${stat("已答", results.length)}${stat("正确率", results.length ? Math.round((results.filter((r) => r.ok).length / results.length) * 100) + "%" : "—")}${stat("平均用时", results.length ? (total / results.length).toFixed(1) + " 秒" : "—")}</div></div>`,
  );
}
function formulaPage() {
  const f = formulaCards[formula];
  const index = Object.entries(formulaCards)
    .map(([name, c]) => `<div class="eyebrow">${c.chapter}</div>${item(name, formula, "formula")}`)
    .join("");
  return columns(
    index,
    `<div class="eyebrow">${f.chapter} / ${f.point}</div><h2>${formula}</h2>
    <div class="block"><h3>成立条件</h3><p>${f.condition}</p></div>
    <div class="block"><div class="bar"><h3>结论</h3>${cmd(covered ? "揭示结论" : "遮住结论", "cover")}</div>
    <div class="formula">${covered ? "试着写出完整公式" : tex(f.expr)}</div>
    <details><summary>推导要点</summary><p class="prose">${f.proof}</p></details></div>
    <div class="block"><h3>相关真题 · 模拟题例</h3>${questionRows(bank[f.point])}</div>`,
  );
}
function conceptPage() {
  const c = comparisons[compare];
  const missed = Object.values(comparisons).filter((x) => mistakeIds.has(x.quiz.id));
  return columns(
    Object.keys(comparisons)
      .map((x) => item(x, compare, "compare"))
      .join(""),
    `<div class="eyebrow">${c.course} / 概念辨析</div><h2>${compare}</h2>
    <div class="block"><table><thead><tr>${["对照维度", ...c.heads].map((h) => "<th>" + h + "</th>").join("")}</tr></thead>
    <tbody>${c.rows.map(([label, a, b]) => `<tr><th scope="row">${label}</th><td>${a}</td><td>${b}</td></tr>`).join("")}</tbody></table></div>
    <div class="block"><h3>易错点</h3><p class="prose">${c.trap}</p></div><div class="block">${cmd("快速自测", "practice", "", "btn pri")}</div>
    ${
      missed.length
        ? `<div class="block"><h3>本次自测错题</h3>${questionRows(
            missed.map((x) => x.quiz),
            "概念自测",
          )}</div>`
        : ""
    }`,
  );
}
const screen = {
  章节与考点: pointsPage,
  考点刷题: pointsPage,
  母题与方法: methodPage,
  计算专项: calcPage,
  公式定理: formulaPage,
  概念辨析: conceptPage,
  笔记库: () => notesPage(),
};
function render() {
  const old = document.activeElement;
  const focusKey = old?.dataset.action ? [old.dataset.action, old.dataset.value] : null;
  const navArea = area === "notes" ? "笔记" : "专项";
  const destinations = ["专项", "笔记"]
    .map((name) =>
      cmd(name, "destination", name, "", navArea === name ? 'aria-current="location"' : ""),
    )
    .join("");
  const sections =
    area === "notes"
      ? ""
      : `<div class="nav-label">${area === "math" ? "数学专项" : "408 专项"}</div>` +
        views[area]
          .map((t) => cmd(t, "view", t, "", view === t ? 'aria-current="page"' : ""))
          .join("");
  $("#nav").innerHTML = destinations + sections;
  const state = $("#state").value;
  const title = { math: "数学专项", cs: "408 专项", notes: "笔记" }[area];
  const header = `<header><div><div class="eyebrow">${area === "notes" ? "笔记" : "专项 / " + title}</div><h1>${view}</h1></div>
    ${area === "notes" ? vaultPicker() : seg(["数学", "408"], area === "math" ? "数学" : "408", "subject", "科目")}</header>`;
  const status = {
    加载中: "正在读取" + title + "…",
    空数据: area === "notes" ? "这个笔记库还没有笔记。" : "当前科目还没有专项数据。",
    出错: title + "读取失败。",
  };
  $("#content").innerHTML =
    header +
    (state === "正常"
      ? screen[view]()
      : `<div class="stack" role="status"><h3>${status[state]}</h3>${state === "出错" ? cmd("重试", "retry") : ""}</div>`);
  if (focusKey)
    [...document.querySelectorAll("button[data-action]")]
      .find((b) => b.dataset.action === focusKey[0] && b.dataset.value === focusKey[1])
      ?.focus({ preventScroll: true });
}
function openView(next) {
  view = next;
  area = Object.keys(views).find((key) => views[key].includes(view));
  if (area !== "notes") lastSpecial = view;
  $("#main").scrollTop = 0;
}
function activeQuestions() {
  if (view === "概念辨析") return [comparisons[compare].quiz];
  if (view === "母题与方法") return bank[methods[method].point];
  if (view === "计算专项") return drills[drill];
  const { course, point } = selected[area];
  const points = area === "math" ? (mathCourses[course][point] ?? [point]) : [point];
  return points
    .flatMap((key) => bank[key])
    .filter((q) => area === "math" || Boolean(q.options) === (kind === "选择题"));
}
function startExercise(questions, timed) {
  const now = Date.now();
  exercise = {
    questions,
    index: 0,
    correct: 0,
    answered: 0,
    feedback: null,
    since: now,
    deadline: timed ? now + 60000 : null,
    finished: false,
  };
  quizDialog.showModal();
  showQuestion();
}
function secondsLeft() {
  return Math.max(0, Math.ceil((exercise.deadline - Date.now()) / 1000));
}
function showQuestion() {
  const e = exercise,
    q = e.questions[e.index];
  const close = cmd("返回", "close", "", "btn sec");
  let body;
  if (e.finished) {
    body = `<h2 id="exercise-title">${e.expired ? "时间到" : "练习完成"}</h2>
      <div class="summary">${stat("已答 / 题数", e.answered + " / " + e.questions.length)}${stat("答对", e.correct)}</div>${close}`;
  } else {
    body = `<div class="bar"><small>${view} · ${e.index + 1} / ${e.questions.length}</small>
      ${e.deadline ? '<span class="n" id="timer">剩余 ' + secondsLeft() + " 秒</span>" : ""}${close}</div>
      <h2 id="exercise-title">${q.id} · ${q.options ? "选择题" : "作答"}</h2><div class="block prose">${rich(q.stem)}</div>`;
    if (e.feedback !== null) {
      body += `<div class="block stack" role="status"><h3>${e.feedback ? "答对了" : "做错了 · 正确答案 " + escapeHtml(q.answer)}</h3>
        <p>${q.explanation}</p>${!e.feedback && view === "概念辨析" ? "<p>已加入样板错题本</p>" : ""}</div>
        <div class="block">${cmd(e.index + 1 === e.questions.length ? "查看结果" : "下一题", "next", "", "btn pri")}</div>`;
    } else {
      body += `<form id="answer-form" class="block quiz-form">${
        q.options
          ? q.options
              .map(
                (o, i) =>
                  `<label class="option"><input type="radio" name="answer" required value="${escapeHtml(o)}"> ${String.fromCharCode(65 + i)}. ${escapeHtml(o)}</label>`,
              )
              .join("")
          : '<label>答案 <input class="input" name="answer" autocomplete="off" required></label>'
      }
        <div><button class="btn pri">提交答案</button></div></form>`;
    }
  }
  $("#exercise-content").innerHTML = body;
  (
    quizDialog.querySelector("input") ??
    quizDialog.querySelector(".pri") ??
    quizDialog.querySelector("button")
  ).focus();
}
function expireIfDue() {
  if (!exercise?.deadline || exercise.finished || secondsLeft() > 0) return false;
  exercise.finished = true;
  exercise.expired = true;
  showQuestion();
  return true;
}
setInterval(() => {
  if (exercise?.deadline && !exercise.finished && !expireIfDue())
    $("#timer").textContent = "剩余 " + secondsLeft() + " 秒";
}, 250);
quizDialog.addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (expireIfDue() || exercise.finished || exercise.feedback !== null) return;
  const q = exercise.questions[exercise.index];
  const raw = new FormData(ev.target).get("answer").trim().normalize("NFKC").replace("−", "-");
  const ok = q.options ? raw === q.answer : raw !== "" && Number(raw) === Number(q.answer);
  exercise.feedback = ok;
  exercise.correct += Number(ok);
  exercise.answered++;
  attempts.set(q.id, ok ? "做对" : "做错");
  if (!ok && view === "概念辨析") mistakeIds.add(q.id);
  if (exercise.deadline) {
    const results = timing.get(drill) ?? [];
    results.push({ ok, seconds: (Date.now() - exercise.since) / 1000 });
    timing.set(drill, results);
  }
  showQuestion();
});
quizDialog.addEventListener("close", () => {
  if (!quizDialog.open) {
    exercise = null;
    render();
  }
});
document.addEventListener("click", (ev) => {
  const button = ev.target.closest("button[data-action]");
  if (!button) return;
  const action = button.dataset.action,
    value = button.dataset.value;
  switch (action) {
    case "destination":
      openView(value === "笔记" ? "笔记库" : lastSpecial);
      break;
    case "view":
      openView(value);
      break;
    case "subject":
      openView(views[value === "数学" ? "math" : "cs"][0]);
      break;
    case "retry":
      $("#state").value = "正常";
      break;
    case "course": {
      const chapters = (area === "math" ? mathCourses : csCourses)[value];
      selected[area] = { course: value, point: Object.values(chapters)[0][0] };
      break;
    }
    case "point":
      selected[area].point = value;
      break;
    case "kind":
      kind = value;
      break;
    case "method":
      method = value;
      break;
    case "drill":
      drill = value;
      break;
    case "formula":
      formula = value;
      break;
    case "cover":
      covered = !covered;
      break;
    case "compare":
      compare = value;
      break;
    case "practice":
      startExercise(activeQuestions(), view === "计算专项");
      return;
    case "one": {
      const all = [...Object.values(bank).flat(), ...Object.values(comparisons).map((x) => x.quiz)];
      startExercise([all.find((q) => q.id === value)], false);
      return;
    }
    case "close":
      quizDialog.close();
      return;
    case "next":
      if (expireIfDue() || exercise.finished || exercise.feedback === null) return;
      if (exercise.index + 1 === exercise.questions.length) exercise.finished = true;
      else {
        exercise.index++;
        exercise.feedback = null;
        exercise.since = Date.now();
      }
      showQuestion();
      return;
    default:
      if (!handleNoteAction(action, value)) return;
  }
  render();
  if (action === "new-note" || action === "rename-note") $("#note-name").focus();
});
$("#state").addEventListener("change", render);
$("#theme").addEventListener("change", (e) => {
  document.documentElement.dataset.theme = e.target.value;
});
document.addEventListener("DOMContentLoaded", render);
