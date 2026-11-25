/**
 * 拾星：插件的 3D 星系（sky/sky3d.js，原样移植）外面包一层。
 * 星空永远是夜里，用当前配色模板的深色那一套令牌；「该复习」的光环跟着强调色走。
 * 星图里要的宿主接口（ctx）在这里接到夕星的接口上。
 */
import { useEffect, useRef } from "react";
import { api, socket } from "../api.ts";
import { toast } from "../motion.tsx";
import { useGoPractice } from "../practice-store.ts";
import { useAppearance } from "../queries.ts";
import { RING } from "../sky/scene.js";
import "../sky/sky.css";
import { mountScore } from "../sky/sky3d.js";
import { setToast } from "../sky/ui.js";

type Call = (op: string, p?: Record<string, unknown>) => Promise<unknown>;

export function SkyPage() {
  const box = useRef<HTMLDivElement>(null);
  const { data: appearance } = useAppearance();
  const goPractice = useGoPractice();
  const go = useRef(goPractice);
  go.current = goPractice;

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    setToast((t) => toast(t));
    const call: Call = async (op, p = {}) => {
      switch (op) {
        case "score.overview":
          return api("/api/sky/overview");
        case "score.questions":
          return api(
            `/api/sky/questions?leaf=${encodeURIComponent(String(p.leaf ?? ""))}&limit=${Number(p.limit) || 10}`,
          );
        case "score.coverage":
          return api("/api/sky/coverage", { method: "POST", body: { leaves: p.leaves } });
        case "momo.sync": {
          const r = await api<{ words: number; at: number }>("/api/momo/sync", {
            method: "POST",
            body: {},
          });
          return { id: "momo", status: "succeeded", result: r };
        }
        // 题目归类在夕星里由整库重标完成，星图上的「归类」不再出现
        case "score.classifyStatus":
          return {
            真题: { pending: 0, done: 0 },
            习题: { pending: 0, done: 0 },
            running: null,
            model: null,
          };
        case "models.list":
          return [];
        case "settings.save":
          return {};
        default:
          throw new Error(`夕星里没有这个操作：${op}`);
      }
    };
    const ctx = {
      call,
      onNotification: (fn: (n: { topic: string; data: { what: string } }) => void) =>
        socket.on((m) => {
          if (m.type === "data.changed")
            for (const what of m.what) fn({ topic: "changed", data: { what } });
        }),
      app: {
        // 星图上「做这几道真题」：插件把题目存进 sessionStorage 再打开模考页，这里转到练习页
        openView: (view: string) => {
          if (view !== "exam") return;
          let preset: { ids?: string[]; subject?: string; title?: string } | null = null;
          try {
            preset = JSON.parse(sessionStorage.getItem("ky-exam-preset") ?? "null");
            sessionStorage.removeItem("ky-exam-preset");
          } catch {}
          if (preset?.ids?.length)
            go.current({
              ids: preset.ids,
              ...(preset.subject ? { subject: preset.subject } : {}),
              title: preset.title ?? "拾星选题",
            });
        },
      },
    };
    const abort = new AbortController();
    mountScore(ctx, el, abort.signal);
    return () => {
      abort.abort();
      el.replaceChildren();
    };
  }, []);

  // 光环颜色跟着主题的强调色（深色那一套）
  useEffect(() => {
    void appearance;
    const el = box.current;
    if (!el) return;
    const c = getComputedStyle(el).getPropertyValue("--signal").trim();
    if (c) RING.set(c);
  }, [appearance]);

  return (
    <div
      className="sky-wrap"
      ref={box}
      data-theme={appearance?.theme ?? "guance"}
      data-mode="dark"
      data-accent={appearance?.accent ?? "violet"}
    />
  );
}
