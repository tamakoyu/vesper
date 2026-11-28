export const PAPER_WIDTH = 1000;
export const PAPER_HEIGHT = 2400;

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
export const paperScale = (view: PaperView, viewport: Viewport) =>
  (viewport.width / PAPER_WIDTH) * view.zoom;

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
  const ratio = after.width / before.width;
  return clampPaperView(
    { ...view, x: (view.x - before.width / 2) * ratio + after.width / 2, y: view.y * ratio },
    after,
  );
}
