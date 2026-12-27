import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { errorLogger, toolFailureLogger } from "./diagnostic-log.ts";
import { diagnosticText, errorFields, pageTemplate, toolFailureFields } from "./diagnostic-text.ts";
import { recentLogs } from "./routes/diagnostics.ts";

it("诊断不写路径、个人信息、凭据和引用内容", () => {
  expect(diagnosticText("/Users/user name/Private Vault/a.ts")).toBe("~/a.ts");
  expect(diagnosticText(String.raw`D:\workspace\data\app.js`)).toBe("app.js");
  expect(diagnosticText("https://u:pw@example.com/a?id=secret")).toBe("https://example.com");
  for (const raw of [
    "Authorization: Bearer secret",
    "sk-private",
    "密钥：secret",
    "api_key=private",
    "token=secret",
    "user@private.net",
    "Alice@secret.com",
    "AWS_SECRET_ACCESS_KEY=private",
    String.raw`C:\Users\First Alice`,
    "https://192.168.1.23/a",
    "fe80::1%en0",
    "[::1]",
    "机器 private.local",
    "用户名：Alice 设备名：My iPad",
    "“引用内容” '引用内容'",
    "/home/Alice/My Notes/private.md",
  ]) {
    expect(diagnosticText(raw)).not.toMatch(
      /secret|private|Alice|iPad|引用内容|192\.168|fe80|::1|My Notes/i,
    );
  }
  expect(diagnosticText("a ".repeat(250)).length).toBeLessThanOrEqual(200);
  expect(pageTemplate("/practice/id?x")).toBe("/practice/$id");
  expect(pageTemplate("/unrecognized/id")).toBe("/");
  const stack = Array(12).fill("at name (/Users/Alice/basic/app.js:11:2)");
  expect(errorFields("TypeError", "题目：private", stack)).toEqual({
    name: "TypeError",
    message: "…",
    stack: Array(8).fill("app.js:11:2"),
  });
  expect(errorFields("Error", "private", stack, 503, true)).toEqual({
    name: "ModelError",
    message: "HTTP 503",
    stack: [],
    status: 503,
  });
});

it("只导出最近七天，读两个文件的轮换副本，跳过并统计坏行", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vesper-diag-"));
  try {
    const log = errorLogger(dir, "1.0.0", "main");
    log(new Error("old"), "process");
    const file = join(dir, "logs", "app.jsonl");
    const record = JSON.parse(readFileSync(file, "utf8"));
    const now = Date.now() + 100;
    const week = 7 * 86400000;
    const line = (at: number) => JSON.stringify({ ...record, at });
    writeFileSync(
      file,
      [line(now - week - 1), line(now - week), "bad", "{}"].join("\n") +
        "\n" +
        " ".repeat(1024 * 1024),
    );
    log(new Error("latest"), "update:install");
    expect(readFileSync(`${file}.1`, "utf8")).toContain("old");
    appendFileSync(file, "not-json\n");
    const paper = {
      header: {
        entry: "a.js",
        ua: "iPad",
        width: 1,
        height: 1,
        standalone: true,
        coalesced: false,
        secure: true,
        tool: "pen",
        dpr: 2,
      },
      counts: { stylus: 0, down: 0, accepted: 0, ended: 0, resumed: 0 },
      events: [],
    };
    for (const suffix of [".1", ""])
      writeFileSync(
        join(dir, "logs", `paper-trace.jsonl${suffix}`),
        [now - 1, now - week - 1].map((at) => JSON.stringify({ ...paper, at })).join("\n"),
      );
    const result = await recentLogs(dir, now);
    expect(result.skipped).toBe(3);
    expect(result.paper).toHaveLength(2);
    expect(result.app).toMatchObject([
      { at: now - week, source: "main", message: "old" },
      { message: "latest" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("工具失败记原因和次数，不带题面、作答、控件和单元编号", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vesper-diag-"));
  try {
    const base = { tool: "plan_update", phase: "teach", status: "done", count: 3 };
    const reason = (output: string, tool = base.tool) =>
      toolFailureFields({ ...base, tool, output }).reason;
    expect(
      reason(
        "【不允许】有题已作答但漏判。先用 grade_answer 判控件 01a2-b3，再继续。题面「秘密题面」，学生答「秘密作答」。",
        "ask_question",
      ),
    ).toBe("【不允许】有题已作答但漏判。先用 grade_answer 判控件 …，再继续。题面…");
    expect(reason("单元编号不对，当前单元是 secret-unit。")).toBe("单元编号不对，当前单元是 …。");
    expect(reason("【参数错误】参数.status 期望文字，实际为秘密")).not.toContain("秘密");
    expect(reason("【参数错误】找不到秘密笔记", "notes_read")).toBe("【参数错误】…");
    toolFailureLogger(dir, "1.0.0")({ ...base, output: "该单元还没开始，请先开始 secret。" });
    const { tools, skipped } = await recentLogs(dir, Date.now() + 1);
    expect(skipped).toBe(0);
    expect(tools).toEqual([
      {
        at: expect.any(Number),
        version: "1.0.0",
        ...base,
        reason: "该单元还没开始，请先开始 …。",
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
