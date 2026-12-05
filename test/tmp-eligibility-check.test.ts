import { afterEach, expect, it } from "vitest";
import { testApp } from "./helpers.ts";
import { closeVault } from "../src/auth/vault.ts";
import { saveDoubaoToken, setDoubaoFetchForTests } from "../src/agents/doubao.ts";
import { agentProfileSchema } from "../src/core/config.ts";
import { backendEligibilityReason } from "../src/agents/backend-eligibility.ts";
import { policyScope } from "../src/agents/ai-policy.ts";

const cloud = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "doubao-openapi" });
const apps: ReturnType<typeof testApp>[] = [];

afterEach(() => { setDoubaoFetchForTests(null); for (const app of apps.splice(0)) { closeVault(app.home); app.db.close(); } });

it("internal replay/eval kinds get no policy scope, and doubao is blocked by the agents default", () => {
  const app = testApp(); apps.push(app);
  app.config.lark.appId = "demo";
  saveDoubaoToken(app.home, { appId: "demo", accessToken: "owner-token", expiresAt: new Date(Date.now() + 7200_000).toISOString(), savedAt: "" });
  expect(policyScope(app, "replay-arm")).toBeUndefined();
  expect(policyScope(app, "eval-arm")).toBeUndefined();
  // runner.ts:1111 passes classId: scope?.classId -> undefined -> eligibility defaults to "agents"
  expect(backendEligibilityReason(app, cloud, { userId: "owner", classId: policyScope(app, "replay-arm")?.classId })).toBeTruthy();
  // a normal chat class is allowed
  expect(backendEligibilityReason(app, cloud, { userId: "owner", classId: "chat" })).toBeUndefined();
});
