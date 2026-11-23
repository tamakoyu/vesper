/**
 * 一次性脚本：把 learnharness-kaoyan 插件里写在代码中的考纲、知识点、大纲对照、分值框架、词表
 * 导出成 packages/subject-packs/data/ 下的 JSON。导出以后 JSON 就是唯一来源，插件那边改了不会自动同步。
 *
 *   pnpm --filter @vesper/tools extract-pack -- [插件目录，默认 ~/claude/learnharness-kaoyan]
 *
 * 插件代码是自己写的（MIT 可用）；词表来自 KyleBing/english-vocabulary（BSD-3-Clause），LICENSE 一起复制。
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const plugin = process.argv[2] ?? join(homedir(), "claude/learnharness-kaoyan");
const server = join(plugin, "dist/server");
const out = join(dirname(fileURLToPath(import.meta.url)), "../../packages/subject-packs/data");
mkdirSync(join(out, "wordlist"), { recursive: true });

const require = createRequire(join(server, "x.cjs"));
const { SYLLABUS } = require("./syllabus.cjs");
const { points } = require("./knowledge.cjs");
const { outlineItems } = require("./outline.cjs");
const { byId } = require("./knowledge.cjs");

const write = (name: string, data: unknown) => {
  writeFileSync(join(out, name), `${JSON.stringify(data, null, 1)}\n`);
  console.log(`写入 ${name}`);
};

// 1) 考纲考点树（数学一、408）：科目 → 模块 → 章 → 考点（带检索关键词）
write("syllabus.json", SYLLABUS);

// 2) 每个考点下的细知识点：{ 考点 id: [{ name, aliases }] }，顺序和原来一致
const byLeaf: Record<string, { name: string; aliases?: string[] }[]> = {};
for (const p of points as { leaf: string; name: string; aliases: string[] }[]) {
  const list = byLeaf[p.leaf] ?? [];
  byLeaf[p.leaf] = list;
  list.push(p.aliases.length ? { name: p.name, aliases: p.aliases } : { name: p.name });
}
write("points.json", byLeaf);

// 3) 大纲条目 → 知识点（存知识点正式名，读的时候再解析成 id）
write(
  "outline.json",
  (outlineItems as { subject: string; chapter: string; item: string; points: string[] }[]).map(
    (i) => ({
      subject: i.subject,
      chapter: i.chapter,
      item: i.item,
      points: i.points.map((id) => (byId.get(id) as { name: string }).name),
    }),
  ),
);

// 4) 分值框架：数学 / 408 的模块分值，英语一、政治的完整框架。scoreframe.cjs 没导出常量，从源码里取。
const src = readFileSync(join(server, "scoreframe.cjs"), "utf8");
const grab = (name: string) => {
  const start = src.indexOf(`const ${name} = `);
  if (start < 0) throw new Error(`scoreframe.cjs 里找不到 ${name}`);
  let i = src.indexOf("{", start);
  let depth = 0;
  const from = i;
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) break;
  }
  return src.slice(from, i + 1);
};
const P = (name: string, kw: string, share = 1) => ({ name, kw: kw.split(" "), share });
const evalObj = (code: string) => new Function("P", `return (${code});`)(P);
write("frame.json", {
  moduleMax: evalObj(grab("MODULE_MAX")),
  english: evalObj(grab("ENGLISH")),
  politics: evalObj(grab("POLITICS")),
});

// 5) 逐题核过的知识点（question-knowledge.cjs 的 VERIFIED）
const qk = readFileSync(join(server, "question-knowledge.cjs"), "utf8");
const verified = qk.slice(
  qk.indexOf("new Map(") + 8,
  qk.indexOf("]);", qk.indexOf("new Map(")) + 1,
);
write("verified.json", Object.fromEntries(new Function(`return ${verified};`)()));

// 6) 考研词表 + 默认真题词频
copyFileSync(join(server, "wordlist/kaoyan-words.json"), join(out, "wordlist/kaoyan-words.json"));
copyFileSync(
  join(server, "wordlist/kaoyan-words.LICENSE"),
  join(out, "wordlist/kaoyan-words.LICENSE"),
);
console.log("复制 wordlist/");
