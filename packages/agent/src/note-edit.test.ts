import { describe, expect, it } from "vitest";
import {
  applyOutput,
  checkDrafts,
  outputs,
  selectNote,
  sourceOf,
  tokens,
  writtenSoFar,
} from "./note-edit.ts";
import type { NoteDraft } from "./types.ts";

const pair = (before: string, after: string) =>
  `<<<<<<< 原文\n${before}\n======= 替换\n${after}\n>>>>>>>`;
function run(
  text: string,
  body: string,
  correct: string[] = [],
  weak: string[] = [],
  wrong: string[] = [],
  partial = false,
) {
  const output = outputs(`=== EDIT: 数学/章 ===\n${body}\n=== END ===`)[0];
  if (!output) throw Error("没有解析出替换");
  const visible = [{ start: 0, end: text.length }];
  return applyOutput(sourceOf(text), output, visible, { correct, wrong, weak }, partial);
}

describe("逐字定位", () => {
  it("正文有等号行，代码块有伪控制行，反斜杠和混用的换行原样保留", () => {
    const a = "正文\n=======\n```txt\n=== END ===\n======= 替换\n>>>>>>>\n```";
    const text = `\uFEFF# 章\r\n${a.replace("\n", "\r\n")}\n去掉\r\n`;
    const formula = "$\\frac{1}{2}$";
    const r = run(text, `${pair("去掉", "")}\n${pair(a, `${a}\n${formula}`)}`);
    expect(r.content).toBe(text.replace("去掉", `${formula}\n`));
    expect(r.changes).toEqual([
      { section: "章", before: "", after: formula },
      { section: "章", before: "去掉", after: "" },
    ]);
  });
  it("只截了代码块的一半也能替换", () => {
    const text = "# 章\n```c\nint a;\nint b;\n```\n后文";
    const body = `${pair("```c\nint a;", "```c\nint a; // 先声明")}\n${pair("后文", "新后文")}`;
    expect(run(text, body).content).toBe("# 章\n```c\nint a; // 先声明\nint b;\n```\n新后文");
  });
  it("补过一次仍定位不到的组跳过并提醒，其余照常保留", () => {
    const body = `${pair("甲", "甲一")}\n${pair("丙", "丙\n丙的新结论")}`;
    expect(() => run("甲\n乙", body)).toThrow("找不到");
    const r = run("甲\n乙", body, [], [], [], true);
    expect(r.content).toBe("甲一\n乙");
    expect(r.warn).toBe("有一处没找到对应的原文，没有放进去：丙的新结论");
    expect(() => run("甲\n乙", pair("丙", "丁"), [], [], [], true)).toThrow("找不到");
  });
  it("空格、重叠的重复子串、没展示的唯一内容都不能猜", () => {
    expect(() => run("空 格", pair("空格", "改"))).toThrow("找不到");
    expect(() => run("aaa", pair("aa", "改"))).toThrow("多处");
    const src = sourceOf(`# 章\n## 其他\n隐藏句\n${"甲".repeat(3000)}\n## 极限\n可见句`);
    const view = selectNote(src, 200, "极限");
    expect(view.prompt).not.toContain("隐藏句");
    expect(() =>
      applyOutput(src, { mode: "EDIT", body: pair("隐藏句", "改"), path: "章" }, view.visible, {
        correct: [],
        wrong: [],
        weak: [],
      }),
    ).toThrow("展示范围");
  });
  it("超长表格只抽中间一行时仍带表头", () => {
    const rows = Array.from({ length: 1000 }, (_, i) => `| ${i} | ${i === 501 ? "$a+b$" : "无"} |`);
    const src = sourceOf(["## 速查", "| 式 | 值 |", "|---|---|", ...rows].join("\n"));
    const view = selectNote(src, 300, "本次公式 $a+b$");
    expect(view.prompt).toContain("| 式 | 值 |\n|---|---|");
    expect(view.prompt).toContain("| 501 | $a+b$ |");
    expect(tokens(view.prompt)).toBeLessThanOrEqual(300);
  });
});

describe("提醒和撤标", () => {
  it("只认对应的无提示做对，薄弱标注优先，保留可独立增加的内容", () => {
    const original = "★ 行列式\n==逆矩阵==";
    const replace = pair(original, " 行列式\n逆矩阵\n新内容");
    const r = run(original, replace, ["行列式", "逆矩阵"], ["逆矩阵"]);
    expect(r.content).toBe(" 行列式\n==逆矩阵==\n新内容");
    expect(r.warn).toContain("去掉了原有的★");
    expect(r.warn).toContain("保留了原有的高亮");
    expect(run(original, replace, ["其他考点"]).content).toBe(`${original}\n新内容`);
  });
  it("撤高亮看做对的是不是同一件事，同一处又做错过就保留", () => {
    const text = "# 行列式\n## 性质\n- ==交换两行行列式变号==";
    const body = pair("- ==交换两行行列式变号==", "- 交换两行行列式变号");
    const same = "行列式的基本性质\n交换两行后行列式的值是多少";
    expect(run(text, body, [same]).content).not.toContain("==");
    expect(run(text, body, ["具体行列式的计算\n计算二阶行列式的值"]).content).toBe(text);
    expect(run(text, body, [same], [], ["交换两行后行列式变号还是不变"]).content).toBe(text);
  });
  it("原文本来就有的坏链不算这次的", () => {
    const draft = { path: "数学/a.md", content: "[[没有]]\n[[也没有]]", warn: "" } as NoteDraft;
    checkDrafts([draft], ["数学/a.md"], () => "[[没有]]");
    expect(draft.warn).toBe("双链「也没有」找不到唯一的笔记");
  });
  it("单独删星、整行删高亮或只删半边等号也拦住", () => {
    for (const p of [pair("★", ""), pair("==结论==", ""), pair("==结论", "结论")]) {
      const s = "★ 陷阱\n==结论==";
      const r = run(s, p);
      expect(r.content).toBe(s);
      expect(r.warn).toContain("保留");
    }
  });
  it("小节、例题框、大段删除和重复新增分别提醒", () => {
    const old = `## 旧节\n> [!example] 例\n${"解".repeat(200)}`;
    const dup = "另一节的原文".repeat(25);
    const r = run(`${old}\n## 新节\n${dup}`, `${pair(old, "")}\n${pair(dup, `${dup}\n${dup}`)}`);
    for (const word of ["小节", "例题框", "大段原文", "重复"]) expect(r.warn).toContain(word);
  });
  it("校验表格、公式、双链时跳过代码，并认同批新建目标", () => {
    const note: NoteDraft = {
      path: "数学/甲.md",
      kind: "章节",
      warn: "",
      content: "| 甲 | 乙 |\n|---|---|\n| 缺列 |\n$\\int\n[[乙]] [[坏链|别名]]\n```\n[[忽略]]\n```",
      action: "create",
      originalHash: null,
      reason: "",
    };
    const next = {
      ...note,
      path: "数学/乙.md",
      content: "$a$ 和 $$x$$\n| 甲 | 乙 |\n|---|---|\n| a\\|b | c |",
    };
    checkDrafts([note, next], []);
    for (const word of ["表格列数", "公式定界符", "坏链"]) expect(note.warn).toContain(word);
    expect(note.warn).not.toMatch(/忽略|乙/);
    expect(next.warn).toBe("");
  });
});

it("单段长正文保留章首标记原句和匹配句", () => {
  const src = sourceOf(
    `## 甲\n★ 注意 ==条件==。${"背景。".repeat(12000)}考点二阶行列式。${"背景。".repeat(12000)}`,
  );
  const view = selectNote(src, 1500, "二阶行列式");
  expect(view.prompt).toContain("★ 注意 ==条件==。");
  expect(view.prompt).toContain("考点二阶行列式。");
  expect(tokens(view.prompt)).toBeLessThanOrEqual(1500);
});

it("误把整篇塞进一个替换组时也不能重复粘贴全文", () => {
  const original = "# 第一章\n原有段落\n尾部";
  expect(() => run(original, pair("尾部", `尾部\n${original}`))).toThrow("全文");
});

describe("writtenSoFar 流式进度", () => {
  const edit = [
    "=== EDIT: 数学/线代/01-行列式 ===",
    "<<<<<<< 原文",
    "照抄的原文不计字",
    "======= 替换",
    "- 两行互换，行列式**变号**。",
    ">>>>>>>",
    "=== END ===",
  ].join("\n");
  const file =
    "=== FILE: 数学/线代/00-总览 ===\n| 01 行列式 | $\\lvert A\\rvert$ 已复习 |\n=== END ===";

  it("只数新内容，写完的打勾，给出最近一整行", () => {
    expect(writtenSoFar("先想一想\n=== EDIT: 数学/线")).toEqual({ files: [], line: "" });
    const half = writtenSoFar(edit.slice(0, edit.indexOf(">>>>>>>") + 3));
    expect(half).toEqual({
      files: [{ path: "数学/线代/01-行列式.md", chars: 16, done: false }],
      line: "两行互换，行列式**变号**。",
    });
    expect(writtenSoFar(edit).files[0]?.done).toBe(true);
    expect(writtenSoFar(`${edit}\n${file}`)).toEqual({
      files: [
        { path: "数学/线代/01-行列式.md", chars: 16, done: true },
        { path: "数学/线代/00-总览.md", chars: 26, done: true },
      ],
      line: "01 行列式 · $\\lvert A\\rvert$ 已复习",
    });
  });

  it("逐字到达时字数只增不减，没写完的公式和分隔行不显示", () => {
    const raw = `${edit}\n=== FILE: 数学/新 ===\n| --- | --- |\n设 $x\n=== END ===`;
    let before = 0;
    for (let i = 1; i <= raw.length; i++) {
      const { files, line } = writtenSoFar(raw.slice(0, i));
      const total = files.reduce((n, f) => n + f.chars, 0);
      expect(total).toBeGreaterThanOrEqual(before);
      expect(["", "两行互换，行列式**变号**。"]).toContain(line);
      before = total;
    }
  });
});
