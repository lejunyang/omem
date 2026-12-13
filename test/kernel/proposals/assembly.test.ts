import { afterEach, expect, it } from "vitest";
import "../../../src/app/module-code.ts";
import { listProposalKinds } from "../../../src/kernel/proposals/registry.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";

afterEach(() => syncModules({}));

it("组装重复加载只登记一次，常驻种类不随模块关闭", async () => {
  const before = listProposalKinds();
  await import("../../../src/app/proposal-code.ts");
  await import("../../../src/app/module-code.ts");
  expect(listProposalKinds()).toEqual(before);
  expect(new Set(before.map(kind => kind.id)).size).toBe(before.length);
  syncModules({ modules: { disabled: ["mocks", "uidesign"] } });
  const permanent = before.filter(kind => !["mock.change", "uidesign.spec"].includes(kind.id));
  expect(permanent).toHaveLength(7);
  expect(listProposalKinds()).toEqual(permanent);
  syncModules({});
  expect(listProposalKinds()).toEqual(before);
});
