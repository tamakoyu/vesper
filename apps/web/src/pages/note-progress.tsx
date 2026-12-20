import { useEffect, useState } from "react";
import { isLanClient } from "../api.ts";
import { InlineRich } from "../rich-text.tsx";
import type { Live } from "../session-model.ts";

type Progress = NonNullable<Live["noteProgress"]>;
type Status = Progress["files"][number]["status"];

const marks: Record<Status, React.ReactNode> = {
  done: <path d="M3.5 8.5l3 3 6-7" />,
  running: (
    <>
      <circle className="track" cx="8" cy="8" r="6" />
      <path d="M8 2a6 6 0 0 1 6 6" />
    </>
  ),
  todo: <circle cx="8" cy="8" r="5" />,
};
const statusNames: Record<Status, string> = { done: "写好了", running: "正在写", todo: "还没写" };

export function ProgressMark({ status, label }: { status: Status; label: string }) {
  return (
    <svg viewBox="0 0 16 16" role="img" aria-label={label}>
      {marks[status]}
    </svg>
  );
}

function progressLabel({ stage, files, retry }: Progress) {
  // iPad 收不到笔记内容，只知道电脑上在整理
  if (isLanClient) return "电脑上正在整理";
  if (stage === 0) return "正在读对话";
  if (stage === 1) return "正在决定写进哪几篇";
  if (stage === 3) return "正在保存草稿";
  if (retry) return "有几处对不上原文，正在重写";
  if (!files.some((f) => f.chars)) return "正在想怎么写";
  const at = files.findIndex((f) => f.status === "running");
  return at < 0 ? "正在核对" : `正在写第 ${at + 1} / ${files.length} 篇`;
}

/** 开始到现在的时间：每秒走一次，模型没出字的时候也看得出没停 */
export function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(since);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, []);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <span className="np-time" role="timer" aria-label="已用时间">
      {Math.floor(s / 60)}:{String(s % 60).padStart(2, "0")}
    </span>
  );
}

export function NoteProgressCard({ progress }: { progress: Progress }) {
  const { stage, files, line, value } = progress;
  const label = progressLabel(progress);
  const step = (at: number): Status => (stage > at ? "done" : stage === at ? "running" : "todo");
  const rows = files.length
    ? files.map((f) => ({
        key: f.path,
        text: f.path,
        status: f.status,
        note: f.chars ? `${f.chars.toLocaleString("zh-CN")} 字` : "",
      }))
    : [
        { key: "read", text: "读对话和笔记规范", status: step(0), note: "" },
        { key: "plan", text: "决定写进哪几篇", status: step(1), note: "" },
      ];
  return (
    <section className="ctl note-progress" aria-label="整理到笔记">
      <div className="ctl-h">
        <b>整理到笔记</b>
        <span>
          <span role="status">{label}</span> · <Elapsed since={progress.startedAt} />
        </span>
      </div>
      {!isLanClient && (
        <div className="ctl-b">
          <div
            className="np-bar"
            role="progressbar"
            aria-label="整理笔记"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(value * 100)}
            aria-valuetext={label}
          >
            <i style={{ transform: `scaleX(${value})` }} />
          </div>
          <ul className="np-list">
            {rows.map((row) => (
              <li key={row.key} data-status={row.status}>
                <ProgressMark status={row.status} label={statusNames[row.status]} />
                <span className="np-name">{row.text}</span>
                <span className="np-n">{row.note}</span>
                {row.status === "running" &&
                  files.length > 0 &&
                  (line ? (
                    <InlineRich className="np-line" text={line} />
                  ) : (
                    <span className="np-line">在想这一篇怎么写…</span>
                  ))}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
