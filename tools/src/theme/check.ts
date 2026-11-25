/**
 * 主题检查（docs/plan.md 6.3）：
 * - lintThemeUsage：前端样式里不写颜色字面量、不写死字体和大于 3px 的圆角，都要走 packages/ui/src/tokens.css 的令牌。
 *   例外在同一行或前三行写 `theme-ok: 理由`；纯黑 / 纯白的阴影和遮罩（rgb(0 0 0 / a)、mask-image 里的 #000）不算。
 * - checkContrast：读 tokens.css，算每套主题的文字对底色的对比度，低于 4.5:1 的列出来。
 */

/** 一处违规：文件、行号、那一行、原因 */
export interface Finding {
  file: string;
  line: number;
  text: string;
  why: string;
}

const HEX = /#[0-9a-fA-F]{3,8}\b/;
const RGB = /rgba?\(\s*([^)]*)\)/g;
const RADIUS = /border-radius:\s*([\d.]+)px\s*;/;
const FONT = /font-family:\s*["'][^;]*;/;

const pureBW = (args: string) => /^(0[ ,]+0[ ,]+0|255[ ,]+255[ ,]+255)\b/.test(args.trim());

/** 查一个文件的内容。file 只用来报告。 */
export function lintThemeUsage(file: string, src: string): Finding[] {
  const lines = src.split("\n");
  const out: Finding[] = [];
  lines.forEach((text, i) => {
    const near = lines.slice(Math.max(0, i - 3), i + 1).join("\n");
    if (near.includes("theme-ok")) return;
    const add = (why: string) => out.push({ file, line: i + 1, text: text.trim(), why });
    // 去掉行内注释里的字，免得注释里提到的色值算违规
    const code = text.replace(/\/\*.*?\*\//g, "").replace(/^\s*\/\/.*$/, "");
    if (HEX.test(code) && !/mask-image/.test(code)) add("颜色字面量");
    for (const m of code.matchAll(RGB)) if (!pureBW(m[1] ?? "")) add("颜色字面量");
    const r = code.match(RADIUS);
    if (r && Number(r[1]) > 3) add("写死的圆角");
    if (FONT.test(code)) add("写死的字体");
  });
  return out;
}

/* ───────────── 对比度 ───────────── */

const lum = (hex: string) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255]
    .map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    })
    .reduce((a, v, i) => a + v * ([0.2126, 0.7152, 0.0722][i] ?? 0), 0);
};
/** WCAG 对比度 */
export function contrast(a: string, b: string) {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

/** 把 tokens.css 里每套主题的声明读出来（夕星同时写在 :root 上） */
export function parseThemes(css: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of noComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const id = (m[1] ?? "").match(/\[data-theme="([\w-]+)"\]/)?.[1];
    if (!id || /\s/.test((m[1] ?? "").trim().split(",").pop()?.trim() ?? "")) continue;
    const vars: Record<string, string> = out[id] ?? {};
    out[id] = vars;
    for (const d of (m[2] ?? "").matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g))
      vars[d[1] as string] = (d[2] as string).trim();
  }
  return out;
}

/** 解析一个令牌的值，跟着 var() 走到十六进制色值；拿不到就是 undefined */
function resolve(vars: Record<string, string>, name: string, depth = 0): string | undefined {
  const v = vars[name];
  if (v === undefined || v === "initial" || depth > 8) return undefined;
  if (/^#[0-9a-fA-F]{6}$/.test(v)) return v.toLowerCase();
  const ref = v.match(/^var\((--[\w-]+)(?:,\s*var\((--[\w-]+)\))?\)$/);
  if (ref)
    return (
      resolve(vars, ref[1] as string, depth + 1) ??
      (ref[2] ? resolve(vars, ref[2], depth + 1) : undefined)
    );
  return undefined;
}

export interface ContrastRow {
  theme: string;
  fg: string;
  bg: string;
  ratio: number;
  min: number;
}

/** 夕星左栏（凹面）上不放主色字和错误色（plan.md 6.3「夕星左栏的限制」），这两项不算 */
const SKIP = new Set(["yuzutsu:--signal:--sunken", "yuzutsu:--bad:--sunken"]);

export function checkContrast(css: string): ContrastRow[] {
  const rows: ContrastRow[] = [];
  for (const [theme, vars] of Object.entries(parseThemes(css))) {
    const get = (n: string) => resolve(vars, n);
    const fill = get("--t-signal-fill") ?? get("--signal");
    const add = (
      fgName: string,
      fg: string | undefined,
      bgName: string,
      bg: string | undefined,
      min = 4.5,
    ) => {
      if (!fg || !bg || SKIP.has(`${theme}:${fgName}:${bgName}`)) return;
      rows.push({ theme, fg: fgName, bg: bgName, ratio: contrast(fg, bg), min });
    };
    for (const fg of ["--ink", "--ink2", "--ink3", "--signal", "--ok", "--warn", "--bad"])
      for (const bg of ["--bg", "--surface", "--sunken"]) add(fg, get(fg), bg, get(bg));
    add("--signal-ink", get("--signal-ink"), "--signal-fill", fill);
    const pri = vars["--pri-bg"]?.includes("t-signal-fill") ? fill : get("--pri-bg");
    add("--pri-ink", get("--pri-ink"), "--pri-bg", pri);
    for (const fg of ["--sky-ink", "--sky-ink2", "--sky-ink3", "--sky-signal"])
      for (const bg of ["--sky-bg", "--sky-surface"]) add(fg, get(fg), bg, get(bg));
  }
  return rows;
}
