function paperRows() {
  return [
    {
      point: "奇函数积分",
      answer: "0",
      correct: "0",
      tone: "ok",
      score: 5,
      max: 5,
      reason: "对称性",
      cost: 5,
      detail: "积分区间关于原点对称，奇函数两侧的积分正好抵消。",
    },
    {
      point: "变量代换",
      answer: "−2",
      correct: "2",
      tone: "bad",
      score: 0,
      max: 5,
      reason: "换限漏负号",
      cost: 6,
      detail: "代换后上下限从 2 到 0，调换成从 0 到 2 时要再变一次号。",
    },
    {
      point: "分部积分",
      answer: "e − 1",
      correct: "1",
      tone: "half",
      score: null,
      max: 10,
      reason: "漏减积分项",
      cost: 8,
      detail: "对 x·eˣ 分部积分，边界项是 e，还要减去 e − 1，结果为 1。",
    },
    {
      point: "对称换元",
      answer: "−π",
      correct: "π",
      tone: "bad",
      score: 0,
      max: 5,
      reason: "换限漏负号",
      cost: 6,
      detail: "令 t = π − x，微分带一个负号。交换上下限后两个负号相消。",
    },
  ].map((r, i) => ({ ...r, no: i + 1 }));
}
const outcomes = { ok: "对", half: "部分对", bad: "错" };
function resultLabel(r) {
  const mark =
    r.tone === "ok"
      ? "✓ 对"
      : r.tone === "bad"
        ? "✗ 应为 " + r.correct
        : "½ 部分对" + (r.score == null ? "" : ' <span class="n">· ' + r.score + " / " + r.max + "</span>");
  return mark + (r.corrected ? '<span class="faint">（已纠正）</span>' : "");
}

// 在原有「纠正为」展开行里补分，不在批改表内加一列。
function correction(r) {
  const picks = Object.entries(outcomes)
    .map(
      ([key, name]) =>
        `<button class="chip" data-correct="${key}" aria-pressed="${key === r.tone}">${name}</button>`,
    )
    .join("");
  const score =
    r.tone !== "half"
      ? ""
      : `<form class="score-edit">
      <label>得分 <input class="input" type="number" step="0.5" min="0" max="${r.max}" required value="${r.score ?? ""}"> / ${r.max}</label>
      <button class="btn sec sm">补分</button>
    </form>`;
  return `<tr class="rjrow"><td colspan="5">
    <fieldset class="rj" aria-label="纠正判分">
      <span>纠正为</span>${picks}<span class="sp"></span><button class="btn txt sm" data-action="unpick">算了</button>
    </fieldset>${score}</td></tr>`;
}

function grading(rows, open, done) {
  const n = (key) => rows.filter((r) => r.tone === key).length;
  const pending = rows.filter((r) => r.score == null).length;
  const total = rows.reduce((a, r) => a + r.max, 0);
  const got = rows.filter((r) => r.score != null).reduce((a, r) => a + r.score, 0);
  const summary = pending
    ? `<b class="n">${got} 分</b><span>已确定得分 + ${pending} 题未定</span>`
    : `<b class="n">${got} / ${total}</b><span>得分</span>`;
  const next = rows.find((r) => r.tone !== "ok" && !r.explained);
  return `<section class="ctl" aria-label="批改表">
    <div class="ctl-h"><b>批改表</b><span>定积分小测 · 判卷 18 秒</span></div>
    <div class="ctl-b">
      <div class="sum"><div>${summary}</div>${Object.entries(outcomes)
        .map(([key, name]) => `<div><b class="n">${n(key)}</b><span>${name}</span></div>`)
        .join("")}</div>
      <div class="grade-wrap"><table class="grade">
        <thead><tr><th>题</th><th>考点</th><th>你的答案</th><th>结果</th><th><span class="sr">讲解</span></th></tr></thead>
        <tbody>${rows
          .map(
            (r) => `
          <tr class="${r.explained ? "done" : ""}">
            <td class="n">${r.no}</td>
            <td>${r.point}${r.tone === "ok" ? "" : "<small>" + r.reason + "</small>"}</td>
            <td>${r.answer}</td>
            <td class="res"><button class="res-btn ${r.tone}" aria-expanded="${r.no === open}" data-result="${r.no}">
              ${resultLabel(r)}<span class="sr">，点一下纠正${r.tone === "half" ? "或补分" : ""}</span></button></td>
            <td>${
              r.tone === "ok"
                ? ""
                : r.explained
                  ? '<span class="muted">讲过</span>'
                  : `<button class="btn txt sm" data-talk="${r.no}" aria-disabled="${done}">讲这道</button>`
            }</td>
          </tr>${r.no === open ? correction(r) : ""}`,
          )
          .join("")}
        </tbody>
      </table></div>
    </div>
    <div class="ctl-f">${n("bad") ? "<span>错的 " + n("bad") + " 道已进错题本</span>" : ""}
      <span class="sp"></span>${next ? `<button class="btn sec sm" data-from="${next.no}" aria-disabled="${done}">从第 ${next.no} 题讲起</button>` : ""}
    </div>
  </section>`;
}
