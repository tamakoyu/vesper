export function parseVersion(tag: unknown) {
  if (typeof tag !== "string") return null;
  const parts =
    /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
      tag,
    );
  if (!parts) return null;
  const prerelease = parts[4]?.split(".") ?? [];
  if (prerelease.some((part) => /^0\d+$/.test(part))) return null;
  const numbers = parts.slice(1, 4);
  return {
    text: numbers.join(".") + (parts[4] ? `-${parts[4]}` : ""),
    numbers: numbers.map(BigInt),
    prerelease,
  };
}

type Version = NonNullable<ReturnType<typeof parseVersion>>;

/** 按 SemVer 排序，Git 标签的 v 前缀和构建元数据不参与比较。 */
export function compareVersions(a: Version, b: Version): number {
  for (const [index, part] of a.numbers.entries()) {
    const other = b.numbers[index];
    if (other !== undefined && part !== other) return part < other ? -1 : 1;
  }
  if (!a.prerelease.length || !b.prerelease.length)
    return Math.sign(b.prerelease.length - a.prerelease.length);

  for (const [index, part] of a.prerelease.entries()) {
    const other = b.prerelease[index];
    if (other === undefined) return 1;
    if (part === other) continue;
    const numeric = /^\d+$/.test(part);
    const otherNumeric = /^\d+$/.test(other);
    if (numeric && otherNumeric) return BigInt(part) < BigInt(other) ? -1 : 1;
    if (numeric !== otherNumeric) return numeric ? -1 : 1;
    return part < other ? -1 : 1;
  }
  return Math.sign(a.prerelease.length - b.prerelease.length);
}
