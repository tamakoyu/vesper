import { crc32, deflateSync } from "node:zlib";
import type { Database } from "@vesper/db";
import { materials, questions } from "@vesper/db";

export const NOW = Date.UTC(2026, 10, 28, 12);
export const readingKey = "token-audit-reading";
const readingQuestions = [
  {
    stem: "Why were the old circulation figures insufficient?",
    choices: [
      "They covered only loans and missed other uses of the building.",
      "They did not include books borrowed during the summer.",
      "They failed to show whether the building needed a renovation.",
      "They were useful mainly for comparing different towns.",
    ],
    answer: "A",
    analysis: "定位首段第二句。只记录借阅会漏掉到馆后没有借书的读者，以及他们参加的活动。",
  },
  {
    stem: "Why did the library lend unused rooms to local groups?",
    choices: [
      "To reduce the number of activities it offered.",
      "To try new uses for existing space before making permanent changes.",
      "To keep the volunteer groups away from other users.",
      "To give residents an alternative to borrowing books.",
    ],
    answer: "B",
    analysis: "第二段把借出房间和开分馆相对照。试行期间可调整布局与时间，避免先付出永久改造成本。",
  },
  {
    stem: "Which observation would help staff assess the trial?",
    choices: [
      "The number of chairs moved by volunteers.",
      "Whether someone returned after an unsuccessful repair.",
      "How long it took to fill the activity calendar.",
      "The total number of books under renovation.",
    ],
    answer: "B",
    analysis:
      "第四段列出新指标，包括修理失败后是否再次来访。满日程属于作者明确拒绝单独采用的指标。",
  },
  {
    stem: "What is the main point of the passage?",
    choices: [
      "Public libraries should stop lending books.",
      "Local measures of use can help improve shared spaces.",
      "Libraries should follow a single evaluation formula.",
      "Volunteers usually benefit more than the visitors they serve.",
    ],
    answer: "B",
    analysis: "尾段概括价值在于提出适合本地的具体问题，并识别难以参与的群体。通用公式不符合原文。",
  },
];
export const readingIds = readingQuestions.map((_, i) => `reading-${i + 1}`);
export const sharedStem =
  "社区想在两条同心步道之间铺草坪。内圈半径为 2 米，外圈半径为 5 米。以圆心为原点，正东为极轴，取逆时针为角度增加方向。先做第一象限，再把结果推广到整个圆环。草坪内没有其他障碍，计算时忽略步道的宽度。";

const reading = [
  "The public library in Bellwater used to measure success by counting the books that left the building each week. That was easy to do, but it told the staff little about the people who spent an afternoon there without borrowing anything. When a volunteer asked why the repair club had to meet in the entrance hall, the question prompted a broader review of what the building was for.",
  "Rather than opening a branch, the library lent several unused rooms to groups that already attracted residents. One room hosted a sewing circle, while another became a place to learn how to fix household objects. The room belonged to the community on a trial basis, and the staff were free to move furniture and change the schedule without waiting for a permanent renovation.",
  "Visitors who had come for a specific activity soon found reasons to stay. A participant in the repair club brought her children to a reading hour. A man who used the quiet study area learned about the cycle workshop from a sign beside the stairs. These connections were difficult to track because they often took place weeks after the original visit.",
  "The director declined to call the trial a success on the evidence of a full calendar alone. A crowded timetable could conceal the fact that many activities served the same small group. Instead, staff recorded how often a visitor joined a second activity, whether people returned following an unsuccessful first repair, and when requests for evening access were turned down.",
  "The new records did not give the library a formula it could apply everywhere. Some towns had spare classrooms and others had none. What the records did provide was a way for local staff to ask more specific questions about how people used the building and to identify who still found it difficult to take part.",
].join("\n\n");

export const drillPassage = [
  "Early in the summer, a town council gave its parks department a modest sum to plant trees along two shopping streets. It was tempting to judge the project by the number of trees bought, since that figure fit neatly on a budget spreadsheet. Yet residents had asked for shade and somewhere to pause, amenities that a newly planted tree could not immediately offer.",
  "The parks department began by asking shopkeepers to keep brief records of when people stopped outside. These records showed that most stops occurred near the bakery in the morning but shifted to the opposite pavement in the afternoon. The position of the sun mattered, as did the location of benches and the waiting times at a nearby crossing.",
  "A second set of observations challenged the first. Data gathered on dry weekdays missed carers who visited on Sundays and shoppers who sought shelter during light rain. By keeping paper diaries at two shops and accepting comments by telephone, the department heard from residents who rarely completed the digital survey. These comments distinguished the need for midday shade from the need for a dry place to sit.",
  "Six months later, staff placed temporary seats and shade screens before deciding where permanent trees should go. This allowed them to examine the effect of changing the location of a seat without confusing it with a change in the weather. In the section where the screens were installed, pauses grew longer, while the number of passers-by stayed much the same. Nearby shopkeepers nevertheless reported that more conversations took place outside.",
  "Some residents argued that the temporary seats were a distraction from the original plan. The head gardener replied that a tree would be hard to move after planting. The small experiment gave staff a chance to discover whether a chosen location would serve people well.",
  "For the department, these results did not amount to a final design. They offered evidence for making the next choice more carefully, and the department kept collecting observations once planting began. The council still recorded how many trees it purchased. But it also asked where people could now stop, who made use of those places, and which places remained uncomfortable at the busiest times.",
].join("\n\n");

export async function seedQuestions(database: Database) {
  await database.db.insert(materials).values([
    { id: "annulus", key: "annulus", subject: "数学", kind: "综合题", body: sharedStem },
    {
      id: "reading",
      key: readingKey,
      subject: "英语",
      kind: "阅读",
      body: reading,
      directions: "Read the passage and choose the best answer for each question.",
    },
  ]);
  const math = { subject: "数学", source: "习题" as const, createdAt: new Date(NOW) };
  const base = { ...math, score: 10, materialId: "annulus", type: "解答" };
  await database.db.insert(questions).values([
    {
      ...math,
      id: "math-choice",
      type: "单选",
      score: 5,
      stem: "用极坐标计算第一象限内、半径从 1 到 3 的圆环片面积，被积函数是什么？",
      options: [
        { key: "A", text: "$1$" },
        { key: "B", text: "$r$" },
      ],
      answer: "B",
      analysis:
        "极坐标变换的雅可比行列式的绝对值是 $r$。固定小角度时，外层扇形的弧长比内层长，因此面积元应当乘上半径。先写积分区域的半径范围，再写角度范围，最后检查单位应为面积。",
      topics: ["极坐标", "二重积分"],
    },
    {
      ...math,
      id: "math-blank",
      type: "填空",
      score: 5,
      stem: "半径为 2 的圆的直径是几？",
      answer: "4",
    },
    {
      ...base,
      id: "math-write",
      stem: "列出第一象限草坪的双重积分并计算面积。",
      answer: "由极坐标积分得 $21\\pi/4$ 平方米。",
      analysis:
        "半径从 $2$ 到 $5$，角度从 $0$ 到 $\\pi/2$，面积微元为 $r\\,dr\\,d\\theta$。先对半径积分得到 $21/2$，再乘角度区间长度。常见错误是把内半径当成零，或者漏乘 $r$。",
    },
    {
      ...base,
      id: "math-photo",
      stem: "写出全圆环面积的计算过程，并用圆面积差验算。",
      answer: "全圆环面积是 $21\\pi$ 平方米。",
      analysis:
        "把角度区间改成 $[0,2\\pi]$。半径积分仍为 $21/2$。也可以从外圆面积 $25\\pi$ 减去内圆面积 $4\\pi$，两种方法应当得到同一结果。报告面积单位。",
    },
    ...readingQuestions.map(({ stem, choices, answer, analysis }, index) => ({
      id: readingIds[index] as string,
      subject: "英语",
      source: "习题" as const,
      paper: "合成英语阅读卷",
      part: "Text 1",
      number: String(21 + index),
      materialId: "reading",
      materialOrd: index,
      type: "阅读",
      stem,
      options: choices.map((text, i) => ({ key: String.fromCharCode(65 + i), text })),
      answer,
      analysis,
      score: 2,
    })),
  ]);
}

/** 合成纸面图和笔迹线条，保留真实 PNG 尺寸与上传路径供测量使用。 */
export function paperPng(width: number, height: number) {
  const stride = width + 1;
  const scan = Buffer.alloc(stride * height, 246);
  for (let y = 0; y < height; y++) {
    const start = y * stride;
    scan[start] = 0;
    const line = y % 88;
    if (y > 60 && y < height - 60 && line < 5) {
      const end = Math.round(width * (0.43 + 0.1 * (Math.floor(y / 88) % 4)));
      scan.fill(55, start + 71, start + end);
    }
    if (line >= 21 && line < 24) scan.fill(185, start + 93, start + width - 100);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  const chunk = (kind: string, body: Buffer) => {
    const payload = Buffer.concat([Buffer.from(kind), body]);
    const frame = Buffer.alloc(8);
    frame.writeUInt32BE(body.length, 0);
    frame.writeUInt32BE(crc32(payload), 4);
    return Buffer.concat([frame.subarray(0, 4), payload, frame.subarray(4)]);
  };
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(scan)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
