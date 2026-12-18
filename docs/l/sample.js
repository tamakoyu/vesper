const $ = (selector) => document.querySelector(selector);
const root = document.documentElement;
const head = $(".chead"),
  feed = $(".msgs-in"),
  bottom = $("#bottom"),
  edit = $("#edit");
const escapeText = (text) =>
  String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const me = (text) => `<div class="m me"><div class="bub">${escapeText(text)}</div></div>`;
const ai = (phase, text) =>
  `<div class="m ai"><div class="who">夕星 · ${phase}</div><div class="rich">${text}</div></div>`;
const svg = (
  path,
  size = 16,
  weight = 1.3,
) => `<svg viewBox="0 0 16 16" width="${size}" height="${size}" aria-hidden="true">
  <path d="${path}" fill="none" stroke="currentColor" stroke-width="${weight}" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const panel = (x) => svg("M3.75 2.75h8.5q2 0 2 2v6.5q0 2-2 2h-8.5q-2 0-2-2v-6.5q0-2 2-2M" + x + " 3v10");
const clock = (seconds) => {
  const pad = (n) => String(n).padStart(2, "0");
  const h = Math.floor(seconds / 3600),
    m = Math.floor(seconds / 60) % 60;
  return (h ? h + ":" + pad(m) : m) + ":" + pad(seconds % 60);
};

function nav(off) {
  $(".app").classList.toggle("nav-off", off);
  $(".nav").hidden = off;
  $(".nav-show").hidden = !off;
}
for (const b of document.querySelectorAll(".brand button,.nav-show")) {
  b.innerHTML = panel(6);
  b.onclick = () => {
    nav(!$(".nav").hidden);
    $($(".nav").hidden ? ".nav-show" : ".brand button").focus();
  };
}
$(".search").oninput = (e) => {
  for (const a of document.querySelectorAll(".si")) a.hidden = !a.textContent.includes(e.target.value);
};
addEventListener("message", (e) => {
  if (e.source !== parent || !e.data) return;
  const { theme, size, scene } = e.data;
  if (["yuzutsu", "yumebanchi", "sparkle"].includes(theme)) root.dataset.theme = theme;
  if (size && root.dataset.size !== size) {
    root.dataset.size = size;
    root.dataset.device = size === "ipad" ? "ipad" : "desktop";
    nav(size === "ipad");
    const pick = $('input[type="file"]');
    if (pick) pick.accept = size === "ipad" ? "image/*" : "image/*,.txt,.md,.csv";
  }
  if (scene) show(scene);
});

let plan, rows, locked, pending, chosen, openRow, previous, settled, running, elapsed, timerId, loadId;
let releaseFiles = () => {};
function reset() {
  closeRoute();
  clearInterval(loadId);
  clearInterval(timerId);
  releaseFiles();
  if (edit.open) edit.close();
  feed.replaceChildren();
  head.replaceChildren();
  bottom.replaceChildren();
  bottom.className = "";
  bottom.ondrop = bottom.ondragover = null;
  $(".msgs").scrollTop = 0;
  $(".sess").className = "sess no-side";
  openRow = null;
  running = false;
}
function composer(host, send, draft = "", supplement = false) {
  releaseFiles();
  const files = [];
  releaseFiles = () =>
    files.splice(0).forEach((f) => {
      if (f.url) URL.revokeObjectURL(f.url);
    });
  host.replaceChildren($("#composer").content.cloneNode(true));
  const input = host.querySelector("textarea"),
    ret = host.querySelector(".ret");
  const pick = host.querySelector("input"),
    tray = host.querySelector(".tray");
  if (root.dataset.device === "ipad") pick.accept = "image/*";
  if (supplement) input.setAttribute("aria-label", "补充一句");
  input.value = draft;
  const ready = () => {
    ret.disabled = !input.value.trim() && !files.length;
    ret.classList.toggle("on", !ret.disabled);
  };
  function renderTray() {
    tray.hidden = !files.length;
    tray.replaceChildren();
    for (const f of files) {
      const item = document.createElement("span");
      item.className = f.url ? "tray-img" : "fchip";
      item.innerHTML = f.url ? '<img alt="">' : '<span class="nm"></span>';
      if (f.url) item.firstChild.src = f.url;
      else item.firstChild.textContent = f.name;
      const remove = document.createElement("button");
      remove.className = "x";
      remove.textContent = "×";
      remove.setAttribute("aria-label", "去掉附件 " + f.name);
      remove.onclick = () => {
        files.splice(files.indexOf(f), 1);
        if (f.url) URL.revokeObjectURL(f.url);
        renderTray();
        input.focus();
      };
      item.append(remove);
      tray.append(item);
    }
    ready();
  }
  function add(list) {
    for (const f of list)
      files.push({ name: f.name, url: f.type.startsWith("image/") ? URL.createObjectURL(f) : "" });
    renderTray();
  }
  host.querySelector(".add-btn").onclick = () => pick.click();
  pick.onchange = () => {
    add(pick.files);
    pick.value = "";
  };
  input.onpaste = (e) => {
    if (e.clipboardData.files.length) {
      e.preventDefault();
      add(e.clipboardData.files);
    }
  };
  host.ondragover = (e) => e.preventDefault();
  host.ondrop = (e) => {
    e.preventDefault();
    add(e.dataTransfer.files);
  };
  input.oninput = ready;
  ret.onclick = () => {
    if (!ret.disabled)
      send(
        input.value.trim(),
        files.map((f) => f.name),
      );
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      ret.click();
    }
    if (e.key === "Escape" && supplement) dock();
  };
  ready();
  if (supplement) input.focus();
}

const routes = [
  { name: "从头开始", mode: "auto" },
  { name: "变上限积分", mode: "learn", known: 4 },
  { name: "定积分", mode: "review", known: 3 },
];
function resumeDetail(r) {
  const scope = topics[r.name].slice(r.known);
  const { total } = estimate(newPlan(r.mode, { scope }), []);
  const rounded = Math.round(total / 5) * 5;
  const time = rounded < 60 ? duration(rounded) : duration(rounded).replace("分钟", "分");
  return `<small>已会 ${r.known} / ${topics[r.name].length} · 还要约 ${time}</small>`;
}
function entry(index, empty) {
  reset();
  plan = null;
  const route = routes[index];
  let mode = route.mode;
  head.innerHTML =
    '<div class="r1"><h1>新会话</h1><span class="sp"></span><div class="head-acts"></div></div><div class="meta study-setup-meta" data-desktop><span>主模型 夕星</span></div>';
  const choices = routes
    .map(
      (r, i) =>
        `<button class="study-entry-route" aria-pressed="${index === i}" data-route="${i}"><b>${r.name}</b>
      ${i ? resumeDetail(r) : ""}</button>`,
    )
    .join("");
  const options = [["auto", { name: "智能判断" }], ...Object.entries(modes)]
    .map(([id, m]) => option("mode", id, m.name, id === mode))
    .join("");
  feed.innerHTML = `<div class="conv-empty new-study-entry"><h2>开始一个学习会话</h2>
    ${
      empty
        ? ""
        : `<fieldset class="study-setup-row"><legend class="study-setup-label">学习内容</legend>
      <div class="study-entry-routes">${choices}</div></fieldset>`
    }
    <div class="study-setup-optionset">${field("学习情况", options, "mode-line")}</div>
  </div>`;
  feed.querySelectorAll("[data-route]").forEach(
    (b) =>
      (b.onclick = () => {
        if (+b.dataset.route !== index) entry(+b.dataset.route, false);
        $('[data-route="' + b.dataset.route + '"]').focus();
      }),
  );
  feed.querySelectorAll("[data-mode]").forEach(
    (b) =>
      (b.onclick = () => {
        mode = mode === b.dataset.mode ? "auto" : b.dataset.mode;
        feed
          .querySelectorAll("[data-mode]")
          .forEach((el) => el.setAttribute("aria-pressed", el.dataset.mode === mode));
      }),
  );
  bottom.className = "composer study-entry-composer";
  composer(bottom, (text, files) => opening(mode, text, files, index), index ? "接着学" + route.name : "");
}

// 开场白只匹配样板示例。文件留在本地，仅用文件名演示交卷。
function opening(mode, text, files = [], index = 0) {
  const onlyTest = /只.*(测|摸底)|测.*水平/.test(text);
  const intent =
    onlyTest || /复习|查漏|学过了/.test(text)
      ? "review"
      : /批改|判卷|打分|讲评/.test(text)
        ? "grade"
        : /只讲|这道|怎么做|题目讲解/.test(text)
          ? "explain"
          : /专项|出.{0,4}道|练习/.test(text)
            ? "drill"
            : /拔高|难题|综合题/.test(text)
              ? "advanced"
              : /从零|带我学|按笔记/.test(text)
                ? "learn"
                : null;
  if (mode !== "auto" && intent && intent !== mode) {
    reset();
    head.innerHTML = '<div class="r1"><h1>新会话</h1></div>';
    feed.innerHTML =
      me(text) +
      `<section class="ctl"><div class="ctl-h"><b>学习情况</b></div>
      <div class="ctl-b"><span class="q">这次想怎么学？</span><fieldset class="ask-row">
        <button class="btn pri sm" data-intent="${mode}">${modes[mode].name}</button>
        <button class="chip" data-intent="${intent}">${onlyTest ? "只做摸底" : modes[intent].name}</button>
      </fieldset></div></section>`;
    feed.querySelectorAll("[data-intent]").forEach((b) => (b.onclick = () => proceed(b.dataset.intent)));
    $("[data-intent]").focus();
    return;
  }
  proceed(mode === "auto" ? intent || (files.length ? "grade" : "learn") : mode);

  function proceed(key) {
    const p = newPlan(key, { text: [text, ...files].filter(Boolean).join("\n") });
    if (key === "learn" || key === "review") {
      const topic = Object.keys(topics).find((name) => text.includes(name)) || p.topic;
      const resume = index && text.startsWith("接着学" + routes[index].name);
      p.topic = topic;
      p.scope = topics[topic].slice(resume ? routes[index].known : 0);
    }
    const depth = modes[key].labels.findIndex((name) => text.includes(name));
    if (depth >= 0) p.depth = depth;
    if (key === "review" && /全面摸底/.test(text)) p.probe = 2;
    if (key === "review" && /直接复习/.test(text)) p.probe = 0;
    const time = text.match(/(\d+)\s*(分钟|小时)/);
    if (/不限/.test(text)) p.minutes = null;
    else if (time && +time[1]) p.minutes = +time[1] * (time[2] === "小时" ? 60 : 1);
    else if (/半小时/.test(text)) p.minutes = 30;
    else if (/[二两]小时/.test(text)) p.minutes = 120;
    else if (/一小时/.test(text)) p.minutes = 60;
    p.custom = p.minutes !== null && ![30, 60, 120].includes(p.minutes);
    if (onlyTest && key === "review") {
      p.probe = 2;
      p.testOnly = true;
    }
    const count = Number(text.match(/(\d+)\s*道/)?.[1]);
    if (count && count <= 999) p.count = count;
    const skip = (key === "grade" && /只批改/.test(text)) || (key === "explain" && /只讲/.test(text));
    if (skip) p.depth = 0;
    p.skipCard = skip;
    begin(p, skip || /直接开始/.test(text) || p.testOnly);
  }
}

function currentPhase() {
  if (settled) return "结算";
  if (plan.mode === "grade") return "批改";
  if (!locked) return "";
  if (plan.mode === "review" && chosen.tests) return "测底";
  return ["drill", "advanced"].includes(plan.mode) ? "练习" : "讲解";
}
function timer() {
  const b = $(".study-timer");
  if (!b) return;
  const target = plan.minutes;
  const left = target === null ? Infinity : target * 60 - elapsed;
  const time =
    left <= 600
      ? "还有 " + Math.ceil(left / 60) + " 分"
      : clock(elapsed) + (target === null ? "" : " / " + duration(target).replace("分钟", "分"));
  b.title = running ? "暂停计时" : "继续计时";
  b.setAttribute("aria-pressed", running);
  b.setAttribute("aria-label", (running ? time : "已学 " + clock(elapsed)) + "，" + b.title);
  b.innerHTML =
    (running ? svg("M5.5 3.5v9M10.5 3.5v9", 14, 1.5) : svg("M5 3.2v9.6l7.6-4.8z", 14, 1.4)) +
    "<span>" +
    (running ? time : "已暂停 · " + clock(elapsed)) +
    "</span>";
}
function header() {
  const track = phases(plan);
  const phase = currentPhase();
  const active = locked && !settled;
  const shown = locked ? headline(plan) : "数学一 · " + modes[plan.mode].name;
  const steps = track
    .map((name, i) => {
      const cur = name === phase;
      return `<li class="${cur ? "cur" : i < track.indexOf(phase) ? "done" : ""}" ${cur ? 'aria-current="step"' : ""}>${name}</li>`;
    })
    .join("");
  const settle = locked
    ? `<button class="hbtn${settled ? " done" : ""}" data-action="settle" aria-disabled="${settled}">
    ${svg("M8 2.2l1.75 3.6 3.95.55-2.87 2.77.7 3.93L8 11.2l-3.53 1.85.7-3.93L2.3 6.35l3.95-.55z")}${settled ? "已结算" : "结算"}</button>`
    : "";
  const progress =
    active && ["learn", "review"].includes(plan.mode)
      ? `<button class="diagnosis-progress" data-action="route" title="查看学习路线">
      <span class="diagnosis-progress-label"><span>${phase === "测底" ? "第 1 题 · 约 " + chosen.tests + " 题" : "这次 " + plan.completed + " / " + (plan.completed + chosen.now) + " 个点"}</span></span>
      <span class="diagnosis-progress-track" aria-hidden="true"><span style="width:${(100 * plan.completed) / (plan.completed + chosen.now)}%"></span></span>
    </button>`
      : "";
  $(".sess").className = "sess side-off";
  head.innerHTML = `<div class="r1"><h1>${plan.topic}</h1><span class="sp"></span>
    <div class="head-acts">
      <span class="ctx-head"><span class="hbtn ctx-ring"><svg viewBox="0 0 18 18" width="16" height="16" aria-hidden="true">
        <circle class="trk" cx="9" cy="9" r="7"/><circle class="val" cx="9" cy="9" r="7" stroke-dasharray="44" stroke-dashoffset="39"/>
      </svg><span class="n">12%</span></span></span>
      <span class="hbtn" data-desktop>${svg("M4 1.9h5.2L12.4 5v9.1H4z M9.1 2v3.1h3.2M6 8.2h4.3M6 10.9h3")}整理到笔记</span>
      ${settle}<span class="head-sep side-toggle"></span>
      <button class="hbtn side-toggle" data-action="route" aria-expanded="false">${panel(10)}${phase === "测底" ? "路线" : "计划图"}</button>
    </div></div>
    <div class="meta study-setup-meta">
      ${active ? `<button class="study-setup-trigger" aria-haspopup="dialog" data-action="edit">${shown}</button>` : "<span>" + shown + "</span>"}
      <span data-desktop>主模型 夕星</span>
    </div>
    <ol class="phases" aria-label="会话阶段">${steps}</ol>
    ${active ? `<div class="study-line">${progress}<button class="study-timer" data-action="timer"></button></div>` : ""}`;
  timer();
}

function refreshTrack() {
  closeRoute();
  const track = Array.from(document.querySelectorAll(".phases li"), (el) => el.textContent);
  if (track.join() !== phases(plan).join()) header();
}
function closeRoute() {
  $(".rside")?.remove();
  $(".sess").classList.add("side-off");
  const toggle = $(".hbtn.side-toggle");
  toggle?.setAttribute("aria-expanded", "false");
}
function routePane() {
  if ($(".rside")) return closeRoute();
  const est = locked ? chosen : estimate(plan, rows);
  const points = est.tasks.map(
    (
      t,
      i,
    ) => `<li class="rt-point ${i < plan.completed ? "known" : i >= plan.completed + est.now ? "later" : ""}">
    <span><span class="rt-dot">${i < plan.completed ? "✓" : ""}</span><span class="rt-name">${t.title}</span></span></li>`,
  );
  const cut = plan.completed + est.now;
  const branch = (name, list) =>
    list.length
      ? `<li class="rt-branch"><div class="rt-leaf">${name}</div>
    <ul class="rt-points">${list.join("")}</ul></li>`
      : "";
  $(".sess").classList.remove("side-off");
  $(".hbtn.side-toggle").setAttribute("aria-expanded", "true");
  $(".sess").insertAdjacentHTML(
    "beforeend",
    `<aside class="rside open" aria-label="右栏">
    <div class="tabs"><span>路线</span><span class="sp"></span><button class="icon-btn" data-action="closeRoute" aria-label="收起右栏">${panel(10)}</button></div>
    <div class="body diagnosis-pane"><div class="route-tree"><div class="rt-root">${plan.topic}</div>
      <ul class="rt-branches">${branch("这次", points.slice(0, cut))}${branch("以后", points.slice(cut))}</ul>
    </div></div></aside>`,
  );
  $(".rside button").focus();
}

function show(scene) {
  previous = null;
  if (["new", "empty", "resume"].includes(scene)) return entry(scene === "resume" ? 1 : 0, scene === "empty");
  if (scene === "conflict") return opening("learn", "行列式我只想测一下。");
  if (scene === "today")
    return begin(
      newPlan("review", { text: "今天复习定积分的换元法和分部积分。", scope: ["变量代换", "分部积分"] }),
    );
  if (scene === "direct") return opening("auto", "按笔记带我学行列式，直接开始。");
  if (scene === "onlyTest") return opening("review", "定积分只做摸底。");
  if (scene === "onlyExplain") return opening("explain", "只讲这道定积分题。");
  if (scene === "onlyGrade") return opening("grade", "这份卷子只批改。");
  if (scene === "short") return begin(newPlan("learn", { minutes: 5, custom: true }));
  if (scene === "active" || scene === "paper" || scene === "back") {
    const active = newPlan("learn", { completed: 2, used: 1920 });
    if (scene === "active") return begin(active, true);
    previous = { plan: active, chosen: estimate(active, []), elapsed: 1920, running: true };
    return begin(
      newPlan("grade", { text: "刚做完一份定积分小测，先帮我批改。", depth: scene === "back" ? 0 : 1 }),
      scene === "back",
    );
  }
  if (["error", "loading", "offline"].includes(scene)) return begin(newPlan("learn"), false, scene);
  if (Object.hasOwn(modes, scene)) begin(newPlan(scene));
}
function begin(p, direct = false, state = "ready") {
  reset();
  plan = p;
  rows = paperRows();
  elapsed = p.used;
  chosen = null;
  locked = settled = false;
  pending = state;
  if (direct) {
    const est = estimate(p, rows);
    if (est.now || isScoreOnly(p)) return confirmPlan(p, est);
  }
  render();
}
function confirmPlan(p, est) {
  const adjusting = edit.open;
  if (adjusting) edit.close();
  plan = p;
  chosen = est;
  locked = true;
  settled = isScoreOnly(plan);
  running = !settled && (!adjusting || running);
  openRow = null;
  if (plan.mode === "grade") {
    const selected = gradeSelection(plan, rows);
    const shown = est.tasks.slice(0, est.now).map((t) => t.title);
    for (const r of selected) {
      const name = plan.byCause ? (r.tone === "ok" ? "正确题" : r.reason) : "第 " + r.no + " 题";
      if (shown.includes(name)) r.explained = true;
    }
  }
  clearInterval(timerId);
  if (!settled)
    timerId = setInterval(() => {
      if (!running || edit.open) return;
      elapsed++;
      if (plan.minutes !== null && elapsed >= plan.minutes * 60) running = false;
      timer();
    }, 1000);
  closeRoute();
  render();
  $(".study-setup-trigger")?.focus({ preventScroll: true });
  if (!adjusting)
    $(".msgs").scrollTop =
      plan.mode === "grade" && (!isScoreOnly(plan) || previous) ? $(".msgs").scrollHeight : 0;
}

function load() {
  clearInterval(loadId);
  bottom.className = "dock";
  bottom.innerHTML =
    '<button class="say" data-action="stop"><svg viewBox="0 0 16 16" width="16" height="16"><rect x="4.5" y="4.5" width="7" height="7" rx="1.5" fill="currentColor"/></svg>停止</button>';
  let seconds = 0;
  const status = $(".load-state");
  loadId = setInterval(() => {
    seconds++;
    if (seconds >= 7) {
      clearInterval(loadId);
      pending = "ready";
      render();
    } else if (seconds >= 2) {
      const step = Math.floor(seconds / 2);
      status.textContent =
        ["", "读取笔记", "核对考点", "估算用时"][step] + " · " + step + " / 3 · " + seconds + " 秒";
    }
  }, 1000);
}
function dock() {
  releaseFiles();
  bottom.className = "dock";
  bottom.innerHTML =
    locked && !settled && !$(".opts:not(.answered)")
      ? `<button class="say" data-action="say">${svg("M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v5a1.5 1.5 0 0 1-1.5 1.5H7l-3 2.5V11A1.5 1.5 0 0 1 3 9.5z", 14, 1.2)}补充一句</button>`
      : "";
}
function supplement() {
  bottom.className = "dock open";
  bottom.innerHTML = '<div class="composer"></div>';
  composer(
    $(".dock .composer"),
    (text, files) => {
      if (plan.mode !== "grade" && (files.length || /批改|试卷|卷子|打分/.test(text))) {
        previous = { plan, chosen, elapsed, running };
        begin(
          newPlan("grade", {
            text: [text, ...files].filter(Boolean).join("\n"),
            depth: /只批改/.test(text) ? 0 : 1,
          }),
          /只批改/.test(text),
        );
      } else {
        feed.insertAdjacentHTML("beforeend", me([text, ...files].join("\n")));
        dock();
        $(".msgs").scrollTop = $(".msgs").scrollHeight;
      }
    },
    "",
    true,
  );
}

function question() {
  const advanced = plan.mode === "advanced";
  const stem = advanced
    ? "设 f(x) + f(1 − x) = 6，求 f 在 [0, 1] 上的定积分。"
    : "计算 ∫₀¹ 2x dx，令 u = x²，换元后的积分区间是？";
  const options = advanced ? ["1", "3", "6", "12"] : ["[−1, 1]", "[0, 1]", "[0, 2]", "[1, 0]"];
  const answer = plan.answer;
  const skipped = answer === "skip" || (settled && !answer);
  const buttons = [...options, ...(answer && answer !== "?" ? [] : ["不会"])]
    .map((text, i) => {
      const key = "ABCD?"[i],
        mine = key === answer,
        right = answer && key === "B";
      const mark = right
        ? mine
          ? "✓ 对"
          : "✓ 正确答案"
        : mine
          ? key === "?"
            ? "没作答"
            : "✗ 你的答案"
          : "";
      return `<button class="opt${mine ? " pick" : ""}${right ? " right" : mine && key !== "?" ? " wrong" : ""}" data-answer="${key}"
      aria-pressed="${mine}" ${answer ? 'aria-disabled="true"' : ""}>
      <span class="l">${key === "?" ? "" : key}</span><span>${text}</span><span class="r">${mark}</span></button>`;
    })
    .join("");
  const thinking = answer
    ? plan.thinking
      ? `<div class="cfield done"><span class="lb">思路</span>
    <span class="txt">${escapeText(plan.thinking)}</span></div>`
      : ""
    : `<label class="cfield"><span class="lb">思路</span><textarea rows="1" aria-label="思路">${escapeText(plan.thinking || "")}</textarea>
      <button class="ret" aria-label="白板手写" title="白板手写（打草稿）" data-desktop aria-disabled="true">${svg("M10.5 2.5l3 3L6 13H3v-3z", 15)}</button></label>`;
  const result =
    answer === "B"
      ? '<span class="vd ok">✓ 答对</span><span>已记一条作答</span>'
      : `<span class="vd bad">✗ ${answer === "?" ? "不会" : "答错"}</span><span>已记一条作答 · 已进错题本</span>`;
  return `<div class="qcard"><section class="ctl" aria-label="选择题">
    <div class="ctl-h"><b>选择题</b><span>合成练习 · 第 1 题</span></div>
    <div class="ctl-b"><span class="q">${stem}</span>
      ${skipped ? "" : `<fieldset class="opts${answer ? " answered" : ""}" aria-label="选项">${buttons}</fieldset>${thinking}`}
    </div>
    <div class="ctl-f">${
      skipped
        ? answer
          ? "已经会了，跳过"
          : "这道题没有作答"
        : answer
          ? result
          : '<button class="btn txt sm" data-answer="skip">已经会了，下一个</button><span class="sp"></span><button class="btn pri sm" data-ipad aria-disabled="true">纸上作答</button>'
    }
    </div></section></div>`;
}

function lesson() {
  if (plan.mode === "grade") {
    const selected = rows.filter((r) => r.explained);
    const groups = new Map();
    for (const r of selected) {
      const key = plan.byCause ? (r.tone === "ok" ? "正确题" : r.reason) : "";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push("<p><strong>第 " + r.no + " 题</strong>　" + r.detail + "</p>");
    }
    const notes = [...groups]
      .map(([name, texts]) => (name ? "<h3>" + name + "</h3>" : "") + texts.join(""))
      .join("");
    return notes ? ai("批改", notes) : "";
  }
  if (["drill", "advanced"].includes(plan.mode) || chosen.tests) return question();
  if (plan.mode === "explain")
    return ai(
      "讲解",
      "你已经令 u = x²，接下来看积分限。x 从 0 走到 1 时，u 也从 0 走到 1。把 2x dx 换成 du，积分就等于 1。",
    );
  const topic = chosen.tasks[plan.completed]?.title;
  const text =
    {
      二阶行列式:
        "先看两条对角线。主对角线的乘积减去副对角线的乘积，就是二阶行列式的值。第一行是 1、2，第二行是 3、4，算出来就是 1 × 4 − 2 × 3 = −2。",
      排列与逆序数: "看排列 3、1、2。3 比后面的 1 和 2 都大，贡献两个逆序。1 比 2 小，所以逆序数是 2。",
      奇偶性: "把积分区间关于原点对折。奇函数两侧的积分正好抵消，偶函数两侧的积分相等。",
      变量代换: "令 u = x²，微分变成 du = 2x dx。换元时，积分的上下限也要代入 u = x²。",
      几何意义: "曲线在横轴上方的面积取正，下方的面积取负。两部分相加，就是这个区间上的定积分。",
    }[topic] ||
    (plan.topic === "行列式"
      ? "交换行列式的两行，行列式变号。再交换一次，就回到原来的值。"
      : "把积分拆成两段，分界点取在被积函数改变符号的地方。");
  return ai("讲解", "<h3>" + topic + "</h3><p>" + text + "</p>");
}

function drawTable(focus) {
  $("#paper").innerHTML = grading(rows, openRow, locked);
  if (focus) $(focus)?.focus({ preventScroll: true });
}
function render() {
  closeRoute();
  header();
  bottom.replaceChildren();
  bottom.className = "";
  const paused = previous
    ? `<div class="phase-sw"><span>${previous.plan.topic} · 已暂停 · ${clock(previous.elapsed)}</span></div>`
    : "";
  feed.innerHTML = paused + me(plan.text);
  if (pending !== "ready") {
    if (pending === "loading") {
      feed.insertAdjacentHTML("beforeend", '<div class="tool load-state" role="status">正在安排学习…</div>');
      load();
    } else {
      const [message, action] = {
        error: ["未能读取笔记", "重试"],
        offline: ["连接已断开", "重新连接"],
        stopped: ["已停止", "重试"],
      }[pending];
      feed.insertAdjacentHTML(
        "beforeend",
        `<div role="alert" class="notice">${message}<button class="btn sec sm" data-action="retry">${action}</button></div>`,
      );
    }
    return;
  }
  if (plan.mode === "grade") {
    feed.insertAdjacentHTML("beforeend", '<div id="paper"></div>');
    drawTable();
  }
  if (!locked) {
    feed.insertAdjacentHTML(
      "beforeend",
      '<section class="ctl arrangement" id="card" aria-label="学习安排"></section>',
    );
    mountCard($("#card"), plan, rows, false, confirmPlan);
    return;
  }
  feed.insertAdjacentHTML("beforeend", (plan.skipCard ? "" : readOnly(plan, chosen)) + lesson());
  if (settled) {
    const summary =
      plan.mode === "grade" ? "定积分小测 · 批改完成" : plan.topic + " · 本次已学 " + clock(elapsed);
    feed.insertAdjacentHTML("beforeend", ai("结算", summary));
    if (previous)
      feed.insertAdjacentHTML(
        "beforeend",
        `<div class="resume-line">
      <span>${previous.plan.topic} · 已学 ${clock(previous.elapsed)}</span><button class="btn sec" data-action="return">接回原进度</button></div>`,
      );
  }
  dock();
}
function revise() {
  closeRoute();
  if ($(".qcard textarea")) plan.thinking = $(".qcard textarea").value;
  const draft = structuredClone(plan);
  draft.current = plan.mode === "learn" ? chosen.tasks[plan.completed]?.title : "";
  draft.skipCard = false;
  draft.used = elapsed;
  mountCard(edit, draft, rows, true, confirmPlan);
  edit.showModal();
  edit.scrollTop = 0;
  edit
    .querySelector('.tier[aria-pressed="true"], [data-probe][aria-pressed="true"]')
    ?.focus({ preventScroll: true });
}
edit.className = "arrangement";
edit.addEventListener("click", (e) => {
  if (e.target !== edit) return;
  const rect = edit.getBoundingClientRect();
  if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom)
    edit.close();
});
edit.onclose = () => {
  edit.replaceChildren();
  $(".study-setup-trigger")?.focus({ preventScroll: true });
};
function restore() {
  const saved = previous;
  previous = null;
  reset();
  elapsed = saved.elapsed;
  confirmPlan(saved.plan, saved.chosen);
  running = saved.running;
  timer();
}
function correct(tone, score) {
  const r = rows[openRow - 1];
  if (tone && (tone !== r.tone || score !== undefined)) {
    r.tone = tone;
    r.corrected = true;
    r.score = tone === "ok" ? r.max : tone === "bad" ? 0 : (score ?? null);
    if (tone === "ok") r.explained = false;
    if (!locked) mountCard($("#card"), plan, rows, false, confirmPlan);
  }
  const no = openRow;
  openRow = null;
  drawTable('[data-result="' + no + '"]');
}
feed.onsubmit = (e) => {
  if (!e.target.matches(".score-edit")) return;
  e.preventDefault();
  correct("half", e.target.querySelector("input").valueAsNumber);
};
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || edit.open) return;
  if ($(".rside")) {
    closeRoute();
    $(".hbtn.side-toggle").focus();
  } else if (openRow) correct();
});
document.addEventListener("click", (e) => {
  const b = e.target.closest("button,a");
  if (!b || b.getAttribute("aria-disabled") === "true" || edit.contains(b)) return;
  const data = b.dataset;
  if (data.scene) {
    e.preventDefault();
    show(data.scene);
    return;
  }
  if (e.composedPath().includes($("#card"))) return;
  if (data.result) {
    if (openRow === +data.result) return correct();
    openRow = +data.result;
    drawTable('.rj [aria-pressed="true"]');
    return;
  }
  if (data.correct) return correct(data.correct);
  if (data.talk || data.from) {
    plan.depth = 1;
    plan.selected = data.talk
      ? [+data.talk]
      : rows.filter((r) => r.no >= +data.from && r.tone !== "ok").map((r) => r.no);
    plan.byCause = false;
    openRow = null;
    drawTable();
    mountCard($("#card"), plan, rows, false, confirmPlan);
    $("#card").scrollIntoView({ block: "nearest" });
    $('#card [data-action="confirm"]').focus();
    return;
  }
  if (data.answer && !plan.answer && !settled) {
    plan.thinking = $(".qcard textarea")?.value;
    plan.answer = data.answer;
    $(".qcard").outerHTML = question();
    dock();
    $(".say")?.focus({ preventScroll: true });
    return;
  }
  switch (data.action) {
    case "unpick":
      correct();
      break;
    case "edit":
      revise();
      break;
    case "route":
      routePane();
      break;
    case "closeRoute":
      closeRoute();
      $(".hbtn.side-toggle").focus();
      break;
    case "timer":
      if (plan.minutes !== null && elapsed >= plan.minutes * 60) revise();
      else {
        running = !running;
        timer();
      }
      break;
    case "stop":
      clearInterval(loadId);
      pending = "stopped";
      render();
      break;
    case "retry":
      pending = pending === "offline" ? "ready" : "loading";
      render();
      break;
    case "say":
      supplement();
      break;
    case "settle":
      settled = true;
      clearInterval(timerId);
      running = false;
      render();
      $(".msgs").scrollTop = $(".msgs").scrollHeight;
      $('[data-action="return"]')?.focus();
      break;
    case "return":
      restore();
      break;
  }
});
show("new");
