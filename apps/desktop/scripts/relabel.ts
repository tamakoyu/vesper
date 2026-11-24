// 整库重标：只读正式库，结果写进数据目录下 relabel/relabel.db，不改正在用的 vesper.db。
// 用设置里的便宜模型槽位。参数：--subject 数学 --chapter <章 id 前缀> | --rest，--pass 1，--limit N，
// --batch 8，--concurrency 4，--vision（模型能看图时把附图一起发）。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { app } from "electron";
import { POINT_BY_ID, POINTS, SYLLABUS_LEAVES } from "../../../packages/core/src/index.ts";
import { readQuestionKnowledge } from "../../../packages/db/src/index.ts";
import {
  type CompatibleProviderConfig,
  ModelService,
  type SlotConfig,
} from "../../../packages/models/src/index.ts";
import { type LoadedItem, loadBank } from "../../../tools/src/relabel/bank.ts";
import {
  decide,
  definitionOf,
  FAMILIES,
  type Family,
  FEATURE_SYSTEM,
  familyOf,
  featurePrompt,
  parseFeatures,
} from "../../../tools/src/relabel/boundaries.ts";
import {
  cardSystem,
  MORE_DRILLS_SYSTEM,
  REWRITE_TRANSFER_SYSTEM,
  solveSystem,
  stemSimilarity,
  verifyDrill,
} from "../../../tools/src/relabel/cards.ts";
import {
  applyClusters,
  CLUSTER_SYSTEM,
  clusterPrompt,
  type PatternEntry,
} from "../../../tools/src/relabel/cluster.ts";
import {
  adjudicatePrompt,
  batchPrompt,
  catalog,
  standardText,
  systemPrompt,
  validateBatch,
} from "../../../tools/src/relabel/core.ts";
import {
  combineGap,
  ensureGapTable,
  GAP_SYSTEM,
  type GapCandidate,
  gapDrillPrompt,
  gapDrillSystem,
  gapPrompt,
  parseGap,
  readGapVotes,
} from "../../../tools/src/relabel/gap-review.ts";
import {
  candidatesOf,
  MODEL_REVIEW_SYSTEM_SUFFIX,
  parseVotes,
  type ReviewTask,
  reviewPrompt,
  VOTE_ROUNDS,
} from "../../../tools/src/relabel/model-review.ts";
import { compare } from "../../../tools/src/relabel/report.ts";
import {
  logCall,
  openWork,
  pending,
  readLabels,
  type StoredPart,
  saveFailure,
  saveLabels,
  startRun,
} from "../../../tools/src/relabel/store.ts";
import { SafeSecretFile } from "../src/secrets.ts";

const argv = process.argv.slice(2);
const opt = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const flag = (name: string) => argv.includes(`--${name}`);

app.setName("夕星");
const dir = process.env.VESPER_DATA_DIR ?? join(app.getPath("appData"), "Vesper");
app.setPath("userData", mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), "profile-")));

async function run() {
  await app.whenReady();
  const subject = opt("subject") ?? "数学";
  // --adjudicate：对两遍不一致的题做第三次裁决，结果记为第 3 遍
  const adjudicate = flag("adjudicate");
  const pass = adjudicate ? 3 : Number(opt("pass") ?? 1);
  const size = Number(opt("batch") ?? 8);
  const concurrency = Number(opt("concurrency") ?? 4);
  const limit = Number(opt("limit") ?? 0);
  const chapter = opt("chapter");
  const main = new DatabaseSync(join(dir, "vesper.db"), { readOnly: true });
  const setting = <T>(key: string, fallback: T): T => {
    const row = main.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    return row ? (JSON.parse(String(row.value)) as T) : fallback;
  };
  const slots = setting<SlotConfig>("models.slots", {});
  const ref = slots.cheap;
  if (!ref) throw new Error("设置里还没选便宜模型");
  const compatible = setting<CompatibleProviderConfig[]>("models.compatible", []).map((c) => ({
    ...c,
    models: c.models.map((m) =>
      flag("vision") && m.id === ref.model ? { ...m, vision: true } : m,
    ),
  }));
  const secrets = new SafeSecretFile(join(dir, "secrets.json"));
  const models = new ModelService({
    secrets: {
      get: (key) =>
        key === `credential.${ref.provider}` ? secrets.get(key) : Promise.resolve(undefined),
      set: async () => {
        throw new Error("重标期间不改登录");
      },
      delete: async () => {
        throw new Error("重标期间不改登录");
      },
    },
  });
  models.setCompatible(compatible);
  const model = models.getModel(ref);
  if (!model) throw new Error(`找不到模型 ${ref.provider}/${ref.model}`);
  const vision = model.input.includes("image");

  const workDir = join(dir, "relabel");
  mkdirSync(workDir, { recursive: true });
  const work = openWork(join(workDir, opt("work") ?? "relabel.db"));

  const ask = async (
    system: string,
    text: string,
    images: { type: "image"; data: string; mimeType: string }[] = [],
  ) => {
    let reply = "";
    let error = "";
    const content = images.length ? [{ type: "text" as const, text }, ...images] : text;
    for await (const e of models.stream(
      ref,
      { systemPrompt: system, messages: [{ role: "user", content, timestamp: Date.now() }] },
      { signal: AbortSignal.timeout(300_000) },
    )) {
      if (e.type === "text") reply += e.delta;
      else if (e.type === "error") error = e.message;
    }
    if (error) throw new Error(error);
    return reply;
  };
  const parse = (raw: string) => {
    const t = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
    return JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1));
  };

  // 教学层：给出现次数最多的考法写教学卡和练习，练习答案独立重做核对后才收
  if (opt("cards")) {
    const top = Number(opt("cards"));
    const cat = catalog(subject, flag("boundaries") ? { definition: definitionOf } : {});
    const repo = process.env.VESPER_REPO as string;
    const rows = work
      .prepare(
        `SELECT m.pattern_id, p.name, m.question_id, m.part FROM pattern_map m JOIN patterns p ON p.id = m.pattern_id
          WHERE p.subject = ?`,
      )
      .all(subject) as { pattern_id: string; name: string; question_id: string; part: string }[];
    const info = main.prepare(
      "SELECT id, source, paper, year, number, stem, answer, analysis FROM questions WHERE id = ?",
    );
    const stats = new Map<
      string,
      {
        name: string;
        weight: number;
        reals: {
          id: string;
          year: number;
          label: string;
          stem: string;
          answer: string;
          analysis: string;
        }[];
      }
    >();
    for (const r of rows) {
      const q = info.get(r.question_id) as Record<string, string | number | null> | undefined;
      if (!q) continue;
      const s = stats.get(r.pattern_id) ?? { name: r.name, weight: 0, reals: [] };
      const real =
        q.source === "真题" && (subject === "数学" ? /数学一/ : /408/).test(String(q.paper));
      s.weight += real ? 2 : 1;
      if (real && r.part === "整题")
        s.reals.push({
          id: String(q.id),
          year: Number(q.year),
          label: `${q.paper}/${q.number}`,
          stem: String(q.stem),
          answer: String(q.answer ?? ""),
          analysis: String(q.analysis ?? ""),
        });
      stats.set(r.pattern_id, s);
    }
    const done = new Set(
      (
        work.prepare("SELECT pattern_id FROM cards WHERE status = 'ok'").all() as {
          pattern_id: string;
        }[]
      ).map((r) => r.pattern_id),
    );
    const chosen = [...stats]
      .filter(([, s]) => s.reals.length)
      .sort((a, b) => b[1].weight - a[1].weight)
      .slice(0, top)
      .filter(([id]) => !done.has(id));
    console.log(`教学卡：前 ${top} 个考法中待写 ${chosen.length} 个`);
    const name = (code: string) => {
      const id = cat.codes.get(code);
      const p = id ? POINT_BY_ID.get(id) : undefined;
      if (!p) throw new Error(`目录里没有：${code}`);
      return p.name;
    };
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, chosen.length) }, async () => {
        while (next < chosen.length) {
          const [pid, s] = chosen[next++] as (typeof chosen)[number];
          const rep = [...s.reals].sort((a, b) => b.year - a.year)[0] as (typeof s.reals)[number];
          let saved = false;
          for (let attempt = 0; attempt < 2 && !saved; attempt++) {
            try {
              const card = parse(
                await ask(
                  `${cardSystem(subject)}\n\n## 目录\n\n${cat.text}`,
                  `考法：${s.name}\n\n代表真题（${rep.label}）\n题干：${rep.stem}\n答案：${rep.answer}\n解析：${rep.analysis}`,
                ),
              );
              const drills = [];
              for (const [i, d] of (card.drills ?? []).entries()) {
                const results = [];
                for (const stage of ["probe", "transfer"] as const) {
                  const item = d[stage];
                  const again = parse(await ask(solveSystem(subject), item.stem)).answer;
                  results.push({ stage, ...verifyDrill(item, String(again)) });
                }
                if (results.every((r) => r.ok))
                  drills.push({
                    id: `${pid}.d${i + 1}`,
                    patternId: pid,
                    ...(subject === "数学" ? {} : { subject }),
                    observation: String(d.observation),
                    point: name(d.point),
                    probe: {
                      stem: d.probe.stem,
                      answer: d.probe.answer,
                      analysis: d.probe.analysis,
                      change: d.probe.change,
                    },
                    transfer: {
                      stem: d.transfer.stem,
                      answer: d.transfer.answer,
                      analysis: d.transfer.analysis,
                      change: d.transfer.change,
                    },
                    verified: results.map((r) =>
                      r.ok && r.numeric ? `${r.stage} 重做一致、数值核对` : `${r.stage} 重做一致`,
                    ),
                  });
                else
                  console.log(
                    `  ${s.name} 练习 ${i + 1} 未通过：${results
                      .filter((r) => !r.ok)
                      .map((r) => ("reason" in r ? r.reason : ""))
                      .join("；")}`,
                  );
              }
              if (!drills.length) throw new Error("没有通过核对的练习");
              const out = {
                id: pid,
                ...(subject === "数学" ? {} : { subject }),
                name: s.name,
                papers: [rep.label],
                status: "模型草稿",
                parts: [
                  {
                    part: "整题",
                    targets: (card.targets ?? []).map(name),
                    routes: (card.routes ?? []).map(
                      (r: {
                        signal: string;
                        methods: string[];
                        requires: string[];
                        steps: string[];
                      }) => ({
                        signal: r.signal,
                        methods: (r.methods ?? []).map(name),
                        requires: (r.requires ?? []).map(name),
                        steps: r.steps ?? [],
                      }),
                    ),
                    probes: card.probes ?? [],
                  },
                ],
              };
              work
                .prepare("INSERT OR REPLACE INTO cards VALUES (?,?,?,?,?,?)")
                .run(pid, rep.id, JSON.stringify(out), JSON.stringify(drills), "ok", Date.now());
              saved = true;
              console.log(`  ✓ ${s.name}（${rep.label}，${drills.length} 组练习）`);
            } catch (err) {
              if (attempt === 1) {
                work
                  .prepare("INSERT OR REPLACE INTO cards VALUES (?,?,?,?,?,?)")
                  .run(pid, rep.id, "{}", "[]", `failed: ${(err as Error).message}`, Date.now());
                console.log(`  ✗ ${s.name}：${(err as Error).message}`);
              }
            }
          }
        }
      }),
    );
    // 导出到科目包：教学卡和练习各一个文件，学习会话按原题出处读取
    const cards = work
      .prepare("SELECT card, drills FROM cards WHERE status = 'ok' ORDER BY pattern_id")
      .all() as { card: string; drills: string }[];
    writeFileSync(
      join(
        repo,
        `packages/subject-packs/data/${subject === "数学" ? "teaching-cards" : `teaching-cards-${subject}`}.json`,
      ),
      `${JSON.stringify(
        cards.map((c) => JSON.parse(c.card)),
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(
        repo,
        `packages/subject-packs/data/${subject === "数学" ? "teaching-drills" : `teaching-drills-${subject}`}.json`,
      ),
      `${JSON.stringify(
        cards.flatMap((c) => JSON.parse(c.drills)),
        null,
        2,
      )}\n`,
    );
    console.log(`已导出 ${cards.length} 张教学卡`);
    main.close();
    work.close();
    return;
  }

  // 缺题细点的自编练习：缺口核查判为“确实缺题”的细点，各写一组单步题和迁移题，独立重做核对通过才收
  if (flag("gap-drills")) {
    const repoDir = process.env.VESPER_REPO as string;
    const file = join(repoDir, "packages/subject-packs/data/gap-drills.json");
    const existing = JSON.parse(readFileSync(file, "utf8")) as { id: string; subject?: string }[];
    const targets = [...readGapVotes(work)]
      .filter(
        ([id, e]) =>
          POINT_BY_ID.get(id)?.subject === subject && combineGap(e.votes).verdict === "确实缺题",
      )
      .map(([id]) => id)
      .filter(
        (id) => !existing.some((d) => d.id === `gap.${subject}.${POINT_BY_ID.get(id)?.name}`),
      );
    if (limit) targets.splice(limit);
    console.log(`自编缺题练习 ${subject}：待写 ${targets.length} 个细点`);
    const made: Record<string, unknown>[] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
        while (next < targets.length) {
          const pointId = targets[next++] as string;
          const p = POINT_BY_ID.get(pointId);
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const d = parse(await ask(gapDrillSystem(subject), gapDrillPrompt(pointId)));
              const results = [];
              for (const stage of ["probe", "transfer"] as const) {
                const again = parse(await ask(solveSystem(subject), d[stage].stem)).answer;
                results.push({ stage, ...verifyDrill(d[stage], String(again)) });
              }
              if (!results.every((r) => r.ok)) throw new Error("重做核对没通过");
              const item = (x: { stem: string; answer: string; analysis: string }) => ({
                stem: x.stem,
                answer: x.answer,
                analysis: x.analysis,
                change: "自编：题库里没有考这个细点的题",
              });
              made.push({
                id: `gap.${subject}.${p?.name}`,
                patternId: "gap",
                ...(subject === "数学" ? {} : { subject }),
                observation: String(d.observation),
                point: p?.name,
                probe: item(d.probe),
                transfer: item(d.transfer),
                verified: results.map((r) =>
                  r.ok && r.numeric ? `${r.stage} 重做一致、数值核对` : `${r.stage} 重做一致`,
                ),
              });
              console.log(`  ＋ ${p?.name}`);
              break;
            } catch (err) {
              if (attempt) console.log(`  ✗ ${p?.name}：${(err as Error).message}`);
            }
          }
        }
      }),
    );
    const merged = [...existing, ...made];
    writeFileSync(file, `${JSON.stringify(merged, null, 2)}\n`);
    console.log(`自编缺题练习：新写 ${made.length} 组，共 ${merged.length} 组`);
    main.close();
    work.close();
    return;
  }

  // 主考缺口逐项核查：没有小问以它为主考点的细点，找候选题让模型判处境，每个细点独立判 2 次
  if (flag("gap-review")) {
    ensureGapTable(work);
    const knowledge = readQuestionKnowledge(main, { subject });
    const bank = new Map(loadBank(main, subject).map((q) => [q.id, q]));
    const tested = new Set(knowledge.flatMap((q) => q.tested));
    const gaps = POINTS.filter((p) => p.subject === subject && !tested.has(p.id));
    const partsOf = (qid: string) => {
      const k = knowledge.find((x) => x.id === qid);
      if (!k) return [];
      return k.parts.length
        ? k.parts
            .filter((x) => x.status !== "需复核")
            .map((x) => ({ part: x.part, tested: x.tested, methods: x.methods }))
        : [{ part: "整题", tested: k.tested, methods: k.methods }];
    };
    const done = new Set(
      (
        work.prepare("SELECT point_id, count(*) n FROM gap_votes GROUP BY point_id").all() as {
          point_id: string;
          n: number;
        }[]
      )
        .filter((r) => r.n >= 2)
        .map((r) => r.point_id),
    );
    const jobs: { pointId: string; vote: number; candidates: GapCandidate[] }[] = [];
    for (const p of gaps) {
      if (done.has(p.id)) continue;
      const byMethod = knowledge.filter((q) => q.methods.includes(p.id)).map((q) => q.id);
      // 去掉“的概念 / 的定义 / 的性质”之类后缀再搜题面，否则“隐函数的概念”这种全名几乎搜不到
      const names = [
        ...new Set(
          [p.name, ...p.aliases].map((n) =>
            n.replace(
              /(的概念及表示法|的概念与性质|的概念|的定义及性质|的定义|及其性质|的性质)$/,
              "",
            ),
          ),
        ),
      ].filter((n) => n.length >= 2);
      const byText = [...bank.values()]
        .filter(
          (q) =>
            !byMethod.includes(q.id) &&
            names.some((n) => `${q.stem}${q.analysis ?? ""}`.includes(n)),
        )
        .map((q) => q.id);
      const candidates: GapCandidate[] = [
        ...byMethod.slice(0, 6).map((id) => ({ id, why: "方法" as const })),
        ...byText
          .slice(0, 8 - Math.min(6, byMethod.length))
          .map((id) => ({ id, why: "文字" as const })),
      ].flatMap(({ id, why }) => {
        const q = bank.get(id);
        return q ? [{ q: { ...q, figures: [] }, parts: partsOf(id), why }] : [];
      });
      for (const vote of [0, 1]) jobs.push({ pointId: p.id, vote, candidates });
    }
    if (limit) jobs.splice(limit * 2);
    console.log(`缺口核查 ${subject}：${gaps.length} 个缺口细点，待做 ${jobs.length} 次判定`);
    const save = work.prepare(
      "INSERT OR REPLACE INTO gap_votes (point_id, vote, verdict, hits, why, candidates, at) VALUES (?,?,?,?,?,?,?)",
    );
    let next = 0;
    let saved = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
        while (next < jobs.length) {
          const job = jobs[next++] as (typeof jobs)[number];
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const v = parseGap(
                await ask(GAP_SYSTEM, gapPrompt(job.pointId, job.candidates, job.vote)),
                job.candidates,
                job.vote,
              );
              save.run(
                job.pointId,
                job.vote,
                v.verdict,
                JSON.stringify(v.hits),
                v.why,
                JSON.stringify(job.candidates.map((c) => ({ id: c.q.id, why: c.why }))),
                Date.now(),
              );
              saved++;
              break;
            } catch (err) {
              if (attempt)
                console.log(`  ${POINT_BY_ID.get(job.pointId)?.name}：${(err as Error).message}`);
            }
          }
        }
      }),
    );
    console.log(`缺口核查结束：存下 ${saved} 次判定`);
    main.close();
    work.close();
    return;
  }

  // 模型复核：需复核的小问由模型独立判 3 次（第 6–8 遍），多数一致才由 relabel:import 采用。
  // --from <库>：从哪份库读需复核小问（默认正式库；重导之前可以指向试导入的拷贝）
  if (flag("model-review")) {
    const repoDir = process.env.VESPER_REPO;
    if (!repoDir) throw new Error("用 run-relabel.mjs 启动");
    const std = standardText(join(repoDir, "packages/subject-packs/LABELING.md"));
    const cat = catalog(subject, { definition: definitionOf });
    const reviewSystem = systemPrompt(subject, std.rules, cat.text) + MODEL_REVIEW_SYSTEM_SUFFIX;
    const from = opt("from") ? new DatabaseSync(opt("from") as string, { readOnly: true }) : main;
    const bank = new Map(loadBank(main, subject).map((q) => [q.id, q]));
    const rows = from
      .prepare(
        `SELECT l.question_id, l.part, l.reason, l.methods, l.evidence FROM question_labels l JOIN questions q ON q.id = l.question_id
          WHERE q.subject = ? AND l.status = '需复核' ORDER BY l.question_id, l.ord`,
      )
      .all(subject) as {
      question_id: string;
      part: string;
      reason: string | null;
      methods: string;
      evidence: string | null;
    }[];
    const passMaps = [1, 2, 3, 4, 5].map((n) => {
      const m = new Map<string, StoredPart[]>();
      for (const p of readLabels(work, n)) m.set(p.questionId, [...(m.get(p.questionId) ?? []), p]);
      return m;
    });
    const names = ["甲", "乙", "裁决", "特征一", "特征二"];
    const tasks: (ReviewTask & { methods: string[]; evidence: string })[] = [];
    for (const r of rows) {
      const q = bank.get(r.question_id);
      if (!q) continue;
      const passes = Object.fromEntries(
        names.map((n, i) => [n, passMaps[i]?.get(r.question_id) ?? []]),
      );
      tasks.push({
        // 能看图时把附图一起发
        q: vision ? q : { ...q, figures: [] },
        part: r.part,
        reason: r.reason ?? "",
        candidates: candidatesOf(passes, r.part),
        methods: JSON.parse(r.methods),
        evidence: r.evidence ?? "",
      });
    }
    if (limit) tasks.splice(limit);
    // --round 2：第一轮没定下的再判 3 次（第 9–11 遍，看图时附图）
    const passes = VOTE_ROUNDS[Number(opt("round") ?? 1) - 1];
    if (!passes) throw new Error("--round 只能是 1 或 2");
    const runId = startRun(work, {
      subject,
      scope: `模型复核第 ${opt("round") ?? 1} 轮`,
      pass: passes[0],
      model: `${ref.provider}/${ref.model}`,
      standard: std.version,
    });
    const nameOf = (id: string) => POINT_BY_ID.get(id)?.name ?? id;
    const voted = (pass: number) =>
      new Set(readLabels(work, pass).map((p) => `${p.questionId}/${p.part}`));
    const jobs: { vote: number; pass: number; group: typeof tasks }[] = [];
    for (const [vote, pass] of passes.entries()) {
      const done = voted(pass);
      const left = tasks.filter((t) => !done.has(`${t.q.id}/${t.part}`));
      for (let i = 0; i < left.length; i += 6)
        jobs.push({ vote, pass, group: left.slice(i, i + 6) });
    }
    console.log(
      `模型复核 ${subject}：${tasks.length} 个需复核小问，待做 ${jobs.length} 批（每个小问判 3 次）`,
    );
    let next = 0;
    let saved = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
        while (next < jobs.length) {
          const job = jobs[next++] as (typeof jobs)[number];
          try {
            const images = job.group.flatMap((t) =>
              t.q.figures.flatMap((path) => {
                try {
                  const ext = extname(path).slice(1).toLowerCase();
                  return [
                    {
                      type: "image" as const,
                      data: readFileSync(join(dir, "files", path)).toString("base64"),
                      mimeType: ext === "png" ? "image/png" : "image/jpeg",
                    },
                  ];
                } catch {
                  return [];
                }
              }),
            );
            const votes = parseVotes(
              await ask(reviewSystem, reviewPrompt(job.group, job.vote, cat.ids, nameOf), images),
              job.group,
              job.vote,
              cat.codes,
            );
            for (const [i, t] of job.group.entries()) {
              const v = votes.get(i);
              if (!v) continue;
              const existing = readLabels(work, job.pass).filter(
                (x) => x.questionId === t.q.id && x.part !== t.part,
              );
              saveLabels(work, t.q.id, job.pass, runId, [
                ...existing,
                {
                  part: t.part,
                  tested: v.tested,
                  methods: (v.methods.length ? v.methods : t.methods).filter(
                    (id) => !v.tested.includes(id),
                  ),
                  pattern: v.pattern,
                  evidence: t.evidence,
                  confidence: v.confidence,
                  figure: false,
                  alt: "",
                  note: v.why,
                },
              ]);
              saved++;
            }
            console.log(`  第 ${job.vote + 1} 次 · 已存 ${saved} 票`);
          } catch (err) {
            console.log(`  一批失败：${(err as Error).message}`);
          }
        }
      }),
    );
    console.log(`模型复核结束：存下 ${saved} 票`);
    main.close();
    work.close();
    return;
  }

  // 冲突组特征判定：两遍主考点只在同一冲突组内不同的小问，问是非特征、按规则定细点，记为 --pass 指定的遍数
  if (flag("features")) {
    const out = Number(opt("pass") ?? 4);
    const chapter = opt("chapter");
    const bank = new Map(
      loadBank(main, subject)
        .filter((q) => !chapter || q.chapter.startsWith(chapter))
        .map((q) => [q.id, q]),
    );
    const second = new Map(readLabels(work, 2).map((p) => [`${p.questionId}/${p.part}`, p]));
    const todo: { family: Family; q: LoadedItem; part: StoredPart }[] = [];
    for (const p of readLabels(work, 1)) {
      const q = bank.get(p.questionId);
      const other = second.get(`${p.questionId}/${p.part}`);
      if (!q || !other) continue;
      const family = familyOf(p.tested, other.tested);
      // --family <id>：只跑这一组（新加的组），其余组已定下的结果不动
      if (family && (!opt("family") || family.id === opt("family")))
        todo.push({ family, q, part: p });
    }
    console.log(`特征判定（第 ${out} 遍）：${todo.length} 个小问`);
    const groups: (typeof todo)[] = [];
    for (const f of FAMILIES) {
      const own = todo.filter((t) => t.family.id === f.id);
      for (let i = 0; i < own.length; i += 6) groups.push(own.slice(i, i + 6));
    }
    const runId = startRun(work, {
      subject,
      scope: `特征判定 ${chapter ?? "全部"}`,
      pass: out,
      model: `${ref.provider}/${ref.model}`,
      standard: 0,
    });
    let decided = 0;
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, groups.length) }, async () => {
        while (next < groups.length) {
          const g = groups[next++] as typeof todo;
          const family = (g[0] as (typeof todo)[number]).family;
          try {
            const answers = parseFeatures(
              await ask(
                FEATURE_SYSTEM,
                featurePrompt(
                  family,
                  g.map((t) => ({ q: t.q, part: t.part.part })),
                ),
              ),
              family,
              g.map((t) => t.q),
            );
            for (const [i, t] of g.entries()) {
              const a = answers.get(i);
              if (!a) continue;
              const point = decide(family, a);
              // 冲突组以外、两遍都给了的细点保留
              const keep = t.part.tested.filter((id) => !family.ids.includes(id));
              const existing = readLabels(work, out).filter(
                (x) => x.questionId === t.q.id && x.part !== t.part.part,
              );
              saveLabels(work, t.q.id, out, runId, [
                ...existing,
                {
                  ...t.part,
                  tested: [...keep, point].slice(0, 2),
                  confidence: "high",
                  note: `特征判定：${Object.entries(a)
                    .map(([k, v]) => `${k}=${v ? "是" : "否"}`)
                    .join("、")}`,
                },
              ]);
              decided++;
            }
          } catch (err) {
            console.log(`  ${family.id} 一批失败：${(err as Error).message}`);
          }
        }
      }),
    );
    console.log(`特征判定结束：定下 ${decided}/${todo.length} 个小问`);
    main.close();
    work.close();
    return;
  }

  // 教学卡维护：--more-drills 给不足 2 组练习的卡补写；--rewrite-similar 重写与单步题太像的迁移题。都要重做核对才收
  if (flag("more-drills") || flag("rewrite-similar")) {
    const repo = process.env.VESPER_REPO as string;
    const cat = catalog(subject);
    const name = (code: string) => {
      const id = cat.codes.get(code);
      const p = id ? POINT_BY_ID.get(id) : undefined;
      if (!p) throw new Error(`目录里没有：${code}`);
      return p.name;
    };
    type Stage = { stem: string; answer: string; analysis: string; change: string; check?: string };
    type Drill = {
      id: string;
      patternId: string;
      observation: string;
      point: string;
      probe: Stage;
      transfer: Stage;
      verified: string[];
    };
    const verifyStage = async (item: Stage) => {
      const again = String(parse(await ask(solveSystem(subject), item.stem)).answer ?? "");
      return verifyDrill(item, again);
    };
    const note = (stage: string, r: { ok: boolean; numeric?: boolean }) =>
      `${stage} 重做一致${r.numeric ? "、数值核对" : ""}`;
    const rows = work
      .prepare(
        "SELECT pattern_id, question_id, card, drills FROM cards WHERE status = 'ok' ORDER BY pattern_id",
      )
      .all() as { pattern_id: string; question_id: string; card: string; drills: string }[];
    const save = work.prepare("UPDATE cards SET drills = ?, at = ? WHERE pattern_id = ?");
    let added = 0;
    let rewritten = 0;
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
        while (next < rows.length) {
          const row = rows[next++] as (typeof rows)[number];
          const card = JSON.parse(row.card);
          let drills: Drill[] = JSON.parse(row.drills);
          try {
            if (flag("rewrite-similar")) {
              for (const d of drills) {
                if (stemSimilarity(d.probe.stem, d.transfer.stem) < 0.6) continue;
                const t = parse(
                  await ask(
                    REWRITE_TRANSFER_SYSTEM,
                    `单步题：${d.probe.stem}\n答案：${d.probe.answer}\n迁移题（要重写）：${d.transfer.stem}\n答案：${d.transfer.answer}`,
                  ),
                ) as Stage;
                const r = await verifyStage(t);
                if (r.ok && stemSimilarity(d.probe.stem, t.stem) < 0.6) {
                  d.transfer = {
                    stem: t.stem,
                    answer: t.answer,
                    analysis: t.analysis,
                    change: t.change,
                  };
                  d.verified = [d.verified[0] ?? "probe", note("transfer", r)];
                  rewritten++;
                  console.log(`  ↻ ${card.name}：迁移题已重写`);
                } else
                  console.log(
                    `  ✗ ${card.name}：重写的迁移题未通过（${"reason" in r ? r.reason : "仍太像"}）`,
                  );
              }
            }
            if (flag("more-drills") && drills.length < 2) {
              const q = main
                .prepare("SELECT stem, answer, analysis FROM questions WHERE id = ?")
                .get(row.question_id) as Record<string, string>;
              const out = parse(
                await ask(
                  `${
                    subject === "数学"
                      ? MORE_DRILLS_SYSTEM
                      : MORE_DRILLS_SYSTEM.replace("考研数学", `考研 ${subject}`).replace(
                          "答案最简，分数写 a/b，根号写 sqrt(…)，e 写 e，π 写 pi。",
                          "练习答一个数（单位写在题面里）或不超过 15 个字的短词短句，不出选择题和写代码的题。",
                        )
                  }\n\n## 目录\n\n${cat.text}`,
                  `教学卡：${JSON.stringify(card)}\n\n代表真题：${q.stem}\n答案：${q.answer}\n解析：${q.analysis}\n\n已有练习：${drills.map((d) => `${d.probe.stem} / ${d.transfer.stem}`).join("；")}`,
                ),
              );
              for (const d of (out.drills ?? []) as Omit<
                Drill,
                "id" | "patternId" | "verified"
              >[]) {
                if (drills.length >= 2) break;
                const results = [await verifyStage(d.probe), await verifyStage(d.transfer)];
                if (
                  !results.every((r) => r.ok) ||
                  stemSimilarity(d.probe.stem, d.transfer.stem) >= 0.6
                ) {
                  console.log(`  ✗ ${card.name}：新练习未通过`);
                  continue;
                }
                drills = [
                  ...drills,
                  {
                    id: `${row.pattern_id}.d${drills.length + 3}`,
                    patternId: row.pattern_id,
                    ...(subject === "数学" ? {} : { subject }),
                    observation: d.observation,
                    point: name(d.point),
                    probe: {
                      stem: d.probe.stem,
                      answer: d.probe.answer,
                      analysis: d.probe.analysis,
                      change: d.probe.change,
                    },
                    transfer: {
                      stem: d.transfer.stem,
                      answer: d.transfer.answer,
                      analysis: d.transfer.analysis,
                      change: d.transfer.change,
                    },
                    verified: [
                      note("probe", results[0] as { ok: boolean }),
                      note("transfer", results[1] as { ok: boolean }),
                    ],
                  },
                ];
                added++;
                console.log(`  ＋ ${card.name}：补了一组练习`);
              }
            }
            save.run(JSON.stringify(drills), Date.now(), row.pattern_id);
          } catch (err) {
            console.log(`  ✗ ${card.name}：${(err as Error).message}`);
          }
        }
      }),
    );
    const cards = work
      .prepare("SELECT card, drills FROM cards WHERE status = 'ok' ORDER BY pattern_id")
      .all() as { card: string; drills: string }[];
    writeFileSync(
      join(
        repo,
        `packages/subject-packs/data/${subject === "数学" ? "teaching-cards" : `teaching-cards-${subject}`}.json`,
      ),
      `${JSON.stringify(
        cards.map((c) => JSON.parse(c.card)),
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(
        repo,
        `packages/subject-packs/data/${subject === "数学" ? "teaching-drills" : `teaching-drills-${subject}`}.json`,
      ),
      `${JSON.stringify(
        cards.flatMap((c) => JSON.parse(c.drills)),
        null,
        2,
      )}\n`,
    );
    console.log(`补练习 ${added} 组，重写迁移题 ${rewritten} 道；已重新导出`);
    main.close();
    work.close();
    return;
  }

  // 考法词表：按考点把第一遍写的考法描述归并，已有考法 id 保持不变
  if (flag("cluster")) {
    const byLeaf = new Map<string, { qid: string; part: string; text: string }[]>();
    for (const p of readLabels(work, 1)) {
      const leaf = POINT_BY_ID.get(p.tested[0] ?? "")?.leaf;
      if (!leaf || !p.pattern || POINT_BY_ID.get(p.tested[0] ?? "")?.subject !== subject) continue;
      byLeaf.set(leaf, [
        ...(byLeaf.get(leaf) ?? []),
        { qid: p.questionId, part: p.part, text: p.pattern },
      ]);
    }
    const mapped = new Set(
      (
        work
          .prepare(
            "SELECT question_id || '/' || part AS k FROM pattern_map WHERE pattern_id IS NOT NULL",
          )
          .all() as { k: string }[]
      ).map((r) => r.k),
    );
    const leaves = [...byLeaf].filter(([, items]) =>
      items.some((x) => !mapped.has(`${x.qid}/${x.part}`)),
    );
    console.log(`归并考法：${leaves.length} 个考点待处理`);
    let next = 0;
    let done = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, leaves.length) }, async () => {
        while (next < leaves.length) {
          const [leaf, items] = leaves[next++] as [
            string,
            { qid: string; part: string; text: string }[],
          ];
          const existing = work
            .prepare("SELECT id, leaf, name FROM patterns WHERE leaf = ? ORDER BY id")
            .all(leaf) as unknown as PatternEntry[];
          const todo = items.filter((x) => !mapped.has(`${x.qid}/${x.part}`));
          const texts = [...new Set(todo.map((x) => x.text))];
          const name = SYLLABUS_LEAVES.find((l) => l.id === leaf)?.name ?? leaf;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const { assign, added } = applyClusters(
                await ask(CLUSTER_SYSTEM, clusterPrompt(name, existing, texts)),
                leaf,
                existing,
                texts,
              );
              work.exec("BEGIN");
              for (const e of added)
                work
                  .prepare("INSERT INTO patterns VALUES (?,?,?,?,?)")
                  .run(e.id, subject, e.leaf, e.name, Date.now());
              for (const x of todo)
                work
                  .prepare("INSERT OR REPLACE INTO pattern_map VALUES (?,?,?)")
                  .run(x.qid, x.part, assign.get(x.text) ?? null);
              work.exec("COMMIT");
              break;
            } catch (err) {
              if (work.isTransaction) work.exec("ROLLBACK");
              if (attempt === 2) console.log(`  ${name} 归并失败：${(err as Error).message}`);
            }
          }
          done++;
          if (done % 10 === 0 || done === leaves.length)
            console.log(`  ${done}/${leaves.length} 个考点`);
        }
      }),
    );
    const n = work.prepare("SELECT count(*) n FROM patterns WHERE subject = ?").get(subject) as {
      n: number;
    };
    console.log(`考法词表：${subject} 共 ${n.n} 个考法`);
    main.close();
    work.close();
    return;
  }
  const repo = process.env.VESPER_REPO;
  if (!repo) throw new Error("用 run-relabel.mjs 启动");
  const std = standardText(join(repo, "packages/subject-packs/LABELING.md"));
  const cat = catalog(subject, flag("boundaries") ? { definition: definitionOf } : {});
  const system = systemPrompt(subject, std.rules, cat.text);
  const bank = loadBank(main, subject);
  const scoped = bank.filter((q) =>
    chapter
      ? q.chapter.startsWith(chapter)
      : flag("rest")
        ? !q.chapter.startsWith(opt("except") ?? "\u0000")
        : true,
  );
  // 第二遍换题序，免得和第一遍同批同序
  const ordered = pass === 1 ? scoped : [...scoped].sort((a, b) => (a.id < b.id ? 1 : -1));
  const scope = chapter ?? (flag("rest") ? `除 ${opt("except")} 外` : "全部");
  const runId = startRun(work, {
    subject,
    scope,
    pass,
    model: `${ref.provider}/${ref.model}`,
    standard: std.version,
  });
  const byId = new Map(ordered.map((q) => [q.id, q]));
  // --redo：规范改版后整批重标，忽略已完成记录
  const candidates = new Map<string, [StoredPart[], StoredPart[]]>();
  if (adjudicate) {
    const inScope = new Set(ordered.map((q) => q.id));
    const first = readLabels(work, 1).filter((p) => inScope.has(p.questionId));
    const second = readLabels(work, 2).filter((p) => inScope.has(p.questionId));
    for (const row of compare(first, second).rows)
      if (row.kind !== "一致")
        candidates.set(
          row.questionId,
          // 甲乙的先后按题号交替，免得裁决总偏向排在前面的那份
          (row.questionId.charCodeAt(row.questionId.length - 1) % 2
            ? [second, first]
            : [first, second]
          ).map((ps) => ps.filter((p) => p.questionId === row.questionId)) as [
            StoredPart[],
            StoredPart[],
          ],
        );
  }
  const eligible = ordered.filter((q) => !adjudicate || candidates.has(q.id)).map((q) => q.id);
  // --redo：规范改版后整批重标，忽略已完成记录
  let todo = flag("redo") ? eligible : pending(work, pass, eligible);
  if (limit) todo = todo.slice(0, limit);
  const total = todo.length;
  console.log(
    `重标 ${subject} · ${scope} · 第 ${pass} 遍 · 规范 v${std.version} · ${ref.model}${vision ? "（看图）" : ""}：待做 ${todo.length} 题`,
  );

  let input = 0;
  let output = 0;
  let finished = 0;
  const call = async (items: LoadedItem[]) => {
    const started = Date.now();
    const content: (
      | { type: "text"; text: string }
      | { type: "image"; data: string; mimeType: string }
    )[] = [
      {
        type: "text",
        text: (() => {
          const shown = vision ? items : items.map((q) => ({ ...q, figures: [] }));
          return adjudicate ? adjudicatePrompt(shown, candidates, cat.ids) : batchPrompt(shown);
        })(),
      },
    ];
    if (vision)
      for (const q of items)
        for (const path of q.figures) {
          try {
            const ext = extname(path).slice(1).toLowerCase();
            content.push({
              type: "image",
              data: readFileSync(join(dir, "files", path)).toString("base64"),
              mimeType: ext === "png" ? "image/png" : "image/jpeg",
            });
          } catch {
            // 图丢了就不发，题目会标为需看图复核
          }
        }
    let reply = "";
    let usage = { input: 0, output: 0 };
    let error = "";
    for await (const e of models.stream(
      ref,
      { systemPrompt: system, messages: [{ role: "user", content, timestamp: Date.now() }] },
      { signal: AbortSignal.timeout(240_000) },
    )) {
      if (e.type === "text") reply += e.delta;
      else if (e.type === "error") error = e.message;
      else if (e.type === "done") usage = e.usage;
    }
    input += usage.input;
    output += usage.output;
    logCall(work, {
      runId,
      questions: items.length,
      ...usage,
      ms: Date.now() - started,
      ...(error ? { error } : {}),
    });
    if (error) {
      for (const q of items) saveFailure(work, q.id, pass, runId, `模型出错：${error}`);
      return;
    }
    const { accepted, rejected } = validateBatch(reply, items, cat.codes);
    for (const [qid, parts] of accepted) saveLabels(work, qid, pass, runId, parts);
    for (const [qid, reason] of rejected) saveFailure(work, qid, pass, runId, reason);
    finished += accepted.size;
    console.log(
      `  ${finished}/${total} 完成 · 本批退回 ${rejected.size} · 累计输入 ${input} 输出 ${output} token`,
    );
  };

  // 退回的题在下一轮重排进新批次，每题最多试 3 次
  for (let round = 0; round < 3 && todo.length; round++) {
    const batches: LoadedItem[][] = [];
    for (let i = 0; i < todo.length; i += size)
      batches.push(todo.slice(i, i + size).map((id) => byId.get(id) as LoadedItem));
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, batches.length) }, async () => {
        while (next < batches.length) {
          const b = batches[next++] as LoadedItem[];
          try {
            await call(b);
          } catch (err) {
            for (const q of b) saveFailure(work, q.id, pass, runId, (err as Error).message);
          }
        }
      }),
    );
    todo = pending(work, pass, todo);
  }
  const failed = work
    .prepare("SELECT count(*) n FROM done WHERE pass = ? AND status != 'ok'")
    .get(pass) as { n: number };
  console.log(`结束：输入 ${input}、输出 ${output} token；本遍仍未通过 ${failed.n} 题`);
  main.close();
  work.close();
}

run()
  .then(() => app.exit(0))
  .catch((err) => {
    console.error(err);
    app.exit(1);
  });
