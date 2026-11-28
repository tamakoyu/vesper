import { useEffect, useRef, useState } from "react";
import { pairDevice } from "../api.ts";
import { ReturnIcon } from "../icons.tsx";

export function PairPage() {
  const [code] = useState(() => new URLSearchParams(location.hash.slice(1)).get("code"));
  const [error, setError] = useState("");
  const request = useRef<Promise<void> | null>(null);

  useEffect(() => {
    if (!code) return;
    // StrictMode 会重跑 effect，配对口令只能提交一次。
    request.current ??= pairDevice(code);
    let active = true;
    request.current.then(
      () => {
        if (active) location.replace("/");
      },
      (err: Error) => {
        if (active) setError(err.message);
      },
    );
    return () => {
      active = false;
    };
  }, [code]);

  return (
    <main className="stub">
      <h2>配对 iPad</h2>
      {error || !code ? (
        <p role="alert">{error || "缺少配对口令，请回电脑上换一个。"}</p>
      ) : (
        <p role="status">正在配对…</p>
      )}
    </main>
  );
}

export function RePairPage() {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <main className="stub">
      <h2>需要重新配对</h2>
      <form
        className="pair-code"
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || code.length !== 6) return;
          setBusy(true);
          setError("");
          try {
            await pairDevice(code);
            location.replace("/");
          } catch (err) {
            setError((err as Error).message);
            setBusy(false);
          }
        }}
      >
        <label htmlFor="pair-digits">6 位配对码</label>
        <span className="pair-field">
          <input
            id="pair-digits"
            className="input"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            value={code}
            onChange={(e) => {
              setCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 6));
              setError("");
            }}
          />
          <button
            className="icon-btn"
            type="submit"
            aria-label="配对"
            disabled={busy || code.length !== 6}
          >
            <ReturnIcon />
          </button>
        </span>
        {busy && <span role="status">正在配对…</span>}
        {error && <span role="alert">{error}</span>}
      </form>
    </main>
  );
}
