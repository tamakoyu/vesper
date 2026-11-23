import { type Appearance, THEMES } from "@vesper/core";
import type { ProviderInfo, SlotId } from "@vesper/models";
import { useEffect, useState } from "react";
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
    </div>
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

      <h3 className="sub-h">槽位</h3>
      <div className="list">
        {data.slotDefs.map((s) => {
          const cur = data.slots[s.id as SlotId];
          const value = cur ? `${cur.provider}::${cur.model}` : "";
          return (
            <div key={s.id} className="row">
              <div>
                <div className="a">{s.label}</div>
                <div className="b">{s.hint}</div>
              </div>
              <select
                className="select"
                aria-label={s.label}
                value={value}
                disabled={ready.length === 0}
                onChange={async (e) => {
                  const [provider, model] = e.target.value.split("::");
                  await saveSlots({ [s.id]: provider && model ? { provider, model } : null });
                  queryClient.invalidateQueries({ queryKey: ["models"] });
                }}
              >
                <option value="">{ready.length ? "未选择" : "先在下面配置一个提供商"}</option>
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

function ProviderRow({ p }: { p: ProviderInfo }) {
  const [keyOpen, setKeyOpen] = useState(false);
  const [key, setKey] = useState("");
  const [err, setErr] = useState("");
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["models"] });

  const submitKey = async () => {
    setErr("");
    try {
      await saveApiKey(p.id, key);
      setKey("");
      setKeyOpen(false);
      refresh();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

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
        {p.id !== "faux" && !p.configured && p.methods.includes("chatgpt") && <ChatGPTLogin />}
        {p.id !== "faux" && p.methods.includes("api_key") && !keyOpen && (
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
  | { step: "waiting"; url?: string; message?: string }
  | { step: "code"; message: string }
  | { step: "error"; message: string };

function ChatGPTLogin() {
  const [s, setS] = useState<LoginState>({ step: "idle" });
  const [code, setCode] = useState("");

  useEffect(
    () =>
      socket.on((m) => {
        if (m.type !== "login.event") return;
        const e = m.event;
        if (e.type === "auth_url")
          setS((x) => ({
            step: "waiting",
            url: e.url,
            ...(x.step === "waiting" && x.message ? { message: x.message } : {}),
          }));
        else if (e.type === "progress")
          setS((x) => ({
            ...(x.step === "waiting" ? x : {}),
            step: "waiting",
            message: e.message,
          }));
        else if (e.type === "need_code") setS({ step: "code", message: e.message });
        else if (e.type === "done") setS({ step: "idle" });
        else if (e.type === "error") setS({ step: "error", message: e.message });
      }),
    [],
  );

  const start = async () => {
    setS({ step: "waiting" });
    try {
      await api("/api/models/chatgpt/login", { method: "POST" });
    } catch (e) {
      setS({ step: "error", message: (e as Error).message });
    }
  };

  if (s.step === "idle" || s.step === "error")
    return (
      <>
        {s.step === "error" && <span className="err">{s.message}</span>}
        <button className="btn sec sm" type="button" onClick={start}>
          用 ChatGPT 登录
        </button>
      </>
    );

  return (
    <div className="login-box">
      {s.step === "waiting" && (
        <span className="faint">
          已在浏览器里打开登录页，登录完会自动回到这里。
          {s.url && (
            <>
              {" "}
              <a className="link" href={s.url} target="_blank" rel="noreferrer">
                没打开？点这里
              </a>
            </>
          )}
        </span>
      )}
      {s.step === "code" && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            await api("/api/models/chatgpt/code", { method: "POST", body: { code } });
            setCode("");
            setS({ step: "waiting" });
          }}
        >
          <span className="faint">如果浏览器没有自动跳回，把地址栏里的完整网址粘贴到这里：</span>
          <input
            className="input"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            aria-label="回调网址"
          />
          <button className="btn sec sm" type="submit" disabled={!code.trim()}>
            提交
          </button>
        </form>
      )}
      <button
        className="btn txt sm"
        type="button"
        onClick={() => api("/api/models/chatgpt/cancel", { method: "POST" })}
      >
        取消
      </button>
    </div>
  );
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
