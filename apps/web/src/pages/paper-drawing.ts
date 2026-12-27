import { erasePaper, type Stroke, shift } from "../ink.ts";
import {
  type PaperView,
  type Point,
  paperEraserRadius,
  paperScale,
  toPaper,
} from "../paper-geometry.ts";
import {
  isPen,
  lasso,
  type Ruler,
  rulerSide,
  type Settings,
  type Shape,
  selectionBox,
  shapeStrokes,
  snap,
} from "../paper-tools.ts";

const round = (n: number) => Math.round(n * 100) / 100;

/** 一次落笔到抬笔只产生一个撤销快照。橡皮和套索拖动持有预览，原数组不变。 */
export class Drawing {
  readonly original: Stroke[];
  readonly id: number;
  readonly shape: Shape | null;
  readonly settings: Settings;
  readonly start: Point;
  readonly origin: Point;
  readonly side: number;
  readonly picked: Stroke[];
  ink: Stroke[];
  live: Stroke[] = [];
  selection: Stroke[] = [];
  erase: Point | null = null;
  loop: Point[] | null = null;
  private readonly continued: boolean;
  moving = false;
  far = 0;

  constructor(
    id: number,
    p: Point,
    view: PaperView,
    ruler: Ruler | null,
    {
      strokes,
      settings,
      shape,
      selection,
    }: { strokes: Stroke[]; settings: Settings; shape: Shape | null; selection: Stroke[] },
    seed?: number[],
  ) {
    this.continued = !!seed;
    if (seed) this.live = [[seed]];
    this.id = id;
    this.original = this.ink = strokes;
    this.settings = settings;
    this.shape = shape;
    this.start = p;
    this.side = !shape && isPen(settings.tool) ? rulerSide(ruler, p) : 0;
    this.origin = toPaper(p, view);
    this.picked = selection;
    if (!shape && settings.tool === "lasso") {
      const b = selectionBox(selection),
        { x, y } = this.origin;
      if (x > b.left && x < b.right && y > b.top && y < b.bottom) {
        this.moving = true;
        this.selection = selection;
      } else this.loop = [];
    }
  }

  sample(p: Point, pressure: number, view: PaperView, ruler: Ruler | null) {
    const { settings: s, shape, origin } = this;
    const scale = paperScale(view);
    const w = toPaper(this.side && ruler ? snap(ruler, p, this.side) : p, view);
    const { x, y } = w;
    if (shape) {
      this.far = Math.max(this.far, Math.hypot(p.x - this.start.x, p.y - this.start.y));
      const src = s.lastPen === "mark" ? "pen" : s.lastPen;
      this.live = shapeStrokes(shape, origin, this.far < 10 ? null : w, s.color[src], s.width[src]);
    } else if (this.loop) this.loop.push(w);
    else if (this.moving) {
      const dx = x - origin.x,
        dy = y - origin.y;
      if (!dx && !dy) {
        this.selection = this.picked;
        this.ink = this.original;
      } else {
        const picked = new Set(this.picked);
        this.selection = this.picked.map((st) => shift(st, dx, dy));
        this.ink = [...this.original.filter((st) => !picked.has(st)), ...this.selection];
      }
    } else if (s.tool === "eraser") {
      if (this.erase?.x !== x || this.erase.y !== y)
        this.ink = erasePaper(
          this.ink,
          this.erase ?? w,
          w,
          paperEraserRadius(s.eraser, view),
          s.whole,
        );
      this.erase = w;
    } else if (isPen(s.tool)) {
      const point = [round(x), round(y), round(pressure)];
      const stroke = this.live[0];
      const last = stroke?.at(-1);
      if (!stroke) {
        const tool = { pen: 1, fine: 2, mark: 3 }[s.tool];
        this.live = [
          [[...point, s.color[s.tool], s.width[s.tool], tool, tool === 3 ? s.opacity : 1]],
        ];
      } else if (last && Math.hypot(x - (last[0] as number), y - (last[1] as number)) * scale > 0.7)
        stroke.push(point);
    }
  }

  // 新笔和形状可以叠在新底稿上，橡皮和套索的预览只对原底稿有效。
  rebase(strokes: Stroke[]) {
    if (!this.live.length) return strokes === this.original;
    this.ink = strokes;
    return true;
  }

  sampleEnd(p: Point, pressure: number, view: PaperView, ruler: Ruler | null) {
    if (this.loop) return;
    const last = this.live[0]?.at(-1)?.[2] ?? 0.5;
    this.sample(p, pressure || last, view, ruler);
  }

  snapshot() {
    // 续段只有起点时，原笔已画过这个点。
    if (this.continued && this.live[0]?.length === 1) return this.ink;
    return this.live.length ? [...this.ink, ...this.live] : this.ink;
  }

  finish() {
    if (this.loop && this.loop.length > 4) this.selection = lasso(this.original, this.loop);
    return this.snapshot();
  }
}
