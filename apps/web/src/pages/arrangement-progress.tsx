import type { ArrangementProgress } from "@vesper/agent";
import { Elapsed, ProgressMark } from "./note-progress.tsx";

type Status = "done" | "running" | "todo";
const statusNames = { done: "已完成", running: "进行中", todo: "待开始" };

function Step({ status, label, detail }: { status: Status; label: string; detail?: string }) {
  return (
    <li data-status={status}>
      <ProgressMark status={status} label={statusNames[status]} />
      <span>{label}</span>
      {detail && <span className="np-n">{detail}</span>}
    </li>
  );
}

export function ArrangementProgressCard({
  progress,
  readNotes,
}: {
  progress: ArrangementProgress;
  readNotes: boolean;
}) {
  const { startedAt, stage, points, units, retry } = progress;
  const scope = stage === "scope";
  const checking = stage === "check";
  return (
    <section className="ctl arrangement-progress" aria-label="学习安排进度">
      <div className="ctl-h">
        <b>正在安排学习</b>
        <span>
          已用 <Elapsed since={startedAt} />
        </span>
      </div>
      <div className="ctl-b">
        <ul className="np-list" aria-live="polite">
          <Step
            status={scope ? "running" : "done"}
            label={scope ? "正在分析学习范围" : "已分析学习范围"}
            detail={points ? `${points} 个知识点` : ""}
          />
          {readNotes && <Step status="done" label="已读取相关笔记" />}
          <Step
            status={scope ? "todo" : checking ? "done" : "running"}
            label={
              scope
                ? "规划教学单元"
                : checking
                  ? "已规划教学单元"
                  : retry
                    ? "正在重新规划教学单元"
                    : "正在规划教学单元"
            }
            detail={units ? `已生成 ${units} 项` : ""}
          />
          <Step
            status={checking ? "running" : "todo"}
            label={checking ? "正在核对安排和估时" : "计算各档预计用时"}
          />
        </ul>
      </div>
    </section>
  );
}
