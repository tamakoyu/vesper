import { errorFields, pageTemplate } from "@vesper/server/diagnostic-text";
import { version } from "../../desktop/package.json";
import { authHeaders } from "./api.ts";

export function createReporter() {
  const sent = new Map<string, number>();
  let count = 0;
  return (error: unknown) => {
    if (count >= 50) return;
    try {
      const e = error instanceof Error ? error : null;
      const status = e && "status" in e && typeof e.status === "number" ? e.status : undefined;
      const fields = errorFields(
        e?.name ?? "Error",
        status ? `HTTP ${status}` : (e?.message ?? "未捕获异常"),
        e?.stack?.split("\n", 24) ?? [],
        status,
        !!(e && "model" in e && e.model),
      );
      const key = JSON.stringify([fields.name, fields.message, fields.status]);
      const now = performance.now();
      if (now - (sent.get(key) ?? -Infinity) < 60000) return;
      count++;
      sent.set(key, now);
      // 不走通用接口，避免配对跳转和循环上报。
      void fetch("/api/diagnostics/error", {
        method: "POST",
        keepalive: true,
        referrerPolicy: "no-referrer",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ version, route: pageTemplate(location.pathname), ...fields }),
      }).catch(() => {});
    } catch {}
  };
}

export const reportError = createReporter();

export function watchErrors() {
  window.addEventListener("error", (e) => reportError(e.error ?? new Error(e.message)));
  window.addEventListener("unhandledrejection", (e) => reportError(e.reason));
}
