import { QueryClient, useQuery } from "@tanstack/react-query";
import type { LessonLink, UnfinishedRoute } from "@vesper/agent";
import {
  type Appearance,
  DEFAULT_APPEARANCE,
  normalizeAppearance,
  type StudySetup,
} from "@vesper/core";
import type {
  CompatibleProviderConfig,
  ModelRef,
  ProviderInfo,
  Quota,
  SLOTS,
  SlotConfig,
} from "@vesper/models";
import type {
  ChatMessage,
  OnboardingStatus,
  SessionSummary,
  SessionUsageSummary,
  UsageGroup,
} from "@vesper/server";
import { api, socket } from "./api.ts";

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, refetchOnWindowFocus: false, retry: 1 } },
});

// 服务端广播变化时，让对应的数据重新拉一次
socket.on((m) => {
  if (m.type === "sessions.changed") queryClient.invalidateQueries({ queryKey: ["sessions"] });
  if (m.type === "models.changed") {
    queryClient.invalidateQueries({ queryKey: ["models"] });
    queryClient.invalidateQueries({ queryKey: ["usage", "session"] });
  }
  if (m.type === "session.changed" || m.type === "sessions.changed" || m.type === "hello")
    queryClient.invalidateQueries({ queryKey: ["routes"] });
  if (m.type === "session.changed") {
    queryClient.invalidateQueries({ queryKey: ["session", m.sessionId] }, { cancelRefetch: false });
    queryClient.invalidateQueries({ queryKey: ["messages", m.sessionId] });
    queryClient.invalidateQueries({ queryKey: ["usage", "session", m.sessionId] });
  }
  if (m.type === "study-timer.changed")
    queryClient.setQueryData(["study-timer"], { enabled: m.enabled });
  if (m.type === "hello") queryClient.invalidateQueries({ queryKey: ["study-timer"] });
  if (m.type === "appearance.changed") queryClient.invalidateQueries({ queryKey: ["appearance"] });
  if (m.type === "study-setup.changed" || m.type === "hello")
    queryClient.invalidateQueries({ queryKey: ["study-setup"] });
});

export interface ModelsInfo {
  slotDefs: typeof SLOTS;
  slots: SlotConfig;
  providers: ProviderInfo[];
  /** 保存的登录读不出来的原因（系统钥匙串不让读等） */
  secretsError?: string | null;
  presets: readonly { name: string; baseUrl: string }[];
}

export const useModels = (enabled = true) =>
  useQuery({ queryKey: ["models"], queryFn: () => api<ModelsInfo>("/api/models"), enabled });

export const useUsage = (days: number) =>
  useQuery({
    queryKey: ["usage", days],
    queryFn: () => api<UsageGroup[]>(`/api/usage?days=${days}`),
  });

/** 这段会话的用量汇总（上下文圆圈用） */
export const useSessionUsage = (id: string | undefined) =>
  useQuery({
    queryKey: ["usage", "session", id, "summary"],
    queryFn: () =>
      api<SessionUsageSummary>(`/api/usage/session/${encodeURIComponent(id ?? "")}/summary`),
    enabled: !!id,
  });

/** ChatGPT 订阅额度；refresh 时去查一次（只读，不扣额度） */
export const useQuota = (enabled: boolean, refresh: boolean) =>
  useQuery({
    queryKey: ["usage", "quota", refresh],
    queryFn: () => api<Quota | null>(`/api/usage/quota${refresh ? "?refresh=1" : ""}`),
    enabled,
    staleTime: refresh ? 60_000 : 0,
  });

export const useSessions = (enabled = true) =>
  useQuery({
    queryKey: ["sessions"],
    queryFn: () => api<SessionSummary[]>("/api/sessions"),
    enabled,
  });

/** 会话计时开没开 */
export const useTimerSetting = () =>
  useQuery({
    queryKey: ["study-timer"],
    queryFn: () => api<{ enabled: boolean }>("/api/study-timer"),
  });

export const useUnfinishedRoutes = () => {
  const lessons = useQuery({
    queryKey: ["routes", "lessons"],
    queryFn: () => api<LessonLink[]>("/api/lessons"),
    refetchOnMount: "always",
  });
  const routes = useQuery({
    queryKey: ["routes"],
    queryFn: () => api<UnfinishedRoute[]>("/api/routes"),
    refetchOnMount: "always",
  });

  return { ...routes, lessons };
};
export const useRecentStudySetup = () =>
  useQuery({
    queryKey: ["study-setup"],
    queryFn: () => api<{ setup?: StudySetup | null }>("/api/study-setup"),
  });

export const useMessages = (id: string | undefined) =>
  useQuery({
    queryKey: ["messages", id],
    queryFn: () => api<ChatMessage[]>(`/api/sessions/${id}/messages`),
    enabled: !!id,
  });

export const onboardingQuery = {
  queryKey: ["onboarding"],
  queryFn: () => api<{ status: OnboardingStatus | null }>("/api/onboarding"),
};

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
  caps: { vision?: boolean; reasoning?: boolean; contextWindow?: number | null },
) =>
  api(`/api/models/compatible/${provider}/models`, {
    method: "PATCH",
    body: { model, ...caps },
  });
export const removeCompatible = (id: string) =>
  api(`/api/models/compatible/${id}`, { method: "DELETE" });
