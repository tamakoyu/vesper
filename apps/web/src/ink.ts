/** 手写笔迹：[x, y, 压感, 红笔标记（可选）] 点列。旧笔迹没有红笔标记。 */
export type Stroke = number[][];

export function drawStrokes(
  g: CanvasRenderingContext2D,
  strokes: readonly Stroke[],
  pen: string,
  red: string,
) {
  g.lineCap = "round";
  g.lineJoin = "round";
  for (const s of strokes) {
    g.strokeStyle = s[0]?.[3] === 1 ? red : pen;
    for (let i = 1; i < s.length; i++) {
      const a = s[i - 1] as number[];
      const b = s[i] as number[];
      g.lineWidth = 1.2 + (b[2] ?? 0.5) * 1.6;
      g.beginPath();
      g.moveTo(a[0] as number, a[1] as number);
      g.lineTo(b[0] as number, b[1] as number);
      g.stroke();
    }
  }
}

/** 笔迹 → 白底 PNG（裁到写过的范围，留点边）；没写东西返回 null */
export function strokesToBlob(strokes: readonly Stroke[]): Promise<Blob | null> {
  const pts = strokes.flat();
  if (pts.length < 2) return Promise.resolve(null);
  const pad = 16;
  const xs = pts.map((p) => p[0] as number);
  const ys = pts.map((p) => p[1] as number);
  const x0 = Math.min(...xs) - pad;
  const y0 = Math.min(...ys) - pad;
  const w = Math.max(...xs) - x0 + pad;
  const h = Math.max(...ys) - y0 + pad;
  const scale = 2;
  const c = document.createElement("canvas");
  c.width = Math.ceil(w * scale);
  c.height = Math.ceil(h * scale);
  const g = c.getContext("2d") as CanvasRenderingContext2D;
  // theme-ok: 交给模型判分的图永远白底黑字（红笔保留红色），不随主题
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.setTransform(scale, 0, 0, scale, -x0 * scale, -y0 * scale);
  drawStrokes(g, strokes, "#111", "#b91c1c"); // theme-ok: 判分图固定黑笔红笔
  return new Promise((ok, no) =>
    c.toBlob((b) => (b ? ok(b) : no(new Error("手写转换失败"))), "image/png"),
  );
}

/** 橡皮：去掉经过这个点附近的整笔 */
export const eraseAt = (strokes: readonly Stroke[], x: number, y: number, r = 10) =>
  strokes.filter((s) => !s.some((p) => Math.hypot((p[0] as number) - x, (p[1] as number) - y) < r));
