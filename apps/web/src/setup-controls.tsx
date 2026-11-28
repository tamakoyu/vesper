import { useQuery } from "@tanstack/react-query";
import type { StudySetup, SubjectCombination } from "@vesper/server";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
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

type FolderPickerRow = (actions: ReactNode, details: ReactNode) => ReactNode;

export function FolderPicker({
  label,
  value,
  onChange,
  children,
  disabled = false,
  buttonLabel = "选择文件夹…",
  showLabel = false,
  renderRow,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children?: ReactNode;
  disabled?: boolean;
  buttonLabel?: string;
  showLabel?: boolean;
  renderRow?: FolderPickerRow | undefined;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const chooseFolder = window.vesper?.chooseFolder;

  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);

  const pathInput = (
    <input
      ref={input}
      id={inputId}
      className="input"
      aria-label={showLabel ? undefined : label}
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
      {buttonLabel}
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
        {!chooseFolder &&
          (showLabel ? (
            <label className="setup-folder-field" htmlFor={inputId}>
              {label}
              {pathInput}
            </label>
          ) : (
            pathInput
          ))}
        {pickButton}
        {children}
      </div>
      {status}
    </>
  );
}

interface MomoInfo {
  /** 用户选了不用墨墨时为 false：不同步，拾星不计词汇分 */
  enabled: boolean;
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
  async function setEnabled(enabled: boolean) {
    setMsg(null);
    queryClient.setQueryData<MomoInfo>(["momo"], (previous) =>
      previous ? { ...previous, enabled } : previous,
    );
    try {
      await api("/api/momo/enabled", { method: "PUT", body: { enabled } });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
    refresh();
  }
  async function syncNow() {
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
  }
  async function removeToken() {
    try {
      await api("/api/momo/token", { method: "DELETE" });
      setMsg(null);
      refresh();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  }
  const lastSync = s?.at
    ? `上次同步 ${new Date(s.at).toLocaleString("zh-CN", { dateStyle: "short", timeStyle: "short" })} · ${data?.words.toLocaleString()} 个词`
    : "还没同步过";

  if (!wizard)
    return (
      <MomoRows
        data={data}
        loading={isPending}
        loadError={error?.message}
        busy={busy}
        msg={msg}
        token={token}
        setToken={setToken}
        onEnabled={(on) => {
          if (!busy && data && on !== data.enabled) void setEnabled(on);
        }}
        onSave={(fromLearnHarness) =>
          void save(fromLearnHarness ? { fromLearnHarness: true } : { token })
        }
        onSync={() => void syncNow()}
        onRemove={() => void removeToken()}
        lastSync={lastSync}
      />
    );

  return (
    <>
      {data && (
        <SubjectRow
          name="背单词"
          values={[{ label: "用墨墨" }, { label: "不用" }]}
          selected={data.enabled ? "用墨墨" : "不用"}
          onChange={(label) => {
            if (!busy && !disabled && (label === "用墨墨") !== data.enabled)
              void setEnabled(label === "用墨墨");
          }}
        />
      )}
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
      {data?.enabled &&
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
                onClick={() => void syncNow()}
              >
                {busy === "sync" ? "同步中…" : "立即同步"}
              </button>
              <button
                className="btn txt sm danger"
                type="button"
                onClick={() => void removeToken()}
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
      {(data?.enabled || msg) && (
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
      )}
    </>
  );
}

/**
 * 设置里的墨墨：和「数据」一样一行一项——左边名字和一行说明，右边操作。
 * 背单词（用不用）→ 同步（上次同步、立即同步）→ token（已保存 / 填写），消息落在对应那一行的说明里。
 */
function MomoRows({
  data,
  loading,
  loadError,
  busy,
  msg,
  token,
  setToken,
  onEnabled,
  onSave,
  onSync,
  onRemove,
  lastSync,
}: {
  data: MomoInfo | undefined;
  loading: boolean;
  loadError: string | undefined;
  busy: string;
  msg: { ok: boolean; text: string } | null;
  token: string;
  setToken: (t: string) => void;
  onEnabled: (on: boolean) => void;
  onSave: (fromLearnHarness?: boolean) => void;
  onSync: () => void;
  onRemove: () => void;
  lastSync: string;
}) {
  // 去掉 token 要点两次：第一次变成「确认去掉」，4 秒内再点才去掉
  const [arming, setArming] = useState(false);
  useEffect(() => {
    if (!arming) return;
    const t = setTimeout(() => setArming(false), 4000);
    return () => clearTimeout(t);
  }, [arming]);
  // 一行的说明：普通灰字；成功绿字；出错红字（读屏会念出来）
  const note = (n: string | { ok: boolean; text: string }) =>
    typeof n === "string" ? (
      <div className="b">{n}</div>
    ) : (
      <div className={`b ${n.ok ? "ok" : "bad"}`} role={n.ok ? "status" : "alert"}>
        {n.text}
      </div>
    );
  const syncError = data?.sync?.error;
  // 操作结果落在对应那一行：有 token 时在「同步」行（含刚保存的「连上了」），没有时在「token」行
  const syncNote = msg ?? (syncError ? { ok: false, text: `同步出错：${syncError}` } : lastSync);

  if (loading)
    return (
      <p className="test" role="status">
        正在读取墨墨设置…
      </p>
    );
  if (loadError || !data)
    return (
      <p className="test bad" role="alert">
        {loadError ?? "读不到墨墨设置"}
      </p>
    );
  return (
    <div className="list momo-list">
      <div className="row">
        <div>
          <div className="a">背单词</div>
          <div className="b">
            {data.enabled ? "用墨墨里的学习记录算词汇分" : "词汇分按比例分到英语其他题型"}
          </div>
        </div>
        <span className="seg">
          {([true, false] as const).map((on) => (
            <button
              key={String(on)}
              type="button"
              aria-pressed={data.enabled === on}
              disabled={!!busy}
              onClick={() => onEnabled(on)}
            >
              {on ? "用墨墨" : "不用"}
            </button>
          ))}
        </span>
      </div>
      {data.enabled && data.tokenSet && (
        <>
          <div className="row">
            <div>
              <div className="a">同步</div>
              {note(syncNote)}
            </div>
            <button className="btn sec sm" type="button" disabled={!!busy} onClick={onSync}>
              {busy === "sync" ? "同步中…" : "立即同步"}
            </button>
          </div>
          <div className="row">
            <div>
              <div className="a">token</div>
              {note(
                data.secretError ? { ok: false, text: data.secretError } : "已加密保存在系统钥匙串",
              )}
            </div>
            <button
              className="btn txt sm danger"
              type="button"
              disabled={!!busy}
              onClick={() => {
                if (!arming) return setArming(true);
                setArming(false);
                onRemove();
              }}
              onBlur={() => setArming(false)}
            >
              {arming ? "确认去掉" : "去掉"}
            </button>
          </div>
        </>
      )}
      {data.enabled && !data.tokenSet && (
        <form
          className="row momo-token"
          onSubmit={(e) => {
            e.preventDefault();
            if (token.trim() && !busy) onSave();
          }}
        >
          <div>
            <div className="a">token</div>
            {note(
              msg ??
                (data.secretError
                  ? { ok: false, text: data.secretError }
                  : "填墨墨开放平台的 token，加密保存在系统钥匙串"),
            )}
          </div>
          <div className="momo-token-side">
            <div className="momo-token-input">
              <input
                className="input"
                type="password"
                aria-label="墨墨开放平台 token"
                autoComplete="off"
                value={token}
                disabled={!!busy}
                onChange={(e) => setToken(e.target.value)}
              />
              <button className="btn sec sm" type="submit" disabled={!token.trim() || !!busy}>
                {busy === "save" ? "检查中…" : "保存"}
              </button>
            </div>
            {data.learnHarness && (
              <button
                className="btn txt sm"
                type="button"
                disabled={!!busy}
                onClick={() => onSave(true)}
              >
                用 LearnHarness 里填过的
              </button>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
