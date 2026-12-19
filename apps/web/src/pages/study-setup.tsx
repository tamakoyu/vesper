import {
  type LegacyStudySetup,
  STUDY_SETUP,
  type StudyDepth,
  type StudyKind,
  type StudySetup,
  setupForControls,
  studyDepthLabel,
  studySetupLabel,
} from "@vesper/core";
import { type ReactNode, useState } from "react";
import { Dialog } from "../dialog.tsx";
import "./study-setup.css";

const kinds = Object.keys(STUDY_SETUP.kinds) as StudyKind[];
const depths = Object.keys(STUDY_SETUP.depths) as StudyDepth[];

export function SetupRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <fieldset className="study-setup-row">
      <legend className="study-setup-label">{label}</legend>
      <div className="study-setup-options">{children}</div>
    </fieldset>
  );
}

export function SetupOption({
  selected,
  disabled,
  onClick,
  children,
}: {
  selected: boolean | "mixed";
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="study-setup-option"
      disabled={disabled}
      aria-pressed={selected}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

export function StudySetupOptions({
  setup,
  onChange,
}: {
  setup: StudySetup | null;
  onChange: (setup: StudySetup | null) => void;
}) {
  const { kind, depth, minutes } = setup ?? {};
  const estimates = kind ? STUDY_SETUP.kinds[kind].estimates : undefined;
  const estimate = depth ? estimates?.[depth] : undefined;

  // 点已选的那一项或「智能判断」，这一行回到智能判断（不指定）
  function toggle<K extends keyof LegacyStudySetup>(key: K, value?: Required<LegacyStudySetup>[K]) {
    const next: LegacyStudySetup = { ...setupForControls(setup) };
    if (value === undefined || next[key] === value) delete next[key];
    else next[key] = value;
    onChange(Object.keys(next).length ? next : null);
  }
  const smart = (key: keyof StudySetup) => (
    <SetupOption selected={!setup || !(key in setup)} onClick={() => toggle(key)}>
      {STUDY_SETUP.smartLabel}
    </SetupOption>
  );

  return (
    <div className="study-setup-optionset">
      <SetupRow label="学什么">
        {smart("kind")}
        {kinds.map((k) => (
          <SetupOption key={k} selected={kind === k} onClick={() => toggle("kind", k)}>
            {STUDY_SETUP.kinds[k].label}
          </SetupOption>
        ))}
      </SetupRow>
      <SetupRow label="学到什么程度">
        {smart("depth")}
        {depths.map((d) => {
          const total = estimates?.[d];
          return (
            <SetupOption key={d} selected={depth === d} onClick={() => toggle("depth", d)}>
              {studyDepthLabel(d, kind)}
              {total !== undefined && (
                <small>{total < 60 ? `约 ${total} 分钟` : `约 ${total / 60} 小时`}</small>
              )}
            </SetupOption>
          );
        })}
      </SetupRow>
      <SetupRow label="这次多久">
        {smart("minutes")}
        {STUDY_SETUP.times.map((time) => (
          <SetupOption
            key={time.label}
            selected={minutes === time.minutes}
            onClick={() => toggle("minutes", time.minutes)}
          >
            {time.label}
          </SetupOption>
        ))}
      </SetupRow>
      <div className="study-setup-hint" role="status">
        {estimate !== undefined && typeof minutes === "number" && estimate > minutes
          ? STUDY_SETUP.overflowHint
          : null}
      </div>
    </div>
  );
}

export function StudySetupBar({
  setup,
  busy,
  onSave,
}: {
  setup: StudySetup | null;
  busy: boolean;
  onSave: (setup: StudySetup | null) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<StudySetup | null>(null);
  const unchanged =
    setup?.kind === draft?.kind &&
    setup?.depth === draft?.depth &&
    setup?.minutes === draft?.minutes;

  return (
    <>
      <button
        className="study-setup-trigger"
        type="button"
        aria-haspopup="dialog"
        aria-disabled={busy}
        onClick={() => {
          if (busy) return;
          setDraft(setup);
          setOpen(true);
        }}
      >
        {studySetupLabel(setup) || STUDY_SETUP.smartLabel}
      </button>
      {open && (
        <Dialog className="study-setup-dialog" title="学习设置" onClose={() => setOpen(false)}>
          {(close) => (
            <>
              <StudySetupOptions setup={draft} onChange={setDraft} />
              <div className="dlg-acts">
                <button className="btn sec sm" type="button" onClick={close}>
                  取消
                </button>
                <button
                  className="btn pri sm"
                  type="button"
                  aria-disabled={busy || unchanged}
                  onClick={() => {
                    if (!busy && !unchanged && onSave(draft)) close();
                  }}
                >
                  保存
                </button>
              </div>
            </>
          )}
        </Dialog>
      )}
    </>
  );
}
