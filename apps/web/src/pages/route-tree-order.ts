type Point = { id: string; name: string };

export function routeTreeOrder(now: readonly string[], later: readonly string[]) {
  const nowRank = new Map(now.map((id, i) => [id, i]));
  const laterRank = new Map(later.map((id, i) => [id, i]));
  const missing = Number.MAX_SAFE_INTEGER;
  const rank = (p: Point) =>
    nowRank.get(p.id) ??
    (laterRank.has(p.id) ? now.length + 1 + (laterRank.get(p.id) ?? 0) : now.length);
  const first = (points: readonly Point[], ranks: ReadonlyMap<string, number>) =>
    points.reduce((best, p) => Math.min(best, ranks.get(p.id) ?? missing), missing);
  return {
    points: (a: Point, b: Point) => rank(a) - rank(b),
    branches: (a: { points: Point[] }, b: { points: Point[] }) =>
      first(a.points, nowRank) - first(b.points, nowRank) ||
      first(a.points, laterRank) - first(b.points, laterRank),
  };
}
