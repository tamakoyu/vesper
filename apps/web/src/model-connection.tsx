import type { ConnectionTest } from "@vesper/models";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { api, socket } from "./api.ts";
import { queryClient, saveApiKey } from "./queries.ts";

type TestState = { running: true } | (ConnectionTest & { running?: false });

export function useProviderConnection(provider: string) {
  const [test, setTest] = useState<{ provider: string; state: TestState }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["models"] });

  async function runTest() {
    setTest({ provider, state: { running: true } });
    try {
      const state = await api<ConnectionTest>(`/api/models/providers/${provider}/test`, {
        method: "POST",
      });
      setTest({ provider, state });
    } catch (e) {
      setTest({ provider, state: { ok: false, error: (e as Error).message } });
    }
  }

  async function connectKey(key: string) {
    setError("");
    setSaving(true);
    try {
      await saveApiKey(provider, key);
      void refresh();
      void runTest();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setSaving(false);
    }
  }

  return {
    test: test?.provider === provider ? test.state : undefined,
    saving,
    error,
    runTest,
    connectKey,
    clearTest: () => setTest(undefined),
  };
}

export function ConnectionStatus({ test }: { test: TestState | undefined }) {
  if (!test) return null;
  if (test.running)
    return (
      <p className="test" role="status">
        正在测试连接…
      </p>
    );
  return (
    <div className={`test ${test.ok ? "ok" : "bad"}`} role={test.ok ? "status" : "alert"}>
      {test.ok
        ? `✓ 连接正常 · ${test.model} · ${((test.ms ?? 0) / 1000).toFixed(1)} 秒`
        : `✗ 连不上${test.model ? `（${test.model}）` : ""}：${test.error}`}
    </div>
  );
}

export function ApiKeyForm({
  provider,
  connection,
  label = "保存",
  onSaved,
  children,
  disabled = false,
}: {
  provider: string;
  connection: ReturnType<typeof useProviderConnection>;
  label?: string;
  onSaved?: () => void;
  children?: ReactNode;
  disabled?: boolean;
}) {
  const [key, setKey] = useState("");
  const pending = disabled || connection.saving || connection.test?.running;
  return (
    <>
      <form
        className="keyform"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!key.trim() || pending) return;
          if (await connection.connectKey(key)) {
            setKey("");
            onSaved?.();
          }
        }}
      >
        {children}
        <input
          className="input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-label={`${provider} 的 API Key`}
          value={key}
          disabled={pending}
          onChange={(e) => setKey(e.target.value)}
        />
        <button className="btn sec sm" type="submit" disabled={!key.trim() || pending}>
          {connection.saving ? "保存中…" : label}
        </button>
      </form>
      {connection.error && (
        <p className="test bad" role="alert">
          {connection.error}
        </p>
      )}
    </>
  );
}

type LoginState =
  | { step: "idle" }
  | { step: "waiting"; url?: string; needCode?: boolean; message?: string }
  | { step: "error"; message: string };

/** ChatGPT 登录的进度通过 WebSocket 推送。 */
export function useChatGPTLogin(onDone: () => void, enabled: boolean) {
  const [s, setS] = useState<LoginState>({ step: "idle" });
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(
    () =>
      socket.on((m) => {
        if (m.type !== "login.event" || !enabled) return;
        const e = m.event;
        setS((x) => {
          const cur = x.step === "waiting" ? x : { step: "waiting" as const };
          if (e.type === "auth_url") return { ...cur, url: e.url };
          if (e.type === "need_code") return { ...cur, needCode: true };
          if (e.type === "progress") return { ...cur, message: e.message };
          if (e.type === "done") return { step: "idle" };
          if (e.type === "error")
            return e.message === "已取消登录"
              ? { step: "idle" }
              : { step: "error", message: e.message };
          return x;
        });
        if (e.type === "done") doneRef.current();
      }),
    [enabled],
  );

  async function send(path: string, body?: { code: string }) {
    setError("");
    try {
      await api(`/api/models/chatgpt/${path}`, { method: "POST", ...(body ? { body } : {}) });
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  }

  return {
    s,
    error,
    code,
    setCode,
    start: async () => {
      setS({ step: "waiting" });
      if (!(await send("login"))) setS({ step: "idle" });
    },
    submit: async () => {
      if (await send("code", { code })) setCode("");
    },
    cancel: () => send("cancel"),
  };
}

export function ChatGPTLoginStatus({ login }: { login: ReturnType<typeof useChatGPTLogin> }) {
  const { s } = login;
  return (
    <>
      {login.error && (
        <p className="test bad" role="alert">
          {login.error}
        </p>
      )}
      {s.step === "error" && (
        <p className="test bad" role="alert">
          ✗ {s.message}
        </p>
      )}
      {s.step === "waiting" && (
        <div className="login-box">
          <p role="status">
            {s.url ? "等待在浏览器完成 ChatGPT 登录…" : "正在启动 ChatGPT 登录…"}
            {s.url && (
              <>
                {" "}
                <a className="link" href={s.url} target="_blank" rel="noreferrer">
                  打开登录页
                </a>
              </>
            )}
          </p>
          {s.message && (
            <p className="faint" role="status">
              {s.message}
            </p>
          )}
          {s.needCode && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void login.submit();
              }}
            >
              <label>
                粘贴浏览器地址栏里的完整回调网址
                <input
                  className="input"
                  value={login.code}
                  onChange={(e) => login.setCode(e.target.value)}
                  aria-label="回调网址"
                />
              </label>
              <button className="btn sec sm" type="submit" disabled={!login.code.trim()}>
                提交
              </button>
            </form>
          )}
          <button className="btn txt sm" type="button" onClick={login.cancel}>
            取消登录
          </button>
        </div>
      )}
    </>
  );
}
