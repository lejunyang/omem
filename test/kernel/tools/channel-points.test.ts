// The tool path through Feishu's tool hooks (kernel/tools/channel-points.ts, adapters/channels/lark/hooks/tools.ts):
// the same identity, approver and member judgments as before they went through the extension point. Identity is
// asked of Feishu while its module is off too (a call must not fall onto the owner's login); the reconcile post
// and the cited-chat check stop with the module.
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { callTool, registerTool, unregisterTools, type ToolContext } from "../../../src/agents/tools.ts";
import { channelPost, runWithChannelIdentity, toolChannelIdentity, toolRuleApprover } from "../../../src/kernel/tools/channel-points.ts";
import { notOwnersBusiness } from "../../../src/kernel/tools/turn.ts";
import { setDisabledModules } from "../../../src/kernel/modules/switch.ts";
import { LARK_TOOL_IDENTITIES, larkToolIdentity } from "../../../src/adapters/channels/lark/tools/identity.ts";
import { larkActor, larkCli, setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { resetLarkAuthForTests } from "../../../src/adapters/channels/lark/identity/lark-auth.ts";
import { clearRiskCache } from "../../../src/adapters/channels/lark/lark-cli-tools.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { listAsks } from "../../../src/kernel/asks/asks.ts";
import { scopesFor } from "../../../src/kernel/identity/features.ts";
import { storeConnection } from "../../../src/kernel/identity/vault.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { decideRunAs, endActing } from "../../../src/loops/rules/run-as.ts";
import { saveRule } from "../../../src/loops/rules/store.ts";
import type { OperationRule } from "../../../src/core/config.ts";
import { all, run } from "../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../src/core/users.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

const member = "ann";
const group = "oc_sample";
let app: Awaited<ReturnType<typeof testApp>>;
let calls: { args: string[]; actor?: string; credential?: string }[];
const ruleRuns: string[] = [];

beforeEach(async () => {
  app = await testApp();
  app.config.approvals.waitSeconds = 0;
  testLarkConfig(app).appId = "cli_example";
  testLarkConfig(app).ownerOpenId = "ou_owner";
  resetLarkAuthForTests();
  clearRiskCache();
  await createUser(app, { id: member, name: "小安" });
  await run(app.db, "insert into lark_people(name,user_id,updated_at) values('小安','u_ann',?)", new Date().toISOString());
  await linkIdentity(app, member, "lark", "u_ann", { kind: "alias" });
  calls = [];
  setLarkCliForTests(async (args, _cwd, credential) => {
    calls.push({ args, actor: larkActor.getStore()?.userId, credential });
    if (args.at(-1) === "--help") return "Risk: read";
    return { data: { values: [["示例"]] } };
  });
});

afterEach(() => {
  setDisabledModules([]);
  for (const id of ruleRuns.splice(0)) endActing(id);
  setLarkCliForTests(null);
  setLarkClient(null);
  resetLarkAuthForTests();
  app.db.close();
});

/** An owner's rule run that may switch to the member (who agreed and connected Feishu). */
async function ruleRun(): Promise<ToolContext> {
  await storeConnection(app, { userId: member, provider: "lark", accountId: "fixture", accountName: "小安",
    scopes: scopesFor("lark", ["doc-write"]), accessToken: "sample-token", expiresIn: 7200 });
  const rule = await saveRule(app, { name: "填周报", enabled: true, description: "用成员自己的身份查数据", trigger: { event: "schedule", cron: "0 17 * * 5" }, judge: "code",
    actions: [{ type: "agent", spec: "assistant", task: "整理周报", reply: "none", runAs: [member] }] }, "user", "owner");
  await decideRunAs(app, rule.id, member, true, member);
  const { id } = await createRun(app, { kind: "agent", spaceId: "personal", title: "填周报", userId: "owner", input: { rule: { id: rule.id, runAs: [member] } } });
  ruleRuns.push(id);
  return { app, runId: id, actor: "agent", spaceId: "personal", spaces: null, tools: null, larkChats: [group], userId: "owner" };
}

it("每个工具的身份和飞书原来的判断一样，飞书模块关着时也一样", () => {
  const cases: [string, Record<string, unknown>][] = [
    ...Object.keys(LARK_TOOL_IDENTITIES).map((name): [string, Record<string, unknown>] => [name, {}]),
    ["lark_doc_fetch", { identity: "bot" }], ["update_situation", { chat: group }], ["list_spaces", {}],
    ["import_url", { url: "https://tenant.larkoffice.com/docx/Sample" }], ["import_url", { url: "https://example.com/a" }],
  ];
  const expected = cases.map(([name, args]) => larkToolIdentity(name, args));
  expect(expected).toContain("owner");
  expect(cases.map(([name, args]) => toolChannelIdentity(name, args))).toEqual(expected);
  setDisabledModules(["lark"]);
  expect(cases.map(([name, args]) => toolChannelIdentity(name, args))).toEqual(expected);
});

it("规则写 lark:名字 时按飞书认出的成员审批，飞书模块关着时也认得出", async () => {
  const name = "sample_count";
  let count = 0;
  registerTool({ name, description: "", schema: z.object({}), handler: () => String(++count) });
  try {
    const rule: OperationRule = { id: "sample", revision: 1, enabled: true, match: { kind: "tool", name }, action: "approve", approval: { approver: "lark:小安" } };
    app.config.security.operationRules = [rule];
    await callTool({ app, userId: "owner", actor: "agent", runId: null, spaceId: "personal", spaces: null, tools: new Set([name]) }, name, {});
    expect(count).toBe(0);
    expect(await listAsks(app, { userId: member, status: "pending" })).toHaveLength(1);
    expect(await all(app.db, "select json_extract(detail,'$.approver') approver from audit_events where action = 'tool.approve'")).toEqual([{ approver: member }]);
  } finally { unregisterTools([name]); }
  await expect(toolRuleApprover(app, "lark:所有人")).rejects.toThrow("规则指定的审批人没有可用的 omem 账号");
  setDisabledModules(["lark"]);
  expect(await toolRuleApprover(app, "lark:小安")).toBe(member);
  expect(await toolRuleApprover(app, "user:ann")).toBe(member);
});

it("换成成员后用他的飞书连接，飞书模块关着时也不落到本人的登录", async () => {
  const ctx = await ruleRun();
  expect((await callTool(ctx, "act_as", { user: member })).isError).toBe(false);
  expect((await callTool(ctx, "lark_read", { command: ["sheets", "+cells-get", "--url", "https://tenant.larkoffice.com/sheets/Sample"] })).isError).toBe(false);
  const remote = calls.filter(c => c.args.includes("--as"));
  expect(remote.length).toBeGreaterThan(0);
  expect(remote.every(c => c.actor === member && c.credential === member)).toBe(true);

  setDisabledModules(["lark"]);
  calls = [];
  const tool = { name: "lark_read", description: "", schema: z.object({}), handler: async () => { await larkCli(["sheets", "+cells-get", "--as", "user"]); return "ok"; } };
  expect(await runWithChannelIdentity({ ...ctx, larkUserId: member }, tool, {})).toBe("ok");
  expect(calls).toMatchObject([{ actor: member, credential: member }]);
  // A tool that never said which identity it uses still may not reach the personal login after the switch.
  const undeclared = "sample_undeclared";
  registerTool({ name: undeclared, description: "", schema: z.object({}), handler: async () => { await larkCli(["im", "+chat-list", "--as", "user"]); return "ok"; } });
  try {
    expect((await callTool(ctx, undeclared, {})).text).toContain("没有声明飞书个人身份");
    expect(calls).toHaveLength(1);
  } finally { unregisterTools([undeclared]); }
});

it("对账草稿由机器人发到关联群；飞书模块关着时报错，不当作发出", async () => {
  const posted: { target: string; type: string }[] = [];
  setLarkClient({ im: { message: {
    create: async (a: { data: { receive_id: string; msg_type: string } }) => {
      posted.push({ target: a.data.receive_id, type: a.data.msg_type });
      return { code: 0, data: { message_id: `om_posted${posted.length}` } };
    },
    patch: async () => ({ code: 0 }),
    list: async () => ({ code: 0, data: { items: [] } }),
  } } });
  const { id } = await createRun(app, { kind: "flow-reconcile", spaceId: "personal", title: "对账", userId: "owner" });
  const ctx: ToolContext = { app, userId: "owner", actor: "agent", runId: id, spaceId: "personal", spaces: null, tools: null, larkChats: [], larkDraft: true };
  await channelPost(ctx, group, "请确认交付时间");
  expect(posted).toEqual([{ target: group, type: "text" }]);
  setDisabledModules(["lark"]);
  await expect(channelPost(ctx, group, "请确认交付时间")).rejects.toThrow("没有可用的渠道发送");
  expect(posted).toHaveLength(1);
});

it("成员的整理引用他不在的群时不建事项；飞书模块关着时采集过的群照样查", async () => {
  const source = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: `lark:${group}`, title: "项目 A", text: "示例消息" });
  const ingest = await createRun(app, { kind: "ingest", spaceId: "personal", title: "整理", userId: member });
  const ctx: ToolContext = { app, userId: member, actor: "agent", runId: ingest.id, spaceId: "personal", spaces: null, tools: null };
  await expect(notOwnersBusiness(ctx, [`src:${source.id}`])).rejects.toThrow("这些消息所在的群");
  setDisabledModules(["lark"]);
  await expect(notOwnersBusiness(ctx, [`src:${source.id}`])).rejects.toThrow("这些消息所在的群");
});
