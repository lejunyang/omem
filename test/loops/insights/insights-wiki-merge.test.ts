import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { insertProposal } from "../../../src/kernel/proposals/repository.ts";
import type { ProposalState } from "../../../src/kernel/proposals/types.ts";
import { insightRecords, insights } from "../../../src/loops/insights/insights.ts";
import { testApp } from "../../helpers.ts";

it("留下了什么按提议日期和空间列出可见的重复页合并提议，三项都为零时隐藏", async () => {
  const app = await testApp();
  try {
    app.config.timezone = "Asia/Tokyo";
    const member = await createUser(app, { id: "member-a", name: "小王" });
    const space = "project-a";
    await createSpace(app, { id: space, name: "项目 A" });
    const start = "2026-12-18T15:00:00.000Z";
    const add = async (id: string, state: ProposalState, spaceId = space, userId = "owner", createdAt = start, change: object = { action: "merge", spaceId }) => {
      const level = { level: "space", spaceId } as const;
      await insertProposal(app.db, { ref: { kind: "wiki.promote", id }, from: level, to: level, title: `合并提议 ${id}`,
        origin: { type: "host", userId, runId: null }, change, evidence: { refs: [] }, state, nativeState: state,
        version: "v1", decision: { action: "space.manage", spaceId }, decided: null, expiresAt: null,
        undoUntil: null, resultRefs: [], createdAt });
    };
    await add("a", "pending");
    await add("b", "applied");
    await add("c", "rejected");
    await add("d", "withdrawn");
    await add("promotion", "applied", space, "owner", start, { sourceSlug: "guide" });
    await add("other", "pending", "personal");
    await add("hidden", "rejected", space, member.id);
    await add("private", "applied", personalSpaceId(member.id), member.id);
    await add("old", "pending", space, "owner", "2026-12-18T14:59:59.999Z");
    const day = { from: "2026-12-19", to: "2026-12-19" };
    const metrics = async (space?: string) => (await insights(app, "owner", { ...day, space }, { sections: ["distill"] }))
      .sections[0].metrics.filter(m => m.cell?.table === "提议合并的重复页");
    expect((await metrics(space)).map(m => [m.cell!.col, m.value])).toEqual([["待决定", 1], ["已并", 1], ["否了", 1]]);
    expect((await metrics("personal")).map(m => m.value)).toEqual([1, 0, 0]);
    for (const [id, state] of [["a", "pending"], ["b", "applied"], ["c", "rejected"]]) {
      expect((await insightRecords(app, "owner", { ...day, space }, `distill:merge:${state}`)).records).toEqual([
        { id, at: start, label: `合并提议 ${id}`, link: `#/evolution?proposal=wiki.promote%3A${id}` },
      ]);
    }
    app.config.members.ownerSeesPersonal = false;
    // A space the owner may not read is refused, not shown as empty (insights/counting.ts).
    await expect(() => metrics(personalSpaceId(member.id))).rejects.toThrow(/阅读权限/);
    expect((await metrics()).map(m => m.value)).toEqual([2, 1, 1]);
  } finally {
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});
