import { afterEach, expect, it } from "vitest";
import { bindPairReader, closePairRecord, openPairRecord, pairToolRecord, prunePairNotes } from "../../../../src/loops/chat/pair/pair-notes.ts";
import { pairChecks, pairVerdictSchema, addPairVerdict, checkSummary } from "../../../../src/loops/chat/pair/pair-checks.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { createRun, runUser } from "../../../../src/kernel/agent/run/runs.ts";
import { loadRole } from "../../../../src/kernel/agent/run/runner.ts";
import { roleGroups, upkeepRoles } from "../../../../src/core/config.ts";
import { runClass } from "../../../../src/kernel/agent/run/run-classes.ts";
import { expandTools } from "../../../../src/agents/tool-help.ts";
import { testApp } from "../../../helpers.ts";
import { run } from "../../../../src/core/db.ts";

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach(f => f()));
const verdict = (severity?: "must" | "minor") => ({ items: [1, 2, 3, 4, 5].map(item => ({ item,
  result: item === 2 && severity ? "no" as const : "yes" as const,
  ...(item === 2 && severity ? { gap: "缺退款时间", basis: "提问第一点", severity } : {}),
})) });
async function fixture() {
  const app = await testApp();
  const worker = await createRun(app, { userId: "owner", kind: "ask", title: "提问" });
  const checker = await createRun(app, { userId: await runUser(app, worker.id), kind: "pair-check", title: "检查", parentId: worker.id });
  const rec = openPairRecord(app, { runId: worker.id, scoutRunId: worker.id, conversationId: "thread", userId: "owner", spaceId: "personal", spaces: ["personal"], maxNotes: 0 });
  bindPairReader(app, rec, checker.id);
  cleanup.push(() => { closePairRecord(app, rec); app.db.close(); });
  const ctx = { app, runId: checker.id, role: "pair-checker", spaceId: "personal", spaces: ["personal"], userId: "owner", actor: "agent" as const, tools: new Set(["pair_progress", "pair_verdict", "pair_note"]) };
  return { app, worker, checker, rec, ctx };
}
it("requires all five distinct checklist items and a basis and severity for each no", () => {
  expect(pairVerdictSchema.safeParse(verdict("must")).success).toBe(true);
  expect(pairVerdictSchema.safeParse({ items: verdict().items.slice(1) }).success).toBe(false);
  expect(pairVerdictSchema.safeParse({ items: [verdict().items[0], ...verdict().items.slice(0, 4)] }).success).toBe(false);
  expect(pairVerdictSchema.safeParse({ items: verdict().items.map(i => i.item === 2 ? { item: 2, result: "no" } : i) }).success).toBe(false);
});
it("registers a read-only role, policy class and role-only verdict tool", async () => {
  const { app } = await fixture(), role = loadRole("pair-checker", app);
  expect(role.writes).toBe(false); expect(role.tools).toContain("read_source"); expect(role.tools).toContain("pair_verdict");
  expect(role.tools).not.toContain("remember"); expect(role.tools).not.toContain("pair_note");
  expect(expandTools(["group:pair"])).not.toContain("pair_verdict");
  expect(upkeepRoles.has("pair-checker")).toBe(true);
  expect(roleGroups.flatMap(g => g.roles).filter(r => r === "pair-checker")).toHaveLength(1);
  expect(runClass("pair-check", "pair-checker")).toBe("pair");
});
it("accepts the complete verdict once and rejects other roles and identities", async () => {
  const { app, worker, ctx } = await fixture();
  expect((await callTool(ctx, "pair_verdict", verdict("must"))).isError).toBeFalsy();
  expect(await checkSummary(app, worker.id)).toMatchObject({ checked: true, gaps: 1, must: 1, checkChanged: false });
  expect((await callTool(ctx, "pair_verdict", verdict())).isError).toBe(true);
  expect((await callTool({ ...ctx, role: "pair-scout" }, "pair_verdict", verdict())).isError).toBe(true);
  expect(() => pairToolRecord({ ...ctx, userId: "member" })).toThrow("只有本轮");
  expect((await callTool(ctx, "pair_note", { ref: "src:unknown", why: "提醒" })).isError).toBe(true);
});
it("a pass retains five checklist outcomes and no gaps", async () => {
  const { app, worker, ctx } = await fixture();
  expect((await callTool(ctx, "pair_verdict", verdict())).text).toContain("通过");
  expect(await pairChecks(app, worker.id)).toHaveLength(5);
  expect((await pairChecks(app, worker.id)).every(r => r.state === "passed" && r.severity === null)).toBe(true);
});
it("closed records reject results and the shared cleanup keeps ninety days", async () => {
  const { app, worker, checker, rec } = await fixture();
  await addPairVerdict(app, rec, checker.id, verdict("minor"));
  const recent = new Date().toISOString(), old = new Date(Date.now() - 91 * 86400_000).toISOString();
  await run(app.db, "update pair_checks set at=? where item<>1", old);
  await run(app.db, "update pair_checks set at=? where item=1", recent);
  await prunePairNotes(app);
  expect(await pairChecks(app, worker.id)).toHaveLength(1);
  closePairRecord(app, rec);
  await expect(() => addPairVerdict(app, rec, "another-check", verdict())).rejects.toThrow("已结束");
});
