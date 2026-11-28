/**
 * 会话页头的上下文圆圈：这段会话最近一次主线请求占了多少上下文窗口。
 * 点开看这段会话的用量（调用、输入和缓存、输出和思考、按单价估算的费用），走订阅时看 5 小时 / 本周额度。
 * 样板见 docs/ctx-ring-sample.html（用户确认：放页头、订阅额度走 Codex 授权、费用按内置单价）。
 */
import { Link } from "@tanstack/react-router";
import type { QuotaWindow } from "@vesper/models";
import { useEffect, useId, useRef, useState } from "react";
import { isLanClient } from "../api.ts";
import { useModels, useQuota, useSessionUsage } from "../queries.ts";

const R = 7.2;
const C = 2 * Math.PI * R;
/** 上下文用到这么多就用主色提醒（快要整理早期对话了） */
const NEAR = 0.8;

export const tokens = (n: number) =>
  n >= 1e6
    ? `${(n / 1e6).toFixed(2)}M`
    : n >= 1000
      ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`
      : String(n);

const pct = (f: number) => `${Math.round(f * 100)}%`;

function windowName(w: QuotaWindow, i: number) {
  if (w.windowMinutes === 300) return "5 小时";
  if (w.windowMinutes === 10080) return "本周";
  if (w.windowMinutes)
    return w.windowMinutes % 1440 === 0
      ? `${w.windowMinutes / 1440} 天`
      : `${Math.round(w.windowMinutes / 60)} 小时`;
  return i === 0 ? "短期" : "长期";
}

function resetText(at: number | null, now: number) {
  if (!at) return null;
  const left = at - now;
  if (left <= 0) return "已重置";
  const m = Math.round(left / 60_000);
  if (m < 60) return `${m} 分后重置`;
  if (m < 24 * 60) return `${Math.floor(m / 60)} 小时 ${m % 60} 分后重置`;
  const d = new Date(at);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日重置`;
}

function Line({ frac, near }: { frac: number; near?: boolean }) {
  return (
    <div className={`cp-line${near ? " near" : ""}`} aria-hidden="true">
      <i style={{ width: `${Math.min(100, Math.max(0, frac * 100))}%` }} />
    </div>
  );
}

export function CtxRing({ sessionId }: { sessionId: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const popId = useId();
  const usage = useSessionUsage(sessionId);
  const sum = usage.data;
  const sub = !!sum?.subscription;
  // 打开浮层时才去查一次订阅额度；平时用回复时顺带读到的
  const quota = useQuota(sub && !isLanClient, open);
  const { data: models } = useModels(!isLanClient);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        btn.current?.focus();
      }
    };
    addEventListener("pointerdown", onDown);
    addEventListener("keydown", onKey);
    return () => {
      removeEventListener("pointerdown", onDown);
      removeEventListener("keydown", onKey);
    };
  }, [open]);

  const latest = sum?.latest ?? null;
  const win = latest?.contextWindow ?? null;
  const frac = latest && win ? Math.min(1, latest.contextTokens / win) : 0;
  const near = frac >= NEAR;
  const label = usage.isError ? "—" : usage.isPending ? "" : pct(frac);
  const modelName =
    latest &&
    (models?.providers
      .find((p) => p.id === latest.provider)
      ?.models.find((m) => m.id === latest.model)?.name ??
      latest.model);
  const hit = sum && sum.contextTokens ? sum.cachedTokens / sum.contextTokens : null;
  const now = Date.now();
  const windows = [quota.data?.primary, quota.data?.secondary].filter((w): w is QuotaWindow => !!w);

  return (
    <span className="ctx-head" ref={box}>
      <button
        ref={btn}
        type="button"
        className={`hbtn ctx-ring${near ? " near" : ""}`}
        aria-expanded={open}
        aria-controls={popId}
        aria-label={`上下文用量 ${label || "加载中"}`}
        title="上下文用量"
        onClick={() => setOpen((v) => !v)}
      >
        <svg viewBox="0 0 18 18" width="16" height="16" aria-hidden="true">
          <circle className="trk" cx="9" cy="9" r={R} />
          <circle
            className="val"
            cx="9"
            cy="9"
            r={R}
            strokeDasharray={C}
            strokeDashoffset={C * (1 - frac)}
          />
        </svg>
        <span className="n">{label}</span>
      </button>
      <div
        id={popId}
        className={`ctx-pop${open ? " open" : ""}${near ? " near" : ""}`}
        role="dialog"
        aria-label="这段会话的用量"
      >
        {usage.isError ? (
          <div className="cp-err">
            <span className="cp-muted">读不到用量</span>
            <button type="button" className="btn txt sm" onClick={() => void usage.refetch()}>
              重试
            </button>
          </div>
        ) : usage.isPending || !sum ? (
          <div className="cp-muted">正在读取…</div>
        ) : (
          <>
            <div className="cp-top">
              <span className="big">{latest ? tokens(latest.contextTokens) : "0"}</span>
              {win && <span className="of">/ {tokens(win)}</span>}
              <span className="sp" />
              <span className="pct">{pct(frac)}</span>
            </div>
            <Line frac={frac} near={near} />
            <div className="cp-h">这段会话</div>
            <dl className="cp-rows">
              {sum.calls === 0 ? (
                <dt className="cp-muted">还没有调用</dt>
              ) : (
                <>
                  <dt>模型调用</dt>
                  <dd>{sum.calls} 次</dd>
                  <dt>输入</dt>
                  <dd>
                    {tokens(sum.contextTokens)}
                    {hit !== null && <small> 缓存 {pct(hit)}</small>}
                  </dd>
                  <dt>输出</dt>
                  <dd>
                    {tokens(sum.outputTokens)}
                    {sum.reasoningTokens > 0 && <small> 思考 {tokens(sum.reasoningTokens)}</small>}
                  </dd>
                  {!sub && sum.cost !== null && (
                    <>
                      <dt>费用</dt>
                      <dd title={sum.costPartial ? "有的模型没填单价，没算进去" : undefined}>
                        约 ¥{sum.cost.toFixed(2)}
                        {sum.costPartial && <small> 不全</small>}
                      </dd>
                    </>
                  )}
                </>
              )}
            </dl>
            {sub && !isLanClient && (
              <>
                <div className="cp-h">ChatGPT 订阅额度</div>
                {windows.length ? (
                  <div className="cp-quota">
                    {windows.map((w, i) => (
                      <div className="q" key={windowName(w, i)}>
                        <span>{windowName(w, i)}</span>
                        <span>已用 {Math.round(w.usedPercent)}%</span>
                        <Line frac={w.usedPercent / 100} near={w.usedPercent >= 80} />
                        {resetText(w.resetsAt, now) && <small>{resetText(w.resetsAt, now)}</small>}
                      </div>
                    ))}
                  </div>
                ) : quota.isFetching ? (
                  <div className="cp-muted">正在读取…</div>
                ) : latest?.provider === "openai" ? (
                  <div className="cp-muted">
                    现在的登录方式看不到额度 ·{" "}
                    <Link to="/settings" className="link">
                      重新登录
                    </Link>
                  </div>
                ) : (
                  <div className="cp-muted">还没读到额度</div>
                )}
              </>
            )}
            <div className="cp-foot">
              <span className="cp-muted">{modelName ?? ""}</span>
              {!isLanClient && (
                <Link to="/settings" hash="usage" className="link">
                  全部用量
                </Link>
              )}
            </div>
          </>
        )}
      </div>
    </span>
  );
}
