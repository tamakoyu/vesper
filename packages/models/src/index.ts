export { SecretCredentialStore } from "./credentials.ts";
export { classifyModel, type DiscoveredModel, discoverModels } from "./discover.ts";
export { MemorySecretStore, type SecretStore } from "./secrets.ts";
export {
  explainError,
  FAUX_PROVIDER,
  ModelService,
  type ModelServiceOptions,
  type ModelStreamOptions,
} from "./service.ts";
export * from "./types.ts";
export type { ModelTraceRecord, ModelUsageRecord } from "./usage.ts";
