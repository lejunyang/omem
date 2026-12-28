import { expect, it } from "vitest";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { currentRules, saveOperationRules } from "../../../../src/kernel/agent/commands/operation-policy.ts";
import { saveSkill } from "../../../../src/kernel/agent/prompt/specs.ts";
import type { ToolContext } from "../../../../src/kernel/tools/context.ts";
import type { OperationRule } from "../../../../src/core/config.ts";
import { all, run } from "../../../../src/core/db.ts";
import { browserBridge } from "../../../../src/adapters/remote/bridge/browser-bridge.ts";
import { judgeBrowser } from "../../../../src/adapters/remote/bridge/browser-bridge-gate.ts";
import { replayArguments } from "../../../../src/adapters/remote/browser/browser-replay.ts";
import { BROWSER_STEPS_FILE } from "../../../../src/adapters/remote/browser/browser-steps.ts";
import { replayFixture } from "./browser-replay-fixtures.ts";

it.each([
  { action: "deny", whenPresent: "ask", present: true, decision: "deny" },
  { action: "deny", whenPresent: "ask", present: false, decision: "deny" },
  { action: "approve", whenPresent: "ask", present: true, decision: "pending" },
  { action: "approve", whenPresent: "default", present: true, decision: "allow" },
  { action: "log", whenPresent: "ask", present: true, decision: "allow" },
  { action: "log", whenPresent: "default", present: true, decision: "allow" },
  { action: "log", whenPresent: "ask", present: false, decision: "pending" },
] as const)("假扩展回放：通用 $action 规则、whenPresent=$whenPresent、在场=$present 返回 $decision", async ({ action, whenPresent, present, decision }) => {
  const f = await replayFixture();
  const skill = "save-order", runId = "replay-presence";
  await saveSkill(f.app, { name: skill, description: "保存订单", body: "填写并保存",
    files: { [BROWSER_STEPS_FILE]: JSON.stringify(f.data) } });
  await answerAsk(f.app, (await listAsks(f.app, { status: "pending" }))[0]!.id, { by: "owner", choice: 0 });
  const ordinary: OperationRule = { id: "site-policy", enabled: true, revision: 1, action, whenPresent,
    match: { kind: "http", source: "browser", host: f.site } };
  await saveOperationRules(f.app, [...currentRules(f.app), ordinary]);
  await run(f.app.db, "insert into runs(id,kind,status,title,input,created_at) values(?,'ask','running','','{}',?)", runId, new Date().toISOString());
  const ctx: ToolContext = { app: f.app, runId, actor: "agent", role: "assistant", userId: "owner", spaceId: "personal", spaces: null, tools: null };
  const bridge = browserBridge(f.app, "owner");
  bridge.hello({ browserId: "desk", name: "浏览器", version: "1", sites: [f.site], capabilities: ["bridge-v1:replay"] });
  const result = bridge.send(ctx, "desk", "replay", replayArguments(f.data, { order: "1234" }), 7, undefined, skill);
  try {
    const task = (await bridge.poll("desk", present)).tasks[0]!;
    expect(task).toMatchObject({ kind: "replay", skill });
    const judged = await judgeBrowser(f.app, "owner", { browserId: "desk", taskId: task.taskId, runId,
      method: "POST", url: `https://${f.site}/orders/1234/save`, presence: present,
      progress: { stoppedAt: "save", steps: [{ id: "edit", ok: true, actionDone: true }], text: "订单待保存" } });
    expect(judged).toMatchObject({ decision, reason: decision === "allow" ? "presence" : "rule" });
    const pending = await listAsks(f.app, { status: "pending" });
    expect(pending).toHaveLength(decision === "pending" ? 1 : 0);
    if (decision === "pending") expect(pending[0]!.id).toBe(judged.askId);
    const events = await all<{ detail: string }>(f.app.db, "select detail from audit_events where action='browser.judge' and json_extract(detail,'$.runId')=?", runId);
    expect(events).toHaveLength(1);
    expect(events.map(e => JSON.parse(e.detail))).toMatchObject([{ decision, method: "POST", host: f.site, path: "/orders/1234/save" }]);
  } finally {
    await f.app.emit({ type: "run", runId, status: "cancelled" });
    await result;
  }
});
