// The tool path with no chat channel registered (kernel/tools/channel-points.ts): Feishu's tool hooks are left out, so
// a call uses none of its identities and runs as it is, a rule's `lark:` approver names no one, the reconcile draft
// is not sent, and an ingest's chats are not judged; the checks that are not a channel's still hold.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("../../../src/adapters/channels/lark/hooks/tools.ts", () => ({}));

import { callTool, registerTool, unregisterTools, type ToolContext } from "../../../src/agents/tools.ts";
import { channelPost, runWithChannelIdentity, toolChannelIdentity, toolRuleApprover } from "../../../src/kernel/tools/channel-points.ts";
import { notOwnersBusiness } from "../../../src/kernel/tools/turn.ts";
import { registeredExtensions } from "../../../src/kernel/modules/extension-points.ts";
import { larkActor } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import type { OperationRule } from "../../../src/core/config.ts";
import { all, run } from "../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../src/core/users.ts";
import { listAsks } from "../../../src/kernel/asks/asks.ts";
import { testApp } from "../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => { app = await testApp(); });
afterEach(() => { app.db.close(); });

it("没有登记渠道时：不用任何渠道身份，调用原样执行", async () => {
  expect(registeredExtensions("toolIdentities")).toEqual([]);
  for (const [name, args] of [["lark_read", {}], ["lark_send", {}], ["lark_invite", {}], ["save_rule", {}], ["import_url", { url: "https://tenant.larkoffice.com/docx/Sample" }]] as const)
    expect(toolChannelIdentity(name, args)).toBeUndefined();
  const seen: unknown[] = [];
  const tool = { name: "sample_tool", description: "", schema: z.object({}), handler: () => { seen.push(larkActor.getStore()); return "ok"; } };
  const ctx: ToolContext = { app, userId: "owner", actor: "agent", runId: null, spaceId: "personal", spaces: null, tools: null, larkUserId: "someone" };
  expect(await runWithChannelIdentity(ctx, tool, {})).toBe("ok");
  expect(seen).toEqual([undefined]);
});

it("没有登记渠道时：owner、run、user: 照旧，lark: 不认人，也不会落到同 id 的用户", async () => {
  const member = await createUser(app, { id: "xiaolin", name: "小林" });
  await run(app.db, "insert into lark_people(name,user_id,updated_at) values('小林','u_lin',?)", new Date().toISOString());
  await linkIdentity(app, member.id, "lark", "u_lin", { kind: "alias" });
  expect(await toolRuleApprover(app)).toBe("owner");
  expect(await toolRuleApprover(app, "run")).toBe("owner");
  expect(await toolRuleApprover(app, "user:xiaolin")).toBe("xiaolin");
  await expect(toolRuleApprover(app, "user:nobody")).rejects.toThrow("规则指定的审批人没有可用的 omem 账号");
  await expect(toolRuleApprover(app, "lark:小林")).rejects.toThrow("规则指定的审批人没有可用的 omem 账号");
  await expect(toolRuleApprover(app, "lark:xiaolin")).rejects.toThrow("规则指定的审批人没有可用的 omem 账号");

  // Through a tool rule: refused before anyone is asked, and audited as such.
  const name = "sample_count";
  let calls = 0;
  registerTool({ name, description: "", schema: z.object({}), handler: () => String(++calls) });
  try {
    const rule: OperationRule = { id: "sample", revision: 1, enabled: true, match: { kind: "tool", name }, action: "approve", approval: { approver: "lark:小林" } };
    app.config.security.operationRules = [rule];
    const out = await callTool({ app, userId: "owner", actor: "agent", runId: null, spaceId: "personal", spaces: null, tools: new Set([name]) }, name, {});
    expect(out).toMatchObject({ isError: true, text: "规则指定的审批人没有可用的 omem 账号" });
    expect(calls).toBe(0);
    expect(await listAsks(app)).toHaveLength(0);
    expect(await all(app.db, "select json_extract(detail,'$.result') result from audit_events where action = 'tool.approve'")).toEqual([{ result: "approver unavailable" }]);
  } finally { unregisterTools([name]); }
});

it("没有登记渠道时：对账草稿那一步报错，不当作发出", async () => {
  const ctx: ToolContext = { app, userId: "owner", actor: "agent", runId: null, spaceId: "personal", spaces: null, tools: null };
  await expect(channelPost(ctx, "oc_sample", "草稿")).rejects.toThrow("没有可用的渠道发送");
});

it("没有登记渠道时：整理引用的群不检查，别人请助手做的事照样不建成本人的事项", async () => {
  const member = await createUser(app, { id: "xiaowang", name: "小王" });
  const source = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_sample", title: "项目 A", text: "示例消息" });
  const ingest = await createRun(app, { kind: "ingest", spaceId: "personal", title: "整理", userId: member.id });
  await expect(notOwnersBusiness({ app, userId: member.id, actor: "agent", runId: ingest.id, spaceId: "personal", spaces: null, tools: null }, [`src:${source.id}`])).resolves.toBeUndefined();

  const asked = await createRun(app, { kind: "ask", spaceId: "personal", title: "帮忙", userId: "owner",
    trigger: { via: "chat", by: { key: "name:小林", name: "小林" }, where: "项目 A" } });
  await expect(notOwnersBusiness({ app, userId: "owner", actor: "agent", runId: asked.id, spaceId: "personal", spaces: null, tools: null }, []))
    .rejects.toThrow("这是小林请助手做的事");
});
