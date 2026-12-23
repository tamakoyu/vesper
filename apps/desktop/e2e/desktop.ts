import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  _electron,
  test as base,
  type ElectronApplication,
  expect,
  type Page,
} from "@playwright/test";
import { migrate, openDatabase } from "../../../packages/db/src/client.ts";

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const packageDir = dirname(createRequire(import.meta.url).resolve("electron/package.json"));

export const questionStem = "合成练习题：一张纸再加一张纸，一共几张？";

function seedQuestion(dataDir: string, vault?: string) {
  const database = openDatabase(join(dataDir, "vesper.db"));
  try {
    migrate(database.sqlite);
    database.sqlite.exec(
      `INSERT INTO settings (key, value, updated_at) VALUES ('onboarding.status', '"skipped"', 0)`,
    );
    if (vault)
      database.sqlite
        .prepare("INSERT INTO settings (key, value, updated_at) VALUES ('notes.vaultPath', ?, 0)")
        .run(JSON.stringify(vault));
    // 快练默认从题库的「习题」和「真题」选题。
    database.sqlite
      .prepare(
        `INSERT INTO questions (id, subject, source, type, stem, options, answer, score)
         VALUES ('e5-smoke-choice', '数学', '习题', '单选', ?, ?, 'B', 2)`,
      )
      .run(
        questionStem,
        JSON.stringify([
          { key: "A", text: "一张" },
          { key: "B", text: "两张" },
        ]),
      );
  } finally {
    database.close();
  }
}

async function requireElectronBinary() {
  // electron 的包入口会在缺少二进制时尝试联网下载。
  const relativePath = await readFile(join(packageDir, "path.txt"), "utf8").catch(() => "");
  const executable = join(packageDir, "dist", relativePath.trim());
  if (!relativePath.trim() || !existsSync(executable))
    throw new Error(
      "缺少 Electron 二进制，请先运行 pnpm --filter @vesper/desktop exec install-electron",
    );
}

const blockedProxy = "http://127.0.0.1:1";
const localHosts = "127.0.0.1,localhost,::1";

export const test = base.extend<{
  desktopPage: Page;
  freshStart: boolean;
  seedNotes: boolean;
  /** 周计划正文：写进临时笔记库的 计划/2030-12/ */
  seedPlan: string;
  /** 系统的选文件夹窗口点不到，直接返回这个文件夹 */
  pickFolder: string;
}>({
  freshStart: [false, { option: true }],
  seedNotes: [false, { option: true }],
  seedPlan: ["", { option: true }],
  pickFolder: ["", { option: true }],
  desktopPage: async ({ freshStart, seedNotes, seedPlan, pickFolder }, use, testInfo) => {
    if (
      !existsSync(join(desktopDir, "dist", "main.mjs")) ||
      !existsSync(join(desktopDir, "web", "index.html"))
    )
      throw new Error("请先运行 pnpm --filter @vesper/desktop build");

    await requireElectronBinary();
    const dataDir = await mkdtemp(join(tmpdir(), "vesper-e5-"));
    const errors: string[] = [];
    let desktop: ElectronApplication | undefined;
    let page: Page | undefined;
    let checksPassed = false;
    try {
      if (freshStart) {
        const vault = join(dataDir, "已有笔记");
        await mkdir(vault);
        await writeFile(join(vault, "合成笔记.md"), "模拟 Obsidian 笔记");
        await writeFile(
          join(dataDir, "obsidian.json"),
          JSON.stringify({
            vaults: { example: { path: vault, open: true } },
          }),
        );
        const learnHarness = join(dataDir, "learnharness");
        await cp(join(desktopDir, "../../tools/src/learnharness/__fixtures__/lh"), learnHarness, {
          recursive: true,
        });
        // 用合成数据验证迁移界面，不触发墨墨同步。
        await writeFile(
          join(learnHarness, "plugins/kaoyan/data/settings.json"),
          JSON.stringify({
            version: 1,
            value: {},
          }),
        );
      } else {
        const planVault = join(dataDir, "计划库");
        seedQuestion(dataDir, seedPlan ? planVault : undefined);
        if (seedPlan) {
          await mkdir(join(planVault, "计划", "2030-12"), { recursive: true });
          await writeFile(join(planVault, "计划", "2030-12", "2030-12-第3周-周计划.md"), seedPlan);
        }
        if (seedNotes) {
          const vault = join(dataDir, "notes");
          await mkdir(vault);
          await writeFile(
            join(vault, "合成索引.md"),
            "## 预备\n\n阅读 [[合成结论#例子|这条例子]]。\n",
          );
        }
      }
      desktop = await _electron.launch({
        args: [
          `--proxy-server=${blockedProxy}`,
          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
          // Linux CI 的虚拟显示器没有硬件 WebGL，拾星用软件渲染。
          ...(process.platform === "linux"
            ? ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
            : []),
          desktopDir,
        ],
        cwd: desktopDir,
        env: {
          ...process.env,
          VESPER_DATA_DIR: dataDir,
          VESPER_SETUP_HOME: dataDir,
          NODE_USE_ENV_PROXY: "1",
          HTTP_PROXY: blockedProxy,
          HTTPS_PROXY: blockedProxy,
          NO_PROXY: localHosts,
          http_proxy: blockedProxy,
          https_proxy: blockedProxy,
          no_proxy: localHosts,
        },
        timeout: 20_000,
      });
      desktop.on("console", (msg) => {
        if (msg.type() === "error") errors.push(`主进程：${msg.text()}`);
      });
      const context = desktop.context();
      context.on("console", (msg) => {
        if (msg.type() === "error") errors.push(`渲染进程：${msg.text()}`);
      });
      context.on("weberror", (err) => {
        errors.push(`渲染进程：${err.error().stack ?? err.error().message}`);
      });
      page = await desktop.firstWindow({ timeout: 15_000 });
      const actualDataDir = await desktop.evaluate(({ app }) => app.getPath("userData"));
      expect(await realpath(actualDataDir)).toBe(await realpath(dataDir));
      if (pickFolder)
        await desktop.evaluate(({ dialog }, path) => {
          dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
        }, pickFolder);
      await use(page);
      expect(errors, "主进程和渲染进程的错误").toEqual([]);
      checksPassed = true;
    } finally {
      try {
        if (page && (!checksPassed || testInfo.status !== testInfo.expectedStatus)) {
          await page
            .screenshot({ path: testInfo.outputPath("failure.png"), timeout: 5_000 })
            .catch(() => {});
        }
      } finally {
        try {
          await desktop?.close();
        } finally {
          await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
        }
      }
    }
  },
});
