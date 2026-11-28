import { useEffect, useRef, useState } from "react";
import { pairDevice } from "../api.ts";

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
  return (
    <main className="stub">
      <h2>需要重新配对</h2>
      <p>请在电脑的「设置 → iPad 连接」里换一个二维码，再扫码配对。</p>
    </main>
  );
}
