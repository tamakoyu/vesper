import type { PlanEdit, WeekPlan } from "@vesper/agent";

/**
 * 周计划按版本号防覆盖。连着快改时，页面还没重新读，第二处带的是自己上一次修改前的版本，
 * 会被服务端当成外部修改拒绝。这里让写入排队，并记下自己每次写出的新版本，发送前接上去。
 * 别处改过的版本不在记录里，照常报冲突。
 */
export function createPlanWrites() {
  const next = new Map<string, WeekPlan>();
  let tail: Promise<unknown> = Promise.resolve();
  const keyOf = (path: string, version: string) => `${version}|${path}`;

  function latest(path: string, version: string) {
    let week: WeekPlan | undefined;
    for (;;) {
      const newer = next.get(keyOf(path, week?.version ?? version));
      if (!newer) return week;
      week = newer;
    }
  }
  function record(path: string, from: string, week: WeekPlan) {
    // 撤销会回到以前的版本。写出的版本总是末端，记录里不会成环。
    next.delete(keyOf(path, week.version));
    if (from !== week.version) next.set(keyOf(path, from), week);
    if (next.size > 100) next.delete(next.keys().next().value as string);
  }

  return {
    /** 等前面的写入有了结果再发。前一次失败不影响后一次。 */
    run<T>(write: () => Promise<T>): Promise<T> {
      const result = tail.then(write, write);
      tail = result.catch(() => {});
      return result;
    },
    /** 换成自己写出的最新版本，行号按原文重新找。找不准就保留原行号，由服务端判断。 */
    rebase(path: string, version: string, edit: PlanEdit): { version: string; edit: PlanEdit } {
      const week = latest(path, version);
      if (!week) return { version, edit };
      if (edit.op !== "update" && edit.op !== "remove") return { version: week.version, edit };
      const same = week.tasks.filter((t) => t.raw === edit.raw);
      const found = same.find((t) => t.line === edit.line) ?? (same.length === 1 ? same[0] : null);
      return { version: week.version, edit: found ? { ...edit, line: found.line } : edit };
    },
    record,
    latest,
  };
}

export const planWrites = createPlanWrites();
