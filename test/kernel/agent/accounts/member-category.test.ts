import { expect, it, vi } from "vitest";
import { allProfiles, configSchema } from "../../../../src/core/config.ts";
import { run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { ensureAccountHome, selectedMemberAccount } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { memberRunOrder } from "../../../../src/kernel/agent/accounts/member-run-ai.ts";
import { noteRateLimit } from "../../../../src/kernel/agent/accounts/quota.ts";
import { validateExecution } from "../../../../src/kernel/agent/execution.ts";
import { policyScope } from "../../../../src/kernel/agent/prompt/ai-policy.ts";
import * as dispatch from "../../../../src/kernel/agent/run/dispatch.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { testApp } from "../../../helpers.ts";

it.skipIf(process.platform !== "linux")("主动交办可优先用成员自己的登录，借用和共享仍受限，全局排除仍有效", async () => {
  const app = await testApp();
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/true" });
  try {
    app.baseUrl = "http://127.0.0.1:1";
    for (const id of ["ann", "bob"]) await createUser(app, { id, name: id });
    const profiles = ["codex", "alternate"].map(id => ({ id, transport: "acp", command: process.execPath, model: "m1" }));
    app.config.agents = configSchema.parse({ agents: { default: "codex", profiles } }).agents;
    app.config.credentials.lending = "auto";
    await noteRateLimit(app, allProfiles(app.config).find(p => p.id === "codex")!, {
      type: "rate-limit", window: "five_hour", usedPercent: 10, resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await ensureAccountHome(app, "ann");
    await run(app.db, "insert into kv(key,value) values('agent_account:ann:codex',?)", JSON.stringify({ state: "logged-in" }));
    app.config.agents.members.order = [{ profile: "alternate", use: "shared" }, { profile: "codex", use: "own" }, { profile: "codex", use: "owner" }];
    app.config.agents.policy = configSchema.parse({ agents: { policy: { classes: { agents: {
      deny: ["backend:codex"], use: ["ai:alternate"], strict: true, memberOwn: true,
    } } } } }).agents.policy;
    app.config.agents.members.order.reverse(); // Even when borrowing would ordinarily come first.
    const scope = policyScope(app, "agent");
    expect((await memberRunOrder(app, scope)).map(p => p.use)).toEqual(["own", "shared"]);
    const execution = { profile: "codex", source: "user" as const, reason: "用我自己的" };
    await expect(validateExecution(app, execution, "bob", false, scope)).rejects.toThrow("不用");
    await expect(validateExecution(app, execution, "owner", false, scope)).rejects.toThrow("不用");
    app.config.agents.groups.find(g => g.id === "strong")!.items = [{ profile: "alternate" }, { profile: "codex" }];
    await expect(validateExecution(app, { ...execution, profile: "strong" }, "ann", false, scope)).resolves.toMatchObject({ profile: "codex" });
    await expect(validateExecution(app, { ...execution, profile: "strong" }, "bob", false, scope)).resolves.toMatchObject({ profile: "alternate" });
    const r = await createRun(app, { kind: "agent", userId: "ann", spaceId: "personal-ann", title: "调查" });
    const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ agent: "fixture", text: "完成", stopReason: "end_turn" });
    try {
      const result = await runRole(app, { role: "assistant", userId: "ann", task: "调查", spaceId: "personal-ann", runId: r.id, execution, requiredTools: [] });
      expect(result.ai.profile).toBe("codex");
      expect(selectedMemberAccount(backend.mock.calls[0][1])).toMatchObject({ holder: "ann", use: "own" });
      const auto = await createRun(app, { kind: "agent", userId: "ann", spaceId: "personal-ann", title: "自动选择" });
      await runRole(app, { role: "assistant", userId: "ann", task: "调查", spaceId: "personal-ann", runId: auto.id, requiredTools: [] });
      expect(selectedMemberAccount(backend.mock.calls[1][1])).toMatchObject({ holder: "ann", use: "own" });
    } finally { backend.mockRestore(); }
    const check = (spec?: { ai: { deny: string[] } }) => validateExecution(app, execution, "ann", false, policyScope(app, "agent", undefined, spec));
    await expect(check({ ai: { deny: ["ai:codex"] } })).rejects.toThrow("档案");
    app.config.agents.policy.deny = ["backend:codex"];
    await expect(check()).rejects.toThrow("全局规则");
  } finally {
    setSandboxSupportForTests(undefined);
    app.db.close();
  }
});
