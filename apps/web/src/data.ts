/**
 * 各页面（题库、练习、错题本、今日、拾星、英语）的数据：查询、改动，以及服务端广播 data.changed 后按主题重新拉。
 */
import { useQuery } from "@tanstack/react-query";
import type { BankIndex, PackPreview, QuestionDetail } from "@vesper/agent";
import type { DataTopic } from "@vesper/server";
import { api, socket, token } from "./api.ts";
import { queryClient } from "./queries.ts";

const TOPIC_KEYS: Record<DataTopic, string[]> = {
  bank: ["bank", "question", "review-queue"],
  mistakes: ["mistakes", "bank", "question", "today"],
  score: ["score", "today", "sky"],
  practice: ["practice", "bank", "today"],
  today: ["today"],
  vocab: ["vocab", "english", "today"],
};
socket.on((m) => {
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

export const useQuestion = (id: string | null) =>
  useQuery({
    queryKey: ["question", id],
    queryFn: () => api<QuestionDetail>(`/api/questions/${id}`),
    enabled: !!id,
  });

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

export const fixTypo = (
  id: string,
  body: { stem?: string; answer?: string | null; analysis?: string | null; dismiss?: boolean },
) => api(`/api/questions/${id}/typo`, { method: "POST", body });
export const undoTypo = (id: string) => api(`/api/questions/${id}/typo`, { method: "DELETE" });

export const packUrl = (subjects: string[], labels: boolean, adapted: boolean) =>
  `/api/bank/pack?subjects=${encodeURIComponent(subjects.join(","))}&labels=${labels ? 1 : 0}&adapted=${adapted ? 1 : 0}&token=${encodeURIComponent(token)}`;

export async function previewPack(file: File): Promise<PackPreview> {
  const res = await fetch("/api/bank/pack/preview", {
    method: "POST",
    headers: { "x-vesper-token": token, "content-type": "application/zip" },
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? "读不了这个文件");
  return data as PackPreview;
}
export const importPack = () =>
  api<{
    packId: string;
    added: number;
    existing: number;
    labels: number;
    keepReviewed: number;
    images: number;
    adapted: number;
  }>("/api/bank/pack/import", { method: "POST", body: {} });
export const removePack = (packId: string) =>
  api<{ removed: number }>(`/api/bank/pack/${packId}`, { method: "DELETE" });

/* ───────── 小工具 ───────── */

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
