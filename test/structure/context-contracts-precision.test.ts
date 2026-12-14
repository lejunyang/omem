import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ContextDeclaration } from "../../src/kernel/modules/context-types.ts";
import { clearContextRegistryForTests, registerContext, validateContextRegistry } from "../../src/kernel/modules/context-registry.ts";

const declaration = (id: string, storage: ContextDeclaration["storage"] = {}): ContextDeclaration => ({
  id, label: id, switchable: true, scopes: ["space"], storage,
  read: { search: false, injections: [] }, write: { tools: [] },
  origin: { refs: [], reader: "demo" }, version: ["latest"], maintenance: [], promotion: [],
});

describe("subsetOf 登记校验", () => {
  let restore: () => void;
  beforeEach(() => { restore = clearContextRegistryForTests(); });
  afterEach(() => restore());

  it("父种类存在时通过", () => {
    registerContext("demo", [declaration("pages", { tables: ["pages"] }), declaration("people", { subsetOf: [{ kind: "pages", tables: ["pages"], where: ["slug like 'people/%'"] }] })]);
    expect(validateContextRegistry).not.toThrow();
  });

  it("父种类不存在时报错", () => {
    registerContext("demo", [declaration("people", { subsetOf: [{ kind: "pages", tables: ["pages"] }] })]);
    expect(validateContextRegistry).toThrow(/subsetOf 指向的 pages 不存在/);
  });

  it("子类关系成环时报错", () => {
    registerContext("demo", [
      declaration("a", { subsetOf: [{ kind: "b", tables: ["shared"] }] }),
      declaration("b", { subsetOf: [{ kind: "a", tables: ["shared"] }] }),
    ]);
    expect(validateContextRegistry).toThrow(/子类关系成环/);
  });
});
