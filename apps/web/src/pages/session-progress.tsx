import type { SessionProgress } from "../session-progress.ts";

export function ProgressLine({
  progress,
  openSide,
}: {
  progress: SessionProgress;
  openSide: (tab: "plan" | "route") => void;
}) {
  const { stage, goal, number, target, label, ticks } = progress;
  const content = (
    <>
      {stage && (
        <b className="unit-stage" aria-hidden="true">
          {stage}
        </b>
      )}
      {goal && (
        <span className="unit-goal" aria-hidden="true">
          {goal}
        </span>
      )}
      {number && (
        <>
          <span
            className="unit-scale"
            aria-hidden="true"
            style={{ "--units": ticks.length } as React.CSSProperties}
          >
            {ticks.map((tick) => (
              <i key={tick.position} className={tick.state} />
            ))}
          </span>
          <span className="unit-number" aria-hidden="true">
            {number}
          </span>
        </>
      )}
    </>
  );
  return target ? (
    <button
      type="button"
      className="study-progress"
      aria-controls="rside"
      aria-label={`${label}，查看${target === "plan" ? "计划图" : "学习路线"}`}
      title={label}
      onClick={() => openSide(target)}
    >
      {content}
    </button>
  ) : (
    <span className="study-progress" title={label}>
      <span className="sr">{label}</span>
      {content}
    </span>
  );
}
