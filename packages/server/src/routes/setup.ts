import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { MOMO_TOKEN } from "@vesper/agent";
import { expandHomePath, learnHarnessPluginData, systemPaths } from "@vesper/core/platform-paths";
import { SCORE_SETTING_KEYS } from "@vesper/db";
// 与命令行共用迁移器，保持旧数据的读取和去重规则一致。
import { importLearnHarness } from "../../../../tools/src/learnharness/import.ts";
import type { Ctx } from "./ctx.ts";

export interface SetupPaths {
  documentsDir?: string;
  /** 导出迁移文件默认放这里 */
  downloadsDir?: string;
  obsidianConfig?: string;
  learnHarnessDir?: string;
  checkVaultPath?: (path: string) => void;
}

export const ONBOARDING_KEY = "onboarding.status";
export const SUBJECT_COMBINATION_KEY = "exam.subjectCombination";
export type OnboardingStatus = "completed" | "skipped" | "existing";
export interface SubjectCombination {
  math: "数学一";
  english: "英语一";
  professional: "408" | "不用";
  politics: boolean;
}

export interface StudySetup {
  subjects: SubjectCombination | null;
  examDate: string | null;
}

function validSubjects(value: unknown): value is SubjectCombination {
  if (!value || typeof value !== "object") return false;
  const s = value as Partial<SubjectCombination>;
  return (
    s.math === "数学一" &&
    s.english === "英语一" &&
    (s.professional === "408" || s.professional === "不用") &&
    typeof s.politics === "boolean"
  );
}

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function hasExistingStudyData(sqlite: DatabaseSync): boolean {
  const existing = sqlite
    .prepare(
      `SELECT EXISTS(SELECT 1 FROM answer_events)
           OR EXISTS(SELECT 1 FROM sessions)
           OR EXISTS(SELECT 1 FROM practice_sets)
           OR EXISTS(SELECT 1 FROM imported_grading_reports)
           OR EXISTS(SELECT 1 FROM import_runs WHERE source = 'learnharness') AS present`,
    )
    .get() as { present: number };
  return existing.present !== 0;
}

export function setupRoutes(
  { app, database, settings, filesDir, changed, backup, secrets }: Ctx,
  paths: SetupPaths,
  sessionsChanged: () => void,
  markCurrentReleaseSeen: () => Promise<string | null>,
) {
  const sqlite = database.sqlite;
  app.get("/api/onboarding", async () => {
    const status = await settings.get<OnboardingStatus>(ONBOARDING_KEY);
    if (status) return { status };
    if (!hasExistingStudyData(sqlite)) return { status: null };
    await settings.set(ONBOARDING_KEY, "existing");
    return { status: "existing" };
  });
  app.put<{ Body: { status?: string } }>("/api/onboarding", async (req, reply) => {
    const status = req.body?.status;
    if (status !== "completed" && status !== "skipped")
      return reply.code(400).send({ error: "未知的向导状态" });
    // 首次完成向导前先记当前版本，刷新页面也不会弹出这次更新介绍。
    if (!(await settings.get(ONBOARDING_KEY)) && !hasExistingStudyData(sqlite))
      await markCurrentReleaseSeen();
    await settings.set(ONBOARDING_KEY, status);
    return { status };
  });

  const studySetup = async (): Promise<StudySetup> => ({
    subjects: (await settings.get<SubjectCombination>(SUBJECT_COMBINATION_KEY)) ?? null,
    examDate: (await settings.get<string>(SCORE_SETTING_KEYS.examDate)) ?? null,
  });
  app.get("/api/study-settings", studySetup);
  app.put<{ Body: Partial<StudySetup> }>("/api/study-settings", async (req, reply) => {
    const { subjects, examDate } = req.body ?? {};
    if (subjects !== undefined && !validSubjects(subjects))
      return reply.code(400).send({ error: "请选择已经支持的科目" });
    if (examDate !== undefined && examDate !== null && !validDate(examDate))
      return reply.code(400).send({ error: "请输入有效的考试日期" });
    if (subjects) await settings.set(SUBJECT_COMBINATION_KEY, subjects);
    if (examDate === null) await settings.delete(SCORE_SETTING_KEYS.examDate);
    else if (examDate) await settings.set(SCORE_SETTING_KEYS.examDate, examDate);
    if (examDate !== undefined) changed("today", "score");
    return studySetup();
  });

  const learnHarnessDir = paths.learnHarnessDir ?? systemPaths().learnHarnessData;
  const hasBank = (dir: string) =>
    statSync(join(learnHarnessPluginData(dir), "bank.json"), { throwIfNoEntry: false })?.isFile();
  app.get("/api/learnharness/import", async () => ({
    detectedPath: hasBank(learnHarnessDir) ? learnHarnessDir : null,
  }));
  let importing = false;
  app.post<{ Body: { path?: string } }>("/api/learnharness/import", async (req, reply) => {
    if (importing) return reply.code(409).send({ error: "LearnHarness 正在导入，请稍等" });
    const input = req.body?.path;
    if (typeof input !== "string" || !input.trim())
      return reply.code(400).send({ error: "请选择 LearnHarness 的数据文件夹" });
    const selected = expandHomePath(input.trim());
    if (!isAbsolute(selected))
      return reply.code(400).send({ error: "请输入 LearnHarness 数据文件夹的完整路径" });
    importing = true;
    try {
      const child = join(selected, "data");
      const root = !hasBank(selected) && hasBank(child) ? child : selected;
      if (!hasBank(root)) throw new Error("这个目录里找不到 LearnHarness 考研插件的题库");
      backup("before-learnharness");
      let importedToken: string | undefined;
      const result = await importLearnHarness(database, {
        root,
        filesDir: filesDir ?? null,
        // 文件和数据库完成导入后再调用钥匙串，避免在 SQLite 事务中等待进程间通信。
        saveSecret: async (_key, value) => {
          importedToken = value;
        },
      });
      let tokenWarning: string | undefined;
      try {
        if (importedToken && !(await secrets.get(MOMO_TOKEN)))
          await secrets.set(MOMO_TOKEN, importedToken);
      } catch (err) {
        tokenWarning = `墨墨 token 未保存：${(err as Error).message}`;
      }
      sessionsChanged();
      changed("bank", "mistakes", "score", "practice", "today", "vocab", "usage");
      return { counts: result.counts, ...(tokenWarning ? { tokenWarning } : {}) };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    } finally {
      importing = false;
    }
  });
}
