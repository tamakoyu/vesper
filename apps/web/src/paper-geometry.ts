export const PAPER_WIDTH = 1400;
export const PAPER_HEIGHT = 2400;
export const PAPER_QUESTION_WIDTH = 1000;
export const paperSize = { width: PAPER_WIDTH, height: PAPER_HEIGHT };

export interface Point {
  x: number;
  y: number;
}

export interface PaperView extends Point {
  zoom: number;
}

export interface Viewport {
  width: number;
  height: number;
}

export const initialPaperView: PaperView = { x: 0, y: 0, zoom: 1 };
export interface Dock {
  right: boolean;
  hidden: boolean;
}
const baseScale = 17 / 19;
export const paperScale = (view: PaperView, _viewport?: Viewport) => baseScale * view.zoom;
export const paperEraserRadius = (pixels: number, view: PaperView, _viewport?: Viewport) =>
  pixels / paperScale(view);

export function toPaper(point: Point, view: PaperView, _viewport?: Viewport): Point {
  const scale = paperScale(view);
  return { x: (point.x - view.x) / scale, y: (point.y - view.y) / scale };
}

export function clampPaperView(view: PaperView, _viewport?: Viewport): PaperView {
  return { ...view, zoom: Math.min(5, Math.max(0.1, view.zoom)) };
}

export function homePaper(
  { width }: Viewport,
  dock: Dock = { right: false, hidden: false },
): PaperView {
  const room = dock.hidden ? 24 : 156;
  const zoom = Math.max(0.1, Math.min(1, (width - room - 24) / (872 * baseScale)));
  return {
    zoom,
    x: (dock.right ? 28 : room) - 64 * baseScale * zoom,
    y: 84 - 88 * baseScale * zoom,
  };
}

export function zoomPaper(
  view: PaperView,
  viewport: Viewport,
  zoom: number,
  from: Point,
  to = from,
): PaperView {
  const anchor = toPaper(from, view, viewport);
  const next = clampPaperView({ ...view, zoom });
  const scale = paperScale(next);
  return { ...next, x: to.x - anchor.x * scale, y: to.y - anchor.y * scale };
}

/** 初始视图重新排题，其他视图保留屏幕中心的纸坐标。 */
export function resizePaper(
  view: PaperView,
  before: Viewport,
  after: Viewport,
  dock?: Dock,
  nextDock = dock,
): PaperView {
  const home = homePaper(before, dock);
  if (view.x === home.x && view.y === home.y && view.zoom === home.zoom)
    return homePaper(after, nextDock);
  return {
    ...view,
    x: view.x + (after.width - before.width) / 2,
    y: view.y + (after.height - before.height) / 2,
  };
}
