/** 模型槽位：不同的活交给不同的模型，每个槽位可以选任意已配置的提供商。 */
export const SLOTS = [
  { id: "main", label: "主模型", hint: "学习会话：讲解、出题、判分" },
  { id: "cheap", label: "便宜模型", hint: "题目归类、评难度这类批量任务" },
  { id: "vision", label: "视觉模型", hint: "识别手写和照片、定位插图" },
  { id: "notes", label: "笔记整理", hint: "把会话整理成笔记" },
] as const;

export type SlotId = (typeof SLOTS)[number]["id"];

/** 思考等级（模型回答前先想多久）。每个模型支持的档位不同，见 ProviderInfo.models[].thinking */
export const THINKING_LEVELS = [
  { id: "off", label: "不思考" },
  { id: "minimal", label: "最少" },
  { id: "low", label: "低" },
  { id: "medium", label: "中" },
  { id: "high", label: "高" },
  { id: "xhigh", label: "很高" },
  { id: "max", label: "最高" },
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number]["id"];

export interface ModelRef {
  provider: string;
  model: string;
  /** 思考等级；不设就用模型自己的默认 */
  thinking?: ThinkingLevel;
}

export type SlotConfig = Partial<Record<SlotId, ModelRef>>;

/** 用户自己加的 OpenAI 兼容接口（通义、Kimi、本地模型……）。DeepSeek 是内置的，不用加。 */
export interface CompatibleProviderConfig {
  /** 内部 id，统一以 custom- 开头 */
  id: string;
  name: string;
  baseUrl: string;
  models: {
    id: string;
    name?: string;
    vision?: boolean;
    reasoning?: boolean;
    contextWindow?: number;
  }[];
}

/** 加自定义接口时可以一键填好的地址。模型名各家常改，留给用户填。 */
export const COMPATIBLE_PRESETS = [
  { name: "通义千问（阿里云百炼）", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  { name: "Kimi（月之暗面）", baseUrl: "https://api.moonshot.cn/v1" },
  { name: "智谱", baseUrl: "https://open.bigmodel.cn/api/paas/v4" },
] as const;

export type AuthMethod = "chatgpt" | "api_key";

export interface ProviderInfo {
  id: string;
  name: string;
  /** 这个提供商能用哪些方式登录 */
  methods: AuthMethod[];
  /** 现在用什么方式配置好了；没配置是 undefined */
  configured?: AuthMethod;
  custom: boolean;
  /** thinking：这个模型支持的思考等级（只有 off 就是不能思考） */
  models: {
    id: string;
    name: string;
    vision: boolean;
    thinking: ThinkingLevel[];
    /** 自定义接口手动填的窗口，未填写则省略。 */
    contextWindow?: number;
  }[];
}

/** pi-ai 把未缓存输入、缓存读、缓存写分开计数。 */
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type ModelPurpose =
  | "session"
  | "branch"
  | "compaction"
  | "notes"
  | "solution"
  | "typo-fix"
  | "grade"
  | "diagnose"
  | "mistake_diagnose"
  | "english_review"
  | "english_drill"
  | "ocr";

/** 推给前端的流式事件 */
export type ChatEvent =
  | { type: "tool_start"; name: string | undefined }
  | { type: "tool_items"; count: number; complete: boolean }
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | { type: "done"; usage: TokenUsage }
  | { type: "error"; message: string; contextOverflow?: boolean };

/** 「测试连接」的结果 */
export interface ConnectionTest {
  ok: boolean;
  /** 用哪个模型测的 */
  model?: string;
  /** 用时（毫秒） */
  ms?: number;
  error?: string;
}
