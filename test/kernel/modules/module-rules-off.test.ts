import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { toolList } from "../../../src/agents/tools.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { createUser } from "../../../src/core/users.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { disabledRunModule } from "../../../src/kernel/runs/handlers.ts";
import { dispatchRuleEvent, dispatchRuleEvents, fireAfterWait, fireScheduledRule } from "../../../src/loops/rules/engine.ts";
import { pollFastRules } from "../../../src/loops/rules/fast.ts";
import { dispatchOmemEvent } from "../../../src/loops/rules/omem-events.ts";
import { decideRunAs, myRunAs } from "../../../src/loops/rules/run-as.ts";
import { getRule, listFirings, saveRule } from "../../../src/loops/rules/store.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { testApp } from "../../helpers.ts";

it("关闭规则只停业务触发与旧工作，保留临时唤醒和撤回身份", async () => {
  const app = await testApp();
  const off = () => syncModules({ modules: { disabled: ["rules"] } });
  const on = () => syncModules({});
  const event: RuleEvent = { kind: "message", via: "test", at: new Date().toISOString(), key: "lark:om_sample",
    chat: { id: "oc_sample", name: "项目 A", kind: "group" },
    message: { id: "om_sample", text: "变化", type: "text", topicId: null, mentionsOwner: false, mentionsBot: false } };
  const message = { name: "示例活动", description: "消息变化", judge: "code" as const, enabled: true,
    conditions: { field: "message.text", op: "contains", value: "变化" } as const };
  const notice = { type: "notify", urgent: false } as const;
  try {
    const ordinary = await saveRule(app, { ...message, actions: [notice] });
    const cron = await saveRule(app, { ...message, trigger: { event: "schedule", cron: "0 15 * * 4" }, actions: [notice] });
    const local = { expiresAt: new Date(Date.now() + 60_000).toISOString(), once: false,
      setBy: { runId: null, agent: "assistant", userId: "owner" }, setAt: event.at, watch: "变化" };
    const wake = { type: "wake", note: "醒来检查", target: { spec: "assistant" } } as const;
    const preserved = await saveRule(app, { ...message, actions: [wake], temporary: local }, "agent");
    const direct = await saveRule(app, { ...message, actions: [wake], temporary: local }, "user");
    const mixed = await saveRule(app, { ...message, actions: [wake, notice], temporary: local }, "agent");
    await createUser(app, { id: "member-fixture", name: "小林" });
    const consent = await saveRule(app, { ...message, actions: [{ type: "agent", spec: "assistant", task: "示例", reply: "none", runAs: ["member-fixture"] }] }, "user", "owner");
    await decideRunAs(app, consent.id, "member-fixture", true, "member-fixture");
    expect((await myRunAs(app, "member-fixture"))[0]).toMatchObject({ status: "granted" });

    off();
    expect(toolList().map(t => t.name)).not.toContain("save_rule");
    expect(toolList().map(t => t.name)).toContain("wake");
    expect(ROUTE_RULES["POST /api/command-gate"]).toBeDefined();
    expect(ROUTE_RULES["POST /api/operation-gate/http"]).toBeDefined();
    expect(ROUTE_RULES["GET /api/me/run-as"]).toBe("self");
    expect(ROUTE_RULES["POST /api/me/run-as/:ruleId"]).toBe("self");
    expect(await disabledRunModule({ kind: "rule-script", input: "{}" }, () => undefined)).toBe("rules");
    expect(await disabledRunModule({ kind: "rule-fire", input: "{}" }, () => undefined)).toBe("rules");
    expect(await disabledRunModule({ kind: "agent", input: '{"rule":{"id":"fixture"}}' }, () => undefined)).toBe("rules");
    expect(await disabledRunModule({ kind: "wake", input: "{}" }, () => undefined)).toBeUndefined();
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
      expect((await server.inject("/api/rules")).statusCode).toBe(404);
      expect((await server.inject("/api/me/run-as")).statusCode).toBe(200);
      expect((await server.inject("/api/wakes")).statusCode).toBe(200);
      expect((await server.inject({ method: "POST", url: "/api/rules/" + ordinary.id + "/to-listen" })).statusCode).toBe(404);
    } finally { await server?.close(); }

    await dispatchRuleEvents(app, [event]);
    await fireScheduledRule(app, cron.id);
    await fireAfterWait(app, ordinary.id, event.key, event, { actions: ordinary.actions });
    expect(await pollFastRules(app)).toBe(0);
    expect(await dispatchOmemEvent(app, { type: "item.created", id: "synthetic", title: "模拟变更" })).toBe(false);
    expect(await listFirings(app, ordinary.id)).toHaveLength(0);
    expect(await listFirings(app, cron.id)).toHaveLength(0);
    expect(await listFirings(app, mixed.id)).toHaveLength(0);
    expect(await listFirings(app, direct.id)).toHaveLength(0);
    expect((await listFirings(app, preserved.id))[0]?.results[0]).toMatchObject({ action: "wake", ok: true });
    expect((await getRule(app, ordinary.id)).enabled).toBe(true);
    await decideRunAs(app, consent.id, "member-fixture", false, "member-fixture");
    expect((await myRunAs(app, "member-fixture"))[0]).toMatchObject({ status: "revoked" });
    await expect(() => decideRunAs(app, consent.id, "member-fixture", true, "member-fixture")).rejects.toThrow(/只.*撤回/);

    on();
    await dispatchRuleEvent(app, { ...event, key: "lark:om_reopen" }, r => r.id === ordinary.id);
    expect(await listFirings(app, ordinary.id)).toHaveLength(1);
    expect(toolList().map(t => t.name)).toContain("save_rule");
  } finally { on(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
