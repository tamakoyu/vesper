/**
 * 需复核小问的本机复核页：起一个只监听 127.0.0.1 的小服务，在页面上“采用甲 / 采用乙 / 改成其他细点”，
 * 直接写回正式库 question_labels 并标为已复核。每个决定同时追加到 relabel/review-decisions.jsonl，
 * 可以用 --apply 在另一份库上重放。第一次写入前先备份正式库。
 * pnpm --filter @vesper/tools relabel:review [--data <数据目录>] [--port 4330]
 * pnpm --filter @vesper/tools relabel:review --apply <review-decisions.jsonl> [--data <数据目录>]
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate } from "@vesper/db";
import {
  applyDecision,
  type Decision,
  type LabelRow,
  replaceRows,
  reviewData,
} from "../relabel/review.ts";
import { reviewHtml } from "../relabel/review-page.ts";
import { openWork, type Work } from "../relabel/store.ts";
import { parseArgs } from "./args.ts";

const args = parseArgs(process.argv.slice(2));
const dataDir =
  typeof args.data === "string" ? args.data : join(homedir(), "Library/Application Support/Vesper");
const dbPath = typeof args.db === "string" ? args.db : join(dataDir, "vesper.db");
const relabelDir = join(dataDir, "relabel");
const logPath = join(relabelDir, "review-decisions.jsonl");
const WORK: Record<string, string> = { 数学: "relabel.db", 408: "relabel-408.db" };

const main = new DatabaseSync(dbPath);
main.exec("PRAGMA busy_timeout = 5000");
migrate(main);
const works = new Map<string, Work | undefined>();
const workOf = (subject: string) => {
  if (!works.has(subject)) {
    const file = join(relabelDir, WORK[subject] ?? "");
    works.set(subject, WORK[subject] && existsSync(file) ? openWork(file) : undefined);
  }
  return works.get(subject);
};
const subjectOf = (qid: string) =>
  (
    main.prepare("SELECT subject FROM questions WHERE id = ?").get(qid) as
      | { subject: string }
      | undefined
  )?.subject ?? "";

let backedUp = false;
const backup = () => {
  if (backedUp) return;
  main.exec(`VACUUM INTO '${dbPath.replace(/'/g, "''")}.before-review-${Date.now()}'`);
  backedUp = true;
};

/** 每题最近一次决定前的样子，撤销时恢复。 */
const undoStack = new Map<string, LabelRow[][]>();
if (existsSync(logPath) && typeof args.apply !== "string")
  for (const line of readFileSync(logPath, "utf8").split("\n").filter(Boolean)) {
    const e = JSON.parse(line) as { decision?: Decision; before?: LabelRow[]; undo?: string };
    if (e.decision && e.before)
      undoStack.set(e.decision.questionId, [
        ...(undoStack.get(e.decision.questionId) ?? []),
        e.before,
      ]);
    else if (e.undo) undoStack.get(e.undo)?.pop();
  }
const decide = (d: Decision, log = true) => {
  const work = workOf(subjectOf(d.questionId));
  if (!work) throw new Error("找不到这科的重标工作库");
  backup();
  const { before, after } = applyDecision(main, work, d);
  undoStack.set(d.questionId, [...(undoStack.get(d.questionId) ?? []), before]);
  if (log)
    appendFileSync(logPath, `${JSON.stringify({ at: Date.now(), decision: d, before, after })}\n`);
  return after;
};
const undo = (qid: string, log = true) => {
  const stack = undoStack.get(qid) ?? [];
  const before = stack.pop();
  if (!before) throw new Error("这道题在本次复核里没有可撤销的决定");
  backup();
  replaceRows(main, qid, before);
  if (log) appendFileSync(logPath, `${JSON.stringify({ at: Date.now(), undo: qid })}\n`);
  return before;
};

if (typeof args.apply === "string") {
  // 重放决定文件：按顺序执行决定和撤销
  let n = 0;
  for (const line of readFileSync(args.apply, "utf8").split("\n").filter(Boolean)) {
    const e = JSON.parse(line) as { decision?: Decision; undo?: string };
    if (e.decision) decide(e.decision, false);
    else if (e.undo) undo(e.undo, false);
    n++;
  }
  console.log(`已重放 ${n} 条，写入 ${dbPath}`);
  process.exit(0);
}

const token = randomBytes(12).toString("hex");
const port = Number(args.port ?? 4330);
const send = (
  res: import("node:http").ServerResponse,
  code: number,
  body: unknown,
  type = "application/json",
) => {
  res.writeHead(code, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};
createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  try {
    if (req.method === "GET" && url.pathname === "/")
      return send(res, 200, reviewHtml(token), "text/html");
    if (req.headers["x-token"] !== token)
      return send(res, 403, { error: "令牌不对，从命令行打印的地址打开" });
    if (req.method === "GET" && url.pathname === "/api/data") {
      const subject = url.searchParams.get("subject") ?? "数学";
      const data = reviewData(main, workOf(subject), subject);
      const items = data.items.map((q) => ({ ...q, undoable: !!undoStack.get(q.id)?.length }));
      return send(res, 200, { ...data, items });
    }
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (url.pathname === "/api/decide") return send(res, 200, { rows: decide(body as Decision) });
      if (url.pathname === "/api/undo")
        return send(res, 200, { rows: undo(String(body.questionId)) });
    }
    send(res, 404, { error: "没有这个接口" });
  } catch (err) {
    send(res, 400, { error: (err as Error).message });
  }
}).listen(port, "127.0.0.1", () => {
  console.log(`复核页：http://127.0.0.1:${port}/#${token}`);
  console.log(`写入 ${dbPath}，决定记录在 ${logPath}。按 Ctrl+C 结束。`);
});
