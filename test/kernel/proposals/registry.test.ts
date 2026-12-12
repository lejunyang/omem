import { afterEach, expect, it } from "vitest";
import { findProposalKind, listProposalKinds, registerProposalKind } from "../../../src/kernel/proposals/registry.ts";
import type { ProposalKind } from "../../../src/kernel/proposals/types.ts";
import { modules, runModuleSync } from "../../../src/kernel/modules/sync.ts";

const known = modules();
afterEach(() => runModuleSync(known, known));

function kind(id: string): ProposalKind {
  return { id, label: id, list: async () => ({ entries: [], next: null }),
    read: async () => { throw new Error("没有这条提议"); }, decision: () => null,
    validate: async () => {}, preview: async () => [], summary: proposal => ({ text: proposal.title, link: null }) };
}

it("常驻种类即时生效，返回登记的提供方", () => {
  const provider = kind("registry-permanent");
  registerProposalKind(null, provider);
  expect(findProposalKind(provider.id)).toBe(provider);
  runModuleSync([], []);
  expect(listProposalKinds()).toContain(provider);
  expect(findProposalKind("missing")).toBeUndefined();
});

it("重名登记被拒，包括暂时停用的种类", () => {
  const provider = kind("registry-duplicate");
  registerProposalKind("fixture", provider);
  runModuleSync([], []);
  expect(() => registerProposalKind(null, kind(provider.id))).toThrow(/登记了两次/);
  expect(() => registerProposalKind("fixture", provider)).toThrow(/登记了两次/);
});

it("enable → disable → enable 恢复原来的种类和列表顺序", () => {
  const fixture = { id: "fixture", label: "示例模块" };
  const providers = [kind("registry-first"), kind("registry-second")];
  runModuleSync([fixture], [fixture]);
  for (const provider of providers) registerProposalKind(fixture.id, provider);
  const before = listProposalKinds();
  runModuleSync([fixture], []);
  expect(providers.every(provider => !findProposalKind(provider.id))).toBe(true);
  runModuleSync([fixture], [fixture]);
  expect(listProposalKinds()).toEqual(before);
  expect(findProposalKind(providers[0].id)).toBe(providers[0]);
});
