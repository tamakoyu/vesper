// 两个笔记库都只存在当前页面的内存里，以便直接试写、改名和制造版本冲突。
function note(title, folder, text, frontmatter = "") {
  return { title, folder, text, frontmatter, draft: text, conflict: false };
}
const vaults = {
  内置笔记库: [
    note(
      "等价无穷小",
      "数学",
      "## 使用条件\n当 $u \\to 0$ 时，$\\sin u \\sim u$。\n\n## 做题记录\n乘除式先拆因子。遇到根式差，参见 [[有理化]]。",
      "---\ntags: [数学, 极限]\n---",
    ),
    note("有理化", "数学", "## 共轭式\n根式相减时先乘共轭式，再看能否用 [[等价无穷小]]。"),
    note("分页地址转换", "408", "虚拟页号查页表，页内偏移保持不变。"),
  ],
  "Obsidian 样例库": [
    note(
      "复习索引",
      "计划",
      "## 本周复习\n重做 [[栈与队列]] 的出队顺序题。",
      "---\ntags: [计划]\n---",
    ),
    note("栈与队列", "408", "栈从栈顶弹出，普通队列从队头出队。"),
  ],
};
let vault = "内置笔记库",
  currentNote = vaults[vault][0],
  search = "",
  editor = false;
let naming = "",
  noteMessage = "";
const notes = () => vaults[vault];
const vaultPicker = () => seg(Object.keys(vaults), vault, "vault", "样例笔记库");
function references(text) {
  return Array.from(text.matchAll(/\[\[([^\]\n]+)\]\]/g), (match) => match[1]);
}
function preview(text) {
  return text
    .split(/\n/)
    .filter((line) => line.trim())
    .map((line) => {
      const heading = line.match(/^#{1,3}\s+/);
      const body = line
        .slice(heading?.[0].length ?? 0)
        .split(/(\[\[[^\]\n]+\]\])/g)
        .map((piece) => {
          if (!piece.startsWith("[[") || !piece.endsWith("]]")) return rich(piece);
          const target = piece.slice(2, -2);
          return cmd(target, "wikilink", target, "linkbtn");
        })
        .join("");
      return heading ? "<h3>" + body + "</h3>" : '<p class="prose">' + body + "</p>";
    })
    .join("");
}
function backlinks() {
  const links = notes().filter(
    (n) => n !== currentNote && references(n.draft).includes(currentNote.title),
  );
  return links.length
    ? links.map((n) => cmd(n.title, "note", n.title, "linkbtn")).join(" ")
    : "<small>暂无反向链接</small>";
}
function files() {
  const term = search.toLocaleLowerCase().trim();
  const found = notes().filter((n) =>
    [n.title, n.draft, n.frontmatter].some((v) => v.toLocaleLowerCase().includes(term)),
  );
  return (
    [...new Set(found.map((n) => n.folder))]
      .map(
        (folder) =>
          `<details open><summary>${escapeHtml(folder)}</summary>${found
            .filter((n) => n.folder === folder)
            .map((n) => item(n.title, currentNote.title, "note"))
            .join("")}</details>`,
      )
      .join("") || "<p class='meta'>没有匹配的笔记</p>"
  );
}
function notesPage() {
  const n = currentNote;
  const index = `<label>全文搜索<input type="search" class="input search" id="search" value="${escapeHtml(search)}"></label>
    <div id="files">${files()}</div><div class="block">${cmd("新建笔记", "new-note")}</div>`;
  const nameForm = naming
    ? `<form id="name-form" class="stack block"><label>${naming === "new" ? "新笔记名称" : "新名称"}
    <input class="input" id="note-name" required value="${naming === "rename" ? escapeHtml(n.title) : ""}"></label>
    <button class="btn sec">确定</button>${cmd("取消", "cancel-name", "", "btn txt")}</form>`
    : "";
  const editing = editor
    ? `<div class="block stack"><label for="draft">Markdown</label>
    <textarea class="input note-body" id="draft" spellcheck="false">${escapeHtml(n.draft)}</textarea>
    <div class="actions">${cmd("保存笔记", "save-note", "", "btn pri")}<small id="dirty">${n.draft !== n.text ? "有未保存修改" : "已保存"}</small></div></div>`
    : "";
  const conflict = n.conflict
    ? `<div class="block stack" role="status"><h3>文件已在外部修改</h3>
    <details><summary>查看外部版本</summary><div>${preview(n.text)}</div></details>
    <div class="actions">${cmd("将草稿另存为副本", "copy-note")}${cmd("读取外部版本", "reload-note")}</div></div>`
    : "";
  return columns(
    index,
    `<div class="eyebrow">${vault} / ${escapeHtml(n.folder)}</div>
    <div class="bar"><h2>${escapeHtml(n.title)}</h2>${cmd("改名", "rename-note", "", "btn txt sm")}</div>
    ${nameForm}<div class="bar">${seg(["阅读", "编辑"], editor ? "编辑" : "阅读", "editor", "笔记视图")}</div>
    <p id="note-message" class="feedback" role="status">${escapeHtml(noteMessage)}</p>
    ${conflict}${n.frontmatter ? `<details><summary>文件属性</summary><pre>${escapeHtml(n.frontmatter)}</pre></details>` : ""}
    ${editing}<div class="block stack">${editor ? "<h3>实时预览</h3>" : ""}<article class="stack" id="preview">${preview(n.draft)}</article></div>
    <div class="block stack"><h3>反向链接</h3>${backlinks()}</div>
    ${editor && !n.conflict ? `<div class="block">${cmd("模拟外部修改", "external", "", "btn txt sm")}</div>` : ""}`,
  );
}
function selectNote(n) {
  currentNote = n;
  naming = "";
  noteMessage = "";
}
function handleNoteAction(action, value) {
  const n = currentNote;
  switch (action) {
    case "vault":
      if (value !== vault) {
        vault = value;
        search = "";
        selectNote(notes()[0]);
      }
      break;
    case "note":
    case "wikilink": {
      const target = notes().find((x) => x.title === value);
      if (target) selectNote(target);
      else noteMessage = "库中还没有《" + value + "》。";
      break;
    }
    case "editor":
      editor = value === "编辑";
      break;
    case "new-note":
      naming = "new";
      break;
    case "rename-note":
      naming = "rename";
      break;
    case "cancel-name":
      naming = "";
      break;
    case "save-note":
      if (n.conflict) noteMessage = "请先处理外部修改。";
      else {
        n.text = n.draft;
        noteMessage = "已保存到样例库。";
      }
      break;
    case "external":
      n.text += "\n\n外部补记：下次复习时重新核对条件。";
      n.conflict = true;
      noteMessage = "";
      break;
    case "reload-note":
      n.draft = n.text;
      n.conflict = false;
      noteMessage = "已读取外部版本。";
      break;
    case "copy-note": {
      let title = n.title + " · 副本",
        suffix = 2;
      while (notes().some((x) => x.title === title)) title = n.title + " · 副本 " + suffix++;
      const copy = note(title, n.folder, n.draft, n.frontmatter);
      notes().push(copy);
      n.draft = n.text;
      n.conflict = false;
      selectNote(copy);
      noteMessage = "草稿已另存，原笔记保留外部版本。";
      break;
    }
    default:
      return false;
  }
  return true;
}
document.addEventListener("input", (ev) => {
  if (ev.target.id === "search") {
    search = ev.target.value;
    $("#files").innerHTML = files();
  }
  if (ev.target.id === "draft") {
    currentNote.draft = ev.target.value;
    $("#preview").innerHTML = preview(currentNote.draft);
    $("#dirty").textContent = currentNote.draft === currentNote.text ? "已保存" : "有未保存修改";
    $("#note-message").textContent = "";
    noteMessage = "";
  }
});
document.addEventListener("submit", (ev) => {
  if (ev.target.id !== "name-form") return;
  ev.preventDefault();
  const field = $("#note-name"),
    title = field.value.trim();
  if (
    !title ||
    title.includes("[") ||
    title.includes("]") ||
    notes().some((n) => n.title === title && (naming === "new" || n !== currentNote))
  ) {
    field.setCustomValidity("请填写未占用且不含方括号的笔记名称。");
    field.reportValidity();
    field.addEventListener("input", () => field.setCustomValidity(""), { once: true });
    return;
  }
  if (naming === "new") {
    const n = note(title, currentNote.folder, "");
    notes().push(n);
    selectNote(n);
    editor = true;
    search = "";
  } else {
    const previous = "[[" + currentNote.title + "]]",
      updated = "[[" + title + "]]";
    currentNote.title = title;
    for (const n of notes()) {
      n.text = n.text.split(previous).join(updated);
      n.draft = n.draft.split(previous).join(updated);
    }
    naming = "";
    noteMessage = "已改名。";
  }
  render();
  ($("#draft") ?? document.querySelector('[data-action="rename-note"]')).focus();
});
