import { measureCalls } from "../token-audit/capture.ts";
import { inputKinds, total } from "../token-audit/count.ts";
import { runScenarios } from "../token-audit/scenarios.ts";

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--help") {
  console.log(
    "用法：pnpm --filter @vesper/tools exec node --import tsx src/cli/a6-token-audit.mts [--json | --trace]",
  );
  process.exit(0);
}
if (args.length > 1 || (args[0] && !["--json", "--trace"].includes(args[0]))) {
  throw new Error("只接受 --json 或 --trace。");
}

const calls = await runScenarios();
const rows = measureCalls(calls);
if (args[0] === "--json") {
  console.log(JSON.stringify(rows, null, 2));
} else if (args[0] === "--trace") {
  console.log(
    JSON.stringify(
      calls.map((call, i) => ({ ...call, estimate: rows[i] })),
      null,
      2,
    ),
  );
} else {
  console.log(
    "| 流程 | 用户轮 | 模型调用 | 系统 | 工具定义 | 本次用户内容 | 历史 | 工具结果 | 图片 | 摘要 | 输入 | 输出 | 重发 | 累计输入 | 累计输出 |",
  );
  console.log(
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const row of rows) {
    console.log(
      `| ${[
        row.flow,
        row.turn,
        row.purpose,
        ...inputKinds.map((kind) => row.input[kind]),
        total(row.input),
        total(row.output),
        total(row.repeated),
        row.cumulative.input,
        row.cumulative.output,
      ].join(" | ")} |`,
    );
  }
}
