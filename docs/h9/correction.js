// 4310 的 Vite 从仓库根提供模块。直接打开文件时使用同一 KaTeX 包的浏览器版。
async function loadMath() {
  const dist = new URL("../apps/web/node_modules/katex/dist/", document.baseURI);
  if (location.protocol !== "file:") return (await import(new URL("katex.mjs", dist).href)).default;
  await new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = new URL("katex.min.js", dist).href;
    s.onload = resolve;
    s.onerror = reject;
    document.head.append(s);
  });
  return window.katex;
}

sample({ inline: "题下展开", bottom: "底部编辑" }, async () => {
  const el = id => document.getElementById(id);
  const stem = el("stem"), editor = el("editor"), source = el("source"), menu = el("tools");
  const question = {
    stem: String.raw`设 $f(x)=2x$，定义 $F(x)=\int_0^x f(t)\,dt$。
已知 $F'(x)=x$，求 $F(2)$，并用 $f(x)=2x$ 验算。`
  };
  let before, picked, details = false;
  let katex;
  try { katex = await loadMath(); }
  catch {
    stem.textContent = question.stem;
    el("status").textContent = "公式加载失败，请检查本地 KaTeX 依赖后刷新。";
    el("select").disabled = true;
    return;
  }

  // 每个可见片段只映射一次，KaTeX 的 HTML 和 MathML 都指回同一段源码。
  function render(host, text) {
    const fragment = document.createDocumentFragment();
    let offset = 0;
    function piece(from, to, tex, display = false) {
      if (to === from) return;
      const node = document.createElement("span");
      node.dataset.from = from;
      node.dataset.to = to;
      if (tex === undefined) node.textContent = text.slice(from,to);
      else {
        node.dataset.math = "";
        katex.render(tex, node, {displayMode:display, throwOnError:true, trust:false});
      }
      fragment.append(node);
    }
    const open = /(?<!\\)\$\$|(?<!\\)\$|\\\(|\\\[/g;
    for (let match; (match = open.exec(text));) {
      const token = match[0];
      const endToken = { "$":"$", "$$":"$$", "\\(":"\\)", "\\[":"\\]" }[token];
      const start = match.index + token.length;
      let close = text.indexOf(endToken, start);
      while (close > 0 && endToken.startsWith("$") && text[close-1] === "\\")
        close = text.indexOf(endToken, close + 1);
      if (close < 0) throw new Error("公式缺少结束符");
      piece(offset, match.index);
      offset = close + endToken.length;
      piece(match.index, offset, text.slice(start,close), token === "$$" || token === "\\[");
      open.lastIndex = offset;
    }
    piece(offset,text.length);
    host.replaceChildren(fragment);
  }
  function closeMenu() { menu.hidden = true; picked = undefined; }
  function selection() {
    if (!editor.hidden) return;
    const sel = getSelection();
    if (!sel?.rangeCount || sel.isCollapsed) { closeMenu(); return; }
    const range = sel.getRangeAt(0);
    if (!stem.contains(range.commonAncestorContainer)) { closeMenu(); return; }
    const spans = [...stem.children].filter(n => range.intersectsNode(n));
    if (!spans.length) { closeMenu(); return; }
    function edge(span, node, offset, last) {
      if (!span.hasAttribute("data-math") && node === span.firstChild) {
        return Number(span.dataset.from) + offset;
      }
      return Number(last ? span.dataset.to : span.dataset.from);
    }
    picked = [edge(spans[0],range.startContainer,range.startOffset,false),
      edge(spans.at(-1),range.endContainer,range.endOffset,true)];
    const r = range.getBoundingClientRect();
    menu.hidden = false;
    const left = r.left + (r.width-menu.offsetWidth)/2;
    menu.style.left = Math.max(8,Math.min(left,innerWidth-menu.offsetWidth-8))+"px";
    menu.style.top = Math.max(8,Math.min(innerHeight-menu.offsetHeight-8,
      r.top > menu.offsetHeight+12 ? r.top-menu.offsetHeight-6 : r.bottom+6))+"px";
  }
  document.addEventListener("selectionchange", selection);
  document.addEventListener("scroll", () => { if (!menu.hidden) selection(); }, true);
  addEventListener("resize", () => { if (!menu.hidden) selection(); });
  menu.onpointerdown = e => e.preventDefault();
  document.addEventListener("pointerdown", e => {
    if (!menu.contains(e.target) && !stem.contains(e.target)) closeMenu();
  });
  el("select").onclick = () => {
    const range = document.createRange();
    range.selectNodeContents(stem);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    selection();
    el("correct").focus({preventScroll:true});
  };
  el("copy").onclick = async () => {
    if (!picked) return;
    const text = question.stem.slice(...picked);
    try { await navigator.clipboard.writeText(text); el("status").textContent = "已复制原文"; }
    catch { el("status").textContent = "未能复制，请使用系统复制"; }
    closeMenu();
  };

  function preview() {
    let error = "";
    try {
      if (!source.value.trim()) throw new Error("题干不能是空的");
      render(el("preview"),source.value);
    } catch (e) {
      el("preview").replaceChildren();
      error = e.name === "ParseError" ? "公式语法有误" : e.message;
    }
    el("edit-error").textContent = error;
    el("save").disabled = !!error || source.value === question.stem;
  }
  el("correct").onclick = () => {
    if (!picked) return;
    const [start,end] = picked;
    closeMenu();
    getSelection().removeAllRanges();
    editor.hidden = false;
    el("open").disabled = el("select").disabled = el("undo").disabled = true;
    source.value = question.stem;
    preview();
    source.focus();
    source.setSelectionRange(start,end);
  };
  source.oninput = preview;
  function closeEditor() {
    editor.hidden = true;
    el("open").disabled = el("select").disabled = el("undo").disabled = false;
    el("select").focus();
  }
  el("cancel").onclick = closeEditor;
  document.addEventListener("keydown", e => {
    if (e.key !== "Escape") return;
    if (!editor.hidden) closeEditor();
    else if (!menu.hidden) {
      getSelection().removeAllRanges();
      closeMenu();
      el("select").focus();
    }
  });

  function showQuestion() {
    render(stem,question.stem);
    el("undo").hidden = before === undefined;
    document.querySelector(".msgs-in").classList.toggle("details",details);
    el("title").textContent = details ? "题库 · 题目详情" : "变上限积分";
    el("meta").textContent = details ? "数学一 · 合成练习" : "数学一 · 讲题";
    el("card-title").textContent = details ? "题干" : "解答题";
    el("open").textContent = details ? "返回会话题目卡" : "题库详情";
    const bank = document.querySelector(".nmenu").children[1];
    if (details) bank.setAttribute("aria-current","page"); else bank.removeAttribute("aria-current");
  }
  editor.onsubmit = e => {
    e.preventDefault();
    preview();
    if (el("save").disabled) return;
    before = question.stem;
    question.stem = source.value;
    closeEditor();
    showQuestion();
    el("status").textContent = "✓ 已修正题干";
  };
  el("undo").onclick = () => {
    if (before === undefined) return;
    question.stem = before;
    before = undefined;
    showQuestion();
    el("status").textContent = "已恢复上次编辑前的题干";
    el("select").focus();
  };
  el("open").onclick = () => {
    closeMenu();
    getSelection().removeAllRanges();
    details = !details;
    showQuestion();
    stem.focus();
  };
  showQuestion();
});
