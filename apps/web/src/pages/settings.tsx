import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type Appearance, THEMES } from "@vesper/core";
import type { ModelPurpose, ProviderInfo, SlotId } from "@vesper/models";
// 只引常量：从包入口引会把模型库整个打进网页
import { THINKING_LEVELS, type ThinkingLevel } from "@vesper/models/types";
import type { ReleaseNotice } from "@vesper/server";
import { type ReactNode, useEffect, useState } from "react";
import { api, isLanClient, token } from "../api.ts";
import { ReturnIcon } from "../icons.tsx";
import {
  ApiKeyForm,
  ChatGPTLoginStatus,
  ConnectionStatus,
  useChatGPTLogin,
  useProviderConnection,
} from "../model-connection.tsx";
import { toast } from "../motion.tsx";
import { PackExport } from "../pack-export.tsx";
import { PackImport } from "../pack-import.tsx";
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
  useTimerSetting,
  useUsage,
} from "../queries.ts";
import {
  DEFAULT_SUBJECTS,
  ExamDateField,
  MomoControls,
  SubjectFields,
  saveStudySetup,
  useStudySetup,
} from "../setup-controls.tsx";
import { Transfer } from "../transfer.tsx";
import { UpdateButton, useCurrentVersion, useRelease } from "../update.tsx";
import { useVaultPicker, VaultPicker } from "../vault-picker.tsx";
import { whatsNew } from "../whats-new.ts";
import { WhatsNewDialog } from "../whats-new-dialog.tsx";
import { IpadSection } from "./ipad-settings.tsx";

/* 设置弹窗（settings-dialog.tsx）里每个分类一页。分类本身的标题由弹窗画，各分区不再画大标题。 */

export function ModelsPanel() {
  return <ModelsSection />;
}
export function UsagePanel() {
  return <UsageSection />;
}
export function AppearancePanel() {
  return <AppearanceSection />;
}
export function StudyPanel() {
  return (
    <>
      <StudySection />
      <TimerSection />
    </>
  );
}
export function NotesPanel() {
  return <NotesSection />;
}
export function IpadPanel() {
  return <IpadSection />;
}
export function MomoPanel() {
  return (
    <section className="sec-block">
      <div className="sec-h">
        <h2>墨墨背单词</h2>
        <p>墨墨里的学习记录算进拾星的词汇分，英语复盘里挑的生词推到墨墨的学习计划。</p>
      </div>
      <MomoControls />
    </section>
  );
}
export function DataPanel({ onLeave }: { onLeave?: () => void }) {
  const [exportOpen, setExportOpen] = useState(false);

  return (
    <section className="sec-block">
      <div className="list data-list">
        <Transfer
          renderRow={(actions, details) => (
            <DataRow title="迁移到新设备" description="导出或导入全部学习内容" actions={actions}>
              {details}
            </DataRow>
          )}
        />
        <PackImport
          renderRow={(actions, details) => (
            <DataRow
              title="题库包"
              description="导入或导出 .vpack 文件"
              actions={
                <>
                  {actions}
                  <button
                    className="btn sec sm"
                    type="button"
                    aria-expanded={exportOpen}
                    onClick={() => setExportOpen((open) => !open)}
                  >
                    导出
                  </button>
                </>
              }
            >
              {details}
              {exportOpen && (
                <div>
                  <PackExport />
                </div>
              )}
            </DataRow>
          )}
        />
        <VersionRow />
        {!isLanClient && (
          <DataRow
            title="诊断记录"
            description="最近 7 天的手写和报错记录，不含题目和笔迹"
            actions={
              <a
                className="btn sec sm"
                href={`/api/diagnostics/export?token=${encodeURIComponent(token)}`}
                download
              >
                导出
              </a>
            }
          />
        )}
        <DataRow
          title="首次启动向导"
          description="重新配置初始选项"
          actions={
            <Link
              className="btn sec sm"
              to="/onboarding"
              onClick={onLeave}
              aria-label="重新运行首次启动向导"
            >
              重新运行
            </Link>
          }
        />
      </div>
    </section>
  );
}

/** 当前版本和「检查更新」：马上去 GitHub 查，不等每天一次的自动检查；有新版本就在这里直接更新 */
function VersionRow() {
  const current = useCurrentVersion();
  const release = useRelease();
  const [upToDate, setUpToDate] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const history = whatsNew.filter(({ items }) => items.length > 0);
  const newest = history[0];
  const check = useMutation({
    mutationFn: () =>
      api<{ current: string; latest: ReleaseNotice | null }>("/api/release/check", {
        method: "POST",
      }),
    onSuccess: (result) => {
      queryClient.setQueryData(["release"], result.latest);
      setUpToDate(!result.latest);
    },
    onError: (error) => toast(error.message),
  });
  const version = current.data?.current;
  if (!version) return null;
  const latest = release.data;
  return (
    <>
      <DataRow
        title="版本"
        description={
          latest
            ? `${version} · 新版本 ${latest.version}`
            : upToDate
              ? `${version} · 已是最新`
              : version
        }
        actions={
          <>
            {newest && (
              <button
                className="btn txt sm whats-new-link"
                type="button"
                aria-haspopup="dialog"
                onClick={() => setHistoryOpen(true)}
              >
                更新介绍
              </button>
            )}
            {window.vesper &&
              (latest ? (
                <UpdateButton />
              ) : (
                <button
                  className="btn sec sm"
                  type="button"
                  aria-disabled={check.isPending || undefined}
                  onClick={() => !check.isPending && check.mutate()}
                >
                  {check.isPending ? "检查中…" : "检查更新"}
                </button>
              ))}
          </>
        }
      />
      {historyOpen && newest && (
        <WhatsNewDialog
          version={newest.version}
          releases={history}
          onClose={() => setHistoryOpen(false)}
        />
      )}
    </>
  );
}

function DataRow({
  title,
  description,
  actions,
  children,
}: {
  title: string;
  description: string;
  actions: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="row">
      <div>
        <div className="a">{title}</div>
        <div className="b">{description}</div>
      </div>
      <div className="data-row-actions">{actions}</div>
      <div className="data-row-details">{children}</div>
    </div>
  );
}

function NotesSection() {
  const picker = useVaultPicker();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  async function save() {
    if (!picker.canSave || saving) return;
    setSaving(true);
    setError("");
    try {
      await picker.save();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="sec-block setup-vault-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <VaultPicker picker={picker} disabled={saving} showCurrent />
      {picker.settings.data && (
        <button className="btn pri" type="submit" disabled={!picker.canSave || saving}>
          保存
        </button>
      )}
      {saving && (
        <p className="test" role="status">
          保存中…
        </p>
      )}
      {error && (
        <p className="test bad setup-path" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

function StudySection() {
  const study = useStudySetup();
  const [subjects, setSubjects] = useState<typeof DEFAULT_SUBJECTS>();
  const [date, setDate] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  return (
    <section className="sec-block">
      <div className="sec-h">
        <h2>科目与考试日期</h2>
      </div>
      {study.isPending && (
        <p className="test" role="status">
          正在读取考试设置…
        </p>
      )}
      {study.error && (
        <p className="test bad" role="alert">
          {study.error.message}
        </p>
      )}
      {study.data && (
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            setBusy(true);
            setError("");
            try {
              await saveStudySetup({
                subjects: subjects ?? study.data.subjects ?? DEFAULT_SUBJECTS,
                ...(date !== null ? { examDate: date || null } : {}),
              });
              setSubjects(undefined);
              setDate(null);
            } catch (err) {
              setError((err as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <fieldset className="setup-fields" disabled={busy}>
            <SubjectFields
              value={subjects ?? study.data.subjects ?? DEFAULT_SUBJECTS}
              onChange={setSubjects}
            />
            <h3 className="sub-h">考试日期</h3>
            <ExamDateField value={date ?? study.data.examDate ?? ""} onChange={setDate} />
            <button
              type="submit"
              className="btn sec sm"
              disabled={busy || (!subjects && date === null && !!study.data.subjects)}
            >
              {busy ? "保存中…" : "保存"}
            </button>
          </fieldset>
        </form>
      )}
      {error && (
        <p className="test bad" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function TimerSection() {
  const { data } = useTimerSetting();
  if (!data) return null;
  return (
    <section className="sec-block">
      <div className="sec-h">
        <h2>计时</h2>
      </div>
      <label className="opt-row">
        <input
          type="checkbox"
          className="chk"
          checked={data.enabled}
          onChange={(e) => {
            const enabled = e.target.checked;
            queryClient.setQueryData(["study-timer"], { enabled });
            void api("/api/study-timer", { method: "PUT", body: { enabled } }).catch(
              (err: Error) => {
                toast(err.message);
                void queryClient.invalidateQueries({ queryKey: ["study-timer"] });
              },
            );
          }}
        />
        学习会话里计时
      </label>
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
    </section>
  );
}

const PURPOSE_LABELS: Record<ModelPurpose | "unknown", string> = {
  session: "主线会话",
  branch: "支线会话",
  compaction: "会话摘要",
  notes: "整理笔记",
  solution: "生成答案解析",
  "typo-fix": "题面纠错",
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
    </>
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
  const connection = useProviderConnection(p.id);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["models"] });
  const login = useChatGPTLogin(() => {
    void refresh();
    void connection.runTest();
  }, p.methods.includes("chatgpt"));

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
            onClick={connection.runTest}
            disabled={connection.test?.running === true}
          >
            {connection.test?.running ? "测试中…" : "测试连接"}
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
              connection.clearTest();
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
                <ModelContext key={m.contextWindow ?? "default"} model={m} provider={p.id} />
              </div>
            );
          })}
        </div>
      )}

      <ConnectionStatus test={connection.test} />
      <ChatGPTLoginStatus login={login} />
      {keyOpen && (
        <div className="provider-key">
          <ApiKeyForm provider={p.name} connection={connection} onSaved={() => setKeyOpen(false)} />
          <button className="btn txt sm" type="button" onClick={() => setKeyOpen(false)}>
            取消
          </button>
        </div>
      )}
    </div>
  );
}

function ModelContext({
  model,
  provider,
}: {
  model: ProviderInfo["models"][number];
  provider: string;
}) {
  const saved = model.contextWindow?.toString() ?? "";
  const [value, setValue] = useState(saved);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="model-context"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy || value === saved) return;
        setBusy(true);
        try {
          await setModelCaps(provider, model.id, { contextWindow: value ? Number(value) : null });
          await queryClient.invalidateQueries({ queryKey: ["models"] });
          await queryClient.invalidateQueries({ queryKey: ["usage", "session"] });
        } catch (err) {
          toast((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <label>
        上下文
        <span className="model-context-field">
          <input
            className="input"
            type="number"
            min={1}
            step={1}
            value={value}
            aria-label={`${model.name} 上下文（token）`}
            onChange={(e) => setValue(e.target.value)}
          />
          <button
            className="icon-btn"
            type="submit"
            aria-label="保存上下文"
            disabled={busy || value === saved}
          >
            <ReturnIcon />
          </button>
        </span>
        token
      </label>
    </form>
  );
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
