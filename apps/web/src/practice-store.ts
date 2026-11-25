/**
 * 从别的页面带着题去练习页：题库里选的几道、题目详情「做这题」、今日「做题」「做 5 题」。
 * 练习页挂上后取走。
 */
import { useNavigate } from "@tanstack/react-router";

export interface PracticeIntent {
  /** 直接指定的题 */
  ids?: string[];
  /** 按考点 / 细点出题（快练选题规则里填好） */
  subject?: string;
  point?: { id: string; name: string };
  types?: string[];
  count?: number;
  title?: string;
}

let pending: PracticeIntent | null = null;

export function takePractice() {
  const p = pending;
  pending = null;
  return p;
}

export function useGoPractice() {
  const navigate = useNavigate();
  return (p: PracticeIntent) => {
    pending = p;
    navigate({ to: "/practice" });
  };
}
