import { useQuery } from "@tanstack/react-query";
import type { StudySetup, SubjectCombination, VaultInfo } from "@vesper/server";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { queryClient } from "./queries.ts";

export const DEFAULT_SUBJECTS: SubjectCombination = {
  math: "数学一",
  english: "英语一",
  professional: "408",
  politics: true,
};

export const useStudySetup = () =>
  useQuery({ queryKey: ["study-settings"], queryFn: () => api<StudySetup>("/api/study-settings") });

export async function saveStudySetup(body: Partial<StudySetup>) {
  const value = await api<StudySetup>("/api/study-settings", { method: "PUT", body });
  queryClient.setQueryData(["study-settings"], value);
}

function SubjectRow({
  name,
  values,
  selected,
  onChange,
}: {
  name: string;
  values: readonly { label: string; disabled?: boolean }[];
  selected: string;
  onChange?: (label: string) => void;
}) {
  return (
    <fieldset className="subject-field">
      <legend>{name}</legend>
      <div className="seg subject-seg">
        {values.map(({ label, disabled }) => (
          <button
            key={label}
            type="button"
            aria-pressed={label === selected}
            disabled={disabled}
            onClick={() => onChange?.(label)}
          >
            {label}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

export function SubjectFields({
  value,
  onChange,
}: {
  value: SubjectCombination;
  onChange: (value: SubjectCombination) => void;
}) {
  return (
    <div className="subject-fields">
      <SubjectRow
        name="数学"
        selected={value.math}
        values={[
          { label: "数学一" },
          { label: "数学二", disabled: true },
          { label: "数学三", disabled: true },
        ]}
      />
      <SubjectRow
        name="英语"
        selected={value.english}
        values={[{ label: "英语一" }, { label: "英语二", disabled: true }]}
      />
      <SubjectRow
        name="专业课"
        selected={value.professional}
        values={[{ label: "408" }, { label: "不用" }]}
        onChange={(label) => onChange({ ...value, professional: label === "408" ? "408" : "不用" })}
      />
      <SubjectRow
        name="政治"
        selected={value.politics ? "考" : "不考"}
        values={[{ label: "考" }, { label: "不考" }]}
        onChange={(label) => onChange({ ...value, politics: label === "考" })}
      />
    </div>
  );
}

export function ExamDateField({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const today = new Date();
  const day = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const days = (Date.parse(value) - day) / 86_400_000;
  return (
    <div className="setup-exam-date">
      <input
        className="input"
        type="date"
        aria-label="考试日期"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <span className="setup-exam-days">
        {Number.isFinite(days) ? days : "–"}
        <small>天</small>
      </span>
    </div>
  );
}

export const useVaultSettings = (enabled = true) =>
  useQuery({
    queryKey: ["notes-settings"],
    queryFn: () => api<VaultInfo>("/api/notes/settings"),
    enabled,
  });

export async function saveVault(body: { vaultPath?: string; create?: boolean }) {
  const value = await api<VaultInfo>("/api/notes/settings", { method: "PUT", body });
  queryClient.setQueryData(["notes-settings"], value);
  return value;
}

export function VaultStatus({ data }: { data: VaultInfo }) {
  return data.ok ? (
    <p className="test ok" role="status">
      ✓ 找到 {data.notes} 篇笔记{data.hasSpec && " · 有《笔记格式规范》"}
    </p>
  ) : data.error ? (
    <p className="test bad" role="alert">
      {data.error}
    </p>
  ) : null;
}

type FolderPickerRow = (actions: ReactNode, details: ReactNode) => ReactNode;

export function FolderPicker({
  label,
  value,
  onChange,
  children,
  disabled = false,
  editable = false,
  renderRow,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children?: ReactNode;
  disabled?: boolean;
  editable?: boolean;
  renderRow?: FolderPickerRow | undefined;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const chooseFolder = window.vesper?.chooseFolder;

  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);

  const pathInput = (
    <input
      ref={input}
      className="input"
      aria-label={label}
      spellCheck={false}
      value={value}
      disabled={disabled || pending}
      onChange={(e) => onChange(e.target.value)}
    />
  );
  const pickButton = (chooseFolder || renderRow) && (
    <button
      className="btn txt sm"
      type="button"
      title={renderRow && value ? value : undefined}
      aria-expanded={!chooseFolder && renderRow ? editing : undefined}
      disabled={disabled || pending}
      onClick={async () => {
        if (!chooseFolder) {
          setEditing((open) => !open);
          return;
        }
        setPending(true);
        setError("");
        try {
          const chosen = await chooseFolder();
          if (chosen) onChange(chosen);
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setPending(false);
        }
      }}
    >
      选择文件夹…
    </button>
  );
  const status = (
    <>
      {pending && (
        <p className="test" role="status">
          等待选择文件夹…
        </p>
      )}
      {error && (
        <p className="test bad" role="alert">
          {error}
        </p>
      )}
    </>
  );

  return renderRow ? (
    renderRow(
      <>
        {pickButton}
        {children}
      </>,
      <>
        {editing && pathInput}
        {status}
      </>,
    )
  ) : (
    <>
      <div className="setup-folder-row">
        {(!chooseFolder || editable) && pathInput}
        {pickButton}
        {children}
      </div>
      {status}
    </>
  );
}

type ImportCounts = Record<string, { added: number; updated: number; skipped: number }>;
interface LearnHarnessResult {
  counts: ImportCounts;
  tokenWarning?: string;
}

export function LearnHarnessImport({
  onDone,
  onBusy,
  disabled = false,
  renderRow,
}: {
  onDone?: () => void;
  onBusy?: (busy: boolean) => void;
  disabled?: boolean;
  renderRow?: FolderPickerRow;
}) {
  const discovery = useQuery({
    queryKey: ["learnharness"],
    queryFn: () => api<{ detectedPath: string | null }>("/api/learnharness/import"),
  });
  const [path, setPath] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<LearnHarnessResult>();
  const detected = discovery.data?.detectedPath;
  const source = path ?? detected ?? "";
  const total = (table: string) => {
    const count = result?.counts[table];
    return ((count?.added ?? 0) + (count?.updated ?? 0)).toLocaleString();
  };

  async function runImport() {
    setBusy(true);
    onBusy?.(true);
    setError("");
    try {
      const imported = await api<LearnHarnessResult>("/api/learnharness/import", {
        method: "POST",
        body: { path: source },
      });
      setResult(imported);
      void queryClient.invalidateQueries({ queryKey: ["momo"] });
      void queryClient.invalidateQueries({ queryKey: ["notes-settings"] });
      void queryClient.invalidateQueries({ queryKey: ["study-settings"] });
      onDone?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
      onBusy?.(false);
    }
  }

  const discoveryStatus = (
    <>
      {discovery.isPending && (
        <p className="test" role="status">
          正在查找 LearnHarness…
        </p>
      )}
      {discovery.error && (
        <p className="test bad" role="alert">
          {discovery.error.message}
        </p>
      )}
    </>
  );
  const importStatus = (
    <>
      {busy && (
        <p className="test" role="status">
          正在从 LearnHarness 导入…
        </p>
      )}
      {error && (
        <p className="test bad" role="alert">
          {error}
        </p>
      )}
      {result && (
        <p className="test ok" role="status">
          ✓ 已导入 {total("answer_events")} 条作答、{total("mistakes")} 道错题、{total("sessions")}{" "}
          个会话
        </p>
      )}
      {result?.tokenWarning && (
        <p className="test bad" role="alert">
          {result.tokenWarning}
        </p>
      )}
    </>
  );
  return (
    <>
      {!renderRow && discoveryStatus}
      {!renderRow && source && window.vesper?.chooseFolder && (
        <p className="faint setup-path">{source}</p>
      )}
      <FolderPicker
        label="LearnHarness 数据文件夹"
        value={source}
        onChange={setPath}
        disabled={disabled || busy}
        renderRow={
          renderRow &&
          ((actions, details) =>
            renderRow(
              actions,
              <>
                {discoveryStatus}
                {details}
                {importStatus}
              </>,
            ))
        }
      >
        <button
          className="btn sec sm"
          type="button"
          disabled={!source.trim() || disabled || busy}
          onClick={runImport}
        >
          导入
        </button>
      </FolderPicker>
      {!renderRow && importStatus}
    </>
  );
}

interface MomoInfo {
  tokenSet: boolean;
  secretError?: string;
  learnHarness: boolean;
  sync: {
    at: number | null;
    progress: { finished: number; total: number } | null;
    error: string;
  } | null;
  words: number;
}

export const useMomo = (enabled = true) =>
  useQuery({ queryKey: ["momo"], queryFn: () => api<MomoInfo>("/api/momo"), enabled });

/** 墨墨背单词：token 存系统钥匙串；同步下来的学习记录算拾星的词汇分，生词本里的词推过去 */
export function MomoControls({
  wizard = false,
  onBusy,
  disabled = false,
}: {
  wizard?: boolean;
  onBusy?: (busy: boolean) => void;
  disabled?: boolean;
}) {
  const { data, isPending, error } = useMomo();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["momo"] });
  async function save(body: { token?: string; fromLearnHarness?: boolean }) {
    setBusy("save");
    onBusy?.(true);
    setMsg(null);
    try {
      const r = await api<{ count: number }>("/api/momo/token", { method: "PUT", body });
      setToken("");
      queryClient.setQueryData<MomoInfo>(["momo"], (previous) =>
        previous ? { ...previous, tokenSet: true } : previous,
      );
      setMsg({ ok: true, text: `✓ 连上了，墨墨里有 ${r.count.toLocaleString()} 个词` });
      refresh();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy("");
      onBusy?.(false);
    }
  }
  const s = data?.sync;
  return (
    <>
      {isPending && (
        <p className="test" role="status">
          正在读取墨墨设置…
        </p>
      )}
      {error && (
        <p className="test bad" role="alert">
          {error.message}
        </p>
      )}
      {data &&
        (data.tokenSet ? (
          wizard ? (
            msg?.ok ? null : (
              <p className="test ok" role="status">
                ✓ 墨墨已连接
              </p>
            )
          ) : (
            <div className="keyform">
              <span className="muted">token 已加密保存</span>
              <button
                className="btn sec sm"
                type="button"
                disabled={!!busy}
                onClick={async () => {
                  setBusy("sync");
                  setMsg(null);
                  try {
                    const r = await api<{ words: number }>("/api/momo/sync", {
                      method: "POST",
                      body: { force: true },
                    });
                    setMsg({ ok: true, text: `已同步 ${r.words.toLocaleString()} 个词` });
                    refresh();
                  } catch (e) {
                    setMsg({ ok: false, text: (e as Error).message });
                  } finally {
                    setBusy("");
                  }
                }}
              >
                {busy === "sync" ? "同步中…" : "立即同步"}
              </button>
              <button
                className="btn txt sm danger"
                type="button"
                onClick={async () => {
                  try {
                    await api("/api/momo/token", { method: "DELETE" });
                    setMsg(null);
                    refresh();
                  } catch (e) {
                    setMsg({ ok: false, text: (e as Error).message });
                  }
                }}
              >
                去掉 token
              </button>
            </div>
          )
        ) : (
          <form
            className="keyform"
            onSubmit={(e) => {
              e.preventDefault();
              if (token.trim() && !busy && !disabled) void save({ token });
            }}
          >
            <input
              className="input"
              type="password"
              aria-label="墨墨开放平台 token"
              autoComplete="off"
              value={token}
              disabled={disabled || !!busy}
              onChange={(e) => setToken(e.target.value)}
            />
            <button
              className="btn sec sm"
              type="submit"
              disabled={!token.trim() || !!busy || disabled}
            >
              {busy === "save" ? "检查中…" : wizard ? "连接" : "保存"}
            </button>
            {data?.learnHarness && (
              <button
                className="btn txt sm"
                type="button"
                disabled={!!busy || disabled}
                onClick={() => save({ fromLearnHarness: true })}
              >
                用 LearnHarness 里填过的
              </button>
            )}
          </form>
        ))}
      <p
        role={msg && !msg.ok ? "alert" : "status"}
        className={`test ${msg ? (msg.ok ? "ok" : "bad") : data?.secretError || s?.error ? "bad" : ""}`}
      >
        {msg?.text ??
          data?.secretError ??
          (s?.at
            ? `上次同步 ${new Date(s.at).toLocaleString("zh-CN")} · ${data?.words.toLocaleString()} 个词${s.error ? ` · 出错：${s.error}` : ""}`
            : s?.error
              ? `同步失败：${s.error}`
              : data?.tokenSet
                ? "还没同步过"
                : "")}
      </p>
    </>
  );
}
