import { QueryClient, useQuery } from "@tanstack/react-query";
import { type Appearance, DEFAULT_APPEARANCE, normalizeAppearance } from "@vesper/core";
import type {
  CompatibleProviderConfig,
  ModelRef,
  ProviderInfo,
  SLOTS,
  SlotConfig,
} from "@vesper/models";
import type { ChatMessage, SessionSummary, UsageDetail, UsageGroup } from "@vesper/server";
import { api, socket } from "./api.ts";

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, refetchOnWindowFocus: false, retry: 1 } },
});

// 服务端广播变化时，让对应的数据重新拉一次
socket.on((m) => {
  if (m.type === "sessions.changed") queryClient.invalidateQueries({ queryKey: ["sessions"] });
  if (m.type === "models.changed") queryClient.invalidateQueries({ queryKey: ["models"] });
  if (m.type === "appearance.changed") queryClient.invalidateQueries({ queryKey: ["appearance"] });
});

export interface ModelsInfo {
  slotDefs: typeof SLOTS;
  slots: SlotConfig;
  providers: ProviderInfo[];
  /** 保存的登录读不出来的原因（系统钥匙串不让读等） */
  secretsError?: string | null;
  presets: readonly { name: string; baseUrl: string }[];
}

export const useModels = () =>
  useQuery({ queryKey: ["models"], queryFn: () => api<ModelsInfo>("/api/models") });

export const useUsage = (days: number) =>
  useQuery({
    queryKey: ["usage", days],
    queryFn: () => api<UsageGroup[]>(`/api/usage?days=${days}`),
  });

export const useMainSessionUsage = (id: string | undefined) =>
  useQuery({
    queryKey: ["usage", "session", id],
    queryFn: async () =>
      (
        await api<UsageDetail[]>(`/api/usage/session/${encodeURIComponent(id ?? "")}?latest=main`)
      )[0] ?? null,
    enabled: !!id,
  });

export const useSessions = () =>
  useQuery({ queryKey: ["sessions"], queryFn: () => api<SessionSummary[]>("/api/sessions") });

export const useMessages = (id: string | undefined) =>
  useQuery({
    queryKey: ["messages", id],
    queryFn: () => api<ChatMessage[]>(`/api/sessions/${id}/messages`),
    enabled: !!id,
  });

const APPEARANCE_CACHE = "vesper-appearance";

/** 上次的外观存一份在本地，启动时先用它，避免闪一下默认配色 */
export function cachedAppearance(): Appearance {
  try {
    const raw = localStorage.getItem(APPEARANCE_CACHE);
    // 旧版本存的是五套配色模板 + 明暗，读出来要换成现在的主题
    if (raw) return normalizeAppearance(JSON.parse(raw));
  } catch {}
  return DEFAULT_APPEARANCE;
}

export const useAppearance = () =>
  useQuery({
    queryKey: ["appearance"],
    queryFn: async () => {
      const a = await api<Appearance>("/api/appearance");
      try {
        localStorage.setItem(APPEARANCE_CACHE, JSON.stringify(a));
      } catch {}
      return a;
    },
    placeholderData: cachedAppearance,
  });

export const saveAppearance = (a: Appearance) =>
  api<Appearance>("/api/appearance", { method: "PUT", body: a });
export const saveSlots = (slots: Record<string, ModelRef | null>) =>
  api<SlotConfig>("/api/models/slots", { method: "PUT", body: slots });
export const saveApiKey = (provider: string, key: string) =>
  api(`/api/models/providers/${provider}/key`, { method: "PUT", body: { key } });
export const removeCredential = (provider: string) =>
  api(`/api/models/providers/${provider}/credential`, { method: "DELETE" });
export const addCompatible = (cfg: Omit<CompatibleProviderConfig, "id">) =>
  api<CompatibleProviderConfig>("/api/models/compatible", { method: "POST", body: cfg });
export const discoverCompatible = (baseUrl: string, key: string) =>
  api<{ models: { id: string; vision: boolean; reasoning: boolean }[] }>(
    "/api/models/compatible/discover",
    { method: "POST", body: { baseUrl, key } },
  );
export const setModelCaps = (
  provider: string,
  model: string,
  caps: { vision?: boolean; reasoning?: boolean },
) =>
  api(`/api/models/compatible/${provider}/models`, {
    method: "PATCH",
    body: { model, ...caps },
  });
export const removeCompatible = (id: string) =>
  api(`/api/models/compatible/${id}`, { method: "DELETE" });
