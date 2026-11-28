export interface InkData {
  strokes: number[][][];
  width: number;
  height: number;
}

/** 每个点为 [x, y, 压感]，最多 2000 笔、20 万个点。 */
export function validStrokes(strokes: unknown): strokes is InkData["strokes"] {
  if (!Array.isArray(strokes) || strokes.length > 2000) return false;
  let n = 0;
  for (const s of strokes) {
    if (!Array.isArray(s)) return false;
    n += s.length;
    if (n > 200_000) return false;
    for (const p of s)
      if (!Array.isArray(p) || p.length !== 3 || !p.every((v) => Number.isFinite(v))) return false;
  }
  return true;
}

export function validInk(ink: unknown): ink is InkData {
  if (!ink || typeof ink !== "object") return false;
  const { strokes, width, height } = ink as Record<string, unknown>;
  return Number.isFinite(width) && Number.isFinite(height) && validStrokes(strokes);
}
