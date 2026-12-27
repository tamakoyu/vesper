import type { WeekPlan, WeekTask } from "@vesper/agent";
import { expect, it } from "vitest";
import { createPlanWrites } from "./plan-writes.ts";

const path = "计划/a.md";
const week = (version: string, raws: string[]) =>
  ({ path, version, tasks: raws.map((raw, line) => ({ line, raw }) as WeekTask) }) as WeekPlan;
const update = (line: number, raw: string) => ({ op: "update" as const, line, raw, done: true });

it("接上自己写出的最新版本，行号按原文重新找", () => {
  const writes = createPlanWrites();
  writes.record(path, "v1", week("v2", ["新", "甲", "乙"]));
  writes.record(path, "v2", week("v3", ["新", "又一条", "甲", "乙"]));
  expect(writes.rebase(path, "v1", update(1, "乙"))).toEqual({
    version: "v3",
    edit: update(3, "乙"),
  });
});

it("外部改过的版本不接，别的周计划互不影响", () => {
  const writes = createPlanWrites();
  writes.record(path, "v1", week("v2", ["甲"]));
  expect(writes.rebase(path, "外部", update(0, "甲")).version).toBe("外部");
  expect(writes.rebase("计划/b.md", "v1", update(0, "甲")).version).toBe("v1");
});

it("原文没了或有重复时不猜，留给服务端判断", () => {
  const writes = createPlanWrites();
  writes.record(path, "v1", week("v2", ["同", "别的", "同"]));
  expect(writes.rebase(path, "v1", update(1, "甲")).edit).toEqual(update(1, "甲"));
  expect(writes.rebase(path, "v1", update(1, "同")).edit).toEqual(update(1, "同"));
});

it("撤销回到旧版本后不会成环，接着改仍用末端版本", () => {
  const writes = createPlanWrites();
  writes.record(path, "v1", week("v2", ["甲改"]));
  writes.record(path, "v2", week("v1", ["甲"]));
  expect(writes.rebase(path, "v2", update(0, "甲")).version).toBe("v1");
  expect(writes.rebase(path, "v1", update(0, "甲")).version).toBe("v1");
});

it("写入排队，前一次失败不挡后一次", async () => {
  const writes = createPlanWrites();
  const order: string[] = [];
  const first = writes.run(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    order.push("一");
    throw new Error("失败");
  });
  const second = writes.run(async () => order.push("二"));
  await expect(first).rejects.toThrow("失败");
  await second;
  expect(order).toEqual(["一", "二"]);
});
