import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { migrate, openDatabase } from "@vesper/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { noteIndex } from "./note-blocks.ts";
import { noteTokens, openingNotes, retrieveNotes } from "./note-retrieval.ts";
import { NoteTurn } from "./note-session.ts";
import type { Arrangement } from "./study-arrangement.ts";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "n3-blocks-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function put(path: string, source: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), source);
}
it("章节、速查和直接双链的题型互补，限篇或指定节时不越界", () => {
  const path = "数学/线代/公式速查/01-甲.md";
  const chapter = "数学/线代/01-甲.md";
  const topic = "数学/线代/题型/展开.md";
  put(path, "# 甲\n## 第一节\n条件甲");
  put(chapter, "# 甲\n条件乙\n\n[[数学/线代/题型/展开#题型|题型]]");
  put(topic, "# 题型\n条件丙");
  for (const p of [
    "数学/高数/01-甲.md",
    "数学/线代/02-甲.md",
    "数学/线代/题型/无关.md",
    "计划/01-甲.md",
  ])
    put(p, "条件丁");
  const read = (query: string) => retrieveNotes(root, { path, query }).output;
  expect(read("条件乙")).toMatchObject({ blocks: [{ path: chapter }] });
  expect(read("条件丙")).toMatchObject({ blocks: [{ path: topic }] });
  expect(read("条件丁")).toContain("没有结果");
  expect(retrieveNotes(root, { path, query: "条件乙" }, { strict: true }).output).toContain(
    "没有结果",
  );
  expect(retrieveNotes(root, { path, query: "条件乙", heading: "第一节" }).output).toContain(
    "没有结果",
  );
  expect(retrieveNotes(root, { query: "计划：条件丁" }).output).toMatchObject({
    blocks: [{ path: "计划/01-甲.md" }],
  });
});
it("段落、例题、引用和公式保留位置，条件不丢，围栏与普通说明不计标记", () => {
  const source =
    "\uFEFF---\r\n# 假\r\n---\r\n# 甲\r\n### 细节\r\n> [!example] 例\r\n> 例文\r\n\r\n> 引用\n\n~~~c\n# 假\nx==y==0\n~~~\n普通 ★ 说明\n\n- ★ ==易错==\n\n当 x>0 时：\n$$\n\\left(Ａ_{1}\\,−b\\right) \\times c\n$$\n其中 c 为常数。";
  const parsed = noteIndex(source);
  expect(parsed.headings.map((h) => h.section)).toEqual(["甲", "甲 / 细节"]);
  expect(parsed.marks.map((m) => source[m.at])).toEqual(["★", "="]);
  expect(parsed.blocks.map((b) => b.kind)).toEqual([
    "heading",
    "heading",
    "example",
    "quote",
    "code",
    "paragraph",
    "list",
    "formula",
  ]);
  const path = "数学/例.md";
  put(path, source);
  expect(retrieveNotes(root, { path, query: "(a_1-b)×c" }).output).toMatchObject({
    blocks: [
      {
        start: source.indexOf("当 x"),
        end: source.length,
        body: source.slice(source.indexOf("当 x")),
      },
    ],
  });
  expect(retrieveNotes(root, { path }).output).toMatchObject({ 正文: source });
});
it("长无标题正文中直接取到目标，换版后旧位置不能继续", () => {
  const path = "数学/甲.md";
  const source = `${"甲".repeat(18000)}目标原话。`;
  put(path, source);
  const result = retrieveNotes(root, { path, query: "目标原话" }).output;
  expect(JSON.stringify(result)).toContain("目标原话");
  if (
    typeof result === "string" ||
    !("blocks" in result) ||
    !("beforeCursor" in result) ||
    typeof result.beforeCursor !== "string"
  )
    throw Error("缺少前段游标");
  let before = "",
    cursor: string | undefined = result.beforeCursor;
  while (cursor) {
    const page: ReturnType<typeof retrieveNotes>["output"] = retrieveNotes(root, { cursor }).output;
    if (typeof page === "string" || !("正文" in page)) throw Error("缺少前段");
    before += page.正文;
    cursor = page.cursor;
  }
  expect(before + result.blocks[0]?.body).toBe(source);
  const first = retrieveNotes(root, { path }).output;
  if (typeof first === "string" || !("正文" in first) || !first.cursor) throw Error("缺页");
  expect(noteTokens(first)).toBeLessThanOrEqual(1200);
  put(path, source.replace("目标", "新的"));
  expect(retrieveNotes(root, { cursor: first.cursor }).output).toContain("版本过期");
  expect(retrieveNotes(root, { path, version: first.version, offset: first.end }).output).toContain(
    "版本过期",
  );
});

it.each([10000, 50000, 200000])("%i 字的五种结构可定位，逐页按源位置拼回全文", (length) => {
  const line = "示例段落。\r\n";
  const heading = "# 主题\r\n";
  const header = "|公式|备注|\r\n|---|---|\r\n";
  const table = "|甲|乙|\r\n";
  const target = "唯一目标和完整条件";
  const formula = `$$\r\n${Array.from({ length: 500 }, (_, i) => `f_{${i}}=${i === 310 ? target : "a+b"}\\\\\r\n`).join("")}$$`;
  for (const [name, first, filler, marker] of [
    ["单节", heading, line, target],
    ["无标题", "", line, target],
    ["重名", `${heading}## 甲\n### 同名\n`, line, `## 乙\n### 同名\n${target}`],
    ["大表", heading + header, table, `|${target}|甲|`],
    ["公式", heading, line, formula],
  ] as const) {
    const path = `数学/${name}.md`;
    const source =
      first +
      filler.repeat(Math.floor((length - first.length - marker.length) / filler.length)) +
      marker;
    put(path, source);
    let page = retrieveNotes(root, { path, query: "唯一目标" }).output;
    let body = "";
    for (let n = 1; ; n++) {
      expect(n).toBeLessThanOrEqual(name === "公式" ? 5 : 1);
      if (typeof page === "string" || !("blocks" in page) || !page.blocks[0])
        throw Error("缺少目标块");
      const block = page.blocks[0];
      expect(noteTokens(page)).toBeLessThanOrEqual(1200);
      expect(block.body).toBe(source.slice(block.start, block.end));
      if (name === "大表") expect(block.header).toBe(header);
      if (name === "重名") expect(block.section).toContain("乙 / 同名");
      body += block.body;
      if (!page.cursor) break;
      page = retrieveNotes(root, { cursor: page.cursor }).output;
    }
    expect(body).toContain(name === "公式" ? formula : target);
    let text = "",
      result = retrieveNotes(root, { path }).output;
    for (;;) {
      if (typeof result === "string" || !("正文" in result)) throw Error("缺少正文页");
      expect(result.start).toBe(text.length);
      expect(result.end).toBeGreaterThan(text.length);
      text += result.正文;
      if (!result.cursor) break;
      result = retrieveNotes(root, { cursor: result.cursor }).output;
    }
    expect(text).toBe(source);
  }
});

function course() {
  const chapter = "数学/线代/01-行列式.md";
  const sheet = "数学/线代/公式速查/01-行列式.md";
  put(
    chapter,
    `# 行列式
以后算逆矩阵时还能用到。
## 排列与逆序
### 知识点
**逆序数**是逆序对的个数。
### 做题方法
#### 计算逆序数
1. 标出较大的前项。
2. 合计每个前项的贡献。
## 行列式的定义
### 知识点
- 二阶：两条对角线分别相乘再作差。
- 三阶：六项相加。
- 上三角行列式只看对角元。
## 行列式的性质
### 知识点
> [!important] 运算清单
${Array.from({ length: 6 }, (_, i) => `> ${i + 1}. 规则${i + 1}`).join("\n")}

推论：
- 重行必零。
## 按行（列）展开
### 知识点
- **余子式**取删减后的方阵行列式。
- **代数余子式**附上符号 $(-1)^{i+j}$。

> [!important] 展开定理
> 沿所选行逐项相乘求和。
> 推论是交叉求和为零。
### 做题方法
#### 展开例题
> [!example] 单个零元
> 找代数余子式。
## 常见行列式
### 知识点
> [!important] 范德蒙德行列式
> 结论是差的连乘积。
### 做题方法
#### 化成范德蒙德行列式
> [!example] 范德蒙德行列式
> 尝试换列。`,
  );
  put(
    sheet,
    String.raw`# 速查 行列式
## 排列与定义
| 条件 | 结果 |
|---|---|
| 完全逆序 | 最大 |
## 性质
| 操作 | 变化 |
|---|---|
| 交换两行 | 反号 |
| 整行翻倍 | 翻倍 |
| 行相同 | 为零 |
## 按行（列）展开
| 方向 | 结果 |
|---|---|
| 横 | 和 |
| 纵 | 和 |
## 常见行列式
| 式 | 值 |
|---|---|
| $\begin{vmatrix}a&b\\c&d\end{vmatrix}$ | ad-bc |
| 范德蒙德 | 差的积 |`,
  );
  put(
    "数学/高数/01-函数与极限.md",
    `# 函数与极限
## 本章题型
[[函数极限]]
## 周期性
### 知识点
平移后图像重合。
## 奇偶性与反函数
### 知识点
交换坐标。
## 等价无穷小与函数极限
### 知识点
确定趋近方向。
再比较比值。
## 复合函数的定义域
先处理内层。
## 加性函数
先代入零。
## 数列极限
指标取正整数。
## 幂指型极限
先取对数。`,
  );
  put(
    "数学/高数/02-微分.md",
    `# 微分
## 泰勒公式与余项
### 知识点
局部可导时，展开如下：

$$x+o(x)$$
其中变量趋于零。
## 罗尔定理
端点取值相同。
## 极值与闭区间最值
看导数变号。
## 参数方程的导数
二阶导数要再次换元。
## 求导法则
先判可导性。`,
  );
  put(
    "数学/高数/05-定积分.md",
    `# 定积分
## 反常积分
### 知识点
**p 积分**：
| 位置 | 收敛 |
|---|---|
| 右端 | p>1 |
| 原点 | p<1 |

**比较判别法**：用已知敛散性的函数作界。`,
  );
  put(
    "数学/高数/题型/反常积分敛散性判断.md",
    "# 反常积分敛散性判断\n## 解题步骤\n1. 找奇点。\n2. 分别检查收敛性。",
  );
  put("数学/高数/00-课程总览.md", "# 总览\n## 不定积分\n洛必达法则\n## 克拉默法则\n下一次课");
  put(
    "408/C语言/12-指针.md",
    "# 指针\n## 指针变量的定义\n存放地址。\n## 指针作为函数参数\n读写所指对象。\n## 堆空间\n- `malloc`：申请存储。",
  );
  put(
    "408/C语言/08-循环.md",
    "# 循环\n## 跳转控制\n### 易混辨析\n|项|break|continue|\n|--|--|--|\n|去向|循环外|下一轮|\n## 递归\n适用于二叉树遍历。\n" +
      [
        ["while 循环", "先测试条件。若为假，循环体一次也不进。"],
        ["for 循环", "初始化只做一次。每轮结束再更新计数器。"],
        ["嵌套循环", "外层每走一步，内层重新开始。总次数取决于两层边界。"],
        ["二维数组", "下标分行和列。内层数组连续排列。"],
        ["归并排序", "递归处理左右区间。合并时比较两端队首。"],
        ["汉诺塔", "先移走上面的盘。移动底盘后再把上面的盘放回去。"],
        ["数组作为函数参数", "形参会调整为指针。另传长度。"],
        ["全局变量", "在函数体之外声明。具有静态存储期。"],
        ["结构体的内存布局", "成员按声明顺序排列。中间可能有填充。"],
        ["case 穿越", "分支末尾未退出时，接着执行下一段。标签不做额外检测。"],
        ["字符串字面值", "末尾自动补零。尝试修改会引发未定义行为。"],
        ["递归的优缺点", "适合描述自相似问题。递归过深会耗尽调用栈。"],
      ]
        .map(([title, body]) => `## ${title}\n### 知识点\n${body}`)
        .join("\n"),
  );
  return { chapter, sheet };
}

it("整节取知识点和速查表，点名优先，精确形状只带目标行与定义", () => {
  const { chapter, sheet } = course();
  const query = "行列式的性质";
  const main = { path: chapter, body: expect.stringMatching(/规则1[\s\S]*规则6[\s\S]*重行/) };
  const table = {
    path: sheet,
    header: expect.stringContaining("操作"),
    body: expect.stringMatching(/交换两行[\s\S]*行相同/),
  };
  expect(retrieveNotes(root, { query }).output).toMatchObject({
    status: "hit",
    blocks: [main, table],
  });
  expect(retrieveNotes(root, { path: sheet, query }).output).toMatchObject({
    blocks: [table, main],
  });
  expect(retrieveNotes(root, { path: sheet, query: "二阶行列式" }).output).toMatchObject({
    blocks: [
      { body: expect.stringContaining("ad-bc") },
      { body: expect.stringContaining("对角线") },
    ],
  });
  for (const query of ["按行展开定理", "行列式按列展开", "行列式按行列展开定理"])
    expect(retrieveNotes(root, { query }).output).toMatchObject({
      blocks: [
        { body: expect.stringMatching(/展开定理[\s\S]*推论/) },
        { header: expect.stringContaining("方向"), body: expect.stringContaining("纵") },
      ],
    });
  expect(retrieveNotes(root, { query: "范德蒙德行列式" }).output).toMatchObject({
    blocks: [
      { body: expect.stringContaining("连乘积") },
      { body: expect.stringContaining("差的积") },
    ],
  });
});

it("顺带提到、目录和相邻对象均不作为依据，宽泛查询只给近似入口", () => {
  course();
  for (const query of [
    "逆矩阵",
    "二叉树",
    "TCP 三次握手",
    "克拉默法则",
    "洛必达法则",
    "定积分的性质",
    "不定积分",
  ]) {
    const r = retrieveNotes(root, { query }).output;
    expect(r, query).toContain("没有结果");
    if (["逆矩阵", "二叉树"].includes(query)) expect(r).toContain("候选");
  }
  const page = retrieveNotes(root, { query: "函数" }).output;
  if (typeof page === "string" || !("blocks" in page)) throw Error("缺少入口");
  expect(page.status).toBe("partial");
  expect(page.blocks.length).toBeGreaterThanOrEqual(2);
  expect(page.blocks.length).toBeLessThanOrEqual(3);
  for (const b of page.blocks) {
    expect(b.approx).toBe(true);
    expect(b.body).toMatch(/^#+ .*函数/);
  }
});
it.each([
  ["余子式", "展开 / 知识点", "代数余子式"],
  ["代数余子式的符号", "展开 / 知识点", "(-1)"],
  ["函数极限", "与函数极限", "比值"],
  ["等价无穷小", "与函数极限", "趋近"],
  ["泰勒公式 余项", "泰勒公式", "x+o(x)"],
  ["指针", "指针变量", "地址"],
  ["逆序数怎么算", "计算逆序数", "合计"],
  ["周期函数", "周期性", "平移"],
  ["反函数", "与反函数", "交换"],
  ["反常积分收敛怎么判断", "解题步骤", "找奇点"],
  ["p 积分", "反常积分", "p<1"],
  ["参数方程求二阶导", "参数方程", "二阶导"],
  ["罗尔定理", "罗尔", "端点"],
  ["极值的判断", "极值", "变号"],
  ["break 和 continue 的区别", "易混辨析", "下一轮"],
  ["指针作为函数参数", "指针作为", "读写"],
  ["malloc", "堆空间", "申请"],
  ["行列式的定义是什么", "行列式的定义", "对角线"],
  ["交换两行", "性质", "翻倍"],
  ["三阶行列式", "行列式的定义", "六项"],
  ["上三角行列式", "行列式的定义", "对角元"],
  ["完全逆序", "排列与定义", "最大"],
  ["行列式按行展开的例题", "展开例题", "单个零元"],
  ["比较判别法", "反常积分", "作界"],
  ["闭区间最值", "极值", "变号"],
  ["复合函数的定义域", "复合函数的定义域", "内层"],
  ["加性函数", "加性函数", "代入零"],
  ["数列极限", "数列极限", "正整数"],
  ["求导法则", "求导法则", "可导性"],
  ["幂指型极限", "幂指型极限", "对数"],
  ["while 循环", "while 循环", "先测试条件"],
  ["for 循环", "for 循环", "更新计数器"],
  ["嵌套循环", "嵌套循环", "两层边界"],
  ["二维数组", "二维数组", "内层数组"],
  ["归并排序", "归并排序", "合并时"],
  ["汉诺塔", "汉诺塔", "移动底盘"],
  ["数组作为函数参数", "数组作为函数参数", "另传长度"],
  ["全局变量", "全局变量", "静态存储期"],
  ["结构体的内存布局", "结构体的内存布局", "填充"],
  ["case 穿越", "case 穿越", "下一段"],
  ["字符串字面值", "字符串字面值", "自动补零"],
  ["递归的优缺点", "递归的优缺点", "调用栈"],
] as string[][])("按小节定位 %s", (query, section, content) => {
  course();
  const page = retrieveNotes(root, { query }).output;
  if (typeof page === "string" || !("blocks" in page)) throw Error(`未命中${query}`);
  expect(page.status).toBe("hit");
  expect(page.blocks[0]?.section).toContain(section);
  expect(page.blocks[0]?.body).toContain(content);
});

it("开场与单元共用标题选择，小预算带全相邻列表和引导语，已读段不重复", () => {
  const path = "数学/过程.md";
  const list = "**投影规则**如下：\n\n- 选取方向。\n- 计算内积。\n- 还原向量。\n";
  const source = `# 运算\n## 投影的性质\n### 知识点\n${"另".repeat(800)}。\n\n${list}\n${"远".repeat(900)}`;
  put(path, source);
  expect(openingNotes(root, "数学", ["投影性质"])[0]?.命中).toEqual([
    [source.indexOf("## 投影"), "投影的性质"],
  ]);
  const result = retrieveNotes(
    root,
    {},
    { terms: ["投影性质"], context: ["理解投影规则"], budget: 170 },
  ).output;
  expect(result).toMatchObject({ blocks: [{ body: list }] });
  expect(noteTokens(result)).toBeLessThanOrEqual(170);
  const next = retrieveNotes(
    root,
    { query: "投影性质" },
    { skip: (_p, _v, b) => b.start >= source.indexOf("**投影") },
  ).output;
  expect(JSON.stringify(next)).not.toContain("计算内积");
});
it("表中间的目标带表头和两侧行，保持区间，不能只取一行", () => {
  const path = "数学/对照.md";
  const header = "|名|值|\n|--|--|\n";
  const source = `# 对照\n${header}${Array.from({ length: 180 }, (_, i) => `|点${i}|数值${i}|\n`).join("")}`;
  put(path, source);
  const page = retrieveNotes(root, { query: "点90" }, { budget: 170 }).output;
  if (typeof page === "string" || !("blocks" in page) || !page.blocks[0]) throw Error("未找到表行");
  const b = page.blocks[0];
  expect(b.header).toBe(header);
  expect(b.body).toContain("数值89|\n|点90|数值90|\n|点91|");
  expect(b.body).toBe(source.slice(b.start, b.end));
  expect(noteTokens(page)).toBeLessThanOrEqual(170);
});
it("超长公式和引导语共同分页，续读能拼回且版本受保护", () => {
  const path = "数学/公式.md";
  const text = `- **投影规则**如下\n\n$$\n${"a=b+c\\\\\n".repeat(1300)}$$`;
  put(path, `# 记法\n${text}`);
  let page = retrieveNotes(root, { query: "投影规则" }, { budget: 320 }).output;
  let stitched = "";
  for (let i = 0; i < 100; i++) {
    if (typeof page === "string" || !("blocks" in page)) throw Error("分页缺失");
    if (!i) expect(page.blocks[0]?.body).toContain("a=b+c");
    stitched += page.blocks[0]?.body;
    if (!page.cursor) break;
    page = retrieveNotes(root, { cursor: page.cursor }, { budget: 320 }).output;
  }
  expect(stitched).toBe(text);
});
it("不同对象不能只靠章标题与后缀组合命中", () => {
  put("数学/05-定积分.md", "# 定积分\n## 反常积分的性质\n### 知识点\n只讨论奇点。");
  put("数学/其他.md", "# 不定积分的性质\n**不定积分**是原函数族。");
  expect(retrieveNotes(root, { query: "定积分的性质" }).output).toContain("没有结果");
});

it("单元目标优先于档位说明，跨块原文能恢复，跨单元不再自动重复", () => {
  const db = openDatabase(":memory:");
  try {
    migrate(db.sqlite);
    db.sqlite.exec("INSERT INTO sessions(id,title,subject,updated_at) VALUES('s','学习','数学',0)");
    const path = "数学/几何.md";
    put(
      path,
      `# 几何
## 正投影
### 知识点
- **投影长**取有向值。
- 反向时为负。

## 单位向量
### 知识点
> [!important] 单位向量
> **方向保持不变**，把原向量除以模长。

## 例题
> [!example] 投影长
> 先算内积。`,
    );
    const a = {
      id: "a",
      active: "p",
      mode: "learn",
      confirmed: true,
      done: [],
      selected: "intro",
      units: [
        {
          id: "p",
          goal: "能用投影长说明正负",
          completion: "说出符号含义",
          pointIds: [],
          leaves: [],
          materials: [],
          additions: { intro: "说明为什么方向保持不变" },
        },
      ],
    } as unknown as Arrangement;
    const deliver = (start: number, id = "a") =>
      new NoteTurn(db, "s", root, start).forUnit({ ...a, id }, "数学", 400);
    const first = deliver(0);
    expect(first.text).toContain("投影长");
    expect(first.text).toContain("反向时为负");
    expect(first.text).toContain("方向保持不变");
    expect(first.text).not.toContain("先算内积");
    expect(first.receipt?.cost).toBeLessThanOrEqual(400);
    db.sqlite
      .prepare("INSERT INTO messages(id,session_id,seq,role,parts) VALUES('m','s',1,'assistant',?)")
      .run(JSON.stringify([{ type: "provider_message", noteReceipt: first.receipt }]));
    expect(deliver(0).text).toBe(first.text);
    expect(deliver(2, "b").text).not.toContain("反向时为负");
  } finally {
    db.close();
  }
});
