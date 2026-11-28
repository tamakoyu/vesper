// iPad 样板的交互。外壳照 shell.tsx（只留四个功能），列表照 practice.tsx 的 .resume / .hist.sets，
// 选项照 AnswerInput 的 .opts / .opt。全屏作答是新的，实现时照这里搬进 practice.tsx 和 ink-board.tsx。
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const kx = (t, d) => katex.renderToString(t, { throwOnError: false, displayMode: d, output: "html" });
  const tex = (s) =>
    String(s)
      .split(/(\$\$[\s\S]+?\$\$|\$[^$\n]+?\$)/)
      .map((p, i) => (i % 2 ? (p.startsWith("$$") ? kx(p.slice(2, -2), true) : kx(p.slice(1, -1))) : esc(p)))
      .join("");
  const mm = (s) => {
    const h = Math.floor(s / 3600);
    const m = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
    const ss = String(s % 60).padStart(2, "0");
    return h ? `${h}:${m}:${ss}` : `${m}:${ss}`;
  };

  /* ───────── 虚构数据 ───────── */
  const FIG = `data:image/svg+xml,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="140" viewBox="0 0 240 140"><g fill="none" stroke="#666" stroke-width="1.2"><path d="M20 120H225M30 130V12"/><path d="M30 110C70 108 90 30 130 34S190 100 220 22"/></g><text x="214" y="134" font-size="11" fill="#666">x</text><text x="16" y="20" font-size="11" fill="#666">y</text></svg>',
  )}`;
  const Q = [
    { type: "单选题", score: 5, stem: "当 $x\\to0$ 时，$e^{x}-1-x$ 与 $x^k$ 是同阶无穷小，则 $k=$", opts: [["A", "$1$"], ["B", "$2$"], ["C", "$3$"], ["D", "$4$"]] },
    { type: "单选题", score: 5, stem: "设 $A$ 为 3 阶矩阵，$|A|=2$，则 $|2A^{*}|=$", opts: [["A", "$4$"], ["B", "$8$"], ["C", "$16$"], ["D", "$32$"]] },
    { type: "解答题", score: 10, stem: "求极限 $$\\lim_{x\\to0}\\frac{\\sin x-x\\cos x}{x^{2}\\ln(1+x)}.$$" },
    { type: "解答题", score: 12, stem: "设函数 $f(x)$ 的图像如图所示，$f(x)$ 在 $[0,2]$ 上连续、在 $(0,2)$ 内可导，且 $f(0)=f(2)=0$，$f(1)=1$。证明：存在 $\\xi\\in(0,2)$，使 $f'(\\xi)=1-\\xi$。", fig: true },
    { type: "解答题", score: 12, stem: "设二次型 $f(x_1,x_2,x_3)=x_1^2+2x_2^2+x_3^2+2x_1x_3$。（1）求 $f$ 的矩阵的特征值；（2）用正交变换把 $f$ 化成标准形，写出所用的正交变换。" },
    { type: "解答题", score: 12, stem: "设随机变量 $X$ 的概率密度为 $f(x)=\\begin{cases}2x,&0<x<1\\\\0,&\\text{其他}\\end{cases}$，$Y=X^2$。求 $Y$ 的概率密度和 $E(XY)$。" },
  ];
  // 会话里出的这道题（电脑上点「纸上作答」后印到 iPad 的纸上）
  Q.push({ type: "解答题", score: 0, stem: "用泰勒公式求 $$\\lim_{x\\to0}\\frac{e^{x^2}-1-x^2}{x^4}.$$", from: "会话 · 泰勒公式求极限" });
  const SESS = { id: "sess", title: "会话出题", qs: [Q.length - 1], limit: null, session: true };
  const SETS = [
    { id: "m1", title: "模考 · 数学一 · 自编卷 3", qs: [0, 1, 2, 3, 4, 5], limit: 180 * 60, day: "今天" },
    { id: "q1", title: "快练 · 中值定理 · 4 题", qs: [3, 2, 0, 5], limit: null, day: "11 月 27 日" },
    { id: "r1", title: "错题重做 · 3 道", qs: [2, 4, 1], limit: null, day: "今天到期" },
    { id: "s1", title: "数学专项 · 微分中值定理", qs: [3, 2], limit: null, day: "专项" },
    SESS,
  ];
  const DONE = [
    ["11 月 26 日", "快练 · 极限 · 6 题", "5 / 6"],
    ["11 月 25 日", "模考 · 数学一 · 自编卷 2", "96 / 150"],
    ["11 月 24 日", "快练 · 特征值 · 4 题", "3 / 4"],
  ];
  const MISTAKES = [
    ["11 月 24 日", "求 $\\lim_{x\\to0}\\frac{\\sin x-x\\cos x}{x^2\\ln(1+x)}$", "解答题"],
    ["11 月 22 日", "二次型化标准形：写出正交变换", "解答题"],
    ["11 月 20 日", "$|2A^*|$ 的计算", "单选题"],
  ];

  /* ───────── 状态 ───────── */
  const S = {
    page: "today",
    st: "ok",
    online: true,
    // 电脑会话里那道解答题：open 没作答 · ipad 正在 iPad 上写 · left iPad 上退出了 · sent 已提交
    w: { tab: "type", st: "open" },
    tools: "stay",
    ori: "land",
    navOff: false,
    // 每套的进度：作答、笔迹、用时都在服务端；样板放内存
    prog: {},
    ex: null,
  };
  const prog = (id) => {
    if (!S.prog[id]) S.prog[id] = { cur: 0, ink: {}, choice: {}, elapsed: id === "m1" ? 2475 : 0, started: id === "m1" };
    return S.prog[id];
  };
  prog("m1");
  S.prog.m1.choice = { 0: "C" };
  S.prog.m1.ink[0] = [{ red: false, pts: [[560, 330, 0.5], [548, 318, 0.5], [530, 316, 0.5], [518, 330, 0.5], [522, 348, 0.5], [542, 354, 0.5], [560, 344, 0.5], [566, 326, 0.5], [556, 312, 0.5]] }];
  S.prog.m1.cur = 2;

  /* ───────── 提示条 ───────── */
  function toast(text, undo) {
    const box = $("#toasts");
    const live = $$(".toast:not([data-exiting])", box);
    if (live.length >= 3) live[0].remove();
    const el = document.createElement("div");
    el.className = "toast";
    el.setAttribute("role", "status");
    el.innerHTML = `<span class="tx">${esc(text)}</span>${undo ? '<button class="btn txt sm" type="button">撤销</button>' : ""}`;
    el.style.bottom = `${$$(".toast:not([data-exiting])", box).length * 52}px`;
    box.append(el);
    const close = () => {
      if (!el.isConnected) return;
      el.dataset.exiting = "";
      setTimeout(() => el.remove(), 200);
    };
    if (undo) el.querySelector("button").onclick = () => (undo(), close());
    setTimeout(close, 4200);
  }

  /* ───────── 外壳 ───────── */
  const MENU = [
    ["today", "今日"],
    ["practice", "练习"],
    ["mistakes", "错题本"],
    ["special", "专项"],
  ];
  function renderNav() {
    $("#menu").innerHTML = MENU.map(
      ([id, label]) =>
        `<a class="ni" href="#${id}" data-page="${id}"${S.page === id ? ' aria-current="page"' : ""}>${label}</a>`,
    ).join("");
    const off = S.navOff;
    $("#app").classList.toggle("nav-off", off);
    $("#nav").hidden = off;
    $("#nav-show").hidden = !off;
  }

  /* ───────── 页面 ───────── */
  const answered = (id, i) => {
    const p = prog(id);
    return !!(p.choice[i] || p.ink[i]?.length);
  };
  const nDone = (s) => s.qs.filter((_, i) => answered(s.id, i)).length;
  const stateBox = () => {
    if (S.st === "loading") return `<div class="state-l"><div class="faint">正在加载…</div></div>`;
    if (S.st === "error")
      return `<div class="st-err"><p class="err">没连上 Mac</p><button class="btn sec sm" type="button" data-act="retry">重试</button></div>`;
    return "";
  };
  function resumeRow(ids) {
    const live = ids.map((id) => SETS.find((s) => s.id === id)).filter((s) => prog(s.id).started);
    if (!live.length) return "";
    return `<div class="resume">${live
      .map(
        (s) =>
          `<button class="btn sec" type="button" data-open="${s.id}">继续：${esc(s.title)}<span class="faint">${nDone(s)} / ${s.qs.length} 题 · 第 ${prog(s.id).cur + 1} 题</span></button>`,
      )
      .join("")}</div>`;
  }
  function pageToday() {
    if (S.st === "empty")
      return `<div class="today-i"><div class="faint">今天没有安排</div><div><button class="btn sec" type="button" data-go="practice">去练习</button></div></div>`;
    return `<div class="today-i">
      ${resumeRow(["m1", "q1", "r1", "s1"]) || ""}
      <section>
        <div class="k">今天</div>
        <div class="hist sets">
          <button class="r" type="button" data-open="r1"><span>到期</span><span>错题重做 · 3 道</span><span class="n">约 25 分钟</span></button>
          <button class="r" type="button" data-open="q1"><span>建议先学</span><span>快练 · 中值定理 · 4 题</span><span class="n">约 30 分钟</span></button>
        </div>
      </section>
    </div>`;
  }
  function pagePractice() {
    if (S.st === "empty")
      return `<div class="hist sets"></div><div class="faint">还没有做过的</div>
        <div style="margin-top:18px"><button class="btn pri" type="button" data-open="q1">快练 4 题</button></div>`;
    return `${resumeRow(["m1", "q1"])}
      <div class="hist sets">
        ${SETS.filter((s) => s.id === "m1" || s.id === "q1")
          .map(
            (s) =>
              `<button class="r" type="button" data-open="${s.id}"><span>${s.day}</span><span>${esc(s.title)}</span><span class="n">${nDone(s)} / ${s.qs.length}</span></button>`,
          )
          .join("")}
      </div>
      <section class="blk"><div class="h2"><h2>做过的</h2></div>
        <div class="hist sets">${DONE.map(
          ([d, t, g]) => `<button class="r" type="button"><span>${d}</span><span>${t}</span><span class="n">${g}</span></button>`,
        ).join("")}</div>
      </section>`;
  }
  function pageMistakes() {
    if (S.st === "empty") return `<div class="faint">错题本是空的</div>`;
    return `${resumeRow(["r1"])}
      <div class="hist sets">${MISTAKES.map(
        ([d, t, ty]) =>
          `<button class="r" type="button" data-open="r1"><span>${d}</span><span>${tex(t)}</span><span class="faint">${ty}</span></button>`,
      ).join("")}</div>
      <div style="margin-top:18px"><button class="btn pri" type="button" data-open="r1">重做到期的 3 道</button></div>`;
  }
  function pageSpecial() {
    if (S.st === "empty") return `<div class="faint">这一科还没有专项数据</div>`;
    const rows = [
      ["函数与极限", "38 题", "做过 21"],
      ["微分中值定理", "24 题", "做过 9"],
      ["定积分及应用", "41 题", "做过 17"],
      ["多元函数微分", "29 题", "做过 6"],
    ];
    return `<div class="hist sets">${rows
      .map(([a, b, c]) => `<button class="r" type="button" data-open="s1"><span>${b}</span><span>${a}</span><span class="faint">${c}</span></button>`)
      .join("")}</div>`;
  }
  function renderPage() {
    const title = { today: "今日", practice: "练习", mistakes: "错题本", special: "专项" }[S.page];
    const seg =
      S.page === "special"
        ? `<span class="sp"></span><span class="seg"><button type="button" aria-pressed="false">英语</button><button type="button" aria-pressed="true">数学</button><button type="button" aria-pressed="false">408</button></span>`
        : "";
    const body = stateBox() || { today: pageToday, practice: pagePractice, mistakes: pageMistakes, special: pageSpecial }[S.page]();
    $("#page").innerHTML = `<div class="wrap"><div class="ph"><h1>${title}</h1>${seg}</div>${body}</div>`;
    renderNav();
  }


  /* ═════════ 电脑：会话页（照 session.tsx / widgets.tsx 的 Essay），解答题多一个「纸上作答」 ═════════ */
  function renderMac() {
    const w = S.w;
    const q = Q[SESS.qs[0]];
    const ink = prog("sess").ink[0] ?? [];
    const tabs = [
      ["type", "打字"],
      ["photo", "照片"],
      ["paper", "纸上作答"],
    ];
    const sent = w.st === "sent";
    let pane = "";
    if (w.tab === "type") pane = `<textarea class="ans-text" aria-label="解答"></textarea>`;
    else if (w.tab === "photo") pane = `<div class="photo"><button class="btn sec sm" type="button">选照片</button></div>`;
    else {
      const row = !S.online
        ? `<div class="st wait"><i aria-hidden="true"></i>iPad 没连上<span class="sp"></span><a class="link" href="#">设置</a></div>`
        : w.st === "ipad"
          ? `<div class="st"><i aria-hidden="true"></i>iPad 上作答中<span class="sp"></span><button class="btn txt sm" type="button" data-mac="recall">收回</button></div>`
          : `<div class="st wait"><i aria-hidden="true"></i>iPad 上退出了<span class="sp"></span><button class="btn txt sm" type="button" data-mac="send">再发到 iPad</button></div>`;
      pane = `<div class="paper-live">${row}${S.online || ink.length ? '<canvas id="mirror" aria-label="iPad 上的笔迹"></canvas>' : ""}</div>`;
    }
    const body = sent
      ? `<div class="ctl-b"><div class="q">${tex(q.stem)}</div><div class="paper-live"><canvas id="mirror" aria-label="作答"></canvas></div></div>
         <div class="ctl-f"><span class="judging" role="status">判分中…</span><span class="sp"></span><button class="btn pri sm" type="button" disabled>已提交</button></div>`
      : `<div class="ctl-b"><div class="q">${tex(q.stem)}</div>
          <div class="tabs has-ind" role="tablist" aria-label="作答方式">${tabs
            .map(([id, l]) => `<button type="button" role="tab" data-tab="${id}" aria-selected="${w.tab === id}">${l}${id === "paper" && ink.length ? '<span class="dot" aria-hidden="true"></span>' : ""}</button>`)
            .join("")}</div>
          <div class="ans-pane" role="tabpanel">${pane}</div></div>
         <div class="ctl-f"><button class="btn txt sm" type="button">清空</button><span class="sp"></span>
          <button class="btn txt sm" type="button">不会，讲一下</button>
          <button class="btn pri sm" type="button" data-mac="submit"${w.tab === "paper" && !ink.length ? " disabled" : ""}>提交答案</button></div>`;
    $("#chat").innerHTML = `
      <div class="m me"><div class="bub">泰勒公式求极限的时候，到底要展开到几阶？</div></div>
      <div class="m ai"><div class="who">夕星</div><p>看分母。分母是 ${tex("$x^4$")}，分子就要展开到能和它比较的那一阶：${tex("$e^{x^2}$")} 展开到 ${tex("$x^4$")} 项就够，再多也会被 ${tex("$o(x^4)$")} 吃掉。</p><p>你自己写一遍：</p></div>
      <section class="ctl" aria-label="解答题"><div class="ctl-h"><b>解答题</b><span>会话出题</span></div>${body}</section>`;
    mirror();
  }
  // 电脑上的笔迹预览：iPad 每落一笔就更新（实现时走 D4 的 WebSocket）
  function mirror() {
    const c = $("#mirror");
    if (!c) return;
    const r = c.getBoundingClientRect();
    const scale = r.width / c.offsetWidth || 1;
    const d = (devicePixelRatio || 1) * scale;
    c.width = Math.round(c.offsetWidth * d);
    c.height = Math.round(c.offsetHeight * d);
    const x = c.getContext("2d");
    x.setTransform(d, 0, 0, d, 0, 0);
    const k = c.offsetWidth / PAPER_W;
    x.scale(k, k);
    // 只画写过的那一段（题目印在纸的上面，跳过）
    const ink = prog("sess").ink[0] ?? [];
    const sub = $('#mac [data-mac="submit"]');
    if (sub && S.w.tab === "paper") sub.disabled = !ink.length;
    const ys =ink.flatMap((st) => st.pts.map((pt) => pt[1]));
    const top = ys.length ? Math.max(0, Math.min(...ys) - 40) : 0;
    x.translate(0, -top);
    const st = getComputedStyle(c);
    x.lineCap = "round";
    x.lineJoin = "round";
    for (const s of ink) {
      x.strokeStyle = s.red ? st.getPropertyValue("--pen-red").trim() : st.color;
      for (let i = 1; i < s.pts.length; i++) {
        const [x0, y0, p0] = s.pts[i - 1];
        const [x1, y1, p1] = s.pts[i];
        x.lineWidth = 1.1 + ((p0 + p1) / 2) * 2.6;
        x.beginPath();
        x.moveTo(x0, y0);
        x.lineTo(x1, y1);
        x.stroke();
      }
    }
  }
  function sendToIpad() {
    if (!S.online) return renderMac();
    S.w.st = "ipad";
    renderMac();
    openSet("sess");
  }
  $("#mac").addEventListener("click", (e) => {
    const t = e.target.closest("button, a");
    if (!t) return;
    e.preventDefault();
    if (t.dataset.tab) {
      S.w.tab = t.dataset.tab;
      // 点「纸上作答」：iPad 直接进作答，电脑停在这里不动
      if (t.dataset.tab === "paper" && S.w.st === "open") return sendToIpad();
      return renderMac();
    }
    if (t.dataset.mac === "send") return sendToIpad();
    if (t.dataset.mac === "recall") {
      S.w.st = "left";
      if (S.ex?.set.session) closeEx();
      return renderMac();
    }
    // 电脑上也能直接提交：交的是 iPad 上此刻的笔迹，iPad 那边随之退出
    if (t.dataset.mac === "submit" && S.w.tab === "paper" && (prog("sess").ink[0] ?? []).length) {
      if (S.ex?.set.session) {
        closeEx();
        toast("电脑上提交了");
      }
      S.w.st = "sent";
      return renderMac();
    }
  });

  /* ═════════ 全屏作答 ═════════ */
  // 纸的坐标：固定宽 1000 单位、高 2400 单位，和屏幕无关。转屏时笔迹和印上去的题目一起缩放，位置不变，只是缩放不同。
  const PAPER_W = 1000;
  const PAPER_H = 2400;
  let cv, g, paperEl, raf = 0;
  const view = { s: 1, x: 0, y: 0, fit: 1 };
  let tool = "pen";
  let lastPen = "pen";
  let drawing = null;
  let redo = [];
  const touches = new Map();
  let pinch = null;
  let clockT = 0;
  let toolsT = 0;
  let zoomT = 0;

  function openSet(id) {
    const set = SETS.find((s) => s.id === id);
    const p = prog(id);
    p.started = true;
    S.ex = { set, folded: false, grid: false, confirm: false };
    redo = [];
    $("#ifs").hidden = false;
    renderEx(true);
    clearInterval(clockT);
    if (set.session) return;
    clockT = setInterval(() => {
      p.elapsed++;
      const c = $("#ifs .clock");
      if (c) {
        const left = set.limit ? set.limit - p.elapsed : null;
        c.textContent = mm(left ?? p.elapsed);
        c.classList.toggle("sig", left !== null && left < 300);
      }
    }, 1000);
  }
  function closeEx() {
    clearInterval(clockT);
    S.ex = null;
    $("#ifs").hidden = true;
    $("#ifs").innerHTML = "";
    renderPage();
  }

  const ICON = {
    x: '<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
    pen: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19l1.2-4.2L15.8 5.2a1.8 1.8 0 012.6 0l.4.4a1.8 1.8 0 010 2.6L9.2 17.8z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M5 19l4.2-1.2" stroke="currentColor" stroke-width="1.4"/></svg>',
    red: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19l1.2-4.2L15.8 5.2a1.8 1.8 0 012.6 0l.4.4a1.8 1.8 0 010 2.6L9.2 17.8z" fill="currentColor" fill-opacity=".18" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
    eraser: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 19h10M4.6 14.6l8.5-8.5a1.6 1.6 0 012.3 0l3.5 3.5a1.6 1.6 0 010 2.3L13.5 17.3 9.8 19H8.4L4.6 15.2a.4.4 0 010-.6z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
    undo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 7L5 11l4 4M5 11h9a5 5 0 010 10h-2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    redo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 7l4 4-4 4M19 11h-9a5 5 0 000 10h2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  function renderEx(resetView) {
    const ex = S.ex;
    const box = $("#ifs");
    if (!ex) return;
    const { set } = ex;
    const p = prog(set.id);
    const qi = set.qs[p.cur];
    const q = Q[qi];
    const n = set.qs.length;
    const done = nDone(set);
    box.className = "ifs";
    if (S.st === "loading") {
      box.innerHTML = `${corners(set, p, n, done)}<div class="state"><div class="bar"></div></div>`;
      return;
    }
    if (S.st === "error") {
      box.innerHTML = `${corners(set, p, n, done)}<div class="state"><p class="err">这一题没加载出来</p><button class="btn sec" type="button" data-act="retry">重试</button></div>`;
      return;
    }
    const opts = q.opts
      ? `<div class="opts-p">${q.opts.map(([k, t]) => `<span><b>${k}</b>${tex(t)}</span>`).join("")}</div>`
      : "";
    const head = set.session
      ? `<div class="from">${esc(q.from)}</div>`
      : `<div class="qh"><b>${p.cur + 1}</b><span>${q.type} · ${q.score} 分</span></div>`;
    const print = `<div class="print" aria-label="题目">${head}<div class="stem">${tex(q.stem)}</div>${q.fig ? `<img class="fig" src="${FIG}" alt="插图 1">` : ""}${opts}</div>`;
    const tl = S.tools === "auto" ? " auto" : "";
    box.innerHTML = `
      <div class="paper" id="paper" aria-label="作答纸">
        <div class="leaf">${print}</div>
        <canvas></canvas>
        <button class="zoom idle" type="button" data-act="fit">100%</button>
      </div>
      ${corners(set, p, n, done)}
      ${ex.grid ? qgrid(set, p) : ""}
      ${
        q.opts && !set.session
          ? `<div class="letters" role="group" aria-label="选这一项">${q.opts
              .map(([k]) => `<button class="tb" type="button" data-pick="${k}" aria-pressed="${p.choice[p.cur] === k}">${k}</button>`)
              .join("")}</div>`
          : ""
      }
      <div class="tools${tl}" role="toolbar" aria-label="工具">
        <button class="tb" type="button" data-tool="pen" aria-pressed="${tool === "pen"}" aria-label="黑笔" title="黑笔">${ICON.pen}</button>
        <button class="tb red" type="button" data-tool="red" aria-pressed="${tool === "red"}" aria-label="红笔" title="红笔">${ICON.red}</button>
        <button class="tb" type="button" data-tool="eraser" aria-pressed="${tool === "eraser"}" aria-label="橡皮" title="橡皮">${ICON.eraser}</button>
        <span class="div" aria-hidden="true"></span>
        <button class="tb" type="button" data-act="undo" aria-label="撤销" title="撤销"${p.ink[p.cur]?.length ? "" : " disabled"}>${ICON.undo}</button>
        <button class="tb" type="button" data-act="redo" aria-label="重做" title="重做"${redo.length ? "" : " disabled"}>${ICON.redo}</button>
        ${
          set.session
            ? ""
            : `<span class="div" aria-hidden="true"></span>
        <button class="tb" type="button" data-act="prev" aria-label="上一题" title="上一题"${p.cur === 0 ? " disabled" : ""}>${ICON.prev}</button>
        <button class="tb" type="button" data-act="next" aria-label="下一题" title="下一题"${p.cur === n - 1 ? " disabled" : ""}>${ICON.next}</button>`
        }
      </div>`;
    paperEl = $("#paper");
    cv = $("canvas", paperEl);
    g = cv.getContext("2d");
    bindPaper();
    sizeCanvas(resetView);
  }
  function corners(set, p, n, done) {
    if (set.session)
      return `<div class="corner l">
        <button class="chip-b icon" type="button" data-act="exit" aria-label="退出（笔迹会留着）" title="退出">${ICON.x}</button>
      </div>
      <div class="corner r">
        <span class="sync" id="sync" hidden></span>
        <button class="chip-b" type="button" data-act="give">提交</button>
      </div>`;
    const left = set.limit ? set.limit - p.elapsed : null;
    const ex = S.ex;
    const sub = ex.confirm ? `还有 ${n - done} 题没写，交卷` : "交卷";
    return `<div class="corner l">
        <button class="chip-b icon" type="button" data-act="exit" aria-label="退出（进度会留着）" title="退出">${ICON.x}</button>
        <button class="chip-b" type="button" data-act="grid" aria-expanded="${ex.grid}"><span class="n">${p.cur + 1} / ${n}</span></button>
      </div>
      <div class="corner r">
        <span class="sync" id="sync" hidden></span>
        <span class="clock${left !== null && left < 300 ? " sig" : ""}" title="${left !== null ? "剩余时间" : "已用时间"}">${mm(left ?? p.elapsed)}</span>
        <button class="chip-b" type="button" data-act="hand">${sub}</button>
      </div>`;
  }
  function qgrid(set, p) {
    return `<div class="qgrid" role="dialog" aria-label="题号">${set.qs
      .map(
        (_, i) =>
          `<button type="button" data-jump="${i}" class="${answered(set.id, i) ? "done" : ""}" aria-current="${i === p.cur}" aria-label="第 ${i + 1} 题${answered(set.id, i) ? "，已作答" : ""}">${i + 1}</button>`,
      )
      .join("")}</div>`;
  }

  /* ───────── 纸：尺寸、坐标、绘制 ───────── */
  function sizeCanvas(resetView) {
    if (!paperEl) return;
    const r = paperEl.getBoundingClientRect();
    const scale = r.width / paperEl.offsetWidth || 1; // 样板外层整体缩放
    const w = paperEl.offsetWidth;
    const h = paperEl.offsetHeight;
    const d = (devicePixelRatio || 1) * scale;
    cv.width = Math.round(w * d);
    cv.height = Math.round(h * d);
    g.setTransform(d, 0, 0, d, 0, 0);
    const fit = w / PAPER_W;
    if (resetView || !view.fit) {
      view.s = fit;
      view.x = 0;
      view.y = 0;
    } else {
      // 换方向：保持相对缩放
      const s2 = (view.s / view.fit) * fit;
      view.y *= s2 / view.s;
      view.s = s2;
      view.x = 0;
    }
    view.fit = fit;
    clampView();
    paint();
  }
  function clampView() {
    const w = paperEl.offsetWidth;
    const h = paperEl.offsetHeight;
    view.s = Math.min(view.fit * 4, Math.max(view.fit * 0.6, view.s));
    const pw = PAPER_W * view.s;
    const ph = PAPER_H * view.s;
    view.x = pw <= w ? (w - pw) / 2 : Math.min(0, Math.max(w - pw, view.x));
    view.y = Math.min(0, Math.max(Math.min(0, h - ph), view.y));
  }
  const toPaper = (cx, cy) => [(cx - view.x) / view.s, (cy - view.y) / view.s];
  function local(e) {
    const r = paperEl.getBoundingClientRect();
    const k = paperEl.offsetWidth / r.width;
    return [(e.clientX - r.left) * k, (e.clientY - r.top) * k];
  }
  function strokesNow() {
    const p = prog(S.ex.set.id);
    p.ink[p.cur] ||= [];
    return p.ink[p.cur];
  }
  function paint() {
    if (!g) return;
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      const w = paperEl.offsetWidth;
      const h = paperEl.offsetHeight;
      const st = getComputedStyle(paperEl);
      const ink = st.color;
      const red = st.getPropertyValue("--pen-red").trim();
      g.clearRect(0, 0, w, h);
      // 纸面（横线 / 点阵随主题）跟着平移缩放
      const sh = paperEl.firstElementChild;
      sh.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.s})`;
      g.save();
      g.translate(view.x, view.y);
      g.scale(view.s, view.s);
      g.lineCap = "round";
      g.lineJoin = "round";
      const all = [...strokesNow(), ...(drawing ? [drawing] : [])];
      for (const s of all) {
        g.strokeStyle = s.red ? red : ink;
        const pts = s.pts;
        if (pts.length === 1) {
          g.fillStyle = g.strokeStyle;
          g.beginPath();
          g.arc(pts[0][0], pts[0][1], 1.6, 0, Math.PI * 2);
          g.fill();
          continue;
        }
        for (let i = 1; i < pts.length; i++) {
          const [x0, y0, p0] = pts[i - 1];
          const [x1, y1, p1] = pts[i];
          g.lineWidth = 1.1 + ((p0 + p1) / 2) * 2.6;
          g.beginPath();
          g.moveTo(x0, y0);
          g.lineTo(x1, y1);
          g.stroke();
        }
      }
      g.restore();
      if (S.ex?.set.session) mirror();
    });
  }
  function showZoom() {
    const z = $("#ifs .zoom");
    if (!z) return;
    z.textContent = `${Math.round((view.s / view.fit) * 100)}%`;
    z.classList.remove("idle");
    clearTimeout(zoomT);
    zoomT = setTimeout(() => {
      if (Math.abs(view.s / view.fit - 1) < 0.01) z.classList.add("idle");
    }, 1400);
  }
  function eraseAt(px, py) {
    const list = strokesNow();
    const r = 14 / (view.s / view.fit);
    const keep = list.filter((s) => !s.pts.some(([x, y]) => (x - px) ** 2 + (y - py) ** 2 < r * r));
    if (keep.length !== list.length) {
      const p = prog(S.ex.set.id);
      p.ink[p.cur] = keep;
      paint();
    }
  }
  function toolsAway(on) {
    if (S.tools !== "auto") return;
    const t = $("#ifs .tools");
    clearTimeout(toolsT);
    if (on) t?.classList.add("away");
    else toolsT = setTimeout(() => $("#ifs .tools")?.classList.remove("away"), 700);
  }

  function capture(e) {
    try {
      paperEl.setPointerCapture(e.pointerId);
    } catch {}
  }
  function bindPaper() {
    paperEl.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".qpane, .zoom")) return;
      const [cx, cy] = local(e);
      if (e.pointerType === "touch") {
        // 手指：拖动、双指缩放；笔在纸上时手掌碰到的忽略
        if (drawing) return;
        touches.set(e.pointerId, [cx, cy]);
        capture(e);
        if (touches.size === 2) {
          const [a, b] = [...touches.values()];
          pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), s: view.s, mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], x: view.x, y: view.y };
        }
        return;
      }
      capture(e);
      const [px, py] = toPaper(cx, cy);
      S.ex.grid && closeGrid();
      if (tool === "eraser") {
        drawing = { erase: true, pts: [] };
        eraseAt(px, py);
      } else {
        drawing = { red: tool === "red", pts: [[px, py, e.pressure || 0.5]] };
        paint();
      }
      toolsAway(true);
    });
    paperEl.addEventListener("pointermove", (e) => {
      const [cx, cy] = local(e);
      if (e.pointerType === "touch" && touches.has(e.pointerId)) {
        const prev = touches.get(e.pointerId);
        touches.set(e.pointerId, [cx, cy]);
        if (touches.size === 1) {
          view.x += cx - prev[0];
          view.y += cy - prev[1];
        } else if (pinch) {
          const [a, b] = [...touches.values()];
          const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
          const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
          const s = pinch.s * (d / pinch.d);
          const [px, py] = [(pinch.mid[0] - pinch.x) / pinch.s, (pinch.mid[1] - pinch.y) / pinch.s];
          view.s = s;
          view.x = mid[0] - px * s;
          view.y = mid[1] - py * s;
          showZoom();
        }
        clampView();
        paint();
        return;
      }
      if (!drawing) return;
      const co = e.getCoalescedEvents?.() ?? [];
      const evs = co.length ? co : [e];
      for (const ev of evs) {
        const [x, y] = toPaper(...local(ev));
        if (drawing.erase) eraseAt(x, y);
        else drawing.pts.push([Math.round(x * 10) / 10, Math.round(y * 10) / 10, Math.round((ev.pressure || 0.5) * 100) / 100]);
      }
      if (!drawing.erase) paint();
    });
    const up = (e) => {
      if (e.pointerType === "touch") {
        touches.delete(e.pointerId);
        if (touches.size < 2) pinch = null;
        return;
      }
      if (!drawing) return;
      if (!drawing.erase && drawing.pts.length) {
        strokesNow().push({ red: drawing.red, pts: drawing.pts });
        redo = [];
        synced();
      }
      drawing = null;
      toolsAway(false);
      refreshBits();
      if (S.ex?.set.session) mirror();
      paint();
    };
    paperEl.addEventListener("pointerup", up);
    paperEl.addEventListener("pointercancel", up);
    // 触控板：两指滑动 = 平移，捏合（ctrl + 滚轮）= 缩放
    paperEl.addEventListener(
      "wheel",
      (e) => {
        if (e.target.closest(".qpane")) return;
        e.preventDefault();
        const [cx, cy] = local(e);
        if (e.ctrlKey) {
          const [px, py] = toPaper(cx, cy);
          view.s *= Math.exp(-e.deltaY * 0.01);
          clampView();
          view.x = cx - px * view.s;
          view.y = cy - py * view.s;
          showZoom();
        } else {
          view.x -= e.deltaX;
          view.y -= e.deltaY;
        }
        clampView();
        paint();
      },
      { passive: false },
    );
  }
  // 只更新题号、撤销按钮，不重画整块（避免画到一半丢焦点）
  function refreshBits() {
    const ex = S.ex;
    if (!ex) return;
    const p = prog(ex.set.id);
    const u = $('#ifs [data-act="undo"]');
    if (u) u.disabled = !p.ink[p.cur]?.length;
    const r = $('#ifs [data-act="redo"]');
    if (r) r.disabled = !redo.length;
    const c = $('#ifs [data-act="grid"] .n');
    if (c) c.textContent = `${p.cur + 1} / ${ex.set.qs.length}`;
    if (ex.confirm) {
      ex.confirm = false;
      const h = $('#ifs [data-act="hand"]');
      if (h) h.textContent = "交卷";
    }
  }
  function synced() {
    const el = $("#sync");
    if (!el) return;
    el.hidden = false;
    el.textContent = "已同步";
    clearTimeout(synced.t);
    synced.t = setTimeout(() => (el.hidden = true), 1600);
  }
  function closeGrid() {
    S.ex.grid = false;
    $("#ifs .qgrid")?.remove();
    $('#ifs [data-act="grid"]')?.setAttribute("aria-expanded", "false");
  }
  function setTool(t) {
    tool = t;
    if (t !== "eraser") lastPen = t;
    for (const b of $$("#ifs [data-tool]")) b.setAttribute("aria-pressed", String(b.dataset.tool === t));
  }
  function go(i) {
    const p = prog(S.ex.set.id);
    p.cur = i;
    redo = [];
    S.ex.grid = false;
    S.ex.confirm = false;
    renderEx(true);
  }

  /* ───────── 事件 ───────── */
  document.addEventListener("click", (e) => {
    const t = e.target.closest("button, a");
    if (!t) {
      if (S.ex?.grid && !e.target.closest(".qgrid")) closeGrid();
      return;
    }
    if (t.closest(".proto, #mac")) return;
    if (t.matches(".ni")) {
      e.preventDefault();
      S.page = t.dataset.page;
      renderPage();
      return;
    }
    if (t.id === "nav-hide") return (S.navOff = true), renderNav();
    if (t.id === "nav-show") return (S.navOff = false), renderNav();
    if (t.dataset.go) return (S.page = t.dataset.go), renderPage();
    if (t.dataset.open) return openSet(t.dataset.open);
    if (t.dataset.act === "retry") {
      S.st = "ok";
      setSeg("#p-state", "ok");
      return S.ex ? renderEx(false) : renderPage();
    }
    if (!S.ex) return;
    const p = prog(S.ex.set.id);
    if (S.ex.grid && !t.closest(".qgrid") && t.dataset.act !== "grid") closeGrid();
    if (t.dataset.tool) return setTool(t.dataset.tool);
    if (t.dataset.jump) return go(Number(t.dataset.jump));
    if (t.dataset.pick) {
      p.choice[p.cur] = p.choice[p.cur] === t.dataset.pick ? "" : t.dataset.pick;
      for (const b of $$("#ifs [data-pick]")) b.setAttribute("aria-pressed", String(p.choice[p.cur] === b.dataset.pick));
      synced();
      return refreshBits();
    }
    switch (t.dataset.act) {
      case "exit": {
        const sess = S.ex.set.session;
        closeEx();
        if (sess) {
          S.w.st = "left";
          return renderMac();
        }
        return toast("进度留着，电脑上也能接着做");
      }
      case "give": {
        closeEx();
        S.w.st = "sent";
        renderMac();
        return toast("交上去了，电脑上在判分");
      }
      case "grid":
        S.ex.grid = !S.ex.grid;
        if (S.ex.grid) {
          $("#ifs").insertAdjacentHTML("beforeend", qgrid(S.ex.set, p));
          t.setAttribute("aria-expanded", "true");
        } else closeGrid();
        return;
      case "undo": {
        const list = strokesNow();
        if (list.length) redo.push(list.pop());
        refreshBits();
        return paint();
      }
      case "redo":
        if (redo.length) strokesNow().push(redo.pop());
        refreshBits();
        return paint();
      case "prev":
        return go(p.cur - 1);
      case "next":
        return go(p.cur + 1);
      case "fit":
        view.s = view.fit;
        clampView();
        paint();
        return showZoom();
      case "hand": {
        const n = S.ex.set.qs.length;
        const done = nDone(S.ex.set);
        if (done < n && !S.ex.confirm) {
          S.ex.confirm = true;
          t.textContent = `还有 ${n - done} 题没写，交卷`;
          setTimeout(() => {
            if (S.ex?.confirm) {
              S.ex.confirm = false;
              const h = $('#ifs [data-act="hand"]');
              if (h) h.textContent = "交卷";
            }
          }, 3200);
          return;
        }
        const id = S.ex.set.id;
        closeEx();
        delete S.prog[id];
        renderPage();
        return toast("交上去了，正在判分");
      }
    }
  });
  // Pencil 双击：笔 ⇄ 橡皮（样板里用按钮或 E 键模拟）
  function pencilDouble() {
    if (!S.ex) return toast("先进一套题");
    setTool(tool === "eraser" ? lastPen : "eraser");
  }
  document.addEventListener("keydown", (e) => {
    if (!S.ex || e.target.closest("input, textarea")) return;
    if (e.key === "e") pencilDouble();
    if ((e.metaKey || e.ctrlKey) && e.key === "z") {
      e.preventDefault();
      $(`#ifs [data-act="${e.shiftKey ? "redo" : "undo"}"]`)?.click();
    }
    if (e.key === "Escape") S.ex.grid ? closeGrid() : null;
  });

  /* ───────── 样板控制条 ───────── */
  function setSeg(sel, v) {
    for (const b of $$(`${sel} button`)) b.setAttribute("aria-pressed", String(b.dataset.v === v));
  }
  function seg(sel, fn) {
    $(sel).addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      setSeg(sel, b.dataset.v);
      fn(b.dataset.v);
    });
  }
  seg("#p-theme", (v) => {
    document.documentElement.dataset.theme = v;
    paint();
  });
  seg("#p-ori", (v) => {
    S.ori = v;
    const ip = $("#ipad");
    ip.className = `ipad ${v}`;
    // 竖屏时左栏默认收起（同应用窄窗口）
    S.navOff = v === "port";
    fitStage();
    renderNav();
    if (S.ex) renderEx(false);
  });
  seg("#p-tools", (v) => {
    S.tools = v;
    if (S.ex) renderEx(false);
  });
  seg("#p-state", (v) => {
    S.st = v;
    S.ex ? renderEx(false) : renderPage();
  });
  $("#p-dbl").onclick = pencilDouble;
  $("#p-off").onclick = (e) => {
    S.online = !S.online;
    e.currentTarget.textContent = S.online ? "模拟：iPad 断开" : "模拟：iPad 连上";
    if (!S.online && S.ex?.set.session) {
      closeEx();
      S.w.st = "left";
    }
    renderMac();
  };

  // 样板外层：把 iPad 屏幕按比例缩进窗口
  function fit(el, w, h) {
    const box = el.parentElement;
    const k = Math.min(box.clientWidth / w, (box.clientHeight - 24) / h, 1);
    el.style.transform = `scale(${k})`;
    el.style.margin = `${(-h * (1 - k)) / 2}px ${(-w * (1 - k)) / 2}px`;
  }
  function fitStage() {
    fit($("#mac"), 1280, 800);
    fit($("#ipad"), S.ori === "land" ? 1180 : 820, S.ori === "land" ? 820 : 1180);
    if (S.ex) sizeCanvas(false);
    mirror();
  }
  addEventListener("resize", fitStage);

  renderPage();
  renderMac();
  fitStage();
})();
