export interface NoteTrace {
  status: "hit" | "partial" | "miss" | "repeat" | "error";
  sources: { path: string; section: string }[];
  query?: string;
}
const object = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x);
const string = (x: unknown) => (typeof x === "string" ? x : "");

/** 历史存的是序列化 output，流式事件直接传工具返回。只投影可显示的字段。 */
export function noteTrace(name: string, input: unknown, result: unknown): NoteTrace | undefined {
  if (!/^(?:kaoyan_)?notes_(?:read|search)$/.test(name)) return;
  const args = object(input) ? input : {};
  const query = string(args.query);
  const sources: NoteTrace["sources"] = [];
  const trace = (status: NoteTrace["status"]): NoteTrace => ({
    status,
    sources,
    ...(query ? { query } : {}),
  });
  if (object(result) && result.isError === true) return trace("error");
  let data = object(result) && "output" in result ? result.output : result;
  if (typeof data === "string") {
    if (/^【没有结果】/.test(data)) return trace("miss");
    if (/^(已读过，沿用|本回合已查过相同参数|直接按现有材料讲解，不再查询)/.test(data))
      return trace("repeat");
    if (/^【(?:参数错误|版本过期|不允许|证据不足|读取失败|错误)】/.test(data))
      return trace("error");
    try {
      data = JSON.parse(data);
    } catch {
      return;
    }
  }
  if (
    object(data) &&
    (data.status === "miss" || data.status === "error" || data.status === "repeat")
  )
    return trace(data.status);
  const rows = Array.isArray(data)
    ? data
    : object(data) && Array.isArray(data.blocks)
      ? data.blocks
      : object(data) && ("正文" in data || "目录和标记" in data || "snippet" in data)
        ? [data]
        : undefined;
  if (!rows) return;
  if (!rows.length) return trace("miss");
  for (const row of rows) {
    if (!object(row)) return;
    const path = string(row.path) || string(args.path);
    if (!path) return;
    const hit = Array.isArray(row.命中) ? row.命中[0] : null;
    const section =
      string(row.section) || string(args.heading) || (Array.isArray(hit) ? string(hit[1]) : "");
    if (!sources.some((x) => x.path === path && x.section === section))
      sources.push({ path, section });
  }
  return trace(
    object(data) && (data.status === "partial" || typeof data.nextOffset === "number")
      ? "partial"
      : "hit",
  );
}
