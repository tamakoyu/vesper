/** 手写笔迹：[x, y, 压感, 红笔标记（可选）] 点列。旧笔迹没有红笔标记。 */
export type Stroke = number[][];
export type InkSize = { width: number; height: number };

export function fitInkScale(from: InkSize, to: InkSize) {
  return from.width > 0 && from.height > 0
    ? Math.min(to.width / from.width, to.height / from.height)
    : 1;
}

export function scaleInk(strokes: Stroke[], factor: number): Stroke[] {
  if (factor === 1) return strokes;
  return strokes.map((stroke) =>
    stroke.map(([x, y, ...attributes]) => [
      (x as number) * factor,
      (y as number) * factor,
      ...attributes,
    ]),
  );
}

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
    const dot = s.length === 1 ? s[0] : undefined;
    if (dot) {
      g.fillStyle = g.strokeStyle;
      g.beginPath();
      g.arc(dot[0] as number, dot[1] as number, 0.6 + (dot[2] ?? 0.5) * 0.8, 0, Math.PI * 2);
      g.fill();
    }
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

/** 笔迹范围留边，包含单点和笔尖宽度。 */
export function inkBounds(strokes: readonly Stroke[], pad = 16) {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const stroke of strokes) {
    for (const [x, y] of stroke) {
      left = Math.min(left, x as number);
      top = Math.min(top, y as number);
      right = Math.max(right, x as number);
      bottom = Math.max(bottom, y as number);
    }
  }
  if (!Number.isFinite(left)) return null;
  return {
    x: left - pad,
    y: top - pad,
    width: right - left + pad * 2,
    height: bottom - top + pad * 2,
  };
}

/** 笔迹 → 白底 PNG（裁到写过的范围，留点边）；没写东西返回 null */
export function strokesToBlob(strokes: readonly Stroke[]): Promise<Blob | null> {
  const bounds = inkBounds(strokes);
  if (!bounds) return Promise.resolve(null);
  const scale = 2;
  const c = document.createElement("canvas");
  c.width = Math.ceil(bounds.width * scale);
  c.height = Math.ceil(bounds.height * scale);
  const g = c.getContext("2d") as CanvasRenderingContext2D;
  // theme-ok: 交给模型判分的图永远白底黑字（红笔保留红色），不随主题
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.setTransform(scale, 0, 0, scale, -bounds.x * scale, -bounds.y * scale);
  drawStrokes(g, strokes, "#111", "#b91c1c"); // theme-ok: 判分图固定黑笔红笔
  return new Promise((ok, no) =>
    c.toBlob((b) => (b ? ok(b) : no(new Error("手写转换失败"))), "image/png"),
  );
}

/** 橡皮：去掉经过这个点附近的整笔 */
export const eraseAt = (strokes: readonly Stroke[], x: number, y: number, r = 10) =>
  strokes.filter((s) => !s.some((p) => Math.hypot((p[0] as number) - x, (p[1] as number) - y) < r));

/** 按线段命中整笔，采样点稀疏时也能擦到中间。 */
export function erasePaperAt(strokes: Stroke[], x: number, y: number, radius: number): Stroke[] {
  const hit = (stroke: Stroke) =>
    stroke.some((b, i) => {
      const a = stroke[i - 1] ?? b;
      const ax = a[0] as number;
      const ay = a[1] as number;
      const dx = (b[0] as number) - ax;
      const dy = (b[1] as number) - ay;
      const lengthSquared = dx * dx + dy * dy;
      const t = lengthSquared
        ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / lengthSquared))
        : 0;
      return (x - ax - t * dx) ** 2 + (y - ay - t * dy) ** 2 <= radius ** 2;
    });
  const next = strokes.filter((stroke) => !hit(stroke));
  return next.length === strokes.length ? strokes : next;
}
