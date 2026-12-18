function option(key, value, text, on) {
  return `<button type="button" class="study-setup-option" data-${key}="${value}" aria-pressed="${on}">${text}</button>`;
}
function field(title, options, cls = "") {
  return `<fieldset class="study-setup-row ${cls}"><legend class="study-setup-label">${title}</legend>
    <div class="study-setup-options">${options}</div></fieldset>`;
}
function numeric(key, value, unit, name) {
  return `<label class="quantity"><input class="input" type="number" min="1" step="1" required
    inputmode="numeric" data-number="${key}" aria-label="${name}" value="${value}">${unit}</label>`;
}

function scopeControls(p) {
  if (!["learn", "review", "advanced"].includes(p.mode)) return "";
  const list = modes[p.mode].units || topics[p.topic];
  return `<details class="scope-edit"><summary>范围 · ${p.scope.length} 项</summary>
    <div class="study-setup-options">${list
      .map((title, i) =>
        p.scope.slice(0, p.completed).includes(title)
          ? `<span class="muted">✓ ${title}</span>`
          : option("unit", i, title, p.scope.includes(title)),
      )
      .join("")}</div></details>`;
}
function extras(p, rows) {
  if (p.mode === "review") {
    return field(
      "测底方式",
      probes.map((name, i) => option("probe", i, name, p.probe === i)).join("") +
        (p.probe === 2 ? option("test", "only", "只做摸底", p.testOnly) : ""),
    );
  }
  if (p.mode === "drill") {
    return field(
      "题量",
      [5, 10, 15].map((n) => option("count", n, n + " 道", n === p.count)).join("") +
        numeric("count", p.count, "道", "自定题量"),
    );
  }
  if (p.mode !== "grade" || isScoreOnly(p)) return "";
  const selected = gradeSelection(p, rows);
  const entries = rows.map((r) => [r.tone === "ok" ? "正确题" : r.reason, r.no]);
  const groups = p.byCause
    ? [...new Set(entries.map(([reason]) => reason))].map((reason) => {
        const nos = entries.filter(([k]) => k === reason).map(([, n]) => n);
        return [reason + " · " + nos.join("、"), nos];
      })
    : rows.map((r) => ["第 " + r.no + " 题", [r.no]]);
  return (
    field("讲评范围", option("group", 0, "按题号", !p.byCause) + option("group", 1, "按错因", p.byCause)) +
    `<div class="study-setup-options selections" role="group" aria-label="选讲题目">${groups
      .map(([text, nos]) => {
        const hits = selected.filter((r) => nos.includes(r.no)).length;
        return option("pick", nos.join(","), text, hits === nos.length ? true : hits ? "mixed" : false);
      })
      .join("")}</div>`
  );
}

function timeField(p) {
  const times = [30, 60, 120].map((n) => option("time", n, duration(n), !p.custom && p.minutes === n));
  return field(
    "这次多久",
    times.join("") +
      option("time", "custom", "自定", p.custom) +
      (p.custom ? numeric("minutes", p.minutes, "分钟", "自定分钟数") : "") +
      option("time", "unlimited", "不限", p.minutes === null),
  );
}

function preview(p, est, locked = false) {
  const { now, end, minimum, total, remaining, later, next, tests, tasks } = est;
  if (isScoreOnly(p)) return "批改完成";
  if (!tasks.length) return p.mode === "grade" ? "还没选题" : "还没选择学习范围";
  if (!now && next)
    return `<div class="shortage"><b>时间不够</b> · ${next}至少需要 ${minimum - Math.ceil(p.used / 60)} 分钟
    <button class="btn sec sm" data-extend="${minimum}">改为 ${duration(minimum)}</button></div>`;
  const drill = p.mode === "drill";
  const info = drill
    ? `这次 ${now} 道、以后 ${later} 道`
    : p.testOnly
      ? `这次摸底 ${tests} 道`
      : p.mode === "grade"
        ? "这次讲到" + end
        : (tests && now > tests ? "先测 " + tests + " 道，" : "") + "这次学到" + end;
  const tail = later
    ? `<span>以后还要约 ${duration(remaining)}${drill ? "" : "，从" + next + "开始"}</span>`
    : "<span>这次学完</span>";
  return (
    `<div class="split"><b>${info}</b>${tail}</div>` +
    (drill && later && !locked
      ? `<button class="btn sec sm" data-extend="${total}">延长时间做完 ${p.count} 道</button>`
      : "")
  );
}

function totalLabel(p, rows, depth) {
  const test = { ...p, depth, selected: p.depth === depth ? p.selected : null };
  if (isScoreOnly(test)) return "已用 18 秒";
  const { total } = estimate(test, rows);
  return total ? "约 " + duration(total) : "—";
}
function cards(p, rows, editing = false) {
  const model = modes[p.mode];
  const levels = model.labels
    .map((name, d) => {
      const time = totalLabel(p, rows, d);
      return `<button class="tier" aria-pressed="${d === p.depth}" data-depth="${d}">
      <span class="tier-name"><strong>${name}</strong>${p.recommended === d ? "<small>推荐</small>" : ""}</span>
      <span class="benefit">${model.more[d]}</span><span class="estimate">${time}</span></button>`;
    })
    .join("");
  const progress = editing
    ? `<div class="progress-note">已用 ${clock(p.used)}${
        p.completed ? " · 已完成 " + p.completed + " 项" : ""
      }${p.current ? " · 正在学" + p.current : ""}</div>`
    : "";
  return `<div class="ctl-h"><b>学习安排 · ${model.name}</b><span>${p.topic}</span></div>
    <div class="ctl-b">
      ${progress}<div class="level-head">${scopeControls(p)}${p.testOnly ? "" : "<span>预计总用时</span>"}</div>
      ${p.testOnly ? "" : `<div class="tiers" role="group" aria-label="学到什么程度 · 预计总用时">${levels}</div>`}
      <div class="study-setup-optionset">${extras(p, rows)}${isScoreOnly(p) ? "" : timeField(p)}</div>
    </div>
    <div class="ctl-f">
      <div class="plan-preview" aria-live="polite"></div><span class="sp"></span>
      ${editing ? '<button class="btn sec" data-action="cancel">取消</button>' : ""}
      <button class="btn pri" data-action="confirm">${editing ? "保存" : isScoreOnly(p) ? "结束批改" : "开始学习"}</button>
    </div>`;
}
function readOnly(p, est) {
  const detail = [
    label(p),
    p.mode === "review" && !p.testOnly ? probes[p.probe] : "",
    p.mode === "grade" && p.selected?.length ? "第 " + p.selected.join("、") + " 题" : "",
    isScoreOnly(p) ? "" : duration(p.minutes),
  ]
    .filter(Boolean)
    .join(" · ");
  return `<section class="ctl arrangement" aria-label="已确认的学习安排">
    <div class="ctl-h"><b>学习安排 · ${modes[p.mode].name}</b><span>已确认</span></div>
    <div class="ctl-b"><div class="chosen">${detail}</div>${preview(p, est, true)}</div></section>`;
}

// 表单重绘只替换本卡。用 data 属性恢复焦点，输入数字时保留原生编辑状态。
function mountCard(host, p, rows, editing, onConfirm) {
  function refresh() {
    const est = estimate(p, rows);
    let invalid = "";
    for (const input of host.querySelectorAll("input")) {
      if (!input.validity.valid)
        invalid = input.validity.customError
          ? input.validationMessage
          : input.dataset.number === "count"
            ? "题量须为正整数"
            : "时间须为正整数";
    }
    if (!editing) refreshTrack();
    if (p.completed && !est.next && !est.now && !isScoreOnly(p)) invalid = "还没选择后续内容";
    host.querySelector(".plan-preview").innerHTML = invalid || preview(p, est);
    host.querySelector('[data-action="confirm"]').disabled = !!invalid || (!isScoreOnly(p) && !est.now);
    return est;
  }
  function draw(focus) {
    const expanded = host.querySelector("details")?.open;
    host.innerHTML = cards(p, rows, editing);
    if (expanded) host.querySelector("details").open = true;
    refresh();
    if (focus) host.querySelector(focus)?.focus({ preventScroll: true });
  }
  function setTime(value) {
    p.minutes = value;
    p.custom = value !== null && ![30, 60, 120].includes(value);
  }
  host.oninput = (e) => {
    const input = e.target;
    const key = input.dataset.number;
    if (!key) return;
    if (key === "count" && input.valueAsNumber > 999) input.setCustomValidity("最多 999 道");
    else input.setCustomValidity("");
    if (input.validity.valid) p[key] = input.valueAsNumber;
    if (key === "count") {
      host
        .querySelectorAll("[data-count]")
        .forEach((b) => b.setAttribute("aria-pressed", Number(b.dataset.count) === p.count));
    }
    host.querySelectorAll(".estimate").forEach((el, i) => (el.textContent = totalLabel(p, rows, i)));
    refresh();
  };
  host.onclick = (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    const [key, v] = Object.entries(b.dataset)[0];
    let focus = `[data-${key}="${v}"]`;
    switch (key) {
      case "depth":
        if (p.depth !== +v) p.selected = null;
        p.depth = +v;
        break;
      case "probe":
        p.probe = +v;
        p.testOnly = false;
        break;
      case "test":
        p.testOnly = !p.testOnly;
        break;
      case "count":
        p.count = +v;
        break;
      case "time":
        if (v === "custom") {
          p.custom = true;
          p.minutes ??= 45;
          focus = '[data-number="minutes"]';
        } else setTime(v === "unlimited" ? null : +v);
        break;
      case "extend":
        setTime(+v);
        focus = '[data-time][aria-pressed="true"]';
        break;
      case "unit": {
        const list = modes[p.mode].units || topics[p.topic];
        const locked = p.scope.slice(0, p.completed);
        const pending = list.filter(
          (t, i) => !locked.includes(t) && (i === +v ? !p.scope.includes(t) : p.scope.includes(t)),
        );
        p.scope = locked.concat(pending);
        break;
      }
      case "group":
        p.byCause = !!+v;
        break;
      case "pick": {
        const nos = v.split(",").map(Number);
        const chosen = gradeSelection(p, rows).map((r) => r.no);
        const remove = nos.every((n) => chosen.includes(n));
        p.selected = rows.map((r) => r.no).filter((n) => (nos.includes(n) ? !remove : chosen.includes(n)));
        break;
      }
      case "action":
        if (v === "cancel") return host.close();
        if (v === "confirm") return onConfirm(p, refresh());
        return;
      default:
        return;
    }
    draw(focus);
    if (v === "custom") host.querySelector(focus).select();
  };
  draw();
}
