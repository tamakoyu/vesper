export interface InkData {
  strokes: number[][][];
  width: number;
  height: number;
}

/** 首点可以附带颜色、粗细、工具和不透明度，最多 10000 笔、20 万个点。 */
export function validStrokes(strokes: unknown): strokes is InkData["strokes"] {
  if (!Array.isArray(strokes) || strokes.length > 10000) return false;
  let n = 0;
  for (const s of strokes) {
    if (!Array.isArray(s) || !s.length) return false;
    n += s.length;
    if (n > 200_000) return false;
    for (const [i, p] of s.entries()) {
      if (!Array.isArray(p) || p.length < 3 || p.length > (i === 0 ? 7 : 3)) return false;
      for (const value of p) if (!Number.isFinite(value)) return false;
    }
  }
  return true;
}

export function validInk(ink: unknown): ink is InkData {
  if (!ink || typeof ink !== "object") return false;
  const { strokes, width, height } = ink as Record<string, unknown>;
  return Number.isFinite(width) && Number.isFinite(height) && validStrokes(strokes);
}
