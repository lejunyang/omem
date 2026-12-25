import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { one, run } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { getAsk } from "../../../../../src/kernel/asks/asks.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { commandGate } from "../../../../../src/kernel/agent/commands/command-gate.ts";
import { approverByName, commandApprovals } from "../../../../../src/kernel/agent/commands/channel-points.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";

/**
 * A command rule's `lark:<name>` approver (command-gate.ts resolveEntry) now asks Feishu through commandApprovals'
 * approverByName (hooks/command-cards.ts), with the module off too (the owner's decision of 12-18, the same as the
 * tool rules' approver in kernel/tools/channel-points.ts): who approves is read from the people omem keeps, so it is
 * the same person with the module on and off, never the owner instead. Only a person Feishu would have to be asked
 * about (known by email alone) cannot be found while the bot is not connected (it is not started with the module off):
 * the rule then falls back to the owner, as it does with the module on when Feishu cannot find him.
 */
let app: Awaited<ReturnType<typeof testApp>>;
const sent: unknown[] = [];
const batchGetId = vi.fn();
const client = () => ({ im: { message: { create: async (a: unknown) => (sent.push(a), { code: 0, data: { message_id: "om_" + sent.length } }) } },
  contact: { user: { batchGetId } } });
beforeEach(async () => {
  app = await testApp();
  testLarkConfig(app).enabled = true;
  testLarkConfig(app).ownerOpenId = "ou_owner";
  syncModules(app.config);
  sent.length = 0;
  batchGetId.mockReset();
  batchGetId.mockResolvedValue({ code: 0, data: { user_list: [{ user_id: "u_zhou" }] } });
  setLarkClient(client() as never);
  const at = new Date().toISOString();
  await createUser(app, { id: "ann", name: "小安" });
  await run(app.db, "insert into lark_people (name, user_id, updated_at) values (?, ?, ?)", "小安", "u_ann", at);
  await linkIdentity(app, "ann", "lark", "u_ann", { kind: "alias" });
  await createUser(app, { id: "zhou", name: "小周" });
  await run(app.db, "insert into lark_people (name, email, updated_at) values (?, ?, ?)", "小周", "xiaozhou@example.com", at);
  await linkIdentity(app, "zhou", "lark", "u_zhou", { kind: "alias" });
});
afterEach(() => { vi.restoreAllMocks(); setLarkClient(null); syncModules({}); app.db.close(); });

const off = () => syncModules({ modules: { disabled: ["lark"] } });

/** Who the approval of `entry` goes to: the ask's person and what the ask's context says about the approver. */
async function approverOf(entry: string) {
  app.config.security.operationRules = [{ id: "deploy", revision: 1, enabled: true, title: "发布前要批准", action: "approve",
    match: { kind: "command", executable: "acmectl" }, approval: { approver: entry, waitSeconds: 1 } }];
  const runId = (await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "示例任务", input: {} })).id;
  await run(app.db, "update runs set status='running' where id=?", runId);
  const ctx = { app, runId, userId: "owner", commandHomeUser: "owner", actor: "agent" as const, commandTurn: "turn-1", spaces: [], tools: null, spaceId: "personal" };
  const first = await commandGate(app, ctx, { command: "acmectl", args: ["deploy", entry], cwd: "/srv/project-a" });
  expect(first).toMatchObject({ decision: "pending" });
  const ask = await getAsk(app, first.askId!);
  const c = JSON.parse((await one<{ context: string }>(app.db, "select context from asks where id = ?", ask.id))!.context);
  return { userId: ask.userId, approverName: c.approverName, approverWhy: c.approverWhy, lark: c.lark, ownerChoices: c.ownerChoices };
}

it("飞书模块开着和关着：lark:<名字> 认作同一个成员，lark:所有人 和不认识的人都改由本人批准，提示一样", async () => {
  const entries = ["lark:小安", "lark:所有人", "lark:陌生人"];
  const on: Awaited<ReturnType<typeof approverOf>>[] = [];
  for (const entry of entries) on.push(await approverOf(entry));
  expect(on).toEqual([
    { userId: "ann", approverName: "小安", approverWhy: "规则指定的审批人", lark: { id: "u_ann", idType: "user_id" }, ownerChoices: false },
    { userId: "owner", approverName: "本人", approverWhy: "审批人不能是所有人，改由本人批准", lark: { id: "ou_owner", idType: "open_id" }, ownerChoices: true },
    { userId: "owner", approverName: "本人", approverWhy: expect.stringMatching(/^找不到飞书用户「陌生人」（不认识“陌生人”/), lark: { id: "ou_owner", idType: "open_id" }, ownerChoices: true },
  ]);
  expect(commandApprovals()).toBeDefined();

  off();
  expect(commandApprovals()).toBeUndefined();
  sent.length = 0;
  const offResults: Awaited<ReturnType<typeof approverOf>>[] = [];
  for (const entry of entries) offResults.push(await approverOf(entry));
  expect(offResults).toEqual(on);
  // Recognised, not reached: no card goes out and Feishu's directory is not asked.
  expect(sent).toEqual([]);
  expect(batchGetId).not.toHaveBeenCalled();
});

it("飞书模块开着：只知道邮箱的人按邮箱向飞书查到 user_id 后认作成员", async () => {
  expect(await approverOf("lark:xiaozhou@example.com")).toEqual(
    { userId: "zhou", approverName: "小周", approverWhy: "规则指定的审批人", lark: { id: "u_zhou", idType: "user_id" }, ownerChoices: false });
  expect(batchGetId).toHaveBeenCalledTimes(1);
});

it("飞书模块关着：只知道邮箱的人不向飞书查（机器人没有连上），和飞书查不到时一样改由本人批准", async () => {
  off();
  // With the module off its bot is never started: no client to ask.
  setLarkClient(null);
  const result = await approverOf("lark:xiaozhou@example.com");
  expect(result).toMatchObject({ userId: "owner", approverName: "本人", ownerChoices: true });
  expect(result.approverWhy).toMatch(/^找不到飞书用户「xiaozhou@example.com」（按邮箱查人失败：.*飞书机器人未连接/);
  expect(result.approverWhy).toMatch(/改由本人批准$/);
  expect(batchGetId).not.toHaveBeenCalled();
  expect(sent).toEqual([]);
});

it("approverByName 问的是飞书登记的认人，模块关着也问得到同一个人", async () => {
  await expect(approverByName(app, "小安")).resolves.toMatchObject({ userId: "u_ann", name: "小安" });
  await expect(approverByName(app, "所有人")).resolves.toEqual({ all: true });
  off();
  await expect(approverByName(app, "小安")).resolves.toMatchObject({ userId: "u_ann", name: "小安" });
});
