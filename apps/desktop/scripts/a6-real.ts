/**
 * A6 真模型用量测试：用正式库里的数学题库（只读复制到内存库）和已保存的密钥，
 * 按固定剧本跑一段学习会话，记下每次模型调用的总输入、缓存命中、输出和输入构成。
 * 由 run-a6-real.mjs 在 Electron 里运行（要用 safeStorage 解开密钥）。
 *
 * 参数：--label 名字   --out 结果 JSON 路径   --turns 学生回合数（默认 10）   --gap 每回合间隔秒数（默认 0）
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { app } from "electron";
import {
  SessionEngine,
  type SessionEvent,
  type WidgetView,
} from "../../../packages/agent/src/index.ts";
import { migrate, openDatabase, SettingsRepo } from "../../../packages/db/src/index.ts";
import {
  type CompatibleProviderConfig,
  ModelService,
  type ModelUsageRecord,
  type SlotConfig,
} from "../../../packages/models/src/index.ts";
import { SafeSecretFile } from "../src/secrets.ts";

// 钥匙串里的密钥条目叫「夕星 Safe Storage」，应用名要对上才解得开
app.setName("夕星");
const dir = process.env.VESPER_DATA_DIR ?? join(app.getPath("appData"), "Vesper");
app.setPath("userData", mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), "profile-")));

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? String(process.argv[i + 1]) : fallback;
};
const label = arg("--label", "run");
const out = arg("--out", join(process.cwd(), `a6-real-${label}.json`));
const turns = Number(arg("--turns", "10"));
const gap = Number(arg("--gap", "0"));

/** 学生的固定说法：没有待答控件时按顺序说下一句 */
const SAY = [
  "带我复习求极限时的等价无穷小替换，先简单测一下我。",
  "继续。",
  "为什么加减的时候不能直接替换？举个反例。",
  "懂了，下一步做什么？",
  "再出一道真题难度的给我练。",
  "这个方法和泰勒展开什么关系？",
  "继续讲。",
  "今天先到这里，总结一下我哪里还薄弱。",
];

async function run() {
  await app.whenReady();
  const source = new DatabaseSync(join(dir, "vesper.db"), { readOnly: true });
  const setting = <T>(key: string, fallback: T): T => {
    const row = source.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    return row ? (JSON.parse(String(row.value)) as T) : fallback;
  };
  const saved = setting<SlotConfig>("models.slots", {});
  // --model 提供商/模型/思考等级：换主模型测（比如 openai/gpt-6.2-sol/medium 是 ChatGPT 订阅）
  const pick = arg("--model", "");
  const slots: SlotConfig = pick
    ? (() => {
        const [provider, model, thinking] = pick.split("/");
        return {
          ...saved,
          main: { provider, model, ...(thinking ? { thinking } : {}) } as SlotConfig["main"] &
            object,
        };
      })()
    : saved;
  const ref = slots.main;
  if (!ref) throw new Error("设置里还没选主模型");
  const records: ModelUsageRecord[] = [];
  const secrets = new SafeSecretFile(join(dir, "secrets.json"));
  // 订阅令牌过期时会刷新：新令牌只留在内存里，不写回正式的密钥文件
  const fresh = new Map<string, string>();
  const models = new ModelService({
    secrets: {
      get: (key) =>
        fresh.has(key)
          ? Promise.resolve(fresh.get(key))
          : key.startsWith("credential.")
            ? secrets.get(key)
            : Promise.resolve(undefined),
      set: async (key, value) => {
        fresh.set(key, value);
      },
      delete: async (key) => {
        fresh.delete(key);
      },
    },
    onUsage: (r) => {
      records.push(r);
      const hit = r.contextTokens ? Math.round(((r.cachedTokens ?? 0) / r.contextTokens) * 100) : 0;
      console.log(
        `  [${r.purpose}] 总输入 ${r.contextTokens ?? "?"} · 缓存 ${r.cachedTokens ?? "?"}（${hit}%）· 输出 ${r.usage?.output ?? "?"} · ${r.ms}ms`,
      );
    },
  });
  models.setCompatible(setting<CompatibleProviderConfig[]>("models.compatible", []));

  // --usage：用订阅登录令牌查一次额度（只读，和 Codex 的 /status 同一个接口），只打印结构不打印令牌
  if (process.argv.includes("--usage")) {
    // 新登录走 Codex 授权（credential.openai-codex）；旧的 ChatGPT 登录查不到额度
    const raw =
      (await secrets.get("credential.openai-codex")) ?? (await secrets.get("credential.openai"));
    const cred = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    console.log("凭据字段", Object.keys(cred));
    const access = (cred.access ?? cred.accessToken ?? cred.access_token) as string | undefined;
    const claims = access
      ? (JSON.parse(Buffer.from(access.split(".")[1] ?? "", "base64url").toString()) as Record<
          string,
          unknown
        >)
      : {};
    const auth = (claims["https://api.openai.com/auth"] ?? {}) as Record<string, unknown>;
    const account = (cred.accountId ?? cred.account_id ?? auth.chatgpt_account_id) as
      | string
      | undefined;
    const res = await fetch("https://chatgpt.com/backend-api/wham/usage", {
      headers: {
        authorization: `Bearer ${access}`,
        ...(account ? { "chatgpt-account-id": account } : {}),
        "user-agent": "codex_cli_rs",
      },
    });
    const body = await res.text();
    // 只打印额度部分，不打印账号信息
    try {
      const j = JSON.parse(body) as Record<string, unknown>;
      console.log("状态", res.status, "字段", Object.keys(j));
      console.log("rate_limit", JSON.stringify(j.rate_limit ?? j.rate_limits, null, 1));
      console.log("additional", JSON.stringify(j.additional_rate_limits)?.slice(0, 800));
      console.log("model_usage", JSON.stringify(j.model_usage)?.slice(0, 500));
      const { quotaFromUsageBody } = await import("../../../packages/models/src/quota.ts");
      console.log("解析结果", quotaFromUsageBody("openai-codex", j));
    } catch {
      console.log("状态", res.status, body.slice(0, 300));
    }
    return;
  }

  // --probe：只发一句最短的话，打印响应头（看订阅额度头），不跑会话
  if (process.argv.includes("--probe")) {
    for await (const e of models.stream(
      ref,
      { messages: [{ role: "user", content: "你好", timestamp: Date.now() }] },
      {
        maxTokens: 16,
        onProviderEvent: (ev) => {
          const t = (ev as { type?: string }).type ?? "?";
          if (!/delta|output_item|content_part|in_progress|created/.test(t))
            console.log("事件", t, JSON.stringify(ev).slice(0, 600));
        },
        onResponse: (r) =>
          console.log(
            "响应头",
            r.status,
            Object.fromEntries(
              Object.entries(r.headers).filter(([k]) =>
                /limit|codex|usage|plan|credit|reset/i.test(k),
              ),
            ),
          ),
      },
    ))
      if (e.type === "done" || e.type === "error") console.log(e);
    return;
  }

  // 内存库：只复制数学题库，不带作答记录；不设笔记库
  const db = openDatabase(":memory:");
  migrate(db.sqlite);
  const copy = (table: string, where: string) => {
    const rows = source.prepare(`SELECT * FROM ${table} WHERE ${where}`).all() as Record<
      string,
      unknown
    >[];
    if (!rows.length) return;
    const cols = Object.keys(rows[0] as object);
    const ins = db.sqlite.prepare(
      `INSERT OR IGNORE INTO ${table} (${cols.map((c) => `"${c}"`).join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
    );
    db.sqlite.exec("BEGIN");
    for (const r of rows) ins.run(...(cols.map((c) => r[c] ?? null) as never[]));
    db.sqlite.exec("COMMIT");
  };
  const math =
    "question_id IN (SELECT id FROM questions WHERE subject='数学' AND source IN ('真题','习题'))";
  copy("questions", "subject='数学' AND source IN ('真题','习题')");
  for (const t of ["question_points", "question_tags", "question_labels", "question_difficulty"])
    copy(t, math);
  const settings = new SettingsRepo(db.db);
  await settings.set("models.slots", slots);
  const engine = new SessionEngine({ database: db, settings, models });

  const drain = async (it: AsyncGenerator<SessionEvent>) => {
    const ev: SessionEvent[] = [];
    for await (const e of it) {
      ev.push(e);
      if (e.type === "error") console.log(`  ! ${e.message}`);
    }
    return ev;
  };
  const openWidget = (sid: string) => {
    const row = db.sqlite
      .prepare(
        "SELECT id FROM widgets WHERE session_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1",
      )
      .get(sid) as { id: string } | undefined;
    return row?.id;
  };
  const widgetView = (events: SessionEvent[], id: string) =>
    events
      .filter((e) => e.type === "widget")
      .map((e) => (e as { widget: WidgetView }).widget)
      .findLast((w) => w.id === id);
  const answerOf = (w: WidgetView, n: number) => {
    const opts = w.payload.options ?? [];
    if (w.kind === "confirm" || w.kind === "scope") return { choice: [opts[0]?.text ?? "继续"] };
    if (w.kind === "choice" || w.kind === "multi")
      return { choice: [opts[n % Math.max(1, opts.length)]?.key ?? "A"] };
    // 填空 / 解答：单数回合答一个说得过去的，双数回合说不会
    return {
      text: n % 2 ? "用等价无穷小替换后结果是 1/2，因为 x→0 时 1-cos x ~ x²/2。" : "不会，没思路。",
    };
  };

  let sid = "";
  let said = 0;
  let all: SessionEvent[] = [];
  const started = Date.now();
  for (let n = 0; n < turns; n++) {
    if (n && gap) await new Promise((r) => setTimeout(r, gap * 1000));
    const wid = sid ? openWidget(sid) : undefined;
    const w = wid ? widgetView(all, wid) : undefined;
    let events: SessionEvent[];
    if (w && !["grading", "settle", "note"].includes(w.kind)) {
      console.log(`回合 ${n + 1}：作答 ${w.kind}`);
      events = await drain(engine.answer(w.id, answerOf(w, n)));
    } else {
      const text = SAY[Math.min(said++, SAY.length - 1)] as string;
      console.log(`回合 ${n + 1}：${text}`);
      events = await drain(
        engine.send({ ...(sid ? { sessionId: sid } : { subject: "数学" }), text }),
      );
    }
    all = all.concat(events);
    if (!sid)
      sid =
        (events.find((e) => e.type === "session") as { sessionId?: string } | undefined)
          ?.sessionId ?? "";
    if (!sid) throw new Error("没拿到会话 id");
  }

  // 输出花在哪：讲解文字、各工具调用参数（按字符数，粗看比例）
  const outParts: Record<string, number> = {};
  for (const row of db.sqlite
    .prepare("SELECT parts FROM messages WHERE session_id = ? AND role = 'assistant'")
    .all(sid) as { parts: string }[]) {
    for (const p of JSON.parse(row.parts) as {
      type: string;
      text?: string;
      name?: string;
      input?: unknown;
    }[]) {
      const key = p.type === "tool_call" ? `工具:${p.name}` : p.type;
      const len =
        p.type === "tool_call" ? JSON.stringify(p.input ?? {}).length : (p.text ?? "").length;
      outParts[key] = (outParts[key] ?? 0) + len;
    }
  }
  console.log("输出构成（字符）", outParts);

  const sum = (f: (r: ModelUsageRecord) => number) => records.reduce((a, r) => a + f(r), 0);
  const total = sum((r) => r.contextTokens ?? 0);
  const cached = sum((r) => r.cachedTokens ?? 0);
  const summary = {
    label,
    model: `${ref.provider}/${ref.model}`,
    calls: records.length,
    contextTokens: total,
    cachedTokens: cached,
    hitRate: total ? cached / total : 0,
    outputTokens: sum((r) => r.usage?.output ?? 0),
    minutes: (Date.now() - started) / 60000,
  };
  console.log(JSON.stringify(summary, null, 2));
  writeFileSync(out, JSON.stringify({ summary, outParts, records }, null, 2));
  console.log(`写入 ${out}`);
  db.close();
  source.close();
}

run()
  .then(() => app.quit())
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });
