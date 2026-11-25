// 拾星星图用到的几个 DOM 小工具（来自插件 ui.js，只留星图用的）。
export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (typeof attrs === "string") node.className = attrs;
  else if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
      else if (k === "value") node.value = v;
      else if (k === "checked") node.checked = !!v;
      else node.setAttribute(k, v === true ? "" : String(v));
    }
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

export const btn = (label, onclick, cls = "sk-btn") =>
  el("button", { type: "button", class: cls, onclick }, label);

export function fmtDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ""
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 星图里的提示：交给应用右下角的提示条（由 React 外壳注入） */
let appToast = null;
export function setToast(fn) {
  appToast = fn;
}
export function toast(_root, message) {
  if (appToast) appToast(String(message));
}

export function errorBox(err) {
  return el("div", "sk-error", `出错了：${err?.message || err}`);
}

export async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const clean = (kids) => kids.flat().filter((c) => c !== null && c !== undefined && c !== false);
export function put(parent, ...kids) {
  parent.append(...clean(kids));
  return parent;
}
export function reset(parent, ...kids) {
  parent.replaceChildren(...clean(kids));
  return parent;
}

/** 夕星的后台操作直接返回结果（{ status: "succeeded", result }），这里只是保持插件的写法 */
export function waitJob(_ctx, job, onProgress) {
  onProgress?.(job);
  if (job?.status === "succeeded") return Promise.resolve(job.result);
  return Promise.reject(new Error(job?.error || "任务失败"));
}
