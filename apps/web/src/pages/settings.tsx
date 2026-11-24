import { useQuery } from "@tanstack/react-query";
import { type Appearance, THEMES } from "@vesper/core";
import type { ConnectionTest, ProviderInfo, SlotId } from "@vesper/models";
// 只引常量：从包入口引会把模型库整个打进网页
import { THINKING_LEVELS, type ThinkingLevel } from "@vesper/models/types";
import { useEffect, useRef, useState } from "react";
import { api, socket } from "../api.ts";
import {
  addCompatible,
  queryClient,
  removeCompatible,
  removeCredential,
  saveApiKey,
  saveAppearance,
  saveSlots,
  useAppearance,
  useModels,
} from "../queries.ts";

export function SettingsPage() {
  return (
    <div className="page-in settings">
      <h1 className="ptitle">设置</h1>
      <AppearanceSection />
      <ModelsSection />
      <NotesSection />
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

/* ───────────── 外观 ───────────── */

const SWATCH: Record<string, { light: [string, string, string]; dark: [string, string, string] }> =
  {
    guance: { light: ["#f6f5f1", "#1d1d1b", "#3d5d8a"], dark: ["#0d0e11", "#ecebe6", "#a9bfdf"] },
    xizhao: { light: ["#f5f4ed", "#141413", "#b0522d"], dark: ["#262624", "#faf9f5", "#de8263"] },
    zhiben: { light: ["#f7f4ec", "#1f2430", "#2f4a7a"], dark: ["#11161f", "#e6e8ee", "#9fb4dc"] },
    shimo: { light: ["#eef0f1", "#1b1e20", "#2a7269"], dark: ["#111314", "#e4e7e8", "#72c2b5"] },
    yehang: { light: ["#f0f0f2", "#1c1c22", "#5f56a0"], dark: ["#08090c", "#e8e8ec", "#aea6dc"] },
  };

function AppearanceSection() {
  const { data: a } = useAppearance();
  if (!a) return null;
  const save = async (patch: Partial<Appearance>) => {
    const next = { ...a, ...patch };
    queryClient.setQueryData(["appearance"], next);
    queryClient.setQueryData(["appearance"], await saveAppearance(next));
  };
  return (
    <section className="sec-block">
      <div className="sec-h">
        <h2>外观</h2>
        <p>每套配色只有一个强调色，用来标「现在该做的」。</p>
      </div>
      <div className="themes">
        {THEMES.map((t) => {
          const sw = SWATCH[t.id];
          return (
            <button
              key={t.id}
              type="button"
              className="th"
              aria-pressed={a.theme === t.id}
              onClick={() => save({ theme: t.id })}
            >
              <div className="sw">
                {sw &&
                  (["light", "dark"] as const).map((m) => (
                    <div key={m} style={{ background: sw[m][0] }}>
                      <b style={{ background: sw[m][1] }} />
                      <i style={{ background: sw[m][2] }} />
                    </div>
                  ))}
              </div>
              <div className="nm">
                {t.name}
                <span>{t.note}</span>
              </div>
            </button>
          );
        })}
      </div>
      <div className="row-f">
        <span className="lbl">明暗</span>
        <div className="seg">
          {(
            [
              ["system", "跟随系统"],
              ["light", "浅色"],
              ["dark", "深色"],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              aria-pressed={a.mode === v}
              onClick={() => save({ mode: v })}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {a.theme === "yehang" && (
        <div className="row-f">
          <span className="lbl">夜航的强调色</span>
          <div className="seg">
            {(
              [
                ["violet", "雾紫"],
                ["slate", "青灰"],
                ["none", "无色"],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                type="button"
                aria-pressed={a.accent === v}
                onClick={() => save({ accent: v })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}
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
    </section>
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

function AddCompatible({ presets }: { presets: readonly { name: string; baseUrl: string }[] }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [models, setModels] = useState("");
  const [err, setErr] = useState("");

  if (!open)
    return (
      <button className="btn txt sm add-compat" type="button" onClick={() => setOpen(true)}>
        ＋ 加一个 OpenAI 兼容接口（通义、Kimi、智谱……）
      </button>
    );

  return (
    <form
      className="compat"
      onSubmit={async (e) => {
        e.preventDefault();
        setErr("");
        try {
          await addCompatible({
            name,
            baseUrl,
            models: models
              .split(/[,，\s]+/)
              .filter(Boolean)
              .map((id) => ({ id })),
          });
          setOpen(false);
          setName("");
          setBaseUrl("");
          setModels("");
          queryClient.invalidateQueries({ queryKey: ["models"] });
        } catch (e2) {
          setErr((e2 as Error).message);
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
        <input
          className="input"
          value={baseUrl}
          placeholder="https://…/v1"
          onChange={(e) => setBaseUrl(e.target.value)}
        />
      </label>
      <label>
        <span>模型名</span>
        <input
          className="input"
          value={models}
          placeholder="用逗号或空格隔开，比如 qwen-plus qwen-vl-max"
          onChange={(e) => setModels(e.target.value)}
        />
      </label>
      <div className="acts">
        {err && <span className="err">{err}</span>}
        <button className="btn txt sm" type="button" onClick={() => setOpen(false)}>
          取消
        </button>
        <button className="btn sec sm" type="submit">
          添加
        </button>
      </div>
    </form>
  );
}
