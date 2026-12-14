import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const read = (f: string) =>
  readFileSync(fileURLToPath(new URL(`../widget/${f}`, import.meta.url)), "utf8");

it("小组件勾选的元数据和 Swift 里的定义一致（没有 Xcode 生成，靠这里核对）", () => {
  const swift = read("VesperWidget.swift");
  const action = JSON.parse(read("extract.actionsdata")).actions.ToggleTaskIntent;
  const body = /struct ToggleTaskIntent: AppIntent \{([\s\S]*?)\n\}/.exec(swift)?.[1] ?? "";
  const TYPE: Record<string, number> = { String: 0, Bool: 1 };
  const declared = [...body.matchAll(/@Parameter\(title: "(.+?)"\) var (\w+): (\w+)/g)].map(
    ([, title, name, type]) => ({ title, name, type: TYPE[type as string] }),
  );
  expect(declared).toHaveLength(3);
  expect(
    action.parameters.map(
      (p: {
        name: string;
        title: { key: string };
        valueType: { primitive: { wrapper: { typeIdentifier: number } } };
      }) => ({
        title: p.title.key,
        name: p.name,
        type: p.valueType.primitive.wrapper.typeIdentifier,
      }),
    ),
  ).toEqual(declared);
  expect(action.mangledTypeName).toBe("12VesperWidget16ToggleTaskIntentV");
});
