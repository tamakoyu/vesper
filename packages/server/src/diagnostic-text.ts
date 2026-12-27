// 只留代码位置。异常首行和续行可能含原始请求、正文。
export function diagnosticStack(lines: string[]) {
  const frames: string[] = [];
  for (const line of lines) {
    const match =
      /(?:^|[\\/@ (])([\w.-]{1,100}\.[cm]?[jt]sx?)(?:[?#][^\s)]*)?:(\d+):(\d+)\)?$/.exec(
        line.trim(),
      );
    if (match) frames.push(`${diagnosticText(match[1] ?? "")}:${match[2]}:${match[3]}`);
    if (frames.length === 8) break;
  }
  return frames;
}

function locationLabel(raw: string) {
  if (/^\w+:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      return /^https?:$|^wss?:$/.test(url.protocol) &&
        url.hostname.includes(".") &&
        !url.hostname.endsWith(".local") &&
        !/^\d+(?:\.\d+){3}$/.test(url.hostname)
        ? url.origin
        : "…";
    } catch {
      return "…";
    }
  }
  const parts = raw.split(/[\\/]/);
  const home = /^(?:[a-z]:)?[\\/](?:users|home)[\\/]/i.test(raw);
  if (home && parts.length <= 3) return "~";
  const file = parts.at(-1) ?? "";
  return (
    (home || raw.startsWith("~/") ? "~/" : "") +
    (/\.[\w-]{1,12}(?::\d+)*$/.test(file) && !/\.md\b/i.test(file) ? file : "…")
  );
}

export function diagnosticText(value: string) {
  return value
    .slice(0, 4096)
    .replace(/[\r\n][\s\S]*/, "…")
    .replace(/["'“‘`「『《].*$/u, "…")
    .replace(/\b\w+:\/\/[^\s<>()]+/gi, locationLabel)
    .replace(/[\w.+-]+@[\w.-]+/g, "…")
    .replace(/(?:[a-z]:)?[\\/](?:users|home)[\\/][^\\/,，;；()<>:]+$/i, "~")
    .replace(
      /(?:\b(?:user(?:[_ -]?name)?|device(?:[_ -]?name)?|hostname|vault(?:[_ -]?path)?|authorization|cookie)\b\s*[:=]|(?:用户名|设备名|笔记库)\s*[:：=]?)[^,;，；]*/gi,
      "…",
    )
    .replace(/\b(?:data|obsidian):\S+/gi, "…")
    .replace(
      /(?:\bBearer\s+|sk-)[^\s,;，；]+|(?:\b(?:[\w-]*(?:token|secret|password|credential|api[_ -]?key|[_-]key)|key)\b|令牌|密钥|密码)\s*[:：=]?\s*[^\s,;，；]+/gi,
      "…",
    )
    .replace(
      /\b\w+:\/\/[^\s<>()]+|(?:[a-z]:[\\/]|~?[\\/]{1,2})(?:[^\\/\r\n,，;；()<>:]*[\\/])*[^\\/\s,，;；()<>]*/gi,
      locationLabel,
    )
    .replace(
      /\b[\w.-]+\.local\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|\[?(?:[\da-f]{0,4}:){2,}[\da-f:]*(?:%\w+)?\]?/gi,
      "…",
    )
    .replace(/[\w-]{24,}|\beyJ[\w.-]+|\?\S+/g, "…")
    .slice(0, 200);
}
export function validVersion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^(?:unknown|\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc|dev)[.\d-]*)?)$/.test(value)
  );
}

const pages = new Set([
  "/",
  "/plan",
  "/pair",
  "/re-pair",
  "/onboarding",
  "/settings",
  "/bank",
  "/practice",
  "/mistakes",
  "/special",
  "/sky",
  "/notes",
]);
export function pageTemplate(path: string) {
  const page = path.split(/[?#]/, 1)[0] ?? "";
  if (pages.has(page)) return page;
  if (/^\/session(?:\/|$)/.test(page)) return "/session/{-$id}";
  if (page.startsWith("/practice/")) return "/practice/$id";
  if (page.startsWith("/review/")) return "/review/$week";
  return "/";
}

export function errorFields(
  name: string,
  message: string,
  lines: string[],
  status?: number,
  model = false,
) {
  const category = /^[a-zA-Z][a-zA-Z0-9]{0,40}(?:Error|Exception)$/.test(name) ? name : "Error";
  const http =
    status && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
  const sensitive =
    model ||
    /(?:model|openai|anthropic|deepseek|chatgpt|prompt|completion|模型)/i.test(
      `${name} ${message}`,
    );
  const text = diagnosticText(message);
  // 业务异常可能直接把内容拼入消息，不保存这类自由文本。
  const privateText =
    /(?:题[目干面]|答案|作答|笔迹|笔记|消息|对话|回复|请求体|响应体|正文|用户输入|LaTeX|KaTeX|Markdown|\.md\b|\b(?:SELECT|INSERT INTO|UPDATE|DELETE FROM)\s|\b(?:question|answer|stem|notes?|payload|messages?|content|body|response|conversation|input|output|strokes?)\s*[:=]|[[{])/i.test(
      message,
    );
  return {
    name: sensitive ? "ModelError" : category,
    message: sensitive ? (http ? `HTTP ${http}` : "模型错误") : privateText ? "…" : text,
    stack: sensitive ? [] : diagnosticStack(lines),
    ...(http ? { status: http } : {}),
  };
}
