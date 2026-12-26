import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { answerAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { operationWho } from "../../../src/kernel/agent/commands/operation-policy.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { memberToolAccess, setPluginToolCapabilities, forgetPluginToolCapabilities } from "../../../src/kernel/identity/tools.ts";
import { all } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity } from "../../../src/core/users.ts";
import { savePluginSettings, type SettingField } from "../../../src/kernel/modules/plugins/settings.ts";
import { asActing } from "../../../src/loops/rules/acting.ts";
import { setDiscussionForTests } from "../../../src/loops/rules/context.ts";
import { dispatchRuleEvent } from "../../../src/loops/rules/engine.ts";
import { runSubjects } from "../../../src/kernel/identity/run-subjects.ts";
import { consented, endActing, runAsForRun, runAsOf, switchIdentity } from "../../../src/loops/rules/run-as.ts";
import { saveRule } from "../../../src/loops/rules/store.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { testApp } from "../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>, home: string;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "run-as-member-"));
  vi.stubEnv("HOME", home);
  app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  await createUser(app, { id: "ann", name: "小安" });
  await linkIdentity(app, "ann", "lark", "ou_ann", { kind: "alias" });
  await createUser(app, { id: "bo", name: "小波" });
  await linkIdentity(app, "bo", "lark", "ou_bo", { kind: "alias" });
});
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 50));
  setDiscussionForTests(null);
  vi.unstubAllEnvs();
  app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
});

const cards = (extra: object = {}) => ({
  name: "协作卡片", description: "协作群里点名谁就以谁的身份查", enabled: true,
  trigger: { event: "schedule" as const, cron: "0 9 * * *" }, judge: "code" as const,
  actions: [{ type: "agent" as const, spec: "assistant", task: "查被点名的人要做什么", reply: "none" as const, runAsAnyone: true, runAsFor: "member" as const, ...extra }],
});
const ruleRun = async (rule: { id: string }) =>
  (await createRun(app, { kind: "agent", spaceId: "personal", title: "卡片", input: { rule: { id: rule.id, runAsAnyone: true, runAsFor: "member" } }, userId: "owner" })).id;

it("任何同意过的成员：不用列名，第一次要用到谁时私聊问他，同意后才能换成他；只有本人能打开", async () => {
  await expect(() => saveRule(app, cards(), "agent", "bo")).rejects.toThrow(/本人指定/);
  const rule = await saveRule(app, cards(), "user", "owner");
  // Nobody is asked up front.
  expect(await listAsks(app, { userId: "ann", status: "pending" })).toHaveLength(0);
  expect(await runAsOf(app, rule)).toEqual([]);
  const runId = await ruleRun(rule);
  const spec = { id: rule.id, runAsAnyone: true, runAsFor: "member" as const };
  // Named by Feishu open_id: asked now, privately, and skipped this time.
  await expect(() => switchIdentity(app, runId, spec, "ou_ann")).rejects.toThrow(/私聊里请小安同意/);
  const [q] = await listAsks(app, { userId: "ann", status: "pending" });
  expect(q.conversationId).toBeNull();
  expect(q.question).toContain("协作卡片");
  // Asking again before an answer does not send a second card.
  await expect(() => switchIdentity(app, runId, spec, "ann")).rejects.toThrow(/还没同意/);
  expect(await listAsks(app, { userId: "ann", status: "pending" })).toHaveLength(1);
  await answerAsk(app, q.id, { choice: 0, by: "ann" });
  await vi.waitFor(async () => expect(await consented(app, rule.id, "ann")).toBe(true));
  expect(await switchIdentity(app, runId, spec, "小安")).toBe("ann");
  expect((await runAsOf(app, rule)).map((p) => [p.userId, p.status])).toEqual([["ann", "granted"]]);
  // The view a plugin reads: who was asked, whether act_as would take them, their open_id.
  expect(await runAsForRun(app, runId)).toMatchObject({ ruleId: rule.id, anyone: true, forMember: true, acting: "ann", members: [{ userId: "ann", usable: true, larkOpenId: "ou_ann" }] });
  // Two members with the same name must be told apart.
  await createUser(app, { id: "ann2", name: "小安" });
  await expect(() => switchIdentity(app, runId, spec, "小安")).rejects.toThrow(/2 个成员/);
  await expect(() => switchIdentity(app, runId, spec, "nobody")).rejects.toThrow(/找不到成员/);
  // A listed-only rule still refuses people it did not list.
  await expect(() => switchIdentity(app, runId, { id: rule.id, runAs: ["ann"] }, "bo")).rejects.toThrow(/没有列/);
  endActing(runId);
  // Saving the rule again keeps who was asked.
  await saveRule(app, { ...cards(), id: rule.id }, "user", "owner");
  expect(await runAsOf(app, rule)).toHaveLength(1);
});

it("换成成员后，这一段按他来：只查他能看的空间，通知发给他，命令的调用者是他，插件看到的是他", async () => {
  await createSpace(app, { id: "proj", name: "项目 A" });
  await createSpace(app, { id: "secret", name: "本人的保密空间" });
  await addMember(app, "proj", "ann");
  const rule = await saveRule(app, cards(), "user", "owner");
  const runId = await ruleRun(rule);
  const spec = { id: rule.id, runAsAnyone: true, runAsFor: "member" as const };
  await expect(() => switchIdentity(app, runId, spec, "ann")).rejects.toThrow();
  await answerAsk(app, (await listAsks(app, { userId: "ann", status: "pending" }))[0].id, { choice: 0, by: "ann" });
  await vi.waitFor(async () => expect(await consented(app, rule.id, "ann")).toBe(true));
  const ctx: ToolContext = { app, actor: "agent", userId: "owner", runId, spaceId: "personal", spaces: null } as ToolContext;
  const spacesSeen = async () => (await callTool(ctx, "list_spaces", {})).text;
  expect(await spacesSeen()).toContain("secret");
  expect((await operationWho(ctx)).member).toBe("owner");

  await switchIdentity(app, runId, spec, "ann");
  expect(await runSubjects(app, runId)).toEqual({ beneficiaryId: "ann", identityId: "ann", payerId: null });
  const shown = await spacesSeen();
  expect(shown).toContain("proj");
  expect(shown).not.toContain("secret");
  expect((await operationWho(ctx)).member).toBe("ann");
  expect(asActing(ctx).userId).toBe("ann");
  const sent = await callTool(ctx, "notify", { title: "管家在等你回答", body: "协作「示例」的第 2 阶段要你选方案" });
  expect(sent.isError).toBe(false);
  expect(await all(app.db, "select user_id from notifications where title = '管家在等你回答'")).toEqual([{ user_id: "ann" }]);

  // Back to the owner: everything is the owner's again.
  await switchIdentity(app, runId, spec, null);
  expect(await runSubjects(app, runId)).toEqual({ beneficiaryId: "owner", identityId: "owner", payerId: null });
  expect(await spacesSeen()).toContain("secret");
  expect((await operationWho(ctx)).member).toBe("owner");
  await callTool(ctx, "notify", { title: "给本人的", body: "汇总" });
  expect(await all(app.db, "select user_id from notifications where title = '给本人的'")).toEqual([{ user_id: "owner" }]);

  // A rule that only gathers with members' logins (the default): still the owner's scope, approvals and notices.
  await switchIdentity(app, runId, { id: rule.id, runAsAnyone: true }, "ann");
  expect(await runSubjects(app, runId)).toEqual({ beneficiaryId: "owner", identityId: "ann", payerId: null });
  expect(await spacesSeen()).toContain("secret");
  expect((await operationWho(ctx)).member).toBe("owner");
  expect(asActing(ctx).userId).toBe("owner");
  endActing(runId);
});

it("静默排查的规则也带上以谁的身份运行", async () => {
  saveAgentSpec(app, { name: "card-helper", description: "卡片", prompt: "查。" }, "user");
  await saveRule(app, {
    name: "点名就查", description: "协作群里点名成员就静默查", enabled: true,
    trigger: { event: "message", once: "event" }, judge: "code",
    conditions: { field: "message.mentionsOwner", op: "is", value: true },
    actions: [{ type: "agent", spec: "card-helper", task: "", ownTopic: false, reply: "silent", runAsAnyone: true }],
  }, "user", "owner");
  setDiscussionForTests(async () => [{ id: "om_1", at: Date.now(), who: "管家", kind: "user", text: "需要你回答", parentId: null, topicId: null }]);
  const e: RuleEvent = { key: "lark:om_1", kind: "message", at: new Date().toISOString(), chat: { id: "oc_c", name: "【协作】示例", kind: "group" },
    sender: { name: "管家", kind: "bot" }, message: { id: "om_1", text: "需要你回答", type: "interactive", mentionsOwner: true, mentionsBot: false, topicId: null, cardTitle: "需要你回答" }, via: "test" };
  await dispatchRuleEvent(app, e);
  const [r] = await all<{ input: string }>(app.db, "select input from runs where kind = 'agent'");
  const input = JSON.parse(r.input);
  expect(input.rule).toMatchObject({ runAsAnyone: true });
  expect(input.silent).toMatchObject({ chatId: "oc_c" });
  expect(input.task).toContain("act_as");
});

it("命令判定拿到调用者自己的插件设置，插件全局配置仍是本人的", async () => {
  const { registerCredential, credentialMethod } = await import("../../../src/kernel/agent/credentials/credential-registry.ts");
  const { judgeCredential } = await import("../../../src/kernel/agent/credentials/credential-hooks.ts");
  const values: Record<string, Record<string, string>> = { owner: { reply: "owner", shared: "本人配的名单" }, ann: { reply: "bot", shared: "" } };
  const drop = await registerCredential("fixture", { id: "judged", name: "示例登录", login: async () => ({ user: "demo" }),
    provides: { commands: [{ name: "sample-judged", readOnly: [{ subcommand: ["show"] }], state: [".judged"] }] } },
    () => values.owner, app, (userId) => values[userId] ?? {});
  try {
    const seen: unknown[] = [];
    const judge = async (_call: unknown, ctx: { settings: unknown; userSettings: unknown }) => { seen.push([ctx.settings, ctx.userSettings]); return { action: "allow" as const }; };
    const method = credentialMethod("fixture:judged")!;
    for (const member of ["ann", "owner"]) await judgeCredential(app, method, judge, { command: "sample-judged", argv: ["show"], cwd: home, member, runId: null });
    expect(seen).toEqual([[values.owner, values.ann], [values.owner, values.owner]]);
  } finally { drop(); }
});

it("插件设置按人存，成员改的只是自己的；标了 members 的插件工具成员也能用", async () => {
  const fields: SettingField[] = [{ key: "reply", label: "回复方式", description: "", type: "select", options: ["notify", "bot"], default: "notify" }];
  expect(await savePluginSettings(app, "demo", fields, "ann", "personal", { reply: "bot" })).toMatchObject({ reply: "bot" });
  expect(await savePluginSettings(app, "demo", fields, "owner", "personal", {})).toMatchObject({ reply: "notify" });

  const access = async (user: string) => (await memberToolAccess(app, user))("demo_set_mine");
  expect(await access("ann")).toMatchObject({ deniedCapability: "owner" });
  setPluginToolCapabilities([{ name: "demo_set_mine", write: true, capability: "ask.send" }]);
  try {
    expect("deniedCapability" in await access("ann")).toBe(false);
  } finally { forgetPluginToolCapabilities(["demo_set_mine"]); }
});
