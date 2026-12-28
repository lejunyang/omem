import { describe, expect, it } from "vitest";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { revokeToolToken } from "../../../src/agents/tools.ts";
import { agentProfileSchema, roleGroups, roleNames } from "../../../src/core/config.ts";
import { ITEM_ROLE, itemRoleTools } from "../../../src/context/items/item-role.ts";
import { testApp } from "../../helpers.ts";

/** 事项收尾 is part of item-follow: one role for an item's background upkeep, its parts chosen by the run's kind. */
describe("one role for an item's background upkeep", () => {
  it("is one built-in role, listed once on the Agent page", () => {
    expect(roleNames).toContain(ITEM_ROLE);
    expect(roleNames as readonly string[]).not.toContain("item-keeper");
    expect(roleGroups.flatMap((g) => g.roles).filter((r) => r === ITEM_ROLE)).toHaveLength(1);
  });

  it("gives each kind of run its sections and the tool it hands in with", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.profiles = [agentProfileSchema.parse({ id: "candidate", command: "test", transport: "acp" })];
    const prep = async (kind: "item-follow" | "item-settle", input = {}, runId: string | null = null) => {
      const p = await prepareRun(app, { actor: { role: ITEM_ROLE }, profileId: "candidate", spaceId: "personal", runId, userId: "owner", scene: { chat: false, kind }, ...itemRoleTools(kind, input) });
      await revokeToolToken(p.token);
      return p;
    };
    const follow = await prep("item-follow");
    expect(follow.system).toContain("## 有新动静：说清这件事变了什么");
    expect(follow.system).toContain("## 怎么读材料");
    expect(follow.system).not.toContain("## 收尾");
    expect(follow.system).not.toContain("## 到期前看一眼");
    expect([...follow.tools]).toContain("note_item_change");
    expect([...follow.tools]).not.toContain("settle_items");
    const settle = await prep("item-settle");
    expect(settle.system).toContain("## 收尾：这件事办完没有");
    expect(settle.system).toContain("## 到期前看一眼");
    expect(settle.system).not.toContain("## 有新动静");
    expect([...settle.tools]).toContain("settle_items");
    expect([...settle.tools]).toContain("list_items");
    expect([...settle.tools]).not.toContain("note_item_change");
    expect(itemRoleTools("item-settle")).toMatchObject({ requiredTools: ["settle_items"] });
    // 从这件事学习: a proposal, nothing to settle.
    const input = { situationTeaching: "i_1" };
    const teach = itemRoleTools("item-settle", input);
    expect(teach).toMatchObject({ addTools: ["propose_situation"], requiredTools: ["propose_situation"] });
    expect(teach.denyTools).toContain("settle_items");
    expect([...(await prep("item-settle", input)).tools]).not.toContain("propose_situation");
    const job = await createRun(app, { kind: "item-settle", userId: "owner", spaceId: "personal", title: "整理跟进步骤", input });
    expect([...(await prep("item-settle", input, job.id)).tools]).toContain("propose_situation");
    app.db.close();
  });
});
