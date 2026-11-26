// M5 样板的交互。外壳、页头、格子、详情侧栏都照应用里的结构写（shell.tsx、special.tsx、bank.tsx、question-sheet.tsx），
// 这里只是把 React 换成了字符串模板，实现时照着搬。
(() => {
  const { MATH, STEMS, TYPES, CALC, CALC_WEEK, FORMULAS, CS, PAIRS, VAULT, EXTERNAL_EDIT } = window.M5;

  /* ───────── 小工具 ───────── */
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const kx = (t, display = false) =>
    katex.renderToString(t, { throwOnError: false, displayMode: display, output: "html" });
  /** 文字里的 $…$ 和 $$…$$ 换成公式，其余转义 */
  const tex = (s) =>
    String(s)
      .split(/(\$\$[\s\S]+?\$\$|\$[^$\n]+?\$)/)
      .map((p, i) =>
        i % 2 ? (p.startsWith("$$") ? kx(p.slice(2, -2), true) : kx(p.slice(1, -1))) : esc(p),
      )
      .join("");
  const pct = (x) => `${Math.round(x * 100)}%`;
  const mm = (s) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  /** 固定种子的伪随机：同一个考点每次生成的格子一样 */
  const rnd = (seed) => {
    let h = 2166136261;
    for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
    return () => {
      h = Math.imul(h ^ (h >>> 15), 2246822507);
      h = Math.imul(h ^ (h >>> 13), 3266489909);
      return ((h ^= h >>> 16) >>> 0) / 4294967296;
    };
  };
  const MARK = { ok: ["✓", "做对"], half: ["½", "部分对"], bad: ["✗", "做错"], "": ["", "没做"] };
  const mark = (st) => (st ? `<span class="mk ${st}" aria-label="${MARK[st][1]}">${MARK[st][0]}</span>` : "");

  const S = {
    page: "special",
    subject: "数学",
    st: "ok",
    math: { block: "tree", sub: "高数", open: new Set(["高数/函数与极限"]), openPt: new Set(["hs-lim-taylor"]) },
    fmask: false,
    fself: {},
    cs: { block: "drill", course: "操作系统" },
    quiz: {},
    drill: null,
  };

  /* ───────── 提示条（同 motion.tsx 的 Toasts：右下角，最多 3 条，可撤销） ───────── */
  let toastN = 0;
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
    const id = ++toastN;
    const close = () => {
      if (!el.isConnected) return;
      el.dataset.exiting = "";
      el.addEventListener("animationend", () => el.remove(), { once: true });
      setTimeout(() => el.remove(), 400);
    };
    if (undo)
      el.querySelector("button").onclick = () => {
        undo();
        close();
      };
    setTimeout(close, 4200);
    return id;
  }

  /* ───────── 左栏菜单（同 shell.tsx 的 MENU） ───────── */
  const MENU = [
    ["today", "今日"],
    ["bank", "题库"],
    ["practice", "练习"],
    ["mistakes", "错题本"],
    ["special", "专项"],
    ["sky", "拾星"],
    ["notes", "笔记"],
  ];
  function renderMenu() {
    $("#menu").innerHTML = MENU.map(
      ([id, label]) =>
        `<a class="ni" href="#${id}" data-page="${id}"${S.page === id ? ' aria-current="page"' : ""}>${label}</a>`,
    ).join("");
  }
  $("#menu").addEventListener("click", (e) => {
    const a = e.target.closest("[data-page]");
    if (!a) return;
    e.preventDefault();
    const p = a.dataset.page;
    if (p !== "special" && p !== "notes") {
      toast("样板里只有专项和笔记两页");
      return;
    }
    go(p);
  });
  function go(p) {
    S.page = p;
    closeSheet();
    renderMenu();
    renderPage();
    $("#p-ext").hidden = p !== "notes";
  }

  /* ───────── 详情侧栏（同 question-sheet.tsx：从右边推出来的唯一一块浮面） ───────── */
  const sheetStack = [];
  function openSheet(view, push = false) {
    if (!push) sheetStack.length = 0;
    sheetStack.push(view);
    drawSheet();
  }
  function drawSheet() {
    const el = $("#sheet");
    const v = sheetStack.at(-1);
    if (!v) return;
    const back =
      sheetStack.length > 1
        ? '<button class="x back" type="button" data-sh="back" aria-label="返回">‹</button>'
        : "";
    el.innerHTML = `<div class="sh-h">${back}<b>${v.title}</b><span>${v.meta ?? ""}</span><span class="sp"></span><button class="x" type="button" data-sh="close" aria-label="关闭">✕</button></div>
      <div class="sh-b">${v.body}</div>${v.foot ? `<div class="sh-f">${v.foot}</div>` : ""}`;
    el.classList.add("on");
    el.setAttribute("aria-hidden", "false");
    v.mount?.(el);
    el.focus({ preventScroll: true });
  }
  function closeSheet() {
    const el = $("#sheet");
    el.classList.remove("on");
    el.setAttribute("aria-hidden", "true");
    sheetStack.length = 0;
  }
  $("#sheet").addEventListener("click", (e) => {
    const b = e.target.closest("[data-sh]");
    if (!b) return;
    if (b.dataset.sh === "close") closeSheet();
    if (b.dataset.sh === "back") {
      sheetStack.pop();
      drawSheet();
    }
  });
  addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("#sheet").classList.contains("on") && !e.target.closest(".nsrc, .ren")) closeSheet();
  });

  /** 一道题的详情：题干、答案与解析、标注、作答记录；底部「做这题」「开会话讲这题」 */
  function questionView({ label, stem, point, method, st }, push) {
    const q = STEMS[stem] ?? STEMS.lim1;
    const opts = q.opts
      ? `<div class="opts-s">${q.opts.map((o, i) => `<div><b>${"ABCD"[i]}</b>${tex(o)}</div>`).join("")}</div>`
      : "";
    const hist =
      st === ""
        ? '<p class="faint small">还没做过</p>'
        : `<div class="hist"><div class="r"><span>11 月 ${st === "bad" ? 21 : 18} 日</span><span>${st === "bad" ? "快练" : "专项"}</span><span>${mark(st)}${MARK[st][1]}</span></div></div>`;
    openSheet(
      {
        title: esc(label),
        meta: `${q.t} · ${q.t === "解答" ? 12 : 5} 分`,
        body: `<div class="stem"><div class="rich"><p>${tex(q.s)}</p></div></div>${opts}
          <details class="ans"><summary>答案与解析</summary><div class="body"><p>答案：${tex(q.a)}</p><div class="rich"><p>${tex(q.e)}</p></div></div></details>
          <div class="sec-h"><b>标注</b><span>整题</span></div>
          <div class="lab"><span class="pt">整题</span><dl><dt>主考</dt><dd>${esc(point)}</dd><dt>考法</dt><dd class="muted">${esc(method ?? "按考点归类")}</dd></dl><div class="meta"><span>来源：两遍一致</span></div></div>
          <div class="sec-h"><b>作答记录</b></div>${hist}`,
        foot: '<button class="btn pri" type="button" data-act="do-one">做这题</button><button class="btn sec" type="button" data-act="ask-one">开会话讲这题</button>',
        mount: (el) => {
          el.querySelector('[data-act="do-one"]').onclick = () => toast("打开练习页做这一题");
          el.querySelector('[data-act="ask-one"]').onclick = () => toast("开一个讲题会话");
        },
      },
      push,
    );
  }

  /* ───────── 页面 ───────── */
  function renderPage() {
    const page = $("#page");
    if (S.page === "special") {
      page.className = "page";
      page.innerHTML = `<div class="wrap wide">
        <div class="ph"><h1>专项</h1><span class="sp"></span>
          <div class="tabs has-ind" role="tablist" aria-label="科目">
            ${["英语", "数学", "408"].map((t) => `<button type="button" role="tab" data-subj="${t}" aria-selected="${S.subject === t}" tabindex="${S.subject === t ? 0 : -1}">${t}</button>`).join("")}
            <span class="ind" aria-hidden="true"></span>
          </div>
        </div>
        <div id="sbody"></div>
      </div>`;
      placeInd(false);
      renderSpecial();
    } else {
      page.className = "notes";
      renderNotes();
    }
  }
  /** 标签下面那条滑动的下划线（同 motion.tsx 的 Tabs） */
  function placeInd(animate) {
    const box = $(".ph .tabs");
    const bar = box?.querySelector(".ind");
    const b = box?.querySelector('[aria-selected="true"]');
    if (!bar || !b) return;
    if (!animate) bar.style.transition = "none";
    bar.style.left = `${b.offsetLeft + 10}px`;
    bar.style.width = `${b.offsetWidth - 20}px`;
    if (!animate) {
      void bar.offsetWidth;
      bar.style.transition = "";
    }
  }
  $("#page").addEventListener("click", (e) => {
    const t = e.target.closest("[data-subj]");
    if (!t) return;
    S.subject = t.dataset.subj;
    $$(".ph [role=tab]").forEach((b) => {
      const on = b === t;
      b.setAttribute("aria-selected", on);
      b.tabIndex = on ? 0 : -1;
    });
    placeInd(true);
    S.drill = null;
    closeSheet();
    renderSpecial();
  });
  $("#page").addEventListener("keydown", (e) => {
    const t = e.target.closest(".ph [role=tab]");
    if (!t || (e.key !== "ArrowRight" && e.key !== "ArrowLeft")) return;
    const tabs = $$(".ph [role=tab]");
    const i = tabs.indexOf(t);
    const n = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    n.click();
    n.focus();
  });

  /** 加载、空、出错三种状态（同应用里各页的写法：正在读… / .empty / 出错信息 + 重试） */
  function stateView(emptyText) {
    if (S.st === "loading") return '<p class="faint">正在读…</p>';
    if (S.st === "empty") return `<p class="empty faint">${emptyText}</p>`;
    if (S.st === "error")
      return `<div class="st-err"><p class="muted">读不到专项数据：packages/subject-packs/data/${S.subject === "408" ? "cs-pairs" : "math-types"}.json 第 212 行格式不对</p><button class="btn sec sm" type="button" data-act="retry">重试</button></div>`;
    return null;
  }

  function renderSpecial() {
    const box = $("#sbody");
    if (S.subject === "英语") box.innerHTML = englishView();
    else if (S.subject === "数学") box.innerHTML = mathView();
    else box.innerHTML = csView();
    afterSpecial();
  }

  /* ───────── 英语（已经做好的那一块，样板里只画个样子，方便看三门放在一起） ───────── */
  function englishView() {
    const keys = ["完形", "Text 1", "Text 2", "Text 3", "Text 4", "新题型", "翻译", "小作文", "大作文"];
    const r = rnd("eng");
    const rows = [2025, 2024, 2023, 2022, 2021]
      .map(
        (y) =>
          `<tr><th class="n">${y}</th>${keys
            .map(() => {
              const v = r();
              const cls = v < 0.45 ? "" : v < 0.7 ? "ok" : v < 0.85 ? "half" : "bad";
              return `<td><button type="button" class="ucell ${cls}">${cls ? `${Math.round(v * 10)}/10` : ""}</button></td>`;
            })
            .join("")}</tr>`,
      )
      .join("");
    return `<section aria-label="按题型刷"><div class="chips">${["完形", "阅读", "新题型", "翻译", "小作文", "大作文"].map((k, i) => `<button type="button" class="chip" aria-pressed="${i === 1}">${k}</button>`).join("")}<span class="sp"></span><button class="btn pri sm" type="button">来一篇没做过的 · 2021 Text 3</button></div></section>
      <table class="eng" aria-label="英语真题完成情况"><thead><tr><th></th>${keys.map((k) => `<th>${k}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table>`;
  }

  /* ───────── 数学 ───────── */
  const MBLOCKS = [
    ["tree", "章节考点"],
    ["types", "母题"],
    ["calc", "计算"],
    ["formula", "公式定理"],
  ];
  function mathView() {
    if (S.drill) return drillView();
    const b = S.math.block;
    const right =
      b === "calc"
        ? '<button class="btn pri sm" type="button" data-act="drill-mix">混合 10 题 · 限时 8 分钟</button>'
        : `<span class="seg" aria-label="科目">${["高数", "线代", "概率"].map((s) => `<button type="button" data-msub="${s}" aria-pressed="${S.math.sub === s}">${s}</button>`).join("")}</span>`;
    const head = `<div class="chips blocks" role="group" aria-label="数学专项">${MBLOCKS.map(([id, l]) => `<button type="button" class="chip" data-mblock="${id}" aria-pressed="${b === id}">${l}</button>`).join("")}<span class="sp"></span>${right}</div>`;
    const st = stateView(
      { tree: `${S.math.sub}还没有标好考点的真题`, types: `${S.math.sub}的母题还没审完`, calc: "还没有计算小题", formula: `${S.math.sub}的公式还没录` }[b],
    );
    if (st) return head + `<div class="sbody">${st}</div>`;
    const body = { tree: treeView, types: typesView, calc: calcView, formula: formulaView }[b]();
    return `${head}<div class="sbody">${body}</div>`;
  }

  /* ① 章节考点 */
  function cellsOf(p) {
    const r = rnd(p.id);
    const papers = ["数一", "数二", "数三"];
    const out = [];
    let left = p.done;
    let bad = p.bad;
    for (let i = 0; i < p.n; i++) {
      const year = 2025 - Math.floor(r() * 16);
      const paper = papers[Math.floor(r() * 3)];
      const no = 1 + Math.floor(r() * 22);
      let st = "";
      if (left > 0) {
        st = bad > 0 ? "bad" : r() < 0.2 ? "half" : "ok";
        if (st === "bad") bad--;
        left--;
      }
      out.push({ year, paper, no, st, stem: p.stems[i % p.stems.length] });
    }
    // 卷子按年份新的在前，同卷按题号
    out.sort((a, b) => b.year - a.year || a.paper.localeCompare(b.paper) || a.no - b.no);
    return out;
  }
  function ptRow(cls, name, small, n, done, bad, m, goLabel, attrs) {
    return `<div class="pt-row ${cls}">
      <button type="button" class="pt-name" ${attrs}><i class="tw"></i><span>${name}</span>${small ? `<small>${small}</small>` : ""}</button>
      <span class="r n">${n}</span>
      <span class="n">${done} · 错 ${bad}</span>
      <span class="mbar" title="掌握度 ${pct(m)}"><s></s><i style="width:${m * 100}%"></i><small>${pct(m)}</small></span>
      <span class="go"><button class="btn txt sm" type="button" data-act="practice" data-what="${esc(name)}">${goLabel}</button></span>
    </div>`;
  }
  function treeView() {
    const chs = MATH[S.math.sub];
    const rows = chs
      .map((c) => {
        const key = `${S.math.sub}/${c.ch}`;
        const open = S.math.open.has(key);
        const sum = (f) => c.pts.reduce((a, p) => a + f(p), 0);
        const n = sum((p) => p.n);
        const m = sum((p) => p.m * p.n) / n;
        let html = ptRow(
          "ch",
          esc(c.ch),
          `${c.pts.length} 个考点`,
          n,
          sum((p) => p.done),
          sum((p) => p.bad),
          m,
          "练整章",
          `data-ch="${esc(key)}" aria-expanded="${open}"`,
        );
        if (open)
          for (const p of c.pts) {
            const po = S.math.openPt.has(p.id);
            html += ptRow("pt", esc(p.name), "", p.n, p.done, p.bad, p.m, "练这个考点", `data-pt="${p.id}" aria-expanded="${po}"`);
            if (po) html += ptQuestions(p);
          }
        return html;
      })
      .join("");
    return `<div class="pt-h"><span>章 / 考点</span><span class="r">真题</span><span>做过 · 做错</span><span>掌握度</span><span></span></div>${rows}`;
  }
  function ptQuestions(p) {
    const cells = cellsOf(p);
    const groups = new Map();
    for (const c of cells) {
      const k = `${c.year} ${c.paper}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(c);
    }
    const rows = [...groups]
      .map(
        ([k, list]) =>
          `<div class="grow"><span class="y n">${k}</span><div class="cells">${list
            .map(
              (c) =>
                `<button class="q ${c.st}" type="button" data-q="${p.id}|${k}|${c.no}|${c.stem}|${c.st}" aria-label="${k} 第 ${c.no} 题，${MARK[c.st][1]}" title="${k} 第 ${c.no} 题，${MARK[c.st][1]}"><span class="q-number">${c.no}</span></button>`,
            )
            .join("")}</div></div>`,
      )
      .join("");
    return `<div class="pt-qs"><div class="grid">${rows}</div>
      <div class="bank-legend"><span><i class="q"></i>没做</span><span><i class="q ok"></i>做对</span><span><i class="q half"></i>部分对</span><span><i class="q bad"></i>做错</span></div></div>`;
  }
  const pointById = (id) => {
    for (const sub of Object.values(MATH)) for (const c of sub) for (const p of c.pts) if (p.id === id) return p;
  };

  /* ② 母题 */
  /** 母题、公式里只存题目 id；样板从同考点的自编题干里挑一道来显示 */
  function stemPool(points) {
    const pool = [];
    for (const sub of Object.values(MATH))
      for (const c of sub) for (const p of c.pts) if (points.includes(p.name)) pool.push(...p.stems);
    return pool.length ? pool : ["lim1"];
  }
  /** 单行预览里不用大号公式 */
  const oneLine = (s) => s.replace(/\\displaystyle/g, "").replace(/\\dfrac/g, "\\frac");
  function refRows(list, pt, kind, points = [pt]) {
    const pool = stemPool(points);
    return `<div class="qrows">${list
      .map((ref, i) => {
        const stem = pool[i % pool.length];
        const st = ["ok", "bad", "", "ok", "half", ""][(ref.length + i) % 6];
        return `<button type="button" class="qrow" data-ref="${esc(ref)}|${stem}|${st}|${esc(pt)}|${kind}"><span class="src n">${esc(ref)}</span><span class="qs">${tex(oneLine(STEMS[stem].s))}</span>${mark(st) || '<span class="mk"></span>'}</button>`;
      })
      .join("")}</div>`;
  }
  function typesView() {
    const chs = TYPES[S.math.sub];
    return `<div class="rev mt-list">${chs
      .map(
        (c) =>
          `<div class="tsec-h"><b>${esc(c.ch)}</b><span class="n">${c.list.length} 类</span></div>${c.list
            .map(
              (t) => `<details class="rr mt" data-type="${t.id}">
        <summary><b>${tex(t.name)}</b><span>${tex(t.cue)}</span><em class="n">${t.st.done ? `做对 ${t.st.ok}/${t.st.done}` : "没做过"}</em></summary>
        <div class="mt-body">
          <div><div class="k">方法</div><ol class="steps">${t.steps.map((s) => `<li><span>${tex(s)}</span></li>`).join("")}</ol>
            <p class="trap"><b>易错</b>${tex(t.trap)}</p></div>
          <div><div class="k">例题</div>${refRows(t.ex, t.points[0], "例题", t.points)}<div class="k">变式</div>${refRows(t.va.slice(), t.points[0], "变式", t.points.slice().reverse())}</div>
          <div class="mt-f"><button class="btn sec sm" type="button" data-act="practice" data-what="${esc(t.name.replace(/\$[^$]*\$/g, "").trim())}">练这一类 · ${t.ex.length + t.va.length} 题</button><span class="faint small">${t.points.map(esc).join(" · ")}</span></div>
        </div>
      </details>`,
            )
            .join("")}`,
      )
      .join("")}</div>`;
  }

  /* ③ 计算 */
  function calcView() {
    const cells = `<div class="strip calc-top">
      <section class="cell"><div class="k">本周做了</div><div class="score"><b class="n">${CALC_WEEK.count}</b><small>题</small></div></section>
      <section class="cell"><div class="k">正确率</div><div class="score"><b class="n">${Math.round(CALC_WEEK.acc * 100)}</b><small>%</small></div></section>
      <section class="cell"><div class="k">平均每题</div><div class="score"><b class="n">${CALC_WEEK.sec}</b><small>秒</small></div></section>
    </div>`;
    const rows = CALC.map(
      (c, i) => `<div class="sug"><span class="rk n">${String(i + 1).padStart(2, "0")}</span>
        <div class="nm">${esc(c.name)}<small>${esc(c.src)}</small></div>
        <div class="bar" title="上次正确率">${c.last ? `<s style="width:100%"></s><i style="width:${c.last.acc * 100}%"></i><small>上次 ${pct(c.last.acc)}</small>` : '<small>还没做过</small>'}</div>
        <div class="gain n">${c.last ? `${c.last.sec}<span class="faint small"> 秒</span>` : "—"}</div>
        <div class="go"><button class="btn sec sm" type="button" data-drill="${c.id}">${Math.min(10, c.items.length)} 题 · 限时 ${Math.ceil(Math.min(10, c.items.length) * 0.6)} 分钟</button></div>
      </div>`,
    ).join("");
    return `<div class="calc">${cells}<div class="sug-h"><span></span><span>题型</span><span>正确率</span><span>平均每题</span><span></span></div>${rows}</div>`;
  }
  function startDrill(id) {
    let items;
    let name;
    if (id === "mix") {
      const r = rnd(`mix${Date.now()}`);
      items = CALC.flatMap((c) => c.items.map((it) => ({ ...it, kind: c.name })))
        .sort(() => r() - 0.5)
        .slice(0, 10);
      name = "混合计算";
    } else {
      const c = CALC.find((x) => x.id === id);
      items = c.items.slice(0, 10).map((it) => ({ ...it, kind: c.name }));
      name = c.name;
    }
    S.drill = {
      id,
      name,
      items,
      i: 0,
      res: [],
      limit: Math.ceil(items.length * 0.6) * 60,
      t0: Date.now(),
      qt0: Date.now(),
      fb: null,
      done: false,
    };
    renderSpecial();
  }
  const norm = (s) =>
    String(s)
      .replace(/\s+/g, "")
      .replace(/[{}]/g, "")
      .replace(/π|\\pi/g, "pi")
      .replace(/^\+/, "")
      .toLowerCase();
  function drillView() {
    const d = S.drill;
    if (d.done) return drillSummary();
    const it = d.items[d.i];
    const left = Math.max(0, d.limit - Math.floor((Date.now() - d.t0) / 1000));
    const dots = d.items
      .map((_, k) => {
        const r = d.res[k];
        const cls = r ? (r.ok ? "ok" : "bad") : "";
        return `<span class="q ${cls}${k === d.i ? " pick" : ""}" aria-hidden="true"><span class="q-number">${k + 1}</span></span>`;
      })
      .join("");
    const fb = d.fb
      ? d.fb.ok
        ? `<span class="ok">✓ 对</span><span class="faint n">${d.fb.sec} 秒</span>`
        : `<span class="bad">✗ ${d.fb.skip ? "跳过" : "不对"}</span><span>答案 ${kx(it.a[0].replace("pi", "\\pi"))}</span><span class="sp"></span><button class="btn sec sm" type="button" data-act="drill-next">下一题</button>`
      : "";
    return `<div class="drill">
      <div class="dbar"><b>${esc(d.name)}</b><span class="faint n">${d.i + 1} / ${d.items.length}</span><span class="sp"></span><span class="clock n${left < 60 ? " low" : ""}" id="dclock">${mm(left)}</span><button class="btn txt sm" type="button" data-act="drill-end">交卷</button></div>
      <div class="cells dcells">${dots}</div>
      <div class="dq">${kx(it.q, true)}</div>
      <label class="cfield"><input id="dinput" autocomplete="off" spellcheck="false" aria-label="答案"${d.fb ? ` disabled value="${esc(d.res[d.i]?.v ?? "")}"` : ""}><button class="ret" type="button" data-act="drill-submit" aria-label="提交" title="提交（回车）"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M13 3.5v4.5a2 2 0 0 1-2 2H3.5M6 7.5 3.5 10 6 12.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"/></svg></button></label>
      <div class="dpre" id="dpre"></div>
      <div class="dfb">${fb}</div>
    </div>`;
  }
  function drillSubmit() {
    const d = S.drill;
    if (!d || d.fb) return;
    const v = $("#dinput").value;
    const it = d.items[d.i];
    const sec = Math.max(1, Math.round((Date.now() - d.qt0) / 1000));
    const skip = !v.trim();
    const ok = !skip && it.a.some((a) => norm(a) === norm(v));
    d.res[d.i] = { ok, v, sec, skip };
    d.fb = { ok, sec, skip };
    renderSpecial();
    if (ok) setTimeout(() => S.drill === d && d.fb && drillNext(), 650);
    else $('[data-act="drill-next"]')?.focus();
  }
  function drillNext() {
    const d = S.drill;
    d.fb = null;
    d.i++;
    d.qt0 = Date.now();
    if (d.i >= d.items.length) d.done = true;
    renderSpecial();
  }
  function drillSummary() {
    const d = S.drill;
    const done = d.res.filter(Boolean);
    const ok = done.filter((r) => r.ok).length;
    const avg = done.length ? Math.round(done.reduce((a, r) => a + r.sec, 0) / done.length) : 0;
    const last = CALC.find((c) => c.id === d.id)?.last;
    const cmp = last ? (avg <= last.sec ? `，比上次快 ${last.sec - avg} 秒` : `，比上次慢 ${avg - last.sec} 秒`) : "";
    const rows = d.items
      .map((it, k) => {
        const r = d.res[k];
        return `<tr><td class="n">${k + 1}</td><td>${kx(it.q)}</td><td>${r ? (r.skip ? '<span class="faint">跳过</span>' : esc(r.v)) : '<span class="faint">没做</span>'}</td><td>${kx(it.a[0].replace("pi", "\\pi"))}</td><td class="n">${r ? `${r.sec} 秒` : "—"}</td><td>${r ? mark(r.ok ? "ok" : "bad") : ""}</td></tr>`;
      })
      .join("");
    const wrong = d.items.filter((_, k) => !d.res[k]?.ok).length;
    return `<div class="drill">
      <div class="result-h"><div class="big n">${ok}<small>/ ${d.items.length}</small></div>
        <div><div class="t1">${esc(d.name)}</div><div class="t2">平均每题 ${avg} 秒${cmp}</div></div>
        <div class="dsum-acts">${wrong ? `<button class="btn sec" type="button" data-act="drill-wrong">错的 ${wrong} 题再做</button>` : ""}<button class="btn pri" type="button" data-act="drill-again">再来一组</button></div></div>
      <table class="res"><thead><tr><th></th><th>题</th><th>我的答案</th><th>答案</th><th>用时</th><th></th></tr></thead><tbody>${rows}</tbody></table>
      <div class="quiz-f"><button class="btn txt sm" type="button" data-act="drill-back">‹ 回到计算</button></div>
    </div>`;
  }
  setInterval(() => {
    const d = S.drill;
    const el = $("#dclock");
    if (!d || d.done || !el) return;
    const left = Math.max(0, d.limit - Math.floor((Date.now() - d.t0) / 1000));
    el.textContent = mm(left);
    el.classList.toggle("low", left < 60);
    if (left === 0) {
      d.done = true;
      renderSpecial();
      toast("时间到，已交卷");
    }
  }, 1000);

  /* ④ 公式定理 */
  function formulaView() {
    const chs = FORMULAS[S.math.sub];
    const all = chs.flatMap((c) => c.list);
    const rated = all.filter((f) => S.fself[f.id]);
    const good = rated.filter((f) => S.fself[f.id] === "good").length;
    const sum = S.fmask
      ? `<span>自测 <b class="n">${rated.length}</b> / ${all.length}</span>${rated.length ? `<span>记得 <b class="n">${good}</b></span>` : ""}`
      : `<span><b class="n">${all.length}</b> 条</span>`;
    const rows = chs
      .map(
        (c) =>
          `<div class="tsec-h"><b>${esc(c.ch)}</b><span class="n">${c.list.length} 条</span></div>${c.list
            .map((f) => {
              const rev = S.fself[f.id] || S.fself[`${f.id}:open`];
              const body =
                S.fmask && !rev
                  ? `<button type="button" class="fmask" data-reveal="${f.id}" aria-label="看${esc(f.name.replace(/\$/g, ""))}的结论"></button>`
                  : `<div class="ftex${S.fself[`${f.id}:open`] && !S.fself[f.id] ? " fin" : ""}">${kx(f.tex)}</div><div class="fcond">${tex(f.cond)}</div>`;
              const self =
                S.fmask && rev
                  ? S.fself[f.id]
                    ? `<span class="fself">${S.fself[f.id] === "good" ? '<span class="mk ok">✓</span><span class="faint small">记得</span>' : '<span class="mk bad">✗</span><span class="faint small">没记住</span>'}<button class="btn txt sm" type="button" data-rate="${f.id}|">重来</button></span>`
                    : `<span class="fself"><button class="chip" type="button" data-rate="${f.id}|good">记得</button><button class="chip" type="button" data-rate="${f.id}|bad">没记住</button></span>`
                  : `<button class="btn txt sm" type="button" data-formula="${f.id}">真题 ${f.qs.length}</button>`;
              return `<div class="frow"><button type="button" class="fname" data-formula="${f.id}">${tex(f.name)}</button><div class="fbody">${body}</div>${self}</div>`;
            })
            .join("")}`,
      )
      .join("");
    return `<div class="fsum">${sum}<span class="sp"></span><span class="seg" aria-label="显示方式"><button type="button" data-fmask="0" aria-pressed="${!S.fmask}">显示结论</button><button type="button" data-fmask="1" aria-pressed="${S.fmask}">遮住自测</button></span></div><div class="f-list">${rows}</div>`;
  }
  function formulaSheet(id) {
    let f;
    let ch;
    for (const sub of Object.values(FORMULAS))
      for (const c of sub)
        for (const x of c.list)
          if (x.id === id) {
            f = x;
            ch = c.ch;
          }
    openSheet({
      title: tex(f.name),
      meta: esc(ch),
      body: `<div class="fdisp">${kx(f.tex, true)}</div>
        <div class="sec-h"><b>成立条件</b></div><p class="plain">${tex(f.cond)}</p>
        <div class="sec-h"><b>推导要点</b></div><ol class="steps">${f.proof.map((s) => `<li><span>${tex(s)}</span></li>`).join("")}</ol>
        <div class="sec-h"><b>相关考点</b></div><div class="chips">${f.pts.map((p) => `<button class="chip" type="button" data-topt="${esc(p)}">${esc(p)}</button>`).join("")}</div>
        <div class="sec-h"><b>相关真题</b><span>${f.qs.length} 道</span></div>${refRows(f.qs, f.pts[0], "真题", f.pts)}`,
      foot: `<button class="btn pri" type="button" data-act="practice" data-what="${esc(f.name.replace(/\$/g, ""))} 相关真题">做这 ${f.qs.length} 道</button>`,
    });
  }

  /* ───────── 408 ───────── */
  const COURSES = ["数据结构", "组成原理", "操作系统", "计算机网络"];
  function csView() {
    const b = S.cs.block;
    const head = `<div class="chips blocks" role="group" aria-label="408 专项">${[
      ["drill", "考点刷题"],
      ["pairs", "概念辨析"],
    ]
      .map(([id, l]) => `<button type="button" class="chip" data-csblock="${id}" aria-pressed="${b === id}">${l}</button>`)
      .join("")}<span class="sp"></span><span class="seg" aria-label="课程">${COURSES.map((c) => `<button type="button" data-course="${c}" aria-pressed="${S.cs.course === c}">${c}</button>`).join("")}</span></div>`;
    const st = stateView(b === "drill" ? `${S.cs.course}还没有标好考点的真题` : `${S.cs.course}的辨析组还没审完`);
    if (st) return head + `<div class="sbody">${st}</div>`;
    return `${head}<div class="sbody">${b === "drill" ? csDrillView() : pairsView()}</div>`;
  }
  function ucell(kind, pt, v) {
    const [done, total, acc] = v;
    if (!total) return '<button type="button" class="ucell none" disabled aria-label="没有这类题">—</button>';
    const cls = !done ? "" : acc >= 0.8 ? "ok" : acc >= 0.5 ? "half" : "bad";
    const t = `${kind} 已做 ${done} / ${total}${done ? ` · 正确率 ${pct(acc)}` : ""}`;
    return `<button type="button" class="ucell ${cls}" data-cs="${esc(pt)}|${kind}|${done}|${total}" title="${t}" aria-label="${esc(pt)} ${t}">${done}/${total}</button>`;
  }
  function csDrillView() {
    const chs = CS[S.cs.course];
    let cDone = 0;
    let cAll = 0;
    let zDone = 0;
    let zAll = 0;
    const rows = chs
      .map((c) => {
        let h = `<tr class="chr"><th colspan="4">${esc(c.ch)}</th></tr>`;
        for (const p of c.pts) {
          cDone += p.c[0];
          cAll += p.c[1];
          zDone += p.z[0];
          zAll += p.z[1];
          h += `<tr><th>${esc(p.name)}</th><td>${ucell("选择题", p.name, p.c)}</td><td>${ucell("综合题", p.name, p.z)}</td><td class="m"><span class="mbar" title="掌握度 ${pct(p.m)}"><s></s><i style="width:${p.m * 100}%"></i><small>${pct(p.m)}</small></span></td></tr>`;
        }
        return h;
      })
      .join("");
    return `<div class="fsum"><span>选择题 已做 <b class="n">${cDone}</b> / ${cAll}</span><span>综合题 已做 <b class="n">${zDone}</b> / ${zAll}</span><span class="sp"></span><button class="btn pri sm" type="button" data-act="practice" data-what="${S.cs.course} 没做过的选择题">10 道没做过的选择题</button></div>
      <table class="eng cs" aria-label="${S.cs.course}考点完成情况"><thead><tr><th>考点</th><th>选择题</th><th>综合题</th><th>掌握度</th></tr></thead><tbody>${rows}</tbody></table>`;
  }
  function csSheet(pt, kind, done, total) {
    const r = rnd(pt + kind);
    const list = Array.from({ length: +total }, (_, i) => {
      const year = 2025 - Math.floor(r() * 16);
      const no = kind === "选择题" ? 1 + Math.floor(r() * 40) : 41 + Math.floor(r() * 7);
      const st = i < +done ? (r() < 0.7 ? "ok" : "bad") : "";
      return { year, no, st };
    }).sort((a, b) => b.year - a.year);
    const fresh = list.filter((q) => !q.st).length;
    openSheet({
      title: esc(pt),
      meta: `${kind} · ${total} 道`,
      body: `<div class="qrows">${list
        .map(
          (q) =>
            `<button type="button" class="qrow" data-csq="${q.year}|${q.no}|${kind}|${esc(pt)}|${q.st}"><span class="src n">${q.year} 第 ${q.no} 题</span><span class="qs faint">${q.st ? (q.st === "ok" ? "11 月 20 日 做对" : "11 月 19 日 做错") : "没做过"}</span>${mark(q.st) || '<span class="mk"></span>'}</button>`,
        )
        .join("")}</div>`,
      foot: `${fresh ? `<button class="btn pri" type="button" data-act="practice" data-what="${esc(pt)} 没做过的${kind}">做没做过的 ${fresh} 道</button>` : ""}<button class="btn ${fresh ? "sec" : "pri"}" type="button" data-act="practice" data-what="${esc(pt)} 全部${kind}">全部 ${total} 道</button>`,
    });
  }

  /* 辨析组 */
  function pairsView() {
    const list = PAIRS[S.cs.course];
    return `<div class="rev">${list
      .map((p) => {
        const q = S.quiz[p.id];
        const em = q?.finished ? `这次 ${q.right}/${p.quiz.length}` : p.st.done ? `自测 ${p.st.ok}/${p.st.done}` : "没测过";
        return `<details class="rr" data-pair="${p.id}"${q?.open ? " open" : ""}><summary><b>${esc(p.name)}</b><span>${esc(p.ch)} · ${p.rows.length} 个维度</span><em class="n">${em}</em></summary>${pairBody(p)}</details>`;
      })
      .join("")}</div>`;
  }
  function pairBody(p) {
    const q = S.quiz[p.id] ?? { i: 0, right: 0, picked: null, open: false };
    const table = `<div class="cmp-wrap"><table class="cmp"><thead><tr><th></th>${p.cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${p.rows.map((r) => `<tr><th>${esc(r[0])}</th>${r.slice(1).map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    const traps = `<div class="k">易错</div><ul class="traps">${p.traps.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>`;
    let quiz;
    if (q.finished) {
      quiz = `<div class="quiz-f"><span>${q.right === p.quiz.length ? '<span class="mk ok">✓</span> ' : ""}${p.quiz.length} 道对了 ${q.right} 道${q.right < p.quiz.length ? "，错的已记进错题本" : ""}</span><span class="sp"></span><button class="btn txt sm" type="button" data-quiz="${p.id}|again">再测一遍</button></div>`;
    } else {
      const it = p.quiz[q.i];
      const ans = q.picked != null;
      const opts = it.o
        .map((o, k) => {
          const mine = q.picked === k;
          const right = ans && k === it.a;
          const cls = ["opt", mine && "pick", right && "right", ans && mine && !right && "wrong"].filter(Boolean).join(" ");
          const r = !ans ? "" : mine && right ? "✓ 对" : mine ? "✗ 你的答案" : right ? "✓ 正确答案" : "";
          return `<button type="button" class="${cls}" aria-pressed="${mine}" data-quiz="${p.id}|${k}"><span class="l">${"ABCD"[k]}</span><span>${esc(o)}</span><span class="r">${r}</span></button>`;
        })
        .join("");
      quiz = `<div class="quiz"><p class="q">${esc(it.s)}</p><fieldset class="opts${ans ? " answered" : ""}" aria-label="选项">${opts}</fieldset>
        ${ans ? `<p class="qe">${esc(it.e)}</p><div class="quiz-f"><span class="sp"></span><button class="btn sec sm" type="button" data-quiz="${p.id}|next">${q.i + 1 < p.quiz.length ? "下一题" : "看结果"}</button></div>` : ""}</div>`;
    }
    return `<div class="px">${table}${traps}<div class="k">自测 <span class="n faint">${q.finished ? "" : `${q.i + 1} / ${p.quiz.length}`}</span></div>${quiz}</div>`;
  }
  function quizAct(id, arg) {
    const p = Object.values(PAIRS)
      .flat()
      .find((x) => x.id === id);
    const q = (S.quiz[id] ??= { i: 0, right: 0, picked: null, open: true });
    q.open = true;
    if (arg === "again") Object.assign(q, { i: 0, right: 0, picked: null, finished: false });
    else if (arg === "next") {
      q.picked = null;
      q.i++;
      if (q.i >= p.quiz.length) q.finished = true;
    } else if (q.picked == null) {
      q.picked = +arg;
      const it = p.quiz[q.i];
      if (q.picked === it.a) q.right++;
      else
        toast("记进错题本了", () => toast("已从错题本撤回"));
    }
    const d = $(`[data-pair="${id}"]`);
    d.innerHTML = d.innerHTML.replace(/<div class="px">[\s\S]*$/, "") + pairBody(p);
    const em = d.querySelector("summary em");
    if (q.finished) em.textContent = `这次 ${q.right}/${p.quiz.length}`;
    const f = d.querySelector('[data-quiz$="|next"], [data-quiz$="|again"]');
    f?.focus({ preventScroll: true });
  }

  /* ───────── 专项页的事件 ───────── */
  function afterSpecial() {
    const inp = $("#dinput");
    if (inp) {
      inp.focus();
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing) {
          e.preventDefault();
          drillSubmit();
        }
      });
      inp.addEventListener("input", () => {
        // 答案里有 ^ / \ 这类写法时，下面实时预览成公式
        const v = inp.value.trim();
        $(".cfield .ret").classList.toggle("on", !!v);
        $("#dpre").innerHTML = /[\\^_/]|pi/.test(v) ? kx(v.replace(/\bpi\b/g, "\\pi").replace(/(\d+)\/(\d+)/g, "\\frac{$1}{$2}")) : "";
      });
    }
    $$("details.rr[data-pair]").forEach((d) =>
      d.addEventListener("toggle", () => {
        (S.quiz[d.dataset.pair] ??= { i: 0, right: 0, picked: null }).open = d.open;
      }),
    );
  }
  $("#page").addEventListener("click", (e) => {
    if (S.page !== "special") return;
    const t = e.target.closest("button, [data-q]");
    if (!t) return;
    const d = t.dataset;
    if (d.mblock) {
      S.math.block = d.mblock;
      closeSheet();
      renderSpecial();
    } else if (d.msub) {
      S.math.sub = d.msub;
      closeSheet();
      renderSpecial();
    } else if (d.ch) {
      S.math.open.has(d.ch) ? S.math.open.delete(d.ch) : S.math.open.add(d.ch);
      renderSpecial();
    } else if (d.pt) {
      S.math.openPt.has(d.pt) ? S.math.openPt.delete(d.pt) : S.math.openPt.add(d.pt);
      renderSpecial();
    } else if (d.q) {
      const [pid, paper, no, stem, st] = d.q.split("|");
      const p = pointById(pid);
      questionView({ label: `${paper} 第 ${no} 题`, stem, point: p.name, method: null, st });
      $$(".q.pick").forEach((x) => x.classList.remove("pick"));
      t.classList.add("pick");
    } else if (d.ref) {
      const [label, stem, st, pt, kind] = d.ref.split("|");
      questionView({ label: label.startsWith("习题") ? `${label}（${kind}）` : `${label.replace(/ (\d+)$/, " 第 $1 题")}`, stem, point: pt, st }, $("#sheet").classList.contains("on") && kind === "真题");
    } else if (d.drill) startDrill(d.drill);
    else if (d.fmask != null) {
      S.fmask = d.fmask === "1";
      renderSpecial();
    } else if (d.reveal) {
      S.fself[`${d.reveal}:open`] = true;
      renderSpecial();
      $(`[data-rate="${d.reveal}|good"]`)?.focus();
    } else if (d.rate) {
      const [id, v] = d.rate.split("|");
      if (v) S.fself[id] = v;
      else {
        delete S.fself[id];
        delete S.fself[`${id}:open`];
      }
      renderSpecial();
    } else if (d.formula) formulaSheet(d.formula);
    else if (d.csblock) {
      S.cs.block = d.csblock;
      closeSheet();
      renderSpecial();
    } else if (d.course) {
      S.cs.course = d.course;
      closeSheet();
      renderSpecial();
    } else if (d.cs) {
      const [pt, kind, done, total] = d.cs.split("|");
      csSheet(pt, kind, done, total);
    } else if (d.quiz) {
      const [id, arg] = d.quiz.split("|");
      quizAct(id, arg);
    } else if (d.act === "practice") toast(`开一套练习：${d.what}`);
    else if (d.act === "drill-mix") startDrill("mix");
    else if (d.act === "drill-submit") drillSubmit();
    else if (d.act === "drill-next") drillNext();
    else if (d.act === "drill-end") {
      S.drill.done = true;
      renderSpecial();
    } else if (d.act === "drill-again") startDrill(S.drill.id);
    else if (d.act === "drill-wrong") {
      const dd = S.drill;
      const items = dd.items.filter((_, k) => !dd.res[k]?.ok);
      startDrill(dd.id);
      Object.assign(S.drill, { items, name: `${dd.name} · 错题`, limit: Math.ceil(items.length * 0.6) * 60 });
      renderSpecial();
    } else if (d.act === "drill-back") {
      S.drill = null;
      renderSpecial();
    } else if (d.act === "retry") {
      setState("ok");
    }
  });
  // 题目详情里点「相关真题」（侧栏里的按钮也走这里）
  $("#sheet").addEventListener("click", (e) => {
    const t = e.target.closest("[data-ref], [data-csq], [data-topt], [data-act=practice]");
    if (!t) return;
    const d = t.dataset;
    if (d.ref) {
      const [label, stem, st, pt] = d.ref.split("|");
      questionView({ label: label.replace(/ (\d+)$/, " 第 $1 题"), stem, point: pt, st }, true);
    } else if (d.csq) {
      const [y, no, kind, pt, st] = d.csq.split("|");
      const q = PAIRS[S.cs.course]?.[0]?.quiz?.[0];
      openSheet(
        {
          title: `${y} 408 第 ${no} 题`,
          meta: `${kind === "选择题" ? "选择 · 2 分" : "综合 · 10 分"}`,
          body: `<div class="stem"><div class="rich"><p>${esc(q?.s ?? "")}</p></div></div>${q ? `<div class="opts-s">${q.o.map((o, i) => `<div><b>${"ABCD"[i]}</b>${esc(o)}</div>`).join("")}</div>` : ""}
          <div class="sec-h"><b>标注</b></div><div class="lab"><span class="pt">整题</span><dl><dt>主考</dt><dd>${esc(pt)}</dd></dl></div>
          <div class="sec-h"><b>作答记录</b></div>${st ? `<div class="hist"><div class="r"><span>11 月 20 日</span><span>专项</span><span>${mark(st)}${MARK[st][1]}</span></div></div>` : '<p class="faint small">还没做过</p>'}`,
          foot: '<button class="btn pri" type="button" data-act="practice" data-what="这一题">做这题</button><button class="btn sec" type="button">开会话讲这题</button>',
        },
        true,
      );
    } else if (d.topt) {
      closeSheet();
      S.math.block = "tree";
      for (const [sub, chs] of Object.entries(MATH))
        for (const c of chs)
          for (const p of c.pts)
            if (p.name === d.topt) {
              S.math.sub = sub;
              S.math.open.add(`${sub}/${c.ch}`);
              S.math.openPt.add(p.id);
            }
      renderSpecial();
    } else if (d.act === "practice") toast(`开一套练习：${d.what}`);
  });

  /* ───────── 笔记 ───────── */
  const N = {
    files: { ...VAULT.files },
    cur: "数学/高数/函数与极限.md",
    open: new Set(["数学", "数学/高数", "408", "408/操作系统"]),
    q: "",
    editing: null,
    dirty: new Set(),
    saved: "已保存",
    side: "back",
    conflict: null,
    renaming: false,
  };
  const titleOf = (path) => path.split("/").pop().replace(/\.md$/, "");
  const dirOf = (path) => path.split("/").slice(0, -1).join("/");
  const pathOfTitle = (t) => Object.keys(N.files).find((p) => titleOf(p) === t);

  function splitFront(src) {
    const m = src.match(/^---\n([\s\S]*?)\n---\n?/);
    return m ? { front: m[1], body: src.slice(m[0].length) } : { front: null, body: src };
  }
  /** 按空行切成块；$$…$$ 当一块 */
  function blocks(body) {
    const out = [];
    let cur = [];
    let inMath = false;
    for (const line of body.split("\n")) {
      if (line.trim() === "$$" || (line.startsWith("$$") && !line.endsWith("$$"))) inMath = !inMath;
      if (!line.trim() && !inMath) {
        if (cur.length) out.push(cur.join("\n"));
        cur = [];
      } else cur.push(line);
    }
    if (cur.length) out.push(cur.join("\n"));
    return out;
  }
  function inline(s) {
    return String(s)
      .split(/(\$[^$\n]+?\$)/)
      .map((p, i) => {
        if (i % 2) return kx(p.slice(1, -1));
        return esc(p)
          .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, t, a) => {
            const ok = pathOfTitle(t.trim());
            return `<a class="wikilink${ok ? "" : " missing"}" data-link="${esc(t.trim())}" title="${ok ? "" : "还没有这篇，点一下新建"}">${esc(a ?? t)}</a>`;
          })
          .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
          .replace(/==(.+?)==/g, "<mark>$1</mark>")
          .replace(/`([^`]+)`/g, "<code>$1</code>");
      })
      .join("");
  }
  function mdBlock(b) {
    const t = b.trim();
    if (/^#{1,6} /.test(t)) {
      const lv = t.match(/^#+/)[0].length;
      const h = Math.min(4, Math.max(2, lv));
      return `<h${h}>${inline(t.replace(/^#+ /, ""))}</h${h}>`;
    }
    if (t.startsWith("$$")) return `<div class="mblock">${kx(t.replace(/^\$\$|\$\$$/g, "").trim(), true)}</div>`;
    if (t.startsWith("|")) {
      const rows = t.split("\n").filter((l) => !/^\|\s*-/.test(l));
      const cells = (l) => l.split("|").slice(1, -1).map((c) => c.trim());
      const [h, ...rs] = rows;
      return `<div class="tbl"><table><thead><tr>${cells(h).map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${rs.map((r) => `<tr>${cells(r).map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    }
    if (t.startsWith(">")) {
      const lines = t.split("\n").map((l) => l.replace(/^>\s?/, ""));
      const m = lines[0].match(/^\[!(\w+)\]\s*(.*)$/);
      if (m)
        return `<blockquote class="callout callout-${m[1]}"><div class="callout-t">${esc(m[2] || m[1])}</div><p>${lines.slice(1).map(inline).join("<br>")}</p></blockquote>`;
      return `<blockquote><p>${lines.map(inline).join("<br>")}</p></blockquote>`;
    }
    if (/^- /.test(t))
      return `<ul>${t
        .split("\n")
        .map((l) => {
          const task = l.match(/^- \[( |x)\] (.*)$/);
          if (task)
            return `<li class="task-li${task[1] === "x" ? " done" : ""}"><input type="checkbox" class="chk"${task[1] === "x" ? " checked" : ""} aria-label="完成">${inline(task[2])}</li>`;
          return `<li>${inline(l.replace(/^- /, ""))}</li>`;
        })
        .join("")}</ul>`;
    return `<p>${t.split("\n").map(inline).join("<br>")}</p>`;
  }

  function renderNotes() {
    const page = $("#page");
    page.innerHTML = `<div class="ntree${N.treeOn ? " open" : ""}" aria-label="笔记库">
        <div class="nt-top"><input class="input search" id="nq" placeholder="搜索笔记" aria-label="搜索笔记" value="${esc(N.q)}"><button class="icon-btn" type="button" id="nnew" aria-label="新建笔记" title="新建笔记"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></button></div>
        <div class="nt-scroll" id="ntree"></div>
        <div class="nt-foot"><span>${esc(VAULT.name)}</span><span class="faint">${esc(VAULT.kind)}</span><span class="sp"></span><button class="btn txt sm" type="button" data-nact="vault">换位置</button></div>
      </div>
      <section class="ndoc" id="ndoc"></section>
      <aside class="rside nside${N.sideOn ? " open" : ""}" id="nside"${S.st === "ok" ? "" : " hidden"}></aside>`;
    drawTree();
    drawDoc();
    drawSide();
    $("#nq").addEventListener("input", (e) => {
      N.q = e.target.value;
      drawTree();
    });
    $("#nnew").addEventListener("click", newNote);
  }

  function drawTree() {
    const box = $("#ntree");
    if (S.st === "loading") return void (box.innerHTML = '<p class="nsess-empty">正在读…</p>');
    if (S.st === "empty") return void (box.innerHTML = "");
    if (S.st === "error") return void (box.innerHTML = "");
    if (N.q.trim()) {
      const q = N.q.trim().toLowerCase();
      const hits = Object.entries(N.files)
        .map(([p, src]) => {
          const t = titleOf(p);
          // 摘要里不露 Markdown 记号：[[链接]] 只留名字，去掉 # > * = ` 和 [!note]
          const body = splitFront(src)
            .body.replace(/\$\$[\s\S]*?\$\$|\$[^$]*\$/g, "（公式）")
            .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, a, b) => b ?? a)
            .replace(/\[!\w+\]|[#>*=`]|^- (\[.\] )?/gm, "")
            .replace(/\s*\n+\s*/g, " ");
          const i = body.toLowerCase().indexOf(q);
          const inTitle = t.toLowerCase().includes(q);
          if (i < 0 && !inTitle) return null;
          const snip =
            i < 0
              ? ""
              : `${i > 18 ? "…" : ""}${esc(body.slice(Math.max(0, i - 18), i))}<mark>${esc(body.slice(i, i + q.length))}</mark>${esc(body.slice(i + q.length, i + q.length + 30))}…`;
          return { p, t, snip, score: inTitle ? 0 : 1 };
        })
        .filter(Boolean)
        .sort((a, b) => a.score - b.score);
      box.innerHTML = `<div class="nt-count">${hits.length ? `${hits.length} 篇` : "没有找到"}</div>${hits
        .map(
          (h) =>
            `<button type="button" class="nt-hit" data-open="${esc(h.p)}"><b>${esc(h.t)}</b><small>${esc(dirOf(h.p))}</small>${h.snip ? `<small>${h.snip.replace(/\n/g, " ")}</small>` : ""}</button>`,
        )
        .join("")}`;
      return;
    }
    // 文件夹在前，文件在后，各自按名字排
    const tree = {};
    for (const p of Object.keys(N.files)) {
      const parts = p.split("/");
      let node = tree;
      for (const d of parts.slice(0, -1)) node = node[d] ??= {};
      node[parts.at(-1)] = p;
    }
    const walk = (node, base, depth) =>
      Object.entries(node)
        .sort(([a, x], [b, y]) => (typeof x === "string") - (typeof y === "string") || a.localeCompare(b, "zh"))
        .map(([name, v]) => {
          const pad = `style="padding-left:${10 + depth * 14}px"`;
          if (typeof v === "string")
            return `<button type="button" class="nt-row file" data-open="${esc(v)}" ${pad}${v === N.cur ? ' aria-current="true"' : ""}><i class="tw" style="visibility:hidden"></i><span>${esc(name.replace(/\.md$/, ""))}</span></button>`;
          const path = base ? `${base}/${name}` : name;
          const open = N.open.has(path);
          return `<button type="button" class="nt-row dir" data-dir="${esc(path)}" aria-expanded="${open}" ${pad}><i class="tw"></i><span>${esc(name)}</span></button>${open ? walk(v, path, depth + 1) : ""}`;
        })
        .join("");
    box.innerHTML = `<div role="tree">${walk(tree, "", 0)}</div>`;
  }

  function drawDoc() {
    const box = $("#ndoc");
    const narrowBtns = `<button class="hbtn only-narrow-n" type="button" data-nact="tree">文件</button>`;
    if (S.st === "loading") return void (box.innerHTML = `<div class="chead"><div class="r1">${narrowBtns}<h1></h1></div><div class="meta">&nbsp;</div></div><div class="nbody"><div class="nin"><p class="faint">正在读…</p></div></div>`);
    if (S.st === "empty")
      return void (box.innerHTML = `<div class="nbody"><div class="empty"><p class="faint">笔记库是空的</p><button class="btn sec sm" type="button" id="nnew2">新建笔记</button></div></div>`);
    if (S.st === "error")
      return void (box.innerHTML = `<div class="nbody"><div class="nin"><div class="st-err"><p class="muted">读不到笔记库：/Users/…/个人/study/考研 不存在了</p><button class="btn sec sm" type="button" data-nact="vault">换位置</button></div></div></div>`);
    const src = N.files[N.cur] ?? "";
    const { front, body } = splitFront(src);
    const bl = backlinks(titleOf(N.cur));
    const title = N.renaming
      ? `<input class="input ren" id="nren" value="${esc(titleOf(N.cur))}" aria-label="笔记名">`
      : `<h1 id="ntitle" title="点一下改名">${esc(titleOf(N.cur))}</h1>`;
    const conf = N.conflict
      ? `<div class="nconf" role="alert"><b>这篇在外面被改过</b><span class="faint">Obsidian · 刚刚</span><span class="sp"></span><button class="btn txt sm" type="button" data-nact="diff">${N.conflict.diff ? "收起" : "看改了什么"}</button><button class="btn sec sm" type="button" data-nact="theirs">用外面的版本</button><button class="btn sec sm" type="button" data-nact="mine-copy" title="文件用外面的版本，我的修改另存一篇">两份都留</button>${N.conflict.diff ? `<div class="nconf-diff">${esc(EXTERNAL_EDIT.trim())}</div>` : ""}</div>`
      : "";
    const props = front
      ? `<dl class="props">${front
          .split("\n")
          .map((l) => l.split(/:\s*/))
          .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v ?? "")}</dd>`)
          .join("")}</dl>`
      : "";
    const bs = blocks(body);
    const html = bs
      .map((b, i) =>
        N.editing === i
          ? `<textarea class="nsrc" data-bi="${i}" spellcheck="false" aria-label="编辑这一段">${esc(b)}</textarea>`
          : `<div class="nb-blk" data-bi="${i}">${mdBlock(b)}</div>`,
      )
      .join("");
    box.innerHTML = `<div class="chead"><div class="r1">${narrowBtns}${title}<span class="sp"></span><div class="head-acts"><button class="hbtn only-mid" type="button" data-nact="side">反向链接 ${bl.length}</button><button class="hbtn" type="button" data-nact="rename">改名</button></div></div>
      <div class="meta">${esc(dirOf(N.cur))} · <span id="nsaved">${N.saved}</span></div></div>
      ${conf}
      <div class="nbody" id="nbody"><div class="nin rich">${props}${html}<div class="nend" data-nact="append" aria-hidden="true"></div></div></div>`;
    const ta = $(".nsrc");
    if (ta) {
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      ta.addEventListener("blur", () => commitBlock(ta));
      ta.addEventListener("input", () => applyBlock(ta, false));
      ta.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          ta.blur();
        }
      });
    }
    const ren = $("#nren");
    if (ren) {
      ren.focus();
      ren.select();
      ren.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing) commitRename(ren.value);
        if (e.key === "Escape") {
          N.renaming = false;
          drawDoc();
        }
      });
      ren.addEventListener("blur", () => N.renaming && commitRename(ren.value));
    }
  }
  /** 把正在编辑的这一块写回源文件；边打边存（停 0.7 秒存一次），离开这一块时再渲染 */
  function applyBlock(ta, final) {
    const i = +ta.dataset.bi;
    const { front, body } = splitFront(N.files[N.cur]);
    const bs = blocks(body);
    const v = ta.value.trim();
    if (v === (bs[i] ?? "")) return false;
    if (v) bs[i] = v;
    else if (final) bs.splice(i, 1);
    else return false;
    N.files[N.cur] = (front != null ? `---\n${front}\n---\n` : "") + bs.join("\n\n");
    N.dirty.add(N.cur);
    save();
    return true;
  }
  function commitBlock(ta) {
    if (N.editing == null) return;
    applyBlock(ta, true);
    N.editing = null;
    drawDoc();
    drawSide();
  }
  function save() {
    // 外面改过、还没决定用哪一份时不写文件
    if (N.conflict) {
      N.saved = "没保存";
      const el = $("#nsaved");
      if (el) el.textContent = N.saved;
      return;
    }
    N.saved = "保存中…";
    const el = $("#nsaved");
    if (el) el.textContent = N.saved;
    clearTimeout(save.t);
    save.t = setTimeout(() => {
      N.saved = "已保存";
      const e2 = $("#nsaved");
      if (e2) e2.textContent = N.saved;
    }, 700);
  }
  function backlinks(t) {
    return Object.entries(N.files)
      .filter(([p]) => p !== N.cur)
      .flatMap(([p, src]) => {
        const line = splitFront(src)
          .body.split("\n")
          .find((l) => l.includes(`[[${t}]]`) || l.includes(`[[${t}|`));
        return line ? [{ p, line }] : [];
      });
  }
  function drawSide() {
    const box = $("#nside");
    if (!box) return;
    if (S.st !== "ok") return void (box.innerHTML = "");
    const bl = backlinks(titleOf(N.cur));
    const heads = blocks(splitFront(N.files[N.cur] ?? "").body)
      .map((b, i) => ({ b: b.trim(), i }))
      .filter((x) => /^#{2,3} /.test(x.b));
    const tabs = `<div class="tabs has-ind" role="tablist" aria-label="笔记旁栏"><button type="button" role="tab" data-side="back" aria-selected="${N.side === "back"}">反向链接<span class="count">${bl.length}</span></button><button type="button" role="tab" data-side="outline" aria-selected="${N.side === "outline"}">大纲</button><span class="ind"></span></div>`;
    const body =
      N.side === "back"
        ? bl.length
          ? bl
              .map(
                (x) =>
                  `<div class="bl"><button type="button" data-open="${esc(x.p)}">${esc(titleOf(x.p))}</button><small>${esc(dirOf(x.p))}</small><p class="rich">${inline(x.line.replace(/^[-#>\s]+/, ""))}</p></div>`,
              )
              .join("")
          : '<p class="side-empty faint">没有别的笔记链到这篇</p>'
        : heads.length
          ? `<ul class="outline">${heads.map((h) => `<li class="l${h.b.match(/^#+/)[0].length}"><button type="button" data-goto="${h.i}">${esc(h.b.replace(/^#+ /, ""))}</button></li>`).join("")}</ul>`
          : '<p class="side-empty faint">这篇没有小标题</p>';
    box.innerHTML = `${tabs}<div class="body">${body}</div>`;
    const bar = box.querySelector(".ind");
    const sel = box.querySelector('[aria-selected="true"]');
    bar.style.transition = "none";
    bar.style.left = `${sel.offsetLeft + 10}px`;
    bar.style.width = `${sel.offsetWidth - 20}px`;
  }
  function openNote(p) {
    N.cur = p;
    N.editing = null;
    N.renaming = false;
    N.conflict = null;
    N.treeOn = false;
    N.sideOn = false;
    // 打开的笔记所在的文件夹都展开
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) N.open.add(parts.slice(0, i).join("/"));
    renderNotes();
  }
  function newNote(title) {
    const dir = dirOf(N.cur) || "";
    let name = typeof title === "string" ? title : "未命名";
    let k = 2;
    while (N.files[`${dir}/${name}.md`]) name = `${typeof title === "string" ? title : "未命名"} ${k++}`;
    const p = `${dir}/${name}.md`;
    N.files[p] = "";
    openNote(p);
    if (typeof title !== "string") {
      N.renaming = true;
      drawDoc();
    } else toast(`新建了「${name}」`, () => {
        delete N.files[p];
        openNote(Object.keys(N.files)[0]);
      });
  }
  function commitRename(v) {
    const name = v.trim().replace(/[\\/:]/g, "");
    N.renaming = false;
    const old = titleOf(N.cur);
    if (!name || name === old) return drawDoc();
    const np = `${dirOf(N.cur)}/${name}.md`;
    if (N.files[np]) {
      toast("这个文件夹里已经有同名的笔记");
      return drawDoc();
    }
    const before = { ...N.files };
    const oldPath = N.cur;
    // 改名时把别的笔记里指向它的 [[链接]] 一起改掉（Obsidian 的做法）
    let n = 0;
    const files = {};
    for (const [p, src] of Object.entries(N.files)) {
      const re = new RegExp(`\\[\\[${old.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\||\\]\\])`, "g");
      const out = src.replace(re, (_, end) => {
        n++;
        return `[[${name}${end}`;
      });
      files[p === oldPath ? np : p] = out;
    }
    N.files = files;
    N.cur = np;
    save();
    renderNotes();
    toast(n ? `改名了，另外 ${n} 处链接一起改了` : "改名了", () => {
      N.files = before;
      N.cur = oldPath;
      renderNotes();
    });
  }

  $("#page").addEventListener("click", (e) => {
    if (S.page !== "notes") return;
    const t = e.target;
    // 窄窗口：点抽屉外面就收起文件树 / 反向链接
    if (N.treeOn && !t.closest(".ntree, [data-nact=tree]")) {
      N.treeOn = false;
      $(".ntree").classList.remove("open");
      return;
    }
    if (N.sideOn && !t.closest(".nside, [data-nact=side]")) {
      N.sideOn = false;
      $("#nside").classList.remove("open");
      return;
    }
    const link = t.closest("[data-link]");
    if (link) {
      e.preventDefault();
      const p = pathOfTitle(link.dataset.link);
      if (p) openNote(p);
      else newNote(link.dataset.link);
      return;
    }
    if (t.closest(".chk")) {
      // 勾选任务直接改源文件
      const blk = t.closest("[data-bi]");
      const li = t.closest("li");
      const idx = [...li.parentElement.children].indexOf(li);
      const { front, body } = splitFront(N.files[N.cur]);
      const bs = blocks(body);
      const lines = bs[+blk.dataset.bi].split("\n");
      lines[idx] = lines[idx].includes("- [x]")
        ? lines[idx].replace("- [x]", "- [ ]").replace(/ ✅ \d{4}-\d{2}-\d{2}/, "")
        : `${lines[idx].replace("- [ ]", "- [x]")} ✅ 2026-11-26`;
      bs[+blk.dataset.bi] = lines.join("\n");
      N.files[N.cur] = (front != null ? `---\n${front}\n---\n` : "") + bs.join("\n\n");
      N.dirty.add(N.cur);
      save();
      drawDoc();
      return;
    }
    const open = t.closest("[data-open]");
    if (open) return openNote(open.dataset.open);
    const dir = t.closest("[data-dir]");
    if (dir) {
      const d = dir.dataset.dir;
      N.open.has(d) ? N.open.delete(d) : N.open.add(d);
      return drawTree();
    }
    const side = t.closest("[data-side]");
    if (side) {
      N.side = side.dataset.side;
      return drawSide();
    }
    const gotoH = t.closest("[data-goto]");
    if (gotoH) {
      $(`.nb-blk[data-bi="${gotoH.dataset.goto}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
      return;
    }
    if (t.closest("#ntitle")) {
      N.renaming = true;
      return drawDoc();
    }
    if (t.closest("#nnew2")) return newNote();
    const blk = t.closest(".nb-blk");
    if (blk && !getSelection().toString()) {
      N.editing = +blk.dataset.bi;
      return drawDoc();
    }
    const act = t.closest("[data-nact]")?.dataset.nact;
    if (!act) return;
    if (act === "append") {
      const { front, body } = splitFront(N.files[N.cur]);
      const bs = blocks(body);
      if (bs.at(-1) !== "") bs.push("");
      N.files[N.cur] = (front != null ? `---\n${front}\n---\n` : "") + bs.join("\n\n");
      N.editing = bs.length - 1;
      drawDoc();
    } else if (act === "rename") {
      N.renaming = true;
      drawDoc();
    } else if (act === "side") {
      N.sideOn = !N.sideOn;
      $("#nside").classList.toggle("open", N.sideOn);
    } else if (act === "tree") {
      N.treeOn = !N.treeOn;
      $(".ntree").classList.toggle("open", N.treeOn);
    } else if (act === "vault") toast("打开设置里的笔记库位置");
    else if (act === "diff") {
      N.conflict.diff = !N.conflict.diff;
      drawDoc();
    } else if (act === "theirs") {
      const mine = N.files[N.cur];
      N.files[N.cur] = N.conflict.text;
      N.conflict = null;
      N.dirty.delete(N.cur);
      N.saved = "已保存";
      drawDoc();
      drawSide();
      toast("换成外面的版本了", () => {
        N.files[N.cur] = mine;
        N.dirty.add(N.cur);
        drawDoc();
      });
    } else if (act === "mine-copy") {
      const mine = N.files[N.cur];
      const copy = `${dirOf(N.cur)}/${titleOf(N.cur)}（我的修改）.md`;
      N.files[copy] = mine;
      N.files[N.cur] = N.conflict.text;
      N.conflict = null;
      N.dirty.delete(N.cur);
      N.saved = "已保存";
      renderNotes();
      toast(`我的修改存成了「${titleOf(copy)}」`);
    }
  });

  /* 模拟：别的程序（Obsidian、手机同步）改了这篇。没改过就直接换成新的；改过就提示，不覆盖任何一边 */
  $("#p-ext").addEventListener("click", () => {
    if (S.page !== "notes" || S.st !== "ok") return;
    const external = N.files[N.cur] + EXTERNAL_EDIT;
    if (N.dirty.has(N.cur)) {
      N.conflict = { text: external, diff: false };
      clearTimeout(save.t);
      N.saved = "没保存";
      drawDoc();
    } else {
      N.files[N.cur] = external;
      drawDoc();
      drawSide();
      const last = $$(".nb-blk").at(-1);
      last?.classList.add("fin");
      toast("外面改过这篇，已经读进来了");
    }
  });

  /* ───────── 样板控制条 ───────── */
  function pickSeg(seg, v) {
    $$("button", seg).forEach((b) => b.setAttribute("aria-pressed", b.dataset.v === v));
  }
  $("#p-theme").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    document.documentElement.dataset.theme = b.dataset.v;
    pickSeg($("#p-theme"), b.dataset.v);
    requestAnimationFrame(() => placeInd(false));
    if (S.page === "notes") drawSide();
  });
  function setState(v) {
    S.st = v;
    pickSeg($("#p-state"), v);
    renderPage();
  }
  $("#p-state").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (b) setState(b.dataset.v);
  });

  addEventListener("resize", () => placeInd(false));
  const start = location.hash.slice(1);
  go(start === "notes" ? "notes" : "special");
})();
