import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { agentProfileSchema } from "../src/core/config.ts";
import { chooseAI } from "../src/agents/choose-ai.ts";
import { policyScope } from "../src/agents/ai-policy.ts";
import * as doubaoAuth from "../src/agents/doubao-auth.ts";
import { closeVault } from "../src/auth/vault.ts";
import { testApp } from "./helpers.ts";

const fakeAgent = (id: string) => ({ id, name: id, transport: "acp" as const, command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" }, idleTimeoutMs: 60000, model: "m1" });

describe("tmp: count eligibility evaluations", () => {
  it("counts doubaoTokenSource calls in the group-no-token scenario", async () => {
    const app = testApp();
    try {
      const first = fakeAgent("local-first"), current = fakeAgent("local-current");
      const cloud = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "doubao-openapi" });
      app.config.lark.appId = "demo";
      app.config.agents.profiles = [current, cloud, first];
      app.config.agents.routing.automatic = true;
      app.config.agents.routing.candidates = [];
      app.config.agents.groups.push({ id: "writing-test", name: "写作组", items: [{ profile: cloud.id }, { profile: first.id }, { profile: current.id }] });
      app.config.agents.policy.classes.writing = { use: ["writing-test"], deny: [], strict: true, order: "fixed", said: [] };

      const spy = vi.spyOn(doubaoAuth, "doubaoTokenSource");
      const result = await chooseAI(app, { scope: policyScope(app, undefined, undefined, { class: "writing" }),
        current, scene: "tasks", who: "assistant", task: "整理文章", userId: "owner" });
      console.log("group-no-token doubaoTokenSource calls:", spy.mock.calls.length);
      console.log("order:", result?.order.map(p => p.id));
      expect(result?.order.map(p => p.id)).toEqual(["local-first", "local-current"]);
    } finally { closeVault(app.home); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });

  it("counts with the doubao backend in two groups", async () => {
    const app = testApp();
    try {
      const first = fakeAgent("local-first"), current = fakeAgent("local-current");
      const cloud = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "doubao-openapi" });
      app.config.lark.appId = "demo";
      app.config.agents.profiles = [current, cloud, first];
      app.config.agents.routing.automatic = true;
      app.config.agents.routing.candidates = [];
      app.config.agents.groups.push(
        { id: "g1", name: "组一", items: [{ profile: cloud.id }, { profile: first.id }] },
        { id: "g2", name: "组二", items: [{ profile: cloud.id }, { profile: current.id }] },
      );
      app.config.agents.policy.classes.writing = { use: ["g1", "g2"], deny: [], strict: true, order: "fixed", said: [] };

      const spy = vi.spyOn(doubaoAuth, "doubaoTokenSource");
      await chooseAI(app, { scope: policyScope(app, undefined, undefined, { class: "writing" }),
        current, scene: "tasks", who: "assistant", task: "整理文章", userId: "owner" });
      console.log("two-groups doubaoTokenSource calls:", spy.mock.calls.length);
    } finally { closeVault(app.home); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });
});
