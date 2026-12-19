import { type JsonObject, type Tool, validateToolArguments } from "@earendil-works/pi-ai";

type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  enum?: unknown[];
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  anyOf?: Schema[];
  const?: unknown;
  maxLength?: number;
  minLength?: number;
  additionalProperties?: boolean;
};
class Invalid extends Error {}
function actual(value: unknown) {
  if (value === undefined) return "缺失";
  if (Array.isArray(value)) return `数组（${value.length} 项）`;
  if (typeof value === "object" && value !== null) return "对象";
  return typeof value === "string" ? JSON.stringify(value.slice(0, 60)) : String(value);
}
export function decimalValue(value: unknown) {
  return typeof value === "string" && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())
    ? Number(value)
    : value;
}
function normalize(s: Schema, value: unknown, path: string): unknown {
  const reject = (expected: string): never => {
    throw new Invalid(`${path} 期望${expected}，实际为${actual(value)}`);
  };
  if (s.anyOf) {
    // 图形按 type 选分支，避免尝试其他分支时把数字和文字相互转换。
    const type = (value as { type?: unknown } | null)?.type;
    const variant = s.anyOf.find(
      (v) =>
        type !== undefined &&
        (v.properties?.type?.const === type || v.properties?.type?.enum?.includes(type)),
    );
    if (variant) return normalize(variant, value, path);
    const scalar = s.anyOf.find((v) => v.type === typeof value && v.type !== "object");
    if (scalar) return normalize(scalar, value, path);
    const kinds = s.anyOf.flatMap((v) => v.properties?.type?.enum ?? []);
    if (kinds.length) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return reject("对象");
      throw new Invalid(`${path}.type 期望 ${kinds.join(" / ")}，实际为${actual(type)}`);
    }
    return reject(s.anyOf.map((v) => v.type).join(" / "));
  }
  if (s.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return reject("对象");
    const fields = { ...value } as Record<string, unknown>;
    if (s.additionalProperties === false) {
      for (const key of Object.keys(fields)) {
        if (!Object.hasOwn(s.properties ?? {}, key))
          throw new Invalid(`${path} 期望已声明的字段，实际包含 ${key}`);
      }
    }
    for (const [key, sub] of Object.entries(s.properties ?? {})) {
      const v = fields[key];
      if (v == null && !s.required?.includes(key)) {
        delete fields[key];
        continue;
      }
      fields[key] = normalize(sub, v, path === "参数" ? key : `${path}.${key}`);
    }
    return fields;
  }
  if (s.type === "array") {
    if (!Array.isArray(value)) return reject("数组");
    if (s.maxItems !== undefined && value.length > s.maxItems)
      return reject(`数组最多 ${s.maxItems} 项`);
    if (s.minItems !== undefined && value.length < s.minItems)
      return reject(`数组至少 ${s.minItems} 项`);
    return value.map((item, i) => normalize(s.items ?? {}, item, `${path}[${i}]`));
  }
  if (s.type === "integer" || s.type === "number") {
    const n = decimalValue(value);
    if (
      typeof n !== "number" ||
      !Number.isFinite(n) ||
      (s.type === "integer" && !Number.isSafeInteger(n))
    )
      return reject(s.type === "integer" ? "整数" : "有限数");
    if (s.minimum !== undefined && n < s.minimum) return reject(`不小于 ${s.minimum}`);
    if (s.maximum !== undefined && n > s.maximum) return reject(`不大于 ${s.maximum}`);
    value = n;
  }
  if (s.type === "boolean") {
    if (value === "true" || value === "false") value = value === "true";
    if (typeof value !== "boolean") return reject("布尔值 true / false");
  }
  if (s.enum && !s.enum.includes(value)) return reject(s.enum.join(" / "));
  if (s.type === "string" && typeof value !== "string") return reject("文字");
  if (typeof value === "string" && (s.minLength !== undefined || s.maxLength !== undefined)) {
    const n = Array.from(value).length;
    if (n < (s.minLength ?? 0) || n > (s.maxLength ?? Infinity))
      return reject(`文字长度 ${s.minLength ?? 0}–${s.maxLength ?? "不限"}，实际 ${n} 字`);
  }
  return value;
}

// pi-ai 默认还会把标量包成数组、把数字转成题面。先限制转换，再由已有的校验器核对完整声明。
export function checkInput(
  tool: { name: string; parameters: object; description: string },
  input: unknown,
) {
  try {
    const args = normalize(tool.parameters, input, "参数") as JsonObject;
    validateToolArguments(tool as Tool, {
      type: "toolCall",
      name: tool.name,
      id: "",
      arguments: args,
    });
    return { args };
  } catch (error) {
    const reason =
      error instanceof Invalid
        ? error.message
        : `参数期望符合 ${tool.name} 的结构和长度限制，实际为${actual(input)}`;
    return { error: { isError: true, output: `【参数错误】${reason}` } };
  }
}
