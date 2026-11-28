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
const fitWidth = ({ width, height }: Viewport) =>
  width / (width < height ? PAPER_QUESTION_WIDTH : PAPER_WIDTH);

export const paperScale = (view: PaperView, viewport: Viewport) => fitWidth(viewport) * view.zoom;

/** 橡皮的屏幕半径固定，擦除计算用纸坐标。 */
export const paperEraserRadius = (pixels: number, view: PaperView, viewport: Viewport) =>
  pixels / paperScale(view, viewport);

export function toPaper(point: Point, view: PaperView, viewport: Viewport): Point {
  const scale = paperScale(view, viewport);
  return { x: (point.x - view.x) / scale, y: (point.y - view.y) / scale };
}

export function clampPaperView(view: PaperView, viewport: Viewport): PaperView {
  const zoom = Math.min(4, Math.max(0.6, view.zoom));
  const scale = paperScale({ ...view, zoom }, viewport);
  const xMin = viewport.width - PAPER_WIDTH * scale;
  const yMin = Math.min(0, viewport.height - PAPER_HEIGHT * scale);
  return {
    zoom,
    x: xMin >= 0 ? xMin / 2 : Math.min(0, Math.max(xMin, view.x)),
    y: Math.min(0, Math.max(yMin, view.y)),
  };
}

/** 缩放前后，两指中点（或鼠标所在点）下仍是纸上的同一个点。 */
export function zoomPaper(
  view: PaperView,
  viewport: Viewport,
  zoom: number,
  from: Point,
  to = from,
): PaperView {
  const anchor = toPaper(from, view, viewport);
  const next = clampPaperView({ ...view, zoom }, viewport);
  const scale = paperScale(next, viewport);
  return clampPaperView(
    { ...next, x: to.x - anchor.x * scale, y: to.y - anchor.y * scale },
    viewport,
  );
}

export function resizePaper(view: PaperView, before: Viewport, after: Viewport): PaperView {
  const ratio = fitWidth(after) / fitWidth(before);
  const x =
    view.zoom === 1 && view.x === 0 ? 0 : (view.x - before.width / 2) * ratio + after.width / 2;
  return clampPaperView({ ...view, x, y: view.y * ratio }, after);
}
