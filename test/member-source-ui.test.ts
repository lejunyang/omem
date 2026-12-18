import { describe, expect, it } from "vitest";
import { findSource, modelsFor, sourceOptions, type MemberSource, type MemberModel } from "../web/src/modules/agent/lib/member-source-options.ts";

const source: MemberSource = { id: "sample", name: "Sample", credentialKind: "demo", enabled: true, runtimes: { codex: { backend: "runner-c", enabled: true }, claude: { backend: "runner-a", enabled: true } } };
const models: MemberModel[] = [
  { id: "opaque.42", name: "Shared", group: "Research", runtimes: ["claude", "codex"] },
  { id: "opaque.31", name: "Shared", group: "Personal", runtimes: ["codex"] },
  { id: "opaque.18", name: "Solo", group: "Personal", runtimes: ["claude"] },
];
describe("member model choices", () => {
  it("retains distinct opaque ids for the same model under different plans and filters by runtime", () => {
    const binding = findSource([source], "runner-c")!;
    const options = sourceOptions(modelsFor(binding, { authenticated: true, models }), undefined, "默认");
    expect(options).toEqual([{ value: "", label: "默认" }, { value: "opaque.31", label: "Shared · Personal", group: "Personal", hint: "opaque.31" }, { value: "opaque.42", label: "Shared · Research", group: "Research", hint: "opaque.42" }]);
    expect(findSource([source], "missing")).toBeUndefined();
  });
  it("does not treat a saved model as an available choice when authorization, runtime or source is unavailable", () => {
    const binding = findSource([source], "runner-a")!;
    expect(modelsFor(binding, { authenticated: false, models })).toEqual([]);
    expect(modelsFor({ ...binding, source: { ...source, enabled: false } }, { authenticated: true, models })).toEqual([]);
    const off = { ...source, runtimes: { ...source.runtimes, claude: { ...source.runtimes.claude, enabled: false } } };
    expect(modelsFor({ ...binding, source: off }, { authenticated: true, models })).toEqual([]);
    expect(sourceOptions([], "old-private-id", "默认")).toEqual([{ value: "", label: "默认" }, { value: "old-private-id", label: "已保存的模型（当前不可用）", disabled: true }]);
  });
});
