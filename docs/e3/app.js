// 首次启动向导样板：6 步 + 完成页，每一步都能跳过。数据都是虚构的。
const $ = (s, r = document) => r.querySelector(s);
const STEPS = [
  { key: "subj", name: "科目", title: "考哪几门" },
  { key: "model", name: "模型", title: "连上一个模型" },
  { key: "vault", name: "笔记库", title: "笔记放在哪里" },
  { key: "pack", name: "题库", title: "导入题库包" },
  { key: "date", name: "日期", title: "哪天考试" },
  { key: "more", name: "其他", title: "还有这些可以接上" },
];
const state = {
  i: 0,
  env: "mine",
  done: {}, // key -> "ok" | "skip"
  subj: { math: "数学一", eng: "英语一", pro: "408", pol: true },
  model: null, // "chatgpt" | "key"
  chatgpt: false,
  key: "",
  vault: null, // "new" | "obsidian"
  vaultPath: "",
  pack: null, // null | "loading" | "ok"
  packPct: 0,
  date: "2027-12-18",
  momo: "",
  momoOk: false,
  lh: null, // null | "loading" | "ok"
};

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function seg(name, values, cur) {
  return `<span class="seg" data-seg="${name}">${values
    .map((v) => `<button type="button" data-v="${v}" aria-pressed="${v === cur}">${v}</button>`)
    .join("")}</span>`;
}

function opt(name, v, title, sub, cur) {
  return `<button class="opt" type="button" data-pick="${name}" data-v="${v}" aria-pressed="${cur === v}">
    <span class="radio" aria-hidden="true"></span><span><b>${title}</b><small>${sub}</small></span></button>`;
}

const pages = {
  subj() {
    const s = state.subj;
    return `
      <h3>数学</h3>${seg("math", ["数学一", "数学二", "数学三"], s.math)}
      <h3>英语</h3>${seg("eng", ["英语一", "英语二"], s.eng)}
      <h3>专业课</h3>${seg("pro", ["408", "不用"], s.pro)}
      <h3>政治</h3>${seg("pol", ["考", "不考"], s.pol ? "考" : "不考")}`;
  },
  model() {
    const m = state.model;
    return `<div class="pick">
      ${opt("model", "chatgpt", "ChatGPT 订阅", "用浏览器登录，按订阅额度用", m)}
      ${
        m === "chatgpt"
          ? `<div class="more-form">${
              state.chatgpt
                ? `<p class="test ok">✓ 已登录 · tongxue@example.com · Plus</p>`
                : `<div class="row"><button class="btn sec sm" type="button" id="login">在浏览器里登录</button></div>`
            }</div>`
          : ""
      }
      ${opt("model", "key", "API Key", "DeepSeek、OpenAI、Anthropic 等，按用量付费", m)}
      ${
        m === "key"
          ? `<div class="more-form"><form class="row" id="keyform">
              <select class="input" aria-label="提供商"><option>DeepSeek</option><option>OpenAI</option><option>Anthropic</option><option>OpenRouter</option></select>
              <input class="input" aria-label="API Key" spellcheck="false" value="${esc(state.key)}" id="key">
              <button class="btn sec sm" type="submit">连接</button></form>
              ${state.keyOk ? `<p class="test ok">✓ 连上了 · deepseek-v4</p>` : ""}</div>`
          : ""
      }</div>`;
  },
  vault() {
    const v = state.vault;
    const found = state.env === "mine";
    return `<div class="pick">
      ${opt("vault", "new", "新建一个", "~/Documents/夕星笔记", v)}
      ${opt("vault", "obsidian", "用已有的 Obsidian 仓库", found ? "在本机找到 2 个" : "选一个文件夹", v)}
      ${
        v === "obsidian"
          ? `<div class="more-form">${
              found
                ? `<div class="chips">${["~/个人/study/考研", "~/Documents/日记"]
                    .map(
                      (p) =>
                        `<button class="chip" type="button" data-vault="${p}" aria-pressed="${state.vaultPath === p}">${p}</button>`,
                    )
                    .join("")}</div>`
                : ""
            }<div class="row"><button class="btn txt sm" type="button">选择文件夹…</button></div>
            ${state.vaultPath ? `<p class="test ok">找到 312 篇笔记 · 有《笔记格式规范》</p>` : ""}</div>`
          : ""
      }</div>`;
  },
  pack() {
    if (!state.pack)
      return `<div class="row"><button class="btn sec" type="button" id="pickpack">选择题库包…</button></div>`;
    return `<div class="prog" role="progressbar" aria-valuenow="${state.packPct}" aria-valuemin="0" aria-valuemax="100"><i style="width:${state.packPct}%"></i></div>
      <p class="test ${state.pack === "ok" ? "ok" : ""}">${
        state.pack === "ok" ? "✓ 导入完成" : `正在导入 vesper-bank-2027.zip · ${state.packPct}%`
      }</p>
      ${
        state.pack === "ok"
          ? `<ul class="packs"><li>数学一<span>1,204 题</span></li><li>408<span>860 题</span></li><li>英语一<span>312 篇</span></li><li>政治<span>1,530 题</span></li></ul>`
          : ""
      }`;
  },
  date() {
    const days = Math.round((Date.parse(`${state.date}T00:00:00`) - Date.parse("2026-11-28T00:00:00")) / 864e5);
    return `<div class="exam">
      <input class="input" type="date" aria-label="考试日期" id="date" value="${state.date}">
      <span class="days">${Number.isFinite(days) ? days : "–"}<small>天</small></span></div>`;
  },
  more() {
    const lhFound = state.env === "mine";
    return `
      <h3>墨墨背单词</h3>
      <form class="keyform" id="momoform"><input class="input" aria-label="墨墨 token" spellcheck="false" id="momo" value="${esc(state.momo)}">
      <button class="btn sec sm" type="submit">连接</button></form>
      ${state.momoOk ? `<p class="test ok">✓ 连上了，墨墨里有 4,812 个词</p>` : ""}
      <h3>从 LearnHarness 导入</h3>
      ${
        lhFound
          ? state.lh === "ok"
            ? `<p class="test ok">✓ 导入了 2,316 条作答、184 道错题、42 个会话</p>`
            : `<div class="row"><span class="faint" style="flex:1">~/Library/Application Support/LearnHarness</span>
               <button class="btn sec sm" type="button" id="lh">${state.lh === "loading" ? "导入中…" : "导入"}</button></div>`
          : `<div class="row"><button class="btn txt sm" type="button">选择文件夹…</button></div>`
      }`;
  },
  end() {
    const v = (k) => state.done[k];
    const line = (k, name, text, where) =>
      v(k) === "ok"
        ? `<li><span>✓</span><span class="k">${name}</span><span>${text}</span></li>`
        : `<li><span>–</span><span class="k">${name}</span><span class="skip">设置 → ${where}</span></li>`;
    const s = state.subj;
    return `<ul class="recap">
      ${line("subj", "科目", [s.math, s.eng, s.pro === "不用" ? "" : s.pro, s.pol ? "政治" : ""].filter(Boolean).join(" · "), "科目")}
      ${line("model", "模型", state.model === "chatgpt" ? "ChatGPT 订阅" : "DeepSeek API Key", "模型")}
      ${line("vault", "笔记库", state.vault === "new" ? "~/Documents/夕星笔记" : state.vaultPath, "笔记库")}
      ${line("pack", "题库", "3,906 题", "数据")}
      ${line("date", "日期", state.date, "考试日期")}
      ${line("more", "其他", [state.momoOk && "墨墨", state.lh === "ok" && "LearnHarness"].filter(Boolean).join(" · "), "墨墨 / 数据")}
    </ul>`;
  },
};

// 这一步算不算「填好了」：填好了主按钮是「下一步」，没填只能跳过
function filled(k) {
  if (k === "subj") return true;
  if (k === "model") return state.chatgpt || state.keyOk;
  if (k === "vault") return state.vault === "new" || !!state.vaultPath;
  if (k === "pack") return state.pack === "ok";
  if (k === "date") return !!state.date;
  if (k === "more") return state.momoOk || state.lh === "ok";
  return false;
}

function render() {
  const end = state.i >= STEPS.length;
  $("#steps").innerHTML = STEPS.map((s, i) => {
    const d = state.done[s.key];
    const mark = d === "ok" ? "✓" : d === "skip" ? "–" : "";
    return `<li><button type="button" data-step="${i}" ${i === state.i ? 'aria-current="step"' : ""}>
      <span class="mark" aria-hidden="true">${mark}</span><span class="name">${s.name}</span></button></li>`;
  }).join("");
  const step = STEPS[state.i];
  const page = $("#page");
  page.innerHTML = end
    ? `<div class="wiz-n">完成</div><h1>准备好了</h1>${pages.end()}`
    : `<div class="wiz-n">${state.i + 1} / ${STEPS.length}</div><h1>${step.title}</h1>${pages[step.key]()}`;
  $("#back").hidden = state.i === 0;
  $("#skip").hidden = end;
  const ok = end || filled(step.key);
  $("#next").textContent = end ? "开始" : state.i === STEPS.length - 1 ? "完成" : "下一步";
  $("#next").disabled = !ok;
  $("#skip").classList.toggle("sec", !ok);
  $("#skip").classList.toggle("txt", ok);
}

function go(i, how) {
  if (how && state.i < STEPS.length) state.done[STEPS[state.i].key] = how;
  state.i = Math.max(0, Math.min(STEPS.length, i));
  const p = $("#page");
  p.classList.remove("page-in");
  void p.offsetWidth;
  p.classList.add("page-in");
  render();
}

document.addEventListener("click", (e) => {
  const t = e.target.closest("button");
  if (!t) return;
  const pseg = t.closest("#p-theme, #p-env");
  if (pseg) {
    for (const b of pseg.children) b.setAttribute("aria-pressed", b === t);
    if (pseg.id === "p-theme") document.documentElement.dataset.theme = t.dataset.v;
    else {
      state.env = t.dataset.v;
      state.vaultPath = "";
      render();
    }
    return;
  }
  const s = t.closest("[data-seg]");
  if (s) {
    const k = s.dataset.seg;
    state.subj[k] = k === "pol" ? t.dataset.v === "考" : t.dataset.v;
    return render();
  }
  if (t.dataset.step) return go(+t.dataset.step);
  if (t.dataset.pick) {
    state[t.dataset.pick] = t.dataset.v;
    return render();
  }
  if (t.dataset.vault) {
    state.vaultPath = t.dataset.vault;
    return render();
  }
  if (t.id === "next") return go(state.i >= STEPS.length ? 0 : state.i + 1, state.i < STEPS.length ? "ok" : null);
  if (t.id === "skip") return go(state.i + 1, "skip");
  if (t.id === "back") return go(state.i - 1);
  if (t.id === "login") {
    t.textContent = "等浏览器登录…";
    t.disabled = true;
    setTimeout(() => {
      state.chatgpt = true;
      render();
    }, 900);
  }
  if (t.id === "pickpack") {
    state.pack = "loading";
    state.packPct = 0;
    const tick = setInterval(() => {
      state.packPct = Math.min(100, state.packPct + 9);
      if (state.packPct >= 100) {
        clearInterval(tick);
        state.pack = "ok";
      }
      if (STEPS[state.i]?.key === "pack") render();
    }, 160);
    render();
  }
  if (t.id === "lh") {
    state.lh = "loading";
    render();
    setTimeout(() => {
      state.lh = "ok";
      if (STEPS[state.i]?.key === "more") render();
    }, 1200);
  }
});

document.addEventListener("submit", (e) => {
  e.preventDefault();
  if (e.target.id === "keyform") {
    state.key = $("#key").value;
    state.keyOk = !!state.key.trim();
  }
  if (e.target.id === "momoform") {
    state.momo = $("#momo").value;
    state.momoOk = !!state.momo.trim();
  }
  render();
});
document.addEventListener("input", (e) => {
  if (e.target.id === "date") {
    state.date = e.target.value;
    $(".days").innerHTML = `${Math.round((Date.parse(`${state.date}T00:00:00`) - Date.parse("2026-11-28T00:00:00")) / 864e5) || "–"}<small>天</small>`;
    $("#next").disabled = !state.date;
  }
});

render();
