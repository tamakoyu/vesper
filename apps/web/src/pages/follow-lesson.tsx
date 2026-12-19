import { useNavigate } from "@tanstack/react-router";
import type { LessonLink } from "@vesper/agent";
import { useRef, useState } from "react";
import { api } from "../api.ts";
import { depthName } from "../arrangement.ts";
import { toast } from "../motion.tsx";

export function lessonDate(link: LessonLink) {
  const d = new Date(link.at);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日的${depthName("learn", link.depth)}课`;
}

export function FollowLesson({
  link,
  disabled,
  primary = false,
  onStart,
}: {
  link: LessonLink;
  disabled: boolean;
  primary?: boolean;
  onStart?: () => void;
}) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  async function start(review: boolean) {
    if (disabled || lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const { sessionId } = await api<{ sessionId: string }>(
        `/api/sessions/${encodeURIComponent(link.sessionId)}/follow`,
        { method: "POST", body: { review } },
      );
      onStart?.();
      await navigate({ to: "/session/{-$id}", params: { id: sessionId } });
    } catch (e) {
      toast((e as Error).message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      {busy && <span role="status">正在安排学习…</span>}
      <button
        className="btn txt sm"
        type="button"
        disabled={busy || disabled}
        onClick={() => void start(true)}
      >
        复习查漏
      </button>
      <button
        className={primary ? "btn pri sm" : "btn sec sm"}
        type="button"
        disabled={busy || disabled}
        onClick={() => void start(false)}
      >
        {link.next ? `接着提高 · ${depthName("learn", link.next)}` : "综合训练"}
      </button>
    </>
  );
}
