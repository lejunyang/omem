import { expect, it, vi } from "vitest";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { credentialCommand } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
import { describeCall } from "../../../../src/kernel/agent/commands/operation-facts.ts";
import { commandLoan } from "../../../../src/kernel/modules/plugins/loans/commands.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { decideLoan } from "../../../../src/kernel/modules/plugins/loans/policy.ts";
import { loanCapabilities, loanPolicy } from "../../../../src/kernel/modules/plugins/loans/schema.ts";
import { borrowedToolConnection } from "../../../../src/kernel/modules/plugins/loans/tools.ts";
import { setConnectionSharing } from "../../../../src/kernel/identity/connections/connection-sharing.ts";
import { registerLoginProvider } from "../../../../src/kernel/identity/connections/providers.ts";
import { markShareable } from "../../../../src/kernel/identity/connections/shareable-providers.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { testApp } from "../../../helpers.ts";

it("借用权限按角色、个人和档案隔离，逐个检查权限点与资源，拒绝优先", async () => {
  const app = await testApp();
  try {
    await createUser(app, { id: "reader", name: "小林", role: "member" });
    await createSpace(app, { id: "project-a", name: "项目 A" });
    await addMember(app, "project-a", "reader", "editor");
    const caps = loanCapabilities.parse([{ id: "sql.query", label: "查询" }, { id: "log.read", label: "日志" }]);
    const policy = loanPolicy.parse({ fallback: "deny", groups: [{ name: "报表", values: ["prod.report.*", "prod.sales.total"] }], rules: [
      { subject: "spaceRole:editor", space: "project-a", target: "cap:sql.query", match: "resource", group: "报表", action: "allow" },
      { subject: "role:member", target: "cap:log.read", match: "all", action: "allow" },
      { subject: "guest:guide", target: "cap:sql.query", match: "resource", values: ["prod.sales.total"], action: "approve" },
      { subject: "user:reader", target: "*", match: "keyword", values: ["private"], action: "deny" },
    ] });
    const user = { user: "reader", space: "project-a" }, guest = { ...user, guest: "guide" };
    const query = { capability: "sql.query", resources: ["prod.sales.total", "prod.report.daily"] };
    const log = { capability: "log.read" };
    const check = (who: typeof user | typeof guest, requires: { capability: string; resources?: string[] }[], text = "") =>
      decideLoan(app, policy, caps, who, { target: "command:demo", requires, texts: [text] }).then(r => r.action);
    expect(await check(user, [query, log])).toBe("allow");
    expect(await check(user, [query], "pRivate")).toBe("deny");
    expect(await check({ ...user, space: "other" }, [query])).toBe("deny");
    expect(await check(user, [{ ...query, resources: [...query.resources, "prod.reporting.summary"] }])).toBe("deny");
    expect(await check(guest, [query])).toBe("deny");
    expect(await check(guest, [{ ...query, resources: ["prod.sales.total"] }])).toBe("approve");
    expect(await check(guest, [log])).toBe("deny");
    expect(await check(user, [{ capability: "other" }])).toBe("deny");
    expect(loanCapabilities.safeParse([...caps, caps[0]]).success).toBe(false);
    expect(loanPolicy.safeParse({ ...policy, groups: [] }).success).toBe(false);
    expect(loanPolicy.safeParse({ ...policy, rules: [{ ...policy.rules[0], values: ["*"] }] }).success).toBe(false);
  } finally { app.db.close(); }
});

it("同一条动态命令的权限点、远端预检键和借用资源分别判断", async () => {
  const app = await testApp();
  const caps = [{ id: "report.read", label: "查报表" }];
  const drop = await registerCredential("demo", { id: "sample", name: "示例", login: async () => ({ user: "demo" }),
    provides: { commands: [{ name: "demo-query", describe: ({ argv }) => ({
      op: "batch", effect: "read", dynamic: true, resource: "batch:sample",
      requires: [{ capability: "report.read", resources: [...argv] }],
    }) }] } }, () => ({}), app, undefined, caps);
  try {
    await createUser(app, { id: "reader", name: "小林" });
    const ctx = { app, actor: "agent" as const, runId: null, userId: "reader", spaceId: "personal-reader", spaces: [], tools: new Set<string>() };
    const query = async (argv: string[]) => {
      const entry = credentialCommand("demo-query", argv)!;
      const operation = await describeCall(app, entry, { command: "demo-query", argv, cwd: app.home, runId: null, member: "reader" });
      expect(operation?.resource).toBe("batch:sample");
      return commandLoan(ctx, entry, argv, operation);
    };
    expect(await query(["reports.orders"])).toBe("deny");
    app.config.plugins.loans = { demo: loanPolicy.parse({ fallback: "deny", groups: [], rules: [
      { subject: "members", target: "cap:report.read", match: "resource", values: ["reports.*"], action: "allow" },
    ] }) };
    expect(await query(["reports.orders", "reports.totals"])).toBe("allow");
    expect(await query(["reports.orders", "other.records"])).toBe("deny");
  } finally { drop(); app.db.close(); }
});

it("插件工具只核对共享连接，调用期间撤回规则后不再发送请求", async () => {
  const app = await testApp();
  const undo = [registerLoginProvider({ id: "demo", label: "示例", channel: "demo", unavailable: () => null }), markShareable("demo")];
  try {
    await createUser(app, { id: "reader", name: "小林" });
    await storeConnection(app, { userId: "owner", provider: "demo", accountId: "o", accountName: "本人", scopes: [], accessToken: "demo" });
    await setConnectionSharing(app, "owner", "demo", { scope: "all" });
    const ctx = { app, userId: "reader", actor: "agent" as const, runId: null, spaceId: "personal-reader", spaces: [], tools: new Set<string>() };
    const plugin = { id: "demo", loanCapabilities: [{ id: "log.read", label: "日志" }] };
    const tool = { name: "demo_log", loan: "log.read" };
    const fetch = vi.fn(async () => new Response("ok"));
    const own = { account: "demo", scopes: [], base: null, fetch };
    const shared = { ...own, shared: { owner: "owner", ownerName: "本人", for: "reader", forName: "小林" } };
    const connection = borrowedToolConnection(ctx, plugin, tool, {}, async () => shared);
    expect(await borrowedToolConnection(ctx, plugin, tool, {}, async () => own)("demo")).toBe(own);
    await expect(connection("demo")).rejects.toThrow(/借用权限/);
    app.config.plugins.loans = { demo: loanPolicy.parse({ fallback: "deny", groups: [], rules: [
      { subject: "members", target: "cap:log.read", match: "all", action: "allow" },
    ] }) };
    const c = await connection("demo");
    await c!.fetch("/read");
    app.config.plugins.loans.demo.rules = [];
    await expect(c!.fetch("/read")).rejects.toThrow(/借用权限/);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally { for (const stop of undo) stop(); app.db.close(); }
});
