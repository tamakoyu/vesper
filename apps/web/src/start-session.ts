/**
 * 从别的页面一键开会话（今日任务、建议先学、题目详情「开会话讲这题」）：先记下开场白，跳到新会话页，
 * 会话页挂上后发出去。
 */
import { useNavigate } from "@tanstack/react-router";

import type { StudyMode } from "@vesper/core";
export interface Opening {
  text: string;
  mode?: StudyMode;
}
let pending: Opening | null = null;

export function takeStart() {
  const t = pending;
  pending = null;
  return t;
}

export function useStartSession() {
  const navigate = useNavigate();
  return (text: string, mode?: StudyMode) => {
    pending = { text, ...(mode ? { mode } : {}) };
    navigate({ to: "/session/{-$id}", params: { id: undefined } });
  };
}
