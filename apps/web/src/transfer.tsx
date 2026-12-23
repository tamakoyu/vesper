import type { TransferPreview } from "@vesper/server";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { ApiError, api, authHeaders, readApiResponse } from "./api.ts";
import { toast } from "./motion.tsx";
import { hasUnsavedNotes } from "./notes-draft.ts";
import { flushPracticeDrafts } from "./use-practice-draft.ts";

const base = "/api/transfer";
// 这两种未交作答仅在当前窗口本地保存。其他浏览器设置和登录信息不迁移。
const draftKey = /^vesper-(essay|redo)-.+$/;
function windowDrafts() {
  const drafts: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key && draftKey.test(key)) {
      const value = localStorage.getItem(key);
      if (value) drafts[key] = value;
    }
  }
  return drafts;
}
type Notice = {
  error?: string;
  warning?: string;
  exportedAt: string;
  openModels: boolean;
  drafts?: Record<string, string>;
};
export function useTransferNotice(enabled: boolean, openModels: () => void) {
  const started = useRef(false);
  useEffect(() => {
    if (!enabled || started.current) return;
    started.current = true;
    void api<Notice | null>(`${base}/notice`, { method: "POST" })
      .then((result) => {
        if (!result) return;
        toast(result.error ?? `已导入 ${new Date(result.exportedAt).toLocaleString()} 的学习内容`);
        if (result.warning) toast(result.warning);
        if (result.openModels) openModels();
        if (result.drafts) {
          try {
            for (const [key, value] of Object.entries(result.drafts)) {
              if (draftKey.test(key)) localStorage.setItem(key, value);
            }
          } catch {
            toast("本机存储空间不足，部分作答草稿未能恢复");
          }
        }
      })
      .catch(() => {});
  }, [enabled, openModels]);
}

type Operation = { id: string; controller: AbortController };
function request<T>(
  op: Operation,
  path: string,
  body?: File | Record<string, unknown>,
  method = body ? "POST" : "GET",
) {
  const file = body instanceof File;
  return fetch(base + path, {
    method,
    headers: {
      ...authHeaders(),
      "x-transfer-id": op.id,
      ...(body ? { "content-type": file ? "application/octet-stream" : "application/json" } : {}),
    },
    ...(body ? { body: file ? body : JSON.stringify(body) } : {}),
    ...(method === "DELETE" ? { keepalive: true } : { signal: op.controller.signal }),
  }).then((res) => readApiResponse<T>(res, "迁移"));
}
function cancel(op: Operation | undefined) {
  if (!op) return;
  op.controller.abort();
  void request(op, "", undefined, "DELETE").catch(() => {});
}
function summary(c: TransferPreview["current"]) {
  return `${c.sessions} 个会话 · ${c.questions} 道题目 · ${c.answers} 次作答 · ${c.mistakes} 道错题`;
}
function Password({ repeat = false }: { repeat?: boolean }) {
  return (
    <label className="opt-row">
      <span style={{ flexShrink: 0 }}>{repeat ? "确认密码" : "密码"}</span>
      <input
        className="input"
        style={{ minWidth: 0 }}
        name={repeat ? "repeat" : "password"}
        type="password"
        required
        autoComplete="off"
      />
    </label>
  );
}
export function Transfer({
  renderRow,
}: {
  renderRow: (actions: ReactNode, details: ReactNode) => ReactNode;
}) {
  const [exp, setExp] = useState(false);
  const [vault, setVault] = useState<boolean>();
  const [folder, setFolder] = useState("");
  const [notes, setNotes] = useState(true);
  const [keys, setKeys] = useState(false);
  const [skip, setSkip] = useState(false);
  const [preview, setPreview] = useState<TransferPreview>();
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [saved, setSaved] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const current = useRef<Operation | undefined>(undefined);
  const busy = !!progress;
  useEffect(() => {
    const leave = () => cancel(current.current);
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, []);
  function reset() {
    cancel(current.current);
    current.current = undefined;
    setPreview(undefined);
    setExp(false);
    setSkip(false);
    setKeys(false);
    setNotes(true);
    setError("");
    setProgress("");
  }
  function start() {
    const op = { id: crypto.randomUUID(), controller: new AbortController() };
    current.current = op;
    return op;
  }
  async function run(op: Operation, initial: string, action: () => Promise<void>) {
    setError("");
    setProgress(initial);
    let active = true;
    const timer = window.setInterval(() => {
      void request<{ text: string }>(op, "/progress")
        .then(({ text }) => {
          if (active && current.current === op && text) setProgress(text);
        })
        .catch(() => {});
    }, 350);
    try {
      if (exp || preview) {
        if (hasUnsavedNotes()) throw new ApiError("笔记尚未保存，请保存后重试", 409);
        await flushPracticeDrafts().catch(() => {
          throw new ApiError("作答草稿尚未保存，请稍后重试", 409);
        });
        if (current.current !== op) return;
      }
      await action();
    } catch (err) {
      if (current.current !== op) return;
      const message = err instanceof ApiError ? err.message : "迁移失败，请重试";
      if (
        !preview ||
        !(
          err instanceof ApiError &&
          (err.status === 409 || message === "密码不对" || message === "请输入密码")
        )
      ) {
        cancel(op);
        current.current = undefined;
        setPreview(undefined);
      }
      setError(message);
    } finally {
      active = false;
      window.clearInterval(timer);
      if (!current.current || current.current === op) setProgress("");
    }
  }
  async function toggle() {
    if (busy || preview || done) return;
    if (exp) return reset();
    setError("");
    setSaved("");
    setExp(true);
    setVault(undefined);
    try {
      const options = await api<{ vault: boolean; folder: string }>(`${base}/options`);
      setVault(options.vault);
      setFolder((chosen) => chosen || options.folder);
    } catch {
      setError("读取导出设置失败");
      setExp(false);
    }
  }
  function pick(file: File) {
    reset();
    setSaved("");
    const op = start();
    void run(op, "正在上传 · 0%", async () => {
      const result = await request<TransferPreview>(op, "/preview", file);
      if (current.current === op) setPreview(result);
    });
  }
  async function choose() {
    const op = current.current;
    if (!op || !preview || !window.vesper) return;
    try {
      const path = await window.vesper.chooseFolder();
      if (path && op === current.current) {
        const { target } = await request<{ target: string }>(op, "/target", { path });
        if (op === current.current) {
          setPreview({ ...preview, target });
          setError("");
        }
      }
    } catch {
      setError("无法使用这个文件夹");
    }
  }
  async function chooseFolder() {
    try {
      const path = await window.vesper?.chooseFolder();
      if (!path) return;
      setFolder(path);
      setError("");
    } catch {
      setError("无法使用这个文件夹");
    }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || done) return;
    const form = new FormData(event.currentTarget);
    const password = String(form.get("password") ?? "");
    if (exp) {
      const repeat = form.get("repeat");
      if (keys && [...password].length < 8) return setError("密码至少 8 位");
      if (keys && password !== repeat) return setError("两次密码不一致");
      const op = start();
      void run(op, "正在打包 · 数据库", async () => {
        const { path } = await request<{ path: string }>(op, "/export", {
          folder,
          notes: vault && notes,
          drafts: windowDrafts(),
          ...(keys ? { password, repeat } : {}),
        });
        if (current.current !== op) return;
        current.current = undefined;
        reset();
        setSaved(path);
      });
    } else if (preview && current.current) {
      const op = current.current;
      void run(op, "正在准备", async () => {
        const { manual } = await request<{ manual: boolean }>(
          op,
          "/confirm",
          skip ? { skipSecrets: true } : { password },
        );
        if (current.current !== op) return;
        current.current = undefined;
        setPreview(undefined);
        setDone(manual ? "请手动重启夕星" : "正在重新打开夕星");
      });
    }
  }
  const locked = busy || !!preview || !!done;
  return renderRow(
    <>
      <input
        hidden
        type="file"
        accept=".vesper"
        ref={input}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) pick(file);
        }}
      />
      <button
        className="btn sec sm"
        type="button"
        disabled={locked}
        onClick={() => input.current?.click()}
      >
        导入…
      </button>
      <button
        className="btn sec sm"
        type="button"
        disabled={locked}
        aria-expanded={exp}
        onClick={toggle}
      >
        导出
      </button>
    </>,
    <>
      {(exp || preview || busy) && (
        <form onSubmit={submit} aria-busy={busy}>
          {exp && vault === undefined && (
            <p className="test" role="status">
              正在读取导出设置…
            </p>
          )}
          {exp && vault !== undefined && (
            <>
              <dl className="kv">
                <dt>保存到</dt>
                <dd className="t">
                  {folder}{" "}
                  {window.vesper && (
                    <button
                      type="button"
                      className="btn sec sm"
                      disabled={busy}
                      onClick={chooseFolder}
                    >
                      选文件夹…
                    </button>
                  )}
                </dd>
              </dl>
              {vault && (
                <label className="opt-row">
                  <input
                    disabled={busy}
                    type="checkbox"
                    className="chk"
                    checked={notes}
                    onChange={(e) => setNotes(e.target.checked)}
                  />
                  笔记库
                </label>
              )}
              <label className="opt-row">
                <input
                  disabled={busy}
                  type="checkbox"
                  className="chk"
                  checked={keys}
                  onChange={(e) => setKeys(e.target.checked)}
                />
                API Key 和墨墨 token
              </label>
              {keys && (
                <>
                  <Password />
                  <Password repeat />
                </>
              )}
            </>
          )}
          {preview && (
            <>
              <dl className="kv">
                <dt>导出时间</dt>
                <dd>{new Date(preview.exportedAt).toLocaleString()}</dd>
                <dt>夕星版本</dt>
                <dd>{preview.appVersion}</dd>
                <dt>迁移文件</dt>
                <dd className="t">{summary(preview.counts)}</dd>
                <dt>这台设备</dt>
                <dd className="t">{summary(preview.current)}</dd>
                {preview.target && (
                  <>
                    <dt>笔记库</dt>
                    <dd className="t">
                      {preview.target}{" "}
                      {window.vesper && (
                        <button
                          type="button"
                          className="btn sec sm"
                          disabled={busy}
                          onClick={choose}
                        >
                          换位置…
                        </button>
                      )}
                    </dd>
                  </>
                )}
              </dl>
              {preview.secrets && (
                <>
                  <label className="opt-row">
                    <input
                      type="checkbox"
                      className="chk"
                      checked={skip}
                      disabled={busy}
                      onChange={(e) => setSkip(e.target.checked)}
                    />
                    不导入密钥
                  </label>
                  {!skip && <Password />}
                </>
              )}
              <p className="test">这台设备现有的内容会被替换</p>
            </>
          )}
          <div className="opt-row" style={{ flexWrap: "wrap", justifyContent: "flex-end" }}>
            {busy && (
              <span className="test" role="status">
                {progress}
              </span>
            )}
            <button type="button" className="btn sec sm" onClick={reset}>
              取消
            </button>
            {!busy && (preview || vault !== undefined) && (
              <button type="submit" className={preview ? "btn pri sm" : "btn sec sm"}>
                {preview ? "替换并重新打开" : "导出"}
              </button>
            )}
          </div>
        </form>
      )}
      {error && (
        <p className="test bad" role="alert">
          {error}
        </p>
      )}
      {saved && (
        <p className="test" role="status">
          已导出到 {saved}
        </p>
      )}
      {done && (
        <p className="test" role="status">
          {done}
        </p>
      )}
    </>,
  );
}
