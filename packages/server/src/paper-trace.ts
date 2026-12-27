import { diagnosticText, validVersion } from "./diagnostic-text.ts";

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}

const sizes = new Map<string, number>([
  ["missing", 0],
  ["gap", 1],
  ["visibility", 1],
  ["pointerdown", 3],
  ["mousedown", 3],
  ["mousemove", 1],
  ["mouseup", 1],
  ["mousecancel", 1],
  ["pointermove", 1],
  ["pointerup", 1],
  ["pointercancel", 1],
  ["lostpointercapture", 1],
  ["touchstart", 2],
  ["touchend", 2],
  ["touchcancel", 2],
  ["accept", 1],
  ["resume", 1],
]);
for (const reason of ["busy", "suspend", "size", "button", "error"])
  sizes.set(`reject-${reason}`, 1);
for (const reason of [
  "up",
  "cancel",
  "lost",
  "palm",
  "hover",
  "suspend",
  "busy",
  "replace",
  "discard",
  "error",
])
  sizes.set(`end-${reason}`, 2);

const natural = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

// 诊断只接收已知事件和固定个数的整数，不能夹带题目或笔迹。
interface Trace {
  header: { entry: string; ua: string; kind?: string; version?: string };
  counts: unknown;
  events: unknown;
}
export function validTrace(body: unknown): body is Trace {
  if (!fields(body, ["header", "counts", "events"])) return false;
  const { header: h, counts, events } = body;
  return (
    !!h &&
    typeof h === "object" &&
    fields(h, [
      ...("kind" in h ? ["kind", "version"] : []),
      "entry",
      "ua",
      "standalone",
      "secure",
      "coalesced",
      "width",
      "height",
      "dpr",
      "tool",
    ]) &&
    (!("kind" in h) ||
      (typeof h.kind === "string" &&
        ["paper", "board", "pad"].includes(h.kind) &&
        validVersion(h.version))) &&
    typeof h.entry === "string" &&
    /^[\w.-]{0,128}$/.test(h.entry) &&
    typeof h.ua === "string" &&
    h.ua.length <= 512 &&
    !/(:\/\/|[\r\n])/.test(h.ua) &&
    typeof h.standalone === "boolean" &&
    typeof h.secure === "boolean" &&
    typeof h.coalesced === "boolean" &&
    natural(h.width) &&
    natural(h.height) &&
    typeof h.dpr === "number" &&
    Number.isFinite(h.dpr) &&
    h.dpr > 0 &&
    typeof h.tool === "string" &&
    ["pen", "fine", "mark", "eraser", "lasso", "red"].includes(h.tool) &&
    !!counts &&
    typeof counts === "object" &&
    fields(counts, [
      "stylus",
      "down",
      "accepted",
      "ended",
      "resumed",
      ...("mouse" in counts ? ["mouse"] : []),
    ]) &&
    Object.values(counts).every(natural) &&
    Array.isArray(events) &&
    events.length <= 400 &&
    events.every(
      (row) =>
        Array.isArray(row) &&
        natural(row[0]) &&
        sizes.get(row[1]) === row.length - 2 &&
        row.slice(2).every(Number.isSafeInteger),
    )
  );
}

// 只保留浏览器、系统和版本标记，过滤自定义设备名。
export function safeTrace({ header, counts, events }: Trace) {
  const ua =
    header.ua
      .match(
        /\b(?:Mozilla|AppleWebKit|Version|Chrome|Chromium|Safari|Electron|Edg|Firefox|Vesper)\/\d[\d.]*|\bMobile\/\d+[a-z]\d+|\b(?:iPad|iPhone|Macintosh|Windows NT|Android|Linux|Mac OS X|OS)\b(?: [\d._]+)?/gi,
      )
      ?.join(" ") ?? "";
  return {
    header: {
      kind: "paper",
      version: "unknown",
      ...header,
      entry: diagnosticText(header.entry) === header.entry ? header.entry : "",
      ua,
    },
    counts,
    events,
  };
}
