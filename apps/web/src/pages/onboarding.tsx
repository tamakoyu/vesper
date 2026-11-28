import { useNavigate } from "@tanstack/react-router";
import type { OnboardingStatus, SubjectCombination } from "@vesper/server";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import {
  ApiKeyForm,
  ChatGPTLoginStatus,
  ConnectionStatus,
  useChatGPTLogin,
  useProviderConnection,
} from "../model-connection.tsx";
import { PackImport } from "../pack-import.tsx";
import { onboardingQuery, queryClient, saveSlots, useModels } from "../queries.ts";
import {
  DEFAULT_SUBJECTS,
  ExamDateField,
  FolderPicker,
  LearnHarnessImport,
  MomoControls,
  SubjectFields,
  saveStudySetup,
  saveVault,
  useMomo,
  useStudySetup,
  useVaultSettings,
  VaultStatus,
} from "../setup-controls.tsx";
import { BrandMark } from "../shell.tsx";

const STEPS = [
  { name: "科目", title: "考哪几门", settings: "科目与考试日期" },
  { name: "模型", title: "连上一个模型", settings: "模型" },
  { name: "笔记库", title: "笔记放在哪里", settings: "笔记库" },
  { name: "题库", title: "导入题库包", settings: "数据 → 题库包" },
  { name: "日期", title: "哪天考试", settings: "科目与考试日期" },
  { name: "其他", title: "还有这些可以接上", settings: "墨墨背单词 / 数据" },
] as const;

type StepResult = { summary: string } | null;
const complete = STEPS.length;

function Option({
  selected,
  onClick,
  title,
  children,
  disabled = false,
}: {
  selected: boolean;
  onClick: () => void;
  title: string;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      className="opt"
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      disabled={disabled}
    >
      <span className="wiz-radio" aria-hidden="true" />
      <span>
        <b>{title}</b>
        <small>{children}</small>
      </span>
    </button>
  );
}

export function OnboardingPage() {
  const navigate = useNavigate();
  const study = useStudySetup();
  const [step, setStep] = useState(0);
  const [visited, setVisited] = useState(new Set([0]));
  const [results, setResults] = useState<Partial<Record<number, StepResult>>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const body = useRef<HTMLElement>(null);

  const [subjectDraft, setSubjectDraft] = useState<SubjectCombination>();
  const subjects = subjectDraft ?? study.data?.subjects ?? DEFAULT_SUBJECTS;
  const [dateDraft, setDateDraft] = useState<string>();
  const date = dateDraft ?? study.data?.examDate ?? "";

  const models = useModels(visited.has(1));
  const providers = models.data?.providers ?? [];
  const oauth = providers.find((p) => p.methods.includes("chatgpt"));
  const keys = providers.filter((p) => p.methods.includes("api_key") && p.id !== "faux");
  const main = models.data?.slots.main;
  const mainProvider = providers.find((p) => p.id === main?.provider);
  const mainReady =
    !!mainProvider?.configured && mainProvider.models.some((m) => m.id === main?.model);
  const [modelChoice, setModelChoice] = useState<"chatgpt" | "key">();
  const selectedMethod =
    modelChoice ??
    (mainProvider?.configured === "chatgpt"
      ? "chatgpt"
      : mainProvider?.configured === "api_key" && mainProvider.id !== "faux"
        ? "key"
        : undefined);
  const [keyChoice, setKeyChoice] = useState<string>();
  const keyProvider =
    keys.find(
      (p) =>
        p.id ===
        (keyChoice ?? (mainProvider?.configured === "api_key" ? mainProvider.id : "deepseek")),
    ) ?? keys[0];
  const oauthConnection = useProviderConnection(oauth?.id ?? "");
  const keyConnection = useProviderConnection(keyProvider?.id ?? "");
  const login = useChatGPTLogin(() => {
    void queryClient.invalidateQueries({ queryKey: ["models"] });
    void oauthConnection.runTest();
  }, visited.has(1) && !!oauth);
  const chosenProvider =
    selectedMethod === "chatgpt" ? oauth : selectedMethod === "key" ? keyProvider : undefined;
  const test = selectedMethod === "chatgpt" ? oauthConnection.test : keyConnection.test;
  const chosenModel =
    test && !test.running
      ? test.ok
        ? test.model
        : undefined
      : chosenProvider?.id === main?.provider && mainReady
        ? main?.model
        : undefined;
  const modelBusy =
    login.s.step === "waiting" ||
    oauthConnection.test?.running ||
    keyConnection.saving ||
    keyConnection.test?.running;

  const vault = useVaultSettings(visited.has(2));
  const [vaultChoice, setVaultChoice] = useState<"new" | "obsidian">();
  const [vaultDraft, setVaultDraft] = useState<string>();
  const vaultPath = vaultDraft ?? vault.data?.vaultPath ?? "";
  const selectedVault =
    vaultChoice ??
    (vault.data?.ok ? (vaultPath === vault.data.defaultVaultPath ? "new" : "obsidian") : undefined);

  const [pack, setPack] = useState<number>();
  const [packBusy, setPackBusy] = useState(false);
  const momo = useMomo(visited.has(5));
  const [momoBusy, setMomoBusy] = useState(false);
  const [lhImported, setLhImported] = useState(false);
  const [lhBusy, setLhBusy] = useState(false);
  const other = [momo.data?.tokenSet && "墨墨", lhImported && "LearnHarness"]
    .filter(Boolean)
    .join(" · ");

  const busy = saving || !!modelBusy || packBusy || momoBusy || lhBusy;
  const filled = [
    !!study.data,
    !!chosenModel,
    !!vault.data &&
      (selectedVault === "new" || (selectedVault === "obsidian" && !!vaultPath.trim())),
    pack !== undefined,
    !!date && !!study.data,
    !!other,
    true,
  ][step];

  useEffect(() => {
    void step;
    if (body.current) body.current.scrollTop = 0;
    heading.current?.focus({ preventScroll: true });
  }, [step]);

  function go(next: number, result?: StepResult) {
    if (next === step) return;
    setError("");
    setResults((previous) => {
      const entries = { ...previous };
      if (result !== undefined) entries[step] = result;
      if (next === complete)
        STEPS.forEach((_, i) => {
          entries[i] ??= null;
        });
      return entries;
    });
    setVisited((previous) => new Set(previous).add(next));
    setStep(next);
  }

  async function next() {
    if (!filled || busy) return;
    setSaving(true);
    setError("");
    try {
      let summary = "";
      switch (step) {
        case 0:
          await saveStudySetup({ subjects });
          summary = [
            subjects.math,
            subjects.english,
            subjects.professional === "408" && "408",
            subjects.politics && "政治",
          ]
            .filter(Boolean)
            .join(" · ");
          break;
        case 1:
          if (!chosenProvider || !chosenModel) return;
          if (!mainReady) {
            await saveSlots({ main: { provider: chosenProvider.id, model: chosenModel } });
            void queryClient.invalidateQueries({ queryKey: ["models"] });
          }
          summary =
            selectedMethod === "chatgpt" ? chosenProvider.name : `${chosenProvider.name} API Key`;
          break;
        case 2: {
          const info = await saveVault(
            selectedVault === "new" ? { create: true } : { vaultPath: vaultPath.trim() },
          );
          if (!info.ok) throw new Error(info.error ?? "读不到笔记库");
          setVaultDraft(undefined);
          summary = info.vaultPath;
          break;
        }
        case 3:
          summary = `${pack?.toLocaleString()} 题`;
          break;
        case 4:
          await saveStudySetup({ examDate: date });
          setDateDraft(undefined);
          summary = date;
          break;
        case 5:
          summary = other;
          break;
        default: {
          const status = Object.values(results).some(Boolean) ? "completed" : "skipped";
          const value = await api<{ status: OnboardingStatus }>("/api/onboarding", {
            method: "PUT",
            body: { status },
          });
          queryClient.setQueryData(onboardingQuery.queryKey, value);
          await navigate({ to: "/", replace: true });
          return;
        }
      }
      go(step + 1, { summary });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="wiz">
      <header className="wiz-top">
        <div className="brand">
          <BrandMark />
          <b>夕星</b>
        </div>
        <ol className="wiz-steps" aria-label="步骤">
          {STEPS.map(({ name }, i) => {
            const result = results[i];
            const mark = result === undefined ? "" : result ? "✓" : "–";
            return (
              <li key={name}>
                <button
                  type="button"
                  aria-current={step === i ? "step" : undefined}
                  aria-label={mark ? `${name}（${result ? "已完成" : "已跳过"}）` : name}
                  disabled={busy}
                  onClick={() => go(i)}
                >
                  <span className="mark" aria-hidden="true">
                    {mark}
                  </span>
                  <span>{name}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </header>

      <main className="wiz-body" ref={body}>
        <div className="wiz-col page-in">
          <div className="wiz-n">{step === complete ? "完成" : `${step + 1} / ${complete}`}</div>
          <h1 tabIndex={-1} ref={heading}>
            {STEPS[step]?.title ?? "准备好了"}
          </h1>

          {[0, 4].includes(step) && study.isPending && (
            <p className="test" role="status">
              正在读取考试设置…
            </p>
          )}
          {[0, 4].includes(step) && study.error && (
            <p className="test bad" role="alert">
              {study.error.message}
            </p>
          )}
          {step === 0 && study.data && (
            <SubjectFields value={subjects} onChange={setSubjectDraft} />
          )}
          {visited.has(1) && (
            <div hidden={step !== 1}>
              {models.isPending && (
                <p className="test" role="status">
                  正在读取模型设置…
                </p>
              )}
              {models.error && (
                <p className="test bad" role="alert">
                  {models.error.message}
                </p>
              )}
              {models.data?.secretsError && (
                <p className="test bad" role="alert">
                  {models.data.secretsError}
                </p>
              )}
              {models.data && (
                <div className="wiz-pick">
                  <Option
                    selected={selectedMethod === "chatgpt"}
                    onClick={() => setModelChoice("chatgpt")}
                    title="ChatGPT 订阅"
                    disabled={!!modelBusy || !oauth}
                  >
                    用浏览器登录，按订阅额度用
                  </Option>
                  {selectedMethod === "chatgpt" && oauth && (
                    <div className="wiz-more">
                      {oauth.configured ? (
                        <div className="row">
                          <span className="test ok" role="status">
                            ✓ 已登录
                          </span>
                          {!chosenModel && (
                            <button
                              className="btn sec sm"
                              type="button"
                              disabled={!!modelBusy}
                              onClick={oauthConnection.runTest}
                            >
                              测试连接
                            </button>
                          )}
                        </div>
                      ) : (
                        login.s.step !== "waiting" && (
                          <button
                            className="btn sec sm"
                            type="button"
                            disabled={!!modelBusy}
                            onClick={login.start}
                          >
                            在浏览器里登录
                          </button>
                        )
                      )}
                      <ChatGPTLoginStatus login={login} />
                      <ConnectionStatus test={oauthConnection.test} />
                    </div>
                  )}
                  <Option
                    selected={selectedMethod === "key"}
                    onClick={() => setModelChoice("key")}
                    title="API Key"
                    disabled={!!modelBusy || !keys.length}
                  >
                    DeepSeek、OpenAI、Anthropic 等，按用量付费
                  </Option>
                  {selectedMethod === "key" && keyProvider && (
                    <div className="wiz-more">
                      <ApiKeyForm
                        key={keyProvider.id}
                        provider={keyProvider.name}
                        connection={keyConnection}
                        label="连接"
                        disabled={!!modelBusy}
                      >
                        <select
                          className="input"
                          aria-label="提供商"
                          value={keyProvider.id}
                          disabled={!!modelBusy}
                          onChange={(e) => setKeyChoice(e.target.value)}
                        >
                          {keys.map((provider) => (
                            <option key={provider.id} value={provider.id}>
                              {provider.name}
                            </option>
                          ))}
                        </select>
                      </ApiKeyForm>
                      {keyProvider.configured && !chosenModel && (
                        <button
                          className="btn sec sm"
                          type="button"
                          disabled={!!modelBusy}
                          onClick={keyConnection.runTest}
                        >
                          测试已保存的连接
                        </button>
                      )}
                      <ConnectionStatus test={keyConnection.test} />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {step === 2 && (
            <>
              {vault.isPending && (
                <p className="test" role="status">
                  正在查找笔记库…
                </p>
              )}
              {vault.error && (
                <p className="test bad" role="alert">
                  {vault.error.message}
                </p>
              )}
              {vault.data && (
                <div className="wiz-pick">
                  <Option
                    selected={selectedVault === "new"}
                    onClick={() => setVaultChoice("new")}
                    title="新建一个"
                    disabled={saving}
                  >
                    {vault.data.defaultVaultPath}
                  </Option>
                  <Option
                    selected={selectedVault === "obsidian"}
                    onClick={() => {
                      if (vaultPath === vault.data?.defaultVaultPath && selectedVault === "new")
                        setVaultDraft("");
                      setVaultChoice("obsidian");
                    }}
                    title="用已有的 Obsidian 仓库"
                    disabled={saving}
                  >
                    {vault.data.detectedVaults.length
                      ? `在本机找到 ${vault.data.detectedVaults.length} 个`
                      : "选一个文件夹"}
                  </Option>
                  {selectedVault === "obsidian" && (
                    <div className="wiz-more">
                      {vault.data.detectedVaults.length > 0 && (
                        <div className="setup-vaults">
                          {vault.data.detectedVaults.map((path) => (
                            <button
                              key={path}
                              type="button"
                              className="chip"
                              aria-pressed={path === vaultPath}
                              disabled={saving}
                              onClick={() => setVaultDraft(path)}
                            >
                              {path}
                            </button>
                          ))}
                        </div>
                      )}
                      {window.vesper?.chooseFolder &&
                        vaultPath &&
                        !vault.data.detectedVaults.includes(vaultPath) && (
                          <p className="faint setup-path">{vaultPath}</p>
                        )}
                      <FolderPicker
                        label="笔记库文件夹"
                        value={vaultPath}
                        onChange={setVaultDraft}
                        disabled={saving}
                      />
                      {vaultPath === vault.data.vaultPath && <VaultStatus data={vault.data} />}
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {visited.has(3) && (
            <div hidden={step !== 3}>
              <PackImport
                wizard
                onDone={(preview) => setPack(preview.questions)}
                onBusy={setPackBusy}
              />
            </div>
          )}
          {step === 4 && study.data && <ExamDateField value={date} onChange={setDateDraft} />}

          {visited.has(5) && (
            <div className="wiz-other" hidden={step !== 5}>
              <h3>墨墨背单词</h3>
              <MomoControls wizard onBusy={setMomoBusy} disabled={lhBusy} />
              <h3>从 LearnHarness 导入</h3>
              <LearnHarnessImport
                onDone={() => setLhImported(true)}
                onBusy={setLhBusy}
                disabled={momoBusy}
              />
            </div>
          )}

          {step === complete && (
            <ul className="recap">
              {STEPS.map(({ name, settings }, i) => (
                <li key={name}>
                  <span role="img" aria-label={results[i] ? "已完成" : "已跳过"}>
                    {results[i] ? "✓" : "–"}
                  </span>
                  <span className="k">{name}</span>
                  <span className={results[i] ? undefined : "skip"}>
                    {results[i]?.summary ?? `设置 → ${settings}`}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {saving && (
            <p className="test" role="status">
              正在保存…
            </p>
          )}
          {error && (
            <p className="test bad" role="alert">
              {error}
            </p>
          )}
        </div>
      </main>

      <footer className="wiz-foot">
        {step > 0 && (
          <button className="btn txt" type="button" disabled={busy} onClick={() => go(step - 1)}>
            上一步
          </button>
        )}
        <span className="sp" />
        {step < complete && (
          <button
            className={`btn ${filled ? "txt" : "sec"}`}
            type="button"
            disabled={busy}
            onClick={() => go(step + 1, null)}
          >
            跳过
          </button>
        )}
        <button className="btn pri" type="button" disabled={!filled || busy} onClick={next}>
          {step === complete ? "开始" : step === complete - 1 ? "完成" : "下一步"}
        </button>
      </footer>
    </div>
  );
}
