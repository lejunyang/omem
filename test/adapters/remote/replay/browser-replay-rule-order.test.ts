import { expect, it } from "vitest";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { gateOperation } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { currentRules } from "../../../../src/kernel/agent/commands/operation-policy.ts";
import { saveSkill } from "../../../../src/kernel/agent/prompt/specs.ts";
import type { ToolContext } from "../../../../src/kernel/tools/context.ts";
import type { OperationRule } from "../../../../src/core/config.ts";
import { one } from "../../../../src/core/db.ts";
import { BROWSER_STEPS_FILE } from "../../../../src/adapters/remote/browser/browser-steps.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { replayFixture } from "./browser-replay-fixtures.ts";

async function approvedSkill() {
  const f = await replayFixture();
  const skill = "save-order";
  await saveSkill(f.app, { name: skill, description: "保存订单", body: "填写并保存",
    files: { [BROWSER_STEPS_FILE]: JSON.stringify(f.data) } });
  await answerAsk(f.app, (await listAsks(f.app, { status: "pending" }))[0]!.id, { by: "owner", choice: 0 });
  const ctx: ToolContext = { userId: "owner", app: f.app, runId: null, actor: "agent", role: "assistant", spaceId: "personal", spaces: null, tools: null };
  let request = 0;
  const gate = (present: boolean) => gateOperation(f.app, ctx,
    { kind: "http", source: "browser", method: "POST", url: `https://${f.site}/orders/1234/save` },
    { browser: { browserId: "desk", present, requestKey: `request-${++request}`, expiresAt: Date.now() + 60_000, skill } });
  const rule = (id: string, action: OperationRule["action"]): OperationRule => ({
    id, revision: 1, enabled: true, action,
    ...(action === "approve" ? { whenPresent: "ask" as const } : {}),
    match: { kind: "http", host: f.site },
  });
  const saveSettings = async (rules: OperationRule[]) => {
    const server = await startServer(f.app, { port: 0, quiet: true });
    try {
      const reply = await server.inject({ method: "PUT", url: "/api/security/operation-rules", payload: { rules } });
      expect(reply.statusCode).toBe(200);
      expect(reply.json().rules.map((r: OperationRule) => r.id)).toEqual(rules.map(r => r.id));
      expect(currentRules(f.app).map(r => r.id)).toEqual(rules.map(r => r.id));
    } finally { await server.close(); }
  };
  expect(currentRules(f.app)).toMatchObject([{ action: "allow", scope: { skill } }]);
  expect(await gate(false)).toMatchObject({ decision: "allow", reason: "rule" });
  return { ...f, skill, gate, rule, saveSettings };
}

it.each([false, true])("先批准技能，再从设置末尾新增拒绝规则，回放被拒绝（在场：%s）", async present => {
  const f = await approvedSkill();
  const deny = f.rule("site-deny", "deny");
  await f.saveSettings([...currentRules(f.app), deny]);
  expect(await f.gate(present)).toMatchObject({ decision: "deny", reason: "rule" });
});

it.each([false, true])("先批准技能，再从设置末尾新增在场审批规则，回放需要审批（在场：%s）", async present => {
  const f = await approvedSkill();
  const confirm = f.rule("site-confirm", "approve");
  await f.saveSettings([...currentRules(f.app), confirm]);
  const result = await f.gate(present);
  expect(result).toMatchObject({ decision: "pending", reason: "rule" });
  const ask = await one<{ context: string }>(f.app.db, "select context from asks where id=?", result.askId!);
  expect(JSON.parse(ask!.context)).toMatchObject({ ruleId: confirm.id });
});

it.each([
  { first: "allow", second: "deny", decision: "allow" },
  { first: "deny", second: "allow", decision: "deny" },
  { first: "approve", second: "deny", decision: "pending" },
] as const)("技能放行延后时，普通规则仍按 $first → $second 的顺序判定", async ({ first, second, decision }) => {
  const f = await approvedSkill();
  const firstRule = { ...f.rule("ordinary-first", first), scope: { skill: f.skill } };
  const rules = [firstRule, ...currentRules(f.app), f.rule("ordinary-second", second)];
  await f.saveSettings(rules);
  const result = await f.gate(true);
  expect(result).toMatchObject({ decision, reason: "rule" });
  if (decision === "pending") {
    const ask = await one<{ context: string }>(f.app.db, "select context from asks where id=?", result.askId!);
    expect(JSON.parse(ask!.context)).toMatchObject({ ruleId: firstRule.id });
  }
  expect(currentRules(f.app).map(r => r.id)).toEqual(rules.map(r => r.id));
});
