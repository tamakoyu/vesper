import { useQuery } from "@tanstack/react-query";
import type { VaultInfo, VaultPreview, VaultSelection } from "@vesper/server";
import { useState } from "react";
import { api } from "./api.ts";
import { notesChanged } from "./notes-draft.ts";
import { queryClient } from "./queries.ts";
import { FolderPicker } from "./setup-controls.tsx";

const settingsPath = "/api/notes/settings";
const settingsKey = ["notes-settings"];
const choices = [
  { id: "new", label: "新建笔记库" },
  { id: "folder", label: "用已有文件夹" },
  { id: "detected", label: "检测到的 Obsidian 仓库" },
] as const;

interface VaultDraft {
  choice?: (typeof choices)[number]["id"];
  parentDir?: string;
  name?: string;
  folder?: string;
  detected?: string;
}

export function useVaultPicker(enabled = true, preselectCurrent = false) {
  const settings = useQuery({
    queryKey: settingsKey,
    queryFn: ({ signal }) => api<VaultInfo>(settingsPath, { signal }),
    enabled,
  });
  const [draft, setDraft] = useState<VaultDraft>({});
  const change = (patch: VaultDraft) => setDraft((current) => ({ ...current, ...patch }));
  const { data } = settings;
  const detectedVaults = data?.detectedVaults ?? [];
  const choice = draft.choice ?? (preselectCurrent && data?.ok ? "folder" : undefined);
  const parentDir = draft.parentDir ?? data?.defaultVaultParent ?? "";
  const name = draft.name ?? data?.defaultVaultName ?? "";
  const folder = draft.folder ?? data?.vaultPath ?? "";
  const detected =
    draft.detected ??
    (data?.vaultPath && detectedVaults.includes(data.vaultPath) ? data.vaultPath : "");

  let selection: VaultSelection | undefined;
  if (data && choice === "new" && parentDir.trim()) {
    selection = {
      create: true,
      name,
      ...(parentDir !== data.defaultVaultParent && { parentDir }),
    };
  } else if (choice === "folder" && folder.trim()) {
    selection = { vaultPath: folder };
  } else if (choice === "detected" && detectedVaults.includes(detected)) {
    selection = { vaultPath: detected };
  }
  const preview = useQuery({
    queryKey: ["notes-vault-preview", selection],
    queryFn: ({ signal }) =>
      api<VaultPreview>(`${settingsPath}/preview`, { method: "POST", body: selection, signal }),
    enabled: enabled && !!selection,
    retry: false,
  });
  const canSave = !!selection && preview.isSuccess && !preview.isFetching;

  async function save() {
    if (!selection || !canSave) throw new Error("请选择可用的笔记库");
    const value = await api<VaultInfo>(settingsPath, { method: "PUT", body: selection });
    queryClient.setQueryData(settingsKey, value);
    void notesChanged();
    if (!value.ok) throw new Error(value.error ?? "读不到笔记库");
    setDraft({});
    void queryClient.invalidateQueries({ queryKey: ["notes-vault-preview"] });
    return value;
  }

  return { settings, choice, change, parentDir, name, folder, detected, preview, canSave, save };
}

function VaultStatus({ data }: { data: VaultInfo }) {
  if (!data.vaultPath) return <p className="test">尚未设置笔记库</p>;
  return (
    <div>
      <p className="test setup-path">当前笔记库 · {data.vaultPath}</p>
      {data.ok ? (
        <p className="test ok" role="status">
          ✓ {data.obsidian && "Obsidian 仓库 · "}
          {data.notes} 篇笔记{data.hasSpec && " · 有《笔记格式规范》"}
        </p>
      ) : (
        <p className="test bad setup-path" role="alert">
          {data.error}
        </p>
      )}
    </div>
  );
}

export function VaultPicker({
  picker,
  disabled,
  showCurrent = false,
}: {
  picker: ReturnType<typeof useVaultPicker>;
  disabled: boolean;
  showCurrent?: boolean;
}) {
  const { settings, choice, change, parentDir, name, folder, detected, preview } = picker;
  const { data } = settings;
  const native = !!window.vesper?.chooseFolder;

  return (
    <div className="wiz-pick setup-vault-picker">
      {settings.isPending && (
        <p className="test" role="status">
          正在查找笔记库…
        </p>
      )}
      {settings.isError && (
        <div>
          <p className="test bad setup-path" role="alert">
            {settings.error.message}
          </p>
          <button
            className="btn txt sm"
            type="button"
            disabled={settings.isFetching}
            onClick={() => void settings.refetch()}
          >
            重试
          </button>
        </div>
      )}
      {data && (
        <>
          {showCurrent && <VaultStatus data={data} />}
          {choices.map(({ id, label }) =>
            id === "detected" && !data.detectedVaults.length ? null : (
              <button
                key={id}
                className="opt"
                type="button"
                aria-pressed={choice === id}
                onClick={() => change({ choice: id })}
                disabled={disabled}
              >
                <span className="wiz-radio" aria-hidden="true" />
                <b>{label}</b>
              </button>
            ),
          )}
          {choice && (
            <div className="wiz-more">
              {choice === "new" && (
                <>
                  {native && <p className="test setup-path">上级文件夹 · {parentDir}</p>}
                  <FolderPicker
                    key="parent"
                    label="上级文件夹"
                    buttonLabel="更改位置"
                    value={parentDir}
                    onChange={(parentDir) => change({ parentDir })}
                    disabled={disabled}
                    showLabel
                  />
                  <label className="setup-folder-field">
                    文件夹名
                    <input
                      className="input"
                      value={name}
                      spellCheck={false}
                      disabled={disabled}
                      onChange={(event) => change({ name: event.target.value })}
                    />
                  </label>
                </>
              )}
              {choice === "folder" && (
                <>
                  {native && folder && <p className="test setup-path">{folder}</p>}
                  <FolderPicker
                    key="folder"
                    label="笔记库文件夹"
                    value={folder}
                    onChange={(folder) => change({ folder })}
                    disabled={disabled}
                    showLabel
                  />
                </>
              )}
              {choice === "detected" && (
                <div className="setup-vaults">
                  {data.detectedVaults.map((path) => (
                    <button
                      key={path}
                      type="button"
                      className="chip"
                      aria-pressed={detected === path}
                      disabled={disabled}
                      onClick={() => change({ detected: path })}
                    >
                      {path}
                    </button>
                  ))}
                </div>
              )}
              {preview.isFetching ? (
                <p className="test" role="status">
                  正在检查文件夹…
                </p>
              ) : preview.isError ? (
                <p className="test bad setup-path" role="alert">
                  {preview.error.message}
                </p>
              ) : (
                preview.data?.exists && (
                  <p className="test ok" role="status">
                    ✓ {choice === "new" && "文件夹已存在，将直接使用"}
                    {preview.data.obsidian &&
                      (choice === "new" ? " · Obsidian 仓库" : "Obsidian 仓库")}
                    {choice !== "new" && !preview.data.obsidian && "文件夹可用"}
                  </p>
                )
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
