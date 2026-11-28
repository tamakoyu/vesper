// 上下文圆圈样板：虚构数据。圆圈表示这段会话最近一次请求占了多少上下文窗口，点开看这段会话的用量和额度。
(() => {
  const st = { theme: "yuzutsu", place: "head", model: "api", fill: 0.25 };
  const WINDOW = { api: 128000, sub: 400000, subno: 400000 };
  const k = (n) =>
    n >= 1e6
      ? `${(n / 1e6).toFixed(2)}M`
      : n >= 1000
        ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k`
        : String(n);
  const R = 7.2;
  const C = 2 * Math.PI * R;

  function ring(frac) {
    return `<svg viewBox="0 0 18 18" width="16" height="16" aria-hidden="true"><circle class="trk" cx="9" cy="9" r="${R}"/><circle class="val" cx="9" cy="9" r="${R}" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - frac)}"/></svg>`;
  }
  const line = (frac, near) =>
    `<div class="cp-line${near ? " near" : ""}"><i style="width:${Math.round(frac * 100)}%"></i></div>`;

  function body() {
    const win = WINDOW[st.model];
    const used = Math.round(win * st.fill);
    const near = st.fill >= 0.8;
    const fresh = st.fill === 0;
    const calls = fresh ? 0 : st.fill > 0.5 ? 41 : 14;
    const input = fresh ? 0 : st.fill > 0.5 ? 2_480_000 : 412_600;
    const hit = st.model === "api" ? 0.92 : 0.87;
    const out = fresh ? 0 : st.fill > 0.5 ? 31_400 : 9_800;
    const think = Math.round(out * (st.model === "api" ? 0.52 : 0.1));
    const cost = (input * (1 - hit) * 2 + input * hit * 0.04 + out * 8) / 1e6;
    let html = `<div class="cp-top"><span class="big">${k(used)}</span><span class="of">/ ${k(win)}</span><span class="sp"></span><span class="pct">${Math.round(st.fill * 100)}%</span></div>${line(st.fill, near)}`;
    html += `<div class="cp-h">这段会话</div><dl class="cp-rows">`;
    if (fresh) html += `<dt class="cp-muted">还没有调用</dt><dd></dd>`;
    else {
      html += `<dt>模型调用</dt><dd>${calls} 次</dd>`;
      html += `<dt>输入</dt><dd>${k(input)} <small>缓存 ${Math.round(hit * 100)}%</small></dd>`;
      html += `<dt>输出</dt><dd>${k(out)} <small>思考 ${k(think)}</small></dd>`;
      if (st.model === "api") html += `<dt>费用</dt><dd>约 ¥${cost.toFixed(2)}</dd>`;
    }
    html += "</dl>";
    if (st.model === "sub") {
      html += `<div class="cp-h">ChatGPT 订阅额度</div><div class="cp-quota">`;
      html += `<div class="q"><span>5 小时</span><span>已用 30%</span>${line(0.3)}<small>2 小时 14 分后重置</small></div>`;
      html += `<div class="q"><span>本周</span><span>已用 12%</span>${line(0.12)}<small>12 月 2 日重置</small></div></div>`;
    }
    if (st.model === "subno")
      html += `<div class="cp-h">ChatGPT 订阅额度</div><div class="cp-muted">现在的登录方式看不到额度</div>`;
    html += `<div class="cp-foot"><span class="cp-muted">${st.model === "api" ? "百炼 · deepseek-v4.1-flash" : "GPT-6.2 Sol · 思考中"}</span><a class="link" href="#">全部用量</a></div>`;
    return { html, near };
  }

  function render() {
    document.documentElement.dataset.theme = st.theme;
    for (const id of ["slot-head", "slot-corner"]) document.getElementById(id).innerHTML = "";
    const host = document.getElementById(st.place === "head" ? "slot-head" : "slot-corner");
    host.className = st.place === "head" ? "ctx-head" : "ctx-corner";
    host.style.position = st.place === "head" ? "relative" : "";
    const { html, near } = body();
    host.innerHTML = `<button type="button" class="hbtn ctx-ring${near ? " near" : ""}" aria-expanded="false" aria-haspopup="dialog" aria-label="上下文用量 ${Math.round(st.fill * 100)}%">${ring(st.fill)}<span class="n">${Math.round(st.fill * 100)}%</span></button><div class="ctx-pop${near ? " near" : ""}" role="dialog" aria-label="这段会话的用量">${html}</div>`;
    const btn = host.querySelector("button");
    const pop = host.querySelector(".ctx-pop");
    const set = (open) => {
      pop.classList.toggle("open", open);
      btn.setAttribute("aria-expanded", String(open));
    };
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      set(!pop.classList.contains("open"));
    });
    pop.addEventListener("click", (e) => e.stopPropagation());
    document.onclick = () => set(false);
    document.onkeydown = (e) => {
      if (e.key === "Escape" && pop.classList.contains("open")) {
        set(false);
        btn.focus();
      }
    };
  }

  function seg(id, key, parse = (v) => v) {
    const box = document.getElementById(id);
    box.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      for (const x of box.querySelectorAll("button")) x.setAttribute("aria-pressed", String(x === b));
      st[key] = parse(b.dataset.v);
      render();
    });
  }
  seg("p-theme", "theme");
  seg("p-place", "place");
  seg("p-model", "model");
  seg("p-fill", "fill", Number);
  render();
})();
