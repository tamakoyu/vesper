// 用独立视口触发应用原有的媒体查询。切候选、主题和宽度时保留正在操作的页面。
function sample(layouts, mount) {
  const themes = { yuzutsu: "夕星", yumebanchi: "夢番地", sparkle: "スパークル" };
  const widths = { desktop: "桌面", narrow: "720px", ipad: "iPad 横屏" };
  if (new URLSearchParams(location.search).has("screen")) {
    document.body.insertAdjacentHTML("beforeend", `<div class="app">
      <nav class="nav" aria-label="主导航">
        <div class="brand"><span class="mk" aria-hidden="true">
          <svg class="mk-yz" width="18" height="18" viewBox="0 0 20 20"><path d="M2 14.5h16" stroke="currentColor" opacity=".5"/><circle cx="12.5" cy="8" r="2.4" fill="var(--star)"/></svg>
          <span class="mk-yb">夢</span><svg class="mk-sp" width="18" height="18" viewBox="0 0 20 20"><path d="M10 1.5C10.6 6.6 13.4 9.4 18.5 10C13.4 10.6 10.6 13.4 10 18.5C9.4 13.4 6.6 10.6 1.5 10C6.6 9.4 9.4 6.6 10 1.5Z" fill="var(--star)"/></svg>
        </span><b>夕星</b><span>Vesper</span></div>
        <div class="new-sess"><span class="plus"></span>新会话</div>
        <div class="nmenu">${["今日","题库","练习","错题本","专项","拾星","笔记"].map((name,i) =>
          `<span class="ni" ${i >= 5 ? 'data-desktop' : ''}>${name}</span>`).join("")}</div>
        <section class="nsess"><div class="nsess-h"><span>学习会话</span></div>
          <div class="scroll"><div class="grp">今天</div><div class="si"><span class="a">变上限积分</span><span class="b">09:40 · 35 分钟</span></div>
          <div class="grp">昨天</div><div class="si"><span class="a">二叉树的遍历</span><span class="b">昨天 · 42 分钟</span></div></div>
        </section>
      </nav><main class="main"></main></div>`);
    document.querySelector("main").append(document.querySelector("#screen").content.cloneNode(true));
    mount();
    function apply({ theme, width, layout }) {
      if (!Object.hasOwn(themes, theme) || !Object.hasOwn(widths, width) || !Object.hasOwn(layouts, layout)) return;
      const root = document.documentElement;
      root.dataset.theme = theme;
      root.dataset.device = width === "ipad" ? "ipad" : "desktop";
      root.dataset.layout = layout;
    }
    apply({theme:"yuzutsu", width:"desktop", layout:Object.keys(layouts)[0]});
    addEventListener("message", (e) => { if (e.source === parent && e.data?.sample) apply(e.data.sample); });
    return;
  }
  const state = {layout: Object.keys(layouts)[0], theme:"yuzutsu", width:"desktop"};
  const bar = document.createElement("header");
  bar.className = "sample-bar";
  const frame = document.createElement("iframe");
  frame.title = document.title;
  frame.className = "sample-frame";
  function update() {
    document.documentElement.dataset.theme = state.theme;
    document.documentElement.dataset.device = state.width === "ipad" ? "ipad" : "desktop";
    frame.dataset.width = state.width;
    frame.contentWindow?.postMessage({sample: state}, "*");
    for (const b of bar.querySelectorAll("button")) {
      b.setAttribute("aria-pressed", String(state[b.dataset.group] === b.value));
    }
  }
  for (const [key, label, entries] of [
    ["layout", "布局", layouts], ["theme", "主题", themes], ["width", "视口宽度", widths]
  ]) {
    const group = document.createElement("div");
    group.className = "seg";
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", label);
    for (const [value, name] of Object.entries(entries)) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.group = key;
      button.value = value;
      button.textContent = name;
      button.onclick = () => { state[key] = value; update(); };
      group.append(button);
    }
    bar.append(group);
  }
  const url = new URL(location.href);
  url.searchParams.set("screen", "1");
  frame.onload = update;
  frame.src = url.href;
  document.body.append(bar, frame);
  update();
}
