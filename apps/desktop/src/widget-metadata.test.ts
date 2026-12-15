import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const read = (f: string) =>
  readFileSync(fileURLToPath(new URL(`../widget/${f}`, import.meta.url)), "utf8");

it("小组件里每个动作的元数据都和 Swift 定义一致（没有 Xcode 生成，靠这里核对）", () => {
  const swift = read("VesperWidget.swift");
  const actions = JSON.parse(read("extract.actionsdata")).actions as Record<
    string,
    {
      mangledTypeName: string;
      parameters: {
        name: string;
        title: { key: string };
        valueType: { primitive: { wrapper: { typeIdentifier: number } } };
      }[];
    }
  >;
  const TYPE: Record<string, number> = { String: 0, Bool: 1 };
  const declared = [...swift.matchAll(/struct (\w+): AppIntent \{([\s\S]*?)\n\}/g)];
  expect(declared.map((m) => m[1]).sort()).toEqual(Object.keys(actions).sort());
  for (const [, name, body] of declared) {
    const action = actions[name as string];
    const params = [...(body ?? "").matchAll(/@Parameter\(title: "(.+?)"\) var (\w+): (\w+)/g)].map(
      ([, title, param, type]) => ({ title, name: param, type: TYPE[type as string] }),
    );
    expect(
      action?.parameters.map((p) => ({
        title: p.title.key,
        name: p.name,
        type: p.valueType.primitive.wrapper.typeIdentifier,
      })),
      name,
    ).toEqual(params);
    expect(action?.mangledTypeName).toBe(`12VesperWidget${String(name).length}${name}V`);
  }
});
