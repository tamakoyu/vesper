import { useQuery } from "@tanstack/react-query";
import { type Appearance, THEMES } from "@vesper/core";
import type { ConnectionTest, ModelPurpose, ProviderInfo, SlotId } from "@vesper/models";
// 只引常量：从包入口引会把模型库整个打进网页
import { THINKING_LEVELS, type ThinkingLevel } from "@vesper/models/types";
import type { Price } from "@vesper/server";
import { useEffect, useRef, useState } from "react";
import { api, socket } from "../api.ts";
import { toast } from "../motion.tsx";
import {
  addCompatible,
  discoverCompatible,
  queryClient,
  removeCompatible,
  removeCredential,
  saveApiKey,
  saveAppearance,
  saveSlots,
  setModelCaps,
  useAppearance,
  useModels,
  usePrices,
  useUsage,
} from "../queries.ts";

export function SettingsPage() {
  return (
    <div className="page-in settings">
      <h1 className="ptitle">设置</h1>
      <AppearanceSection />
      <ModelsSection />
      <NotesSection />
      <MomoSection />
    </div>
  );
}

/* ───────────── 笔记库 ───────────── */

interface VaultInfo {
  vaultPath: string;
  ok: boolean;
  error?: string;
  notes: number;
  hasSpec: boolean;
}

/** 笔记库：先支持指向 Obsidian 仓库。「整理到笔记」写到这里，按里面的《笔记格式规范》写。 */
function NotesSection() {
  const { data } = useQuery({
    queryKey: ["notes-settings"],
    queryFn: () => api<VaultInfo>("/api/notes/settings"),
  });
  const [path, setPath] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [saving, setSaving] = useState(false);
  const value = path ?? data?.vaultPath ?? "";
  const dirty = path != null && path.trim() !== (data?.vaultPath ?? "");

  async function save() {
    setSaving(true);
    setErr("");
    try {
      const next = await api<VaultInfo>("/api/notes/settings", {
        method: "PUT",
        body: { vaultPath: value.trim() },
      });
      queryClient.setQueryData(["notes-settings"], next);
      setPath(null);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="sec-block">
      <div className="sec-h">
        <h2>笔记库</h2>
        <p>
          指向你的 Obsidian 仓库。会话里的「整理到笔记」写到这里，按仓库里
          「笔记规范/笔记格式规范」的规矩写；改已有笔记之前会先备份原文。
        </p>
      </div>
      <form
        className="keyform vault-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty) save();
        }}
      >
        <input
          className="input"
          aria-label="笔记库文件夹"
          placeholder="/Users/你/Documents/Obsidian 仓库"
          spellCheck={false}
          value={value}
          onChange={(e) => setPath(e.target.value)}
        />
        <button className="btn sec sm" type="submit" disabled={!dirty || saving}>
          {saving ? "保存中…" : "保存"}
        </button>
      </form>
      <p
        className={`test ${err || (data && !data.ok && data.vaultPath) ? "bad" : data?.ok ? "ok" : ""}`}
      >
        {err ||
          (data?.ok
            ? `找到 ${data.notes} 篇笔记 · ${data.hasSpec ? "有《笔记格式规范》" : "没找到《笔记格式规范》，会按默认的写法整理"}`
            : data?.vaultPath
              ? data.error
              : "还没设置")}
      </p>
    </section>
  );
}

/* ───────────── 墨墨 ───────────── */

interface MomoInfo {
  tokenSet: boolean;
  learnHarness: boolean;
  sync: {
    at: number | null;
    progress: { finished: number; total: number } | null;
    error: string;
  } | null;
  words: number;
}

/** 墨墨背单词：token 存系统钥匙串；同步下来的学习记录算拾星的词汇分，生词本里的词推过去 */
function MomoSection() {
  const { data } = useQuery({ queryKey: ["momo"], queryFn: () => api<MomoInfo>("/api/momo") });
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["momo"] });
  async function save(body: { token?: string; fromLearnHarness?: boolean }) {
    setBusy("save");
    setMsg(null);
    try {
      const r = await api<{ count: number }>("/api/momo/token", { method: "PUT", body });
      setToken("");
      setMsg({ ok: true, text: `连上了，墨墨里有 ${r.count.toLocaleString()} 个词` });
      refresh();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy("");
    }
  }
  const s = data?.sync;
  return (
    <section className="sec-block">
      <div className="sec-h">
        <h2>墨墨背单词</h2>
        <p>同步下来的学习记录算进拾星的词汇分；英语复盘里挑的生词推到墨墨的学习计划。</p>
      </div>
      {data?.tokenSet ? (
        <div className="keyform">
          <span className="muted">token 已存在系统钥匙串</span>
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
              await api("/api/momo/token", { method: "DELETE" });
              refresh();
            }}
          >
            去掉 token
          </button>
        </div>
      ) : (
        <form
          className="keyform"
          onSubmit={(e) => {
            e.preventDefault();
            if (token.trim()) void save({ token });
          }}
        >
          <input
            className="input"
            type="password"
            aria-label="墨墨开放平台 token"
            autoComplete="off"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
          <button className="btn sec sm" type="submit" disabled={!token.trim() || !!busy}>
            {busy === "save" ? "检查中…" : "保存"}
          </button>
          {data?.learnHarness && (
            <button
              className="btn txt sm"
              type="button"
              disabled={!!busy}
              onClick={() => save({ fromLearnHarness: true })}
            >
              用 LearnHarness 里填过的
            </button>
          )}
        </form>
      )}
      <p className={`test ${msg ? (msg.ok ? "ok" : "bad") : s?.error ? "bad" : ""}`}>
        {msg?.text ??
          (s?.at
            ? `上次同步 ${new Date(s.at).toLocaleString("zh-CN")} · ${data?.words.toLocaleString()} 个词${s.error ? ` · 出错：${s.error}` : ""}`
            : s?.error
              ? `同步失败：${s.error}`
              : data?.tokenSet
                ? "还没同步过"
                : "")}
      </p>
    </section>
  );
}

/* ───────────── 外观 ───────────── */

/** 三套主题。每张卡片自己套上 data-theme，用那套主题的底色、标题字体和主色画缩略（docs/plan.md 6.3） */
function AppearanceSection() {
  const { data: a } = useAppearance();
  if (!a) return null;
  const save = async (next: Appearance) => {
    queryClient.setQueryData(["appearance"], next);
    queryClient.setQueryData(["appearance"], await saveAppearance(next));
  };
  return (
    <section className="sec-block">
      <div className="sec-h">
        <h2>主题</h2>
      </div>
      <div className="themes">
        {THEMES.map((t) => (
          <button
            key={t.id}
            type="button"
            className="th"
            aria-pressed={a.theme === t.id}
            aria-label={t.name}
            onClick={() => save({ theme: t.id })}
          >
            <div className="pv" data-theme={t.id}>
              <b>{t.name}</b>
              <span className="n">24</span>
              <i className="bar">
                <i />
              </i>
              <span className="btn pri sm">继续</span>
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}

/* ───────────── 模型 ───────────── */

function ModelsSection() {
  const { data, error } = useModels();
  if (error) return <p className="err">{error.message}</p>;
  if (!data) return null;
  const ready = data.providers.filter((p) => p.configured);

  return (
    <section className="sec-block">
      <div className="sec-h">
        <h2>模型</h2>
        <p>
          先登录 ChatGPT 或填一个 API Key，再给每个槽位选模型。密钥存在系统钥匙串里，不进数据库。
        </p>
      </div>
      {data.secretsError && (
        <p className="err" role="alert">
          读不出已保存的登录：{data.secretsError}
        </p>
      )}

      <h3 className="sub-h">槽位</h3>
      <div className="list">
        {data.slotDefs.map((s) => {
          const cur = data.slots[s.id as SlotId];
          const value = cur ? `${cur.provider}::${cur.model}` : "";
          // 槽位里存的模型现在用不了（比如换成 ChatGPT 登录后，API 专用的模型不能用了）
          const stale =
            cur &&
            !ready.some((p) => p.id === cur.provider && p.models.some((m) => m.id === cur.model));
          // 这个模型支持的思考等级；只有「不思考」一档就不出这个选择
          const levels =
            (cur &&
              ready.find((p) => p.id === cur.provider)?.models.find((m) => m.id === cur.model)
                ?.thinking) ??
            [];
          return (
            <div key={s.id} className="row">
              <div>
                <div className="a">{s.label}</div>
                <div className="b">{s.hint}</div>
              </div>
              <div className="slot-pick">
                <select
                  className="select"
                  aria-label={s.label}
                  value={value}
                  disabled={ready.length === 0}
                  onChange={async (e) => {
                    const [provider, model] = e.target.value.split("::");
                    // 换模型时保留思考等级；新模型没有这一档，服务端会去掉
                    await saveSlots({
                      [s.id]:
                        provider && model
                          ? {
                              provider,
                              model,
                              ...(cur?.thinking ? { thinking: cur.thinking } : {}),
                            }
                          : null,
                    });
                    queryClient.invalidateQueries({ queryKey: ["models"] });
                  }}
                >
                  <option value="">{ready.length ? "未选择" : "先在下面配置一个提供商"}</option>
                  {stale && (
                    <option value={value} disabled>
                      {cur.model}（现在用不了，请换一个）
                    </option>
                  )}
                  {ready.map((p) => (
                    <optgroup key={p.id} label={p.name}>
                      {p.models.map((m) => (
                        <option key={m.id} value={`${p.id}::${m.id}`}>
                          {m.name}
                          {s.id === "vision" && !m.vision ? "（不支持图片）" : ""}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                {cur && levels.length > 1 && (
                  <select
                    className="select think"
                    aria-label={`${s.label}的思考等级`}
                    title="思考等级：越高回答前想得越久，更准但更慢、更贵"
                    value={cur.thinking ?? ""}
                    onChange={async (e) => {
                      const t = e.target.value as ThinkingLevel | "";
                      await saveSlots({
                        [s.id]: {
                          provider: cur.provider,
                          model: cur.model,
                          ...(t ? { thinking: t } : {}),
                        },
                      });
                      queryClient.invalidateQueries({ queryKey: ["models"] });
                    }}
                  >
                    <option value="">思考：默认</option>
                    {THINKING_LEVELS.filter((l) => levels.includes(l.id)).map((l) => (
                      <option key={l.id} value={l.id}>
                        思考：{l.label}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <h3 className="sub-h">提供商</h3>
      <div className="list">
        {data.providers.map((p) => (
          <ProviderRow key={p.id} p={p} />
        ))}
      </div>
      <AddCompatible presets={data.presets} />
      <UsageSection />
    </section>
  );
}

const PURPOSE_LABELS: Record<ModelPurpose | "unknown", string> = {
  session: "主线会话",
  branch: "支线会话",
  compaction: "会话摘要",
  notes: "整理笔记",
  grade: "判分",
  diagnose: "选择题错因",
  mistake_diagnose: "录入错题分析",
  english_review: "英语复盘",
  english_drill: "英语强化",
  ocr: "照片识别",
  unknown: "未知",
};
const usageNumber = new Intl.NumberFormat("zh-CN");
const usageRate = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });

function UsageSection() {
  const [days, setDays] = useState(7);
  const { data, isLoading, isError } = useUsage(days);
  const empty = () => ({ calls: 0, input: 0, cached: 0, output: 0, unknownRate: false });
  const total = empty();
  const purposes = new Map<string, typeof total>();
  for (const row of data ?? []) {
    const purpose = purposes.get(row.purpose) ?? empty();
    for (const dest of [purpose, total]) {
      dest.calls += row.calls;
      dest.input += row.contextTokens;
      dest.cached += row.cachedTokens ?? 0;
      dest.output += row.outputTokens;
      dest.unknownRate ||= row.contextTokens > 0 && row.cacheHitRate === null;
    }
    purposes.set(row.purpose, purpose);
  }
  const cells = (row: typeof total) => (
    <>
      <td className="n">{usageNumber.format(row.calls)}</td>
      <td className="n">{usageNumber.format(row.input)}</td>
      <td className="n">
        {row.input && !row.unknownRate ? usageRate.format(row.cached / row.input) : "—"}
      </td>
      <td className="n">{usageNumber.format(row.output)}</td>
    </>
  );
  return (
    <>
      <h3 className="sub-h" id="usage">
        用量
      </h3>
      <span className="seg">
        {[7, 30].map((n) => (
          <button key={n} type="button" aria-pressed={days === n} onClick={() => setDays(n)}>
            最近 {n} 天
          </button>
        ))}
      </span>
      {isLoading ? (
        <p className="empty muted" role="status">
          加载中…
        </p>
      ) : isError ? (
        <p className="err" role="alert">
          用量加载失败
        </p>
      ) : !total.calls ? (
        <p className="empty faint">暂无用量记录</p>
      ) : (
        <table className="res" aria-label="按用途汇总的模型用量">
          <thead>
            <tr>
              <th scope="col">用途</th>
              <th scope="col">调用次数</th>
              <th scope="col">总输入</th>
              <th scope="col">缓存命中率</th>
              <th scope="col">输出</th>
            </tr>
          </thead>
          <tbody>
            {[...purposes].map(([purpose, row]) => (
              <tr key={purpose}>
                <th scope="row">
                  {PURPOSE_LABELS[purpose as keyof typeof PURPOSE_LABELS] ?? purpose}
                </th>
                {cells(row)}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">合计</th>
              {cells(total)}
            </tr>
          </tfoot>
        </table>
      )}
      <PriceSection />
    </>
  );
}

/** 按量计费模型的单价（元 / 百万 token），会话的上下文圆圈按它估算费用；订阅不计费 */
function PriceSection() {
  const { data } = usePrices();
  if (!data?.length) return null;
  const save = async (model: string, price: Price | null) => {
    try {
      await api("/api/usage/prices", { method: "PUT", body: { model, price } });
      await queryClient.invalidateQueries({ queryKey: ["usage"] });
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const FIELDS = [
    ["input", "输入"],
    ["cacheRead", "命中缓存"],
    ["output", "输出"],
  ] as const;
  return (
    <>
      <h3 className="sub-h">单价（元 / 百万 token）</h3>
      <table className="res price-table" aria-label="模型单价">
        <thead>
          <tr>
            <th scope="col">模型</th>
            {FIELDS.map(([, label]) => (
              <th scope="col" key={label}>
                {label}
              </th>
            ))}
            <th scope="col">
              <span className="sr">操作</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {data.map((row) => (
            // 单价变了（比如恢复默认）整行重新渲染，输入框跟着显示新值
            <tr key={`${row.model}:${JSON.stringify(row.price)}`}>
              <th scope="row">{row.model}</th>
              {FIELDS.map(([k, label]) => (
                <td key={k}>
                  <input
                    className="input price-in"
                    type="number"
                    min={0}
                    step="any"
                    aria-label={`${row.model} ${label}单价`}
                    defaultValue={row.price?.[k] ?? ""}
                    onBlur={(e) => {
                      const v = e.currentTarget.value.trim();
                      const cur = row.price ?? { input: 0, cacheRead: 0, output: 0 };
                      const n = v === "" ? 0 : Number(v);
                      if (!Number.isFinite(n) || n < 0 || (row.price && cur[k] === n)) return;
                      void save(row.model, { ...cur, [k]: n });
                    }}
                  />
                </td>
              ))}
              <td>
                {row.custom && (
                  <button
                    type="button"
                    className="btn txt sm"
                    onClick={() => void save(row.model, null)}
                  >
                    恢复默认
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function status(p: ProviderInfo) {
  if (p.id === "faux") return "开发用，不联网";
  if (p.configured === "chatgpt") return "已用 ChatGPT 登录";
  if (p.configured === "api_key") return "已填 API Key";
  return "未配置";
}

type TestState = { running: true } | (ConnectionTest & { running?: false }) | undefined;

function ProviderRow({ p }: { p: ProviderInfo }) {
  const [keyOpen, setKeyOpen] = useState(false);
  const [key, setKey] = useState("");
  const [err, setErr] = useState("");
  const [test, setTest] = useState<TestState>();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["models"] });
  const runTest = async () => {
    setTest({ running: true });
    try {
      setTest(await api<ConnectionTest>(`/api/models/providers/${p.id}/test`, { method: "POST" }));
    } catch (e) {
      setTest({ ok: false, error: (e as Error).message });
    }
  };
  // 登录成功或保存 Key 之后自动测一次，马上知道能不能用
  const login = useChatGPTLogin(() => {
    refresh();
    runTest();
  }, p.methods.includes("chatgpt"));

  const submitKey = async () => {
    setErr("");
    try {
      await saveApiKey(p.id, key);
      setKey("");
      setKeyOpen(false);
      refresh();
      runTest();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const loggingIn = login.s.step === "waiting";

  return (
    <div className="row prow">
      <div>
        <div className="a">{p.name}</div>
        <div className={`b ${p.configured && p.id !== "faux" ? "ok" : ""}`}>
          {p.configured && p.id !== "faux" ? "✓ " : ""}
          {status(p)}
        </div>
      </div>
      <div className="acts">
        {p.configured && (
          <button
            className="btn sec sm"
            type="button"
            onClick={runTest}
            disabled={test?.running === true}
          >
            {test?.running ? "测试中…" : "测试连接"}
          </button>
        )}
        {p.id !== "faux" && !p.configured && p.methods.includes("chatgpt") && !loggingIn && (
          <button className="btn sec sm" type="button" onClick={login.start}>
            用 ChatGPT 登录
          </button>
        )}
        {p.id !== "faux" && p.methods.includes("api_key") && !keyOpen && !loggingIn && (
          <button
            className={`btn ${p.configured ? "txt" : "sec"} sm`}
            type="button"
            onClick={() => setKeyOpen(true)}
          >
            {p.configured === "api_key" ? "换 Key" : "填 API Key"}
          </button>
        )}
        {p.configured && p.id !== "faux" && (
          <button
            className="btn txt sm danger"
            type="button"
            onClick={async () => {
              await removeCredential(p.id);
              setTest(undefined);
              refresh();
            }}
          >
            {p.configured === "chatgpt" ? "退出登录" : "移除 Key"}
          </button>
        )}
        {p.custom && (
          <button
            className="btn txt sm danger"
            type="button"
            onClick={async () => {
              if (!confirm(`删除「${p.name}」？用到它的槽位会清空。`)) return;
              await removeCompatible(p.id);
              refresh();
            }}
          >
            删除接口
          </button>
        )}
      </div>

      {p.custom && (
        <div className="caps">
          {p.models.map((m) => {
            const thinks = m.thinking.some((l) => l !== "off");
            const toggle = async (caps: { vision?: boolean; reasoning?: boolean }) => {
              await setModelCaps(p.id, m.id, caps);
              refresh();
            };
            return (
              <div key={m.id} className="cap">
                <span className="cap-name">{m.id}</span>
                <button
                  type="button"
                  className="chip"
                  aria-pressed={m.vision}
                  onClick={() => toggle({ vision: !m.vision })}
                >
                  识图
                </button>
                <button
                  type="button"
                  className="chip"
                  aria-pressed={thinks}
                  onClick={() => toggle({ reasoning: !thinks })}
                >
                  思考
                </button>
              </div>
            );
          })}
        </div>
      )}

      {test && !test.running && (
        <div className={`test ${test.ok ? "ok" : "bad"}`} role="status">
          {test.ok
            ? `✓ 连接正常 · ${test.model} · ${((test.ms ?? 0) / 1000).toFixed(1)} 秒`
            : `✗ 连不上${test.model ? `（${test.model}）` : ""}：${test.error}`}
        </div>
      )}

      {login.s.step === "error" && <div className="test bad">✗ {login.s.message}</div>}

      {loggingIn && login.s.step === "waiting" && (
        <div className="login-box">
          <p>
            已在浏览器里打开 ChatGPT 登录页，登录完会自动回到这里。
            {login.s.url && (
              <>
                {" "}
                <a className="link" href={login.s.url} target="_blank" rel="noreferrer">
                  没打开？点这里
                </a>
              </>
            )}
          </p>
          {login.s.needCode && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                login.submit();
              }}
            >
              <span className="faint">
                浏览器最后停在 127.0.0.1 开头的页面、没有自动跳回？把地址栏里的完整网址贴到这里：
              </span>
              <input
                className="input"
                value={login.code}
                onChange={(e) => login.setCode(e.target.value)}
                placeholder="http://127.0.0.1:1455/auth/callback?code=…"
                aria-label="回调网址"
              />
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

      {keyOpen && (
        <form
          className="keyform"
          onSubmit={(e) => {
            e.preventDefault();
            submitKey();
          }}
        >
          <input
            className="input"
            type="password"
            autoComplete="off"
            placeholder={`${p.name} 的 API Key`}
            aria-label={`${p.name} 的 API Key`}
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
          <button className="btn sec sm" type="submit" disabled={!key.trim()}>
            保存
          </button>
          <button className="btn txt sm" type="button" onClick={() => setKeyOpen(false)}>
            取消
          </button>
          {err && <span className="err">{err}</span>}
        </form>
      )}
    </div>
  );
}

type LoginState =
  | { step: "idle" }
  | { step: "waiting"; url?: string; needCode?: boolean }
  | { step: "error"; message: string };

/** ChatGPT 登录的进度：服务端通过 WebSocket 推 login.event 过来 */
function useChatGPTLogin(onDone: () => void, enabled: boolean) {
  const [s, setS] = useState<LoginState>({ step: "idle" });
  const [code, setCode] = useState("");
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
          if (e.type === "progress") return cur;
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

  return {
    s,
    code,
    setCode,
    start: async () => {
      setS({ step: "waiting" });
      try {
        await api("/api/models/chatgpt/login", { method: "POST" });
      } catch (e) {
        setS({ step: "error", message: (e as Error).message });
      }
    },
    submit: async () => {
      await api("/api/models/chatgpt/code", { method: "POST", body: { code } });
      setCode("");
    },
    cancel: () => api("/api/models/chatgpt/cancel", { method: "POST" }),
  };
}

type Found = { id: string; vision: boolean; reasoning: boolean };
type Discovery =
  | { step: "idle" }
  | { step: "loading" }
  | { step: "done"; models: Found[] }
  | { step: "failed"; error: string };

const isLocal = (url: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url);

function AddCompatible({ presets }: { presets: readonly { name: string; baseUrl: string }[] }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [key, setKey] = useState("");
  const [found, setFound] = useState<Discovery>({ step: "idle" });
  const [picked, setPicked] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [manual, setManual] = useState("");
  const [err, setErr] = useState("");
  const close = () => {
    setOpen(false);
    setName("");
    setBaseUrl("");
    setKey("");
    setFound({ step: "idle" });
    setPicked([]);
    setFilter("");
    setManual("");
    setErr("");
  };

  // 地址和 Key 停止输入 600ms 后读模型列表；本机接口不要求 Key
  useEffect(() => {
    const url = baseUrl.trim();
    if (!open || !/^https?:\/\/\S+/.test(url) || (!key.trim() && !isLocal(url))) {
      setFound({ step: "idle" });
      return;
    }
    let live = true;
    const timer = setTimeout(async () => {
      setFound({ step: "loading" });
      try {
        const { models } = await discoverCompatible(url, key);
        if (!live) return;
        setFound({ step: "done", models });
        setPicked((prev) => prev.filter((id) => models.some((m) => m.id === id)));
      } catch (e) {
        if (live) setFound({ step: "failed", error: (e as Error).message });
      }
    }, 600);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [open, baseUrl, key]);

  if (!open)
    return (
      <button className="btn txt sm add-compat" type="button" onClick={() => setOpen(true)}>
        ＋ 加一个 OpenAI 兼容接口（通义、Kimi、智谱……）
      </button>
    );

  const list = found.step === "done" ? found.models : [];
  const shown = list.filter((m) => m.id.toLowerCase().includes(filter.trim().toLowerCase()));
  const chosen =
    found.step === "failed"
      ? manual
          .split(/[,，\s]+/)
          .filter(Boolean)
          .map((id) => ({ id }))
      : list.filter((m) => picked.includes(m.id));

  return (
    <form
      className="compat"
      onSubmit={async (e) => {
        e.preventDefault();
        setErr("");
        let added: { id: string } | undefined;
        try {
          added = await addCompatible({ name, baseUrl, models: chosen });
          if (key.trim()) await saveApiKey(added.id, key.trim());
          close();
        } catch (e2) {
          const message = (e2 as Error).message;
          if (added) {
            close();
            toast(`接口已添加，Key 没有保存：${message}`, { ms: 8000 });
          } else setErr(message);
        } finally {
          queryClient.invalidateQueries({ queryKey: ["models"] });
        }
      }}
    >
      <div className="chips">
        {presets.map((p) => (
          <button
            key={p.name}
            className="btn sec sm"
            type="button"
            onClick={() => {
              setName(p.name);
              setBaseUrl(p.baseUrl);
            }}
          >
            {p.name}
          </button>
        ))}
      </div>
      <label>
        <span>名字</span>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        <span>接口地址</span>
        <input className="input" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
      </label>
      <label>
        <span>API Key</span>
        <input
          className="input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={key}
          onChange={(e) => setKey(e.target.value)}
        />
      </label>
      {found.step !== "idle" && (
        <div className="compat-models">
          <span className="compat-label">模型</span>
          <div className="pick">
            {found.step === "loading" && <p>正在读取模型…</p>}
            {found.step === "failed" && (
              <>
                <p className="err">读不到模型列表：{found.error}。可以直接填模型名，用空格隔开。</p>
                <input
                  className="input"
                  aria-label="模型名"
                  value={manual}
                  onChange={(e) => setManual(e.target.value)}
                />
              </>
            )}
            {found.step === "done" && !list.length && <p>这个接口没有可对话的模型</p>}
            {list.length > 12 && (
              <input
                className="input"
                aria-label="筛选模型"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            )}
            {list.length > 0 && (
              <div className="chips">
                {shown.map((m) => {
                  const on = picked.includes(m.id);
                  return (
                    <button
                      key={m.id}
                      type="button"
                      className="chip"
                      aria-pressed={on}
                      onClick={() =>
                        setPicked(on ? picked.filter((x) => x !== m.id) : [...picked, m.id])
                      }
                    >
                      {m.id}
                      {m.vision && <span className="tag">识图</span>}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
      <div className="acts">
        {err && <span className="err">{err}</span>}
        <button className="btn txt sm" type="button" onClick={close}>
          取消
        </button>
        <button className="btn sec sm" type="submit" disabled={!name.trim() || !chosen.length}>
          {chosen.length > 1 ? `添加 ${chosen.length} 个模型` : "添加"}
        </button>
      </div>
    </form>
  );
}
