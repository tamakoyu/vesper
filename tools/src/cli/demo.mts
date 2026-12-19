import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { appDataPath, expandHomePath } from "@vesper/core/platform-paths";
import { MemorySecretStore } from "@vesper/models";
import { detectObsidianVaults, startServer } from "@vesper/server";
import { prepareDemoData } from "../demo/data.ts";
import { demoFauxReply } from "../demo/faux.ts";

async function main() {
  const { values } = parseArgs({
    options: {
      "real-copy": { type: "boolean" },
      "vault-copy": { type: "string" },
      faux: { type: "boolean" },
      "known-review": { type: "boolean" },
      data: { type: "string" },
      port: { type: "string", default: "4321" },
      token: { type: "string", default: "dev" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(`用法：pnpm demo [--real-copy] [--vault-copy <笔记库>] [--faux] [--known-review] [--data <目录>]
               [--port <端口>] [--token <令牌>]
--known-review 启用假模型并加入复合函数求导已掌握的演示记录。
默认使用空库、端口 4321、令牌 dev。--data 复用已有演示库，优先于 --real-copy。`);
    return;
  }
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || !Number.isSafeInteger(port) || port > 65535)
    throw new Error("--port 需要 0 至 65535 的整数");
  if (!/^[!-~]+$/.test(values.token)) throw new Error("--token 需要可见 ASCII 字符");
  if (values.data === "" || values["vault-copy"] === "") throw new Error("目录参数不能为空");
  const localPath = (path: string) =>
    resolve(process.env.INIT_CWD ?? process.cwd(), expandHomePath(path));
  const faux = !!(values.faux || values["known-review"]);
  const { dataDir, checkVaultPath } = await prepareDemoData({
    realDir: join(appDataPath(), "Vesper"),
    tempRoot: tmpdir(),
    protectedVaults: await detectObsidianVaults(),
    realCopy: values["real-copy"] ?? false,
    ...(values["vault-copy"] ? { vaultCopy: localPath(values["vault-copy"]) } : {}),
    ...(values.data ? { data: localPath(values.data) } : {}),
    faux,
    knownReview: values["known-review"] ?? false,
  });
  const server = await startServer({
    dataDir,
    port,
    token: values.token,
    secrets: new MemorySecretStore(),
    dev: true,
    ...(faux ? { fauxReply: demoFauxReply } : {}),
    restoreIpad: false,
    setupPaths: {
      checkVaultPath,
      documentsDir: dataDir,
      obsidianConfig: join(dataDir, "obsidian.json"),
    },
    openExternal: (url) => console.log(`请在浏览器里打开：${url}`),
  });
  console.log(`演示数据目录：${dataDir}（独立拷贝或临时空库，演示改动写在这里）`);
  console.log(`本地服务：http://127.0.0.1:${server.port}`);
  console.log("前端：另开终端运行 pnpm --filter @vesper/web dev，打开 http://127.0.0.1:5173");
  if (server.port !== 4321) console.log(`前端启动前将 VESPER_PORT 设为 ${server.port}`);
  if (values.token !== "dev") console.log("前端启动前将 VITE_VESPER_TOKEN 设为传给 --token 的值");

  const shutdown = async () => {
    try {
      await server.close();
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

try {
  await main();
} catch (error) {
  console.error("演示服务启动失败：", error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
