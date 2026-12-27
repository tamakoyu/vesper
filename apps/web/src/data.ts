/**
 * 各页面（题库、练习、错题本、今日、拾星、英语）的数据：查询、改动，以及服务端广播 data.changed 后按主题重新拉。
 */
import { useQuery } from "@tanstack/react-query";
import type {
  BankIndex,
  Draft,
  EnglishUnit,
  FsrsBefore,
  ManualMistake,
  MistakeItem,
  PackPreview,
  PracticeSetView,
  QuestionDetail,
  QuestionEdit,
  QuickRule,
  SolutionState,
  TodaySummary,
  UnitReview,
} from "@vesper/agent";
import type { AiFixEntry, DataTopic, PracticeDraft } from "@vesper/server";
import { api, socket, token } from "./api.ts";
import { queryClient } from "./queries.ts";

const TOPIC_KEYS: Record<DataTopic, string[]> = {
  bank: ["bank", "question", "review-queue", "specialty", "solution", "ai-fixes"],
  mistakes: ["mistakes", "bank", "question", "today"],
  score: ["score", "today", "sky", "specialty"],
  practice: ["practice", "bank", "today", "english"],
  today: ["today", "plan"],
  vocab: ["vocab", "english", "today", "momo"],
  usage: ["usage"],
  notes: ["notes"],
  solution: ["solution"],
};
socket.on((m) => {
  if (m.type === "hello") {
    void queryClient.invalidateQueries({ queryKey: ["practice", "list"] });
    void queryClient.invalidateQueries({ queryKey: ["solution"] });
    void queryClient.invalidateQueries({ queryKey: ["ai-fixes"] });
    return;
  }
  if (m.type !== "data.changed") return;
  const keys = new Set(m.what.flatMap((w) => TOPIC_KEYS[w] ?? []));
  for (const k of keys) queryClient.invalidateQueries({ queryKey: [k] });
});

/* ───────── 题库 ───────── */

export const SUBJECTS = [
  { id: "数学", label: "数学" },
  { id: "408", label: "408" },
  { id: "英语", label: "英语" },
] as const;

export const useBank = (subject: string) =>
  useQuery({
    queryKey: ["bank", subject],
    queryFn: () => api<BankIndex>(`/api/bank?subject=${encodeURIComponent(subject)}`),
    staleTime: 60_000,
  });

export const useAiFixes = () =>
  useQuery({
    queryKey: ["ai-fixes"],
    queryFn: ({ signal }) => api<AiFixEntry[]>("/api/questions/ai-fixes", { signal }),
  });

export const useQuestion = (id: string | null) =>
  useQuery({
    queryKey: ["question", id],
    queryFn: () => api<QuestionDetail>(`/api/questions/${id}`),
    enabled: !!id,
  });

const solutionPath = (id: string) => `/api/questions/${encodeURIComponent(id)}/solution`;

export const useSolution = (questionId: string | null | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ["solution", questionId],
    queryFn: ({ signal }) => api<SolutionState>(solutionPath(questionId ?? ""), { signal }),
    enabled: !!questionId && enabled,
    refetchInterval: (query) => (query.state.data?.status === "running" ? 5000 : false),
  });

export async function startSolution(questionId: string, again = false) {
  const state = await api<SolutionState>(solutionPath(questionId), {
    method: "POST",
    body: { again },
  });
  const queryKey = ["solution", questionId];
  queryClient.setQueryData(queryKey, state);
  void queryClient.invalidateQueries({ queryKey });
  return state;
}

export interface SubjectPoint {
  id: string;
  name: string;
  leaf: string;
  chapter: string;
  aliases: string[];
}
export const useSubjectPoints = (subject: string, enabled = true) =>
  useQuery({
    queryKey: ["points", subject],
    queryFn: () => api<SubjectPoint[]>(`/api/bank/points?subject=${encodeURIComponent(subject)}`),
    staleTime: Number.POSITIVE_INFINITY,
    enabled,
  });

export type ReviewBefore = unknown[];
export const reviewLabel = (
  id: string,
  body: { part: string; take: "甲" | "乙" } | { part: string; take: "改"; tested: string[] },
) => api<{ before: ReviewBefore }>(`/api/questions/${id}/review`, { method: "POST", body });
export const undoReview = (id: string, before: ReviewBefore) =>
  api(`/api/questions/${id}/review/undo`, { method: "POST", body: { before } });

export const fixTypo = (id: string, body: QuestionEdit & { dismiss?: boolean }) =>
  api(`/api/questions/${id}/typo`, { method: "POST", body });
export const undoTypo = (id: string, fixId?: string) =>
  api(
    `/api/questions/${encodeURIComponent(id)}/typo${fixId ? `?fixId=${encodeURIComponent(fixId)}` : ""}`,
    { method: "DELETE", timeoutMs: 15000, action: "撤销" },
  );

export const packUrl = (subjects: string[], labels: boolean, adapted: boolean) =>
  `/api/bank/pack?subjects=${encodeURIComponent(subjects.join(","))}&labels=${labels ? 1 : 0}&adapted=${adapted ? 1 : 0}&token=${encodeURIComponent(token)}`;

export async function previewPack(file: File): Promise<PackPreview & { previewId: string }> {
  const res = await fetch("/api/bank/pack/preview", {
    method: "POST",
    headers: { "x-vesper-token": token, "content-type": "application/zip" },
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? "读不了这个文件");
  return data as PackPreview & { previewId: string };
}
export const importPack = (previewId: string) =>
  api<{
    packId: string;
    added: number;
    existing: number;
    labels: number;
    keepReviewed: number;
    images: number;
    adapted: number;
  }>("/api/bank/pack/import", { method: "POST", body: { previewId } });
export const removePack = (packId: string) =>
  api<{ removed: number }>(`/api/bank/pack/${packId}`, { method: "DELETE" });

/* ───────── 练习 ───────── */

export interface PracticeSummary {
  id: string;
  mode: string;
  subject: string;
  paper: string | null;
  title: string;
  status: string;
  startedAt: number;
  submittedAt: number | null;
  count: number;
  got: number | null;
  total: number | null;
}
export const usePracticeList = () =>
  useQuery({
    queryKey: ["practice", "list"],
    queryFn: () => api<PracticeSummary[]>("/api/practice"),
  });
export type LivePracticeSet = Omit<PracticeSetView, "draft"> & {
  draft: PracticeDraft | null;
  grading: boolean;
};
export const getPracticeSet = (id: string, signal?: AbortSignal) =>
  api<LivePracticeSet>(`/api/practice/${id}`, {
    timeoutMs: 15000,
    action: "读取练习",
    ...(signal ? { signal } : {}),
  });
export const usePracticeSet = (id: string | undefined) =>
  useQuery({
    queryKey: ["practice", "set", id],
    queryFn: ({ signal }) => getPracticeSet(id as string, signal),
    enabled: !!id,
    staleTime: Number.POSITIVE_INFINITY,
    // 重新打开同一套练习时，从电脑和 iPad 共用的草稿读取。
    refetchOnMount: "always",
  });
export interface PaperInfo {
  paper: string;
  year: number;
  count: number;
  done: number;
  last: { got: number; total: number; at: number } | null;
}
export const usePapers = (subject: string, enabled: boolean) =>
  useQuery({
    queryKey: ["practice", "papers", subject],
    queryFn: () => api<PaperInfo[]>(`/api/practice/papers?subject=${encodeURIComponent(subject)}`),
    enabled,
  });
export const planPractice = (rule: Partial<QuickRule>) =>
  api<{ count: number; pool: number; fresh: number; wrong: number; right: number; recent: number }>(
    "/api/practice/plan",
    { method: "POST", body: rule },
  );
export const createPractice = (body: {
  mode: "quick" | "exam" | "drill";
  rule?: Partial<QuickRule>;
  paper?: string;
  ids?: string[];
  title?: string;
  subject?: string;
  minutes?: number;
}) => api<{ id: string }>("/api/practice", { method: "POST", body });
export const saveDraft = (id: string, draft: Partial<Draft>) =>
  api<{ revision: number }>(`/api/practice/${id}/draft`, {
    method: "PUT",
    body: { draft },
    timeoutMs: 15000,
    action: "保存草稿",
    identifyClient: true,
  });
export const submitPractice = (id: string, draft: Partial<Draft>, expectedRevision: number) =>
  api(`/api/practice/${id}/submit`, {
    method: "POST",
    body: { draft, expectedRevision },
    timeoutMs: 15000,
    action: "交卷",
    identifyClient: true,
  });
export const correctPractice = (id: string, questionId: string, result: string) =>
  api<{ got: number; total: number; delta: number }>(`/api/practice/${id}/correct`, {
    method: "POST",
    body: { questionId, result },
  });
export const abandonPractice = (id: string) =>
  api(`/api/practice/${id}/abandon`, { method: "POST", body: {}, identifyClient: true });
export const resumePractice = (id: string) =>
  api(`/api/practice/${id}/resume`, { method: "POST", body: {}, identifyClient: true });

/* ───────── 今日 ───────── */

export const useToday = () =>
  useQuery({
    queryKey: ["today"],
    queryFn: () => api<TodaySummary>("/api/today"),
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: 60000,
  });
export const toggleTask = (body: { path: string; line: number; raw: string; done: boolean }) =>
  api<{ raw: string }>("/api/today/task", { method: "POST", body });
export const toggleDaily = (key: string, done: boolean, date?: string) =>
  api("/api/today/daily", { method: "POST", body: { key, done, date } });

/* ───────── 错题本 ───────── */

export const useMistakes = (archived = false) =>
  useQuery({
    queryKey: ["mistakes", archived ? "archived" : "open"],
    queryFn: () => api<MistakeItem[]>(`/api/mistakes${archived ? "?archived=1" : ""}`),
  });
export const mistakeIntervals = (id: string) =>
  api<number[] | null>(`/api/mistakes/${id}/intervals`);
export interface RedoReference {
  answer: string | null;
  analysis: string | null;
  correctChoices: string;
}
export const revealRedo = (id: string) => api<RedoReference>(`/api/mistakes/${id}/answer`);
export interface RedoCheck extends RedoReference {
  result: string | null;
  feedback: string;
  score: number;
  max: number;
  eventId: string | null;
}
export const checkRedo = (
  id: string,
  body: {
    choice?: string;
    text?: string;
    images?: { path: string; mime: string }[];
    ink?: { strokes: number[][][]; width: number; height: number } | null;
  },
) => api<RedoCheck>(`/api/mistakes/${id}/check`, { method: "POST", body });
export const correctRedo = (id: string, eventId: string | null, result: string) =>
  api<{ eventId: string }>(`/api/mistakes/${id}/correct`, {
    method: "POST",
    body: { eventId, result },
  });
export const rateMistake = (id: string, rating: number, eventId: string | null) =>
  api<{ due: number; before: FsrsBefore; reviewId: string }>(`/api/mistakes/${id}/rate`, {
    method: "POST",
    body: { rating, eventId },
  });
export const undoRate = (id: string, before: FsrsBefore, reviewId: string) =>
  api(`/api/mistakes/${id}/rate/undo`, { method: "POST", body: { before, reviewId } });
export const patchMistake = (
  id: string,
  body: {
    errorType?: string | null;
    diagnosis?: string | null;
    topic?: string | null;
    archived?: boolean;
  },
) => api(`/api/mistakes/${id}`, { method: "PATCH", body });
export const deleteMistake = (id: string) => api(`/api/mistakes/${id}`, { method: "DELETE" });
export interface GradingReport {
  imported: boolean;
  id: string;
  sessionId: string | null;
  title: string;
  at: number;
  wrong: number;
  rows: {
    no: string;
    point: string;
    note?: string;
    questionId?: string | null;
    result: string | null;
    score?: number | null;
    fullScore?: number | null;
  }[];
}
export const useReports = (enabled: boolean) =>
  useQuery({
    queryKey: ["mistakes", "reports"],
    queryFn: () => api<GradingReport[]>("/api/mistakes/reports"),
    enabled,
  });
export interface OcrItem {
  subject?: string;
  topic?: string;
  question?: string;
  options?: { key: string; text: string }[];
  correctAnswer?: string;
  learnerAnswer?: string;
}
export const ocrMistake = (images: { path: string; mime: string }[], source: string) =>
  api<{ items: OcrItem[] }>("/api/mistakes/ocr", { method: "POST", body: { images, source } });
export const diagnoseMistake = (body: {
  question: string;
  learnerAnswer: string;
  correctAnswer: string;
  images: { path: string; mime: string }[];
}) =>
  api<{ errorType: string; diagnosis: string; correctAnswer: string }>("/api/mistakes/diagnose", {
    method: "POST",
    body,
  });
export const addMistake = (body: Partial<ManualMistake>) =>
  api<{ id: string; questionId: string }>("/api/mistakes", { method: "POST", body });

export const ERROR_TYPES = [
  "概念不清",
  "公式记错",
  "计算失误",
  "审题错误",
  "方法选择",
  "知识盲区",
  "其他",
];

/** 多久以后：「明天」「3 天后」「2 周后」 */
export const after = (ms: number) => {
  const d = ms / 86_400_000;
  if (d < 0.5) return "今天";
  if (d < 1.5) return "明天";
  if (d < 14) return `${Math.round(d)} 天后`;
  if (d < 60) return `${Math.round(d / 7)} 周后`;
  return `${Math.round(d / 30)} 个月后`;
};

/* ───────── 英语 / 生词本 / 墨墨 ───────── */

export interface EnglishData {
  papers: { paper: string; year: number; units: Record<string, EnglishUnit> }[];
  units: { key: string; part: string; minutes: number }[];
  reviews: {
    setId: string;
    title: string;
    at: number;
    got: number | null;
    total: number | null;
    reviewed: boolean;
    review: Record<string, UnitReview> | null;
  }[];
}
export const useEnglish = () =>
  useQuery({ queryKey: ["english"], queryFn: () => api<EnglishData>("/api/english") });
export const reviewEnglish = (setId: string) =>
  api<Record<string, UnitReview>>(`/api/english/review/${setId}`, { method: "POST", body: {} });
export const englishDrill = (setId: string, unitId: string) =>
  api<{ ids: string[]; title: string }>("/api/english/drill", {
    method: "POST",
    body: { setId, unitId },
  });

export interface VocabItem {
  id: string;
  word: string;
  phonetic: string;
  pos: string;
  meaning: string;
  contexts: { sentence: string; source?: string; meaning?: string; at: string }[];
  pushedAt: number | null;
  createdAt: number;
}
export const useVocab = (enabled = true) =>
  useQuery({ queryKey: ["vocab"], queryFn: () => api<VocabItem[]>("/api/vocab"), enabled });
export const addVocab = (words: UnitReview["vocab"], source: string) =>
  api<{ added: number }>("/api/vocab", { method: "POST", body: { words, source } });
export const deleteVocab = (id: string) => api(`/api/vocab/${id}`, { method: "DELETE" });
export const pushVocab = (words?: string[]) =>
  api<{ result: Record<string, string>; sent: number; added: number }>("/api/vocab/push", {
    method: "POST",
    body: words ? { words } : {},
  });
export interface MomoInfo {
  /** false：用户选了不用墨墨 */
  enabled: boolean;
  tokenSet: boolean;
  learnHarness: boolean;
  sync: {
    at: number | null;
    progress: { finished: number; total: number } | null;
    error: string;
  } | null;
  words: number;
}
export const useMomo = () =>
  useQuery({ queryKey: ["momo"], queryFn: () => api<MomoInfo>("/api/momo") });
export const syncMomo = () =>
  api<{ words: number; at: number }>("/api/momo/sync", { method: "POST", body: { force: true } });

/* ───────── 小工具 ───────── */

/** 列表里只占一行的题干：行间公式变行内，去掉 \displaystyle，换行变空格 */
export const oneLine = (stem: string, max = 140) => {
  const t = stem
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, x: string) => `$${x.trim()}$`)
    .replace(/\\displaystyle\s*/g, "")
    .replace(/\\dfrac/g, "\\frac")
    .replace(/\s+/g, " ")
    .trim();
  if (t.length <= max) return t;
  // 不在公式中间截断：截断点前的 $ 是奇数个就退到那个 $ 之前
  let cut = t.slice(0, max);
  if ((cut.match(/\$/g)?.length ?? 0) % 2) cut = cut.slice(0, cut.lastIndexOf("$"));
  return `${cut}…`;
};

export const dayLabel = (ts: number) => {
  const d = new Date(ts);
  const now = new Date();
  const days = Math.round(
    (new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() -
      new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) /
      86_400_000,
  );
  if (days === 0) return "今天";
  if (days === 1) return "昨天";
  if (days === -1) return "明天";
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
};

export const RESULT_TEXT: Record<string, { mark: string; text: string; cls: string }> = {
  correct: { mark: "✓", text: "做对", cls: "ok" },
  hinted: { mark: "½", text: "提示后做对", cls: "half" },
  partial: { mark: "½", text: "部分对", cls: "half" },
  careless: { mark: "✗", text: "粗心错", cls: "bad" },
  wrong: { mark: "✗", text: "做错", cls: "bad" },
};

export const CONTEXT_TEXT: Record<string, string> = {
  quick: "快练",
  exam: "模考",
  drill: "专项",
  session: "会话",
  redo: "错题重做",
  review: "讲题",
};

export async function aiFixQuestion(id: string, body: import("@vesper/agent").TypoSelection) {
  const result = await api<
    { changed: false } | { changed: true; fixed: string; reason: string; fixId: string }
  >(`/api/questions/${encodeURIComponent(id)}/ai-fix`, {
    method: "POST",
    body,
    timeoutMs: 130000,
    action: "纠错",
  });
  if (result.changed) applyFixedField(id, body, result.fixed);
  return result;
}

export async function refreshQuestion(id: string) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ["question", id] }),
    queryClient.invalidateQueries({ queryKey: ["practice"] }),
    queryClient.invalidateQueries({ queryKey: ["mistakes"] }),
  ]);
}

// 同一修改还会广播 data.changed，整套练习仅由广播重取。先就地更新
// 命中的字段，既不等待网络，也不让迟到的响应覆盖另一端更新的正文。
export function applyFixedField(
  id: string,
  { field, baseline }: import("@vesper/agent").TypoSelection,
  fixed: string,
) {
  function patch<
    T extends {
      stem: string;
      options: { key: string; text: string }[] | null;
      answer?: string | null;
      analysis?: string | null;
    },
  >(q: T): T {
    if (field === "stem" || field === "answer" || field === "analysis") {
      return q[field] === baseline ? { ...q, [field]: fixed } : q;
    }
    if (!q.options) return q;
    const options = q.options.map((o) =>
      `options.${o.key}` === field && o.text === baseline ? { ...o, text: fixed } : o,
    );
    return { ...q, options };
  }
  queryClient.setQueryData<QuestionDetail>(["question", id], (q) => q && patch(q));
  queryClient.setQueriesData<LivePracticeSet>({ queryKey: ["practice", "set"] }, (set) => {
    if (!set || set.mode === "weekly" || !set.questions.some((q) => q.id === id)) return;
    return { ...set, questions: set.questions.map((q) => (q.id === id ? patch(q) : q)) };
  });
  for (const key of ["open", "archived"]) {
    queryClient.setQueryData<MistakeItem[]>(["mistakes", key], (items) =>
      items?.map((m) => (m.questionId === id && !m.redoVariant ? patch(m) : m)),
    );
  }
}
