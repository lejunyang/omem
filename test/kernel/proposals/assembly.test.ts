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
  // 技能分享、技能发布、技能候选、记忆晋升、Wiki 页晋升、口径晋升、材料分享、档案改动、事项更新、知识更新建议、AI 规则、进化历史、判断方案、只入库、目录提纲、提醒的标准、申请删除、大需求的拆分表、一句话规则的改写、团队跟踪设置、流程模板、关注的提醒标准、流程复盘、成员承诺、专题定义、补充记录和个人专题维护。
  expect(permanent).toHaveLength(27);
  expect(permanent.map(kind => kind.id)).toContain("topic-watch");
  expect(permanent.map(kind => kind.id)).toContain("topic-record");
  expect(permanent.map(kind => kind.id)).toContain("topic-definition");
  expect(permanent.map(kind => kind.id)).toContain("item-commitment");
  expect(permanent.map(kind => kind.id)).toContain("decision-plan");
  expect(permanent.map(kind => kind.id)).toContain("reading-store");
  expect(permanent.map(kind => kind.id)).toContain("line-breakdown");
  expect(permanent.map(kind => kind.id)).toEqual(expect.arrayContaining(["tracking-tune", "flow-template", "watch-standard", "flow-review"]));
  expect(listProposalKinds()).toEqual(permanent);
  syncModules({ modules: { disabled: ["topics"] } });
  expect(listProposalKinds().filter(k => k.id.startsWith("topic-"))).toEqual([]);
  syncModules({ modules: { disabled: ["items"] } });
  expect(listProposalKinds().map(kind => kind.id)).not.toContain("item-commitment");
  syncModules({});
  expect(listProposalKinds()).toEqual(before);
});
