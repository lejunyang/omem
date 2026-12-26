import { seqMap } from "../../../../src/core/seq.ts";
import { expect, vi } from "vitest";
import "../../../../src/main.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import * as routine from "../../../../src/context/items/members/member-routine.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity } from "../../../../src/core/users.ts";
import { __testHandlers, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { forgetReaders } from "../../../../src/kernel/identity/chat-readers.ts";
import { dispatchOwnRules } from "../../../../src/loops/rules/engine.ts";
import { ownRules, saveOwnRule } from "../../../../src/loops/rules/members/personal.ts";
import { forgetBotChatsForTests } from "../../../../src/loops/rules/members/sight.ts";
import type { RuleEvent } from "../../../../src/loops/rules/types.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

export const LIN = "ou_lin", ZHAO = "ou_zhao", OWNER_ID = "ou_owner", GROUP = "oc_team";

/** 小林和小赵都在项目 A 群里，机器人也在。两个人都能管自己的规则、能用 AI，助手跑没跑由用例看。 */
export async function ownRulesApp() {
  const app = await testApp();
  Object.assign(testLarkConfig(app), { enabled: true, appId: "cli_test", ownerOpenId: OWNER_ID });
  app.config.notify.quietStart = app.config.notify.quietEnd = 0;
  await createSpace(app, { id: "team", name: "项目 A" });
  await createSpace(app, { id: "secret", name: "项目 B" });
  for (const [id, name, open] of [["lin", "小林", LIN], ["zhao", "小赵", ZHAO]]) {
    await createUser(app, { id, name });
    await addMember(app, "team", id, "editor");
    await linkIdentity(app, id, "lark", open, { kind: "alias", appId: "cli_test" });
    await grant(app, id, "rules.own");
    await grant(app, id, "rules.own.ai");
    // 看别人的事项：他能看项目 A 的，项目 B 他进不去。
    await grant(app, id, "items.view");
    await join(app, GROUP, id);
  }
  const sent: { to: string; content: string }[] = [], botGroups = new Set([GROUP]);
  setLarkClient({ im: {
    message: {
      create: async ({ data }: any) => { sent.push({ to: data.receive_id, content: data.content }); return { code: 0, data: { message_id: `om_bot${sent.length}`, chat_id: data.receive_id } }; },
      reply: async ({ path, data }: any) => { sent.push({ to: `reply:${path.message_id}`, content: data.content }); return { code: 0, data: { message_id: `om_bot${sent.length}`, chat_id: GROUP } }; },
      patch: async () => ({ code: 0, data: {} }),
      get: async () => ({ code: 0, data: { items: [{ chat_id: GROUP }] } }),
    },
    chatMembers: { isInChat: async ({ path }: any) => ({ code: 0, data: { is_in_chat: botGroups.has(path.chat_id) } }) },
  } } as never);
  vi.spyOn(routine, "accountProblem").mockResolvedValue(null);
  const role = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "退款按未发货的行算。", profileId: "demo" } as never);
  forgetBotChatsForTests(app);
  registerChannel(app, larkChannelInstance(app, "main"));

  let seq = 0;
  const said = (text: string, over: { chat?: Partial<NonNullable<RuleEvent["chat"]>>; sender?: RuleEvent["sender"]; message?: Partial<NonNullable<RuleEvent["message"]>>; via?: RuleEvent["via"]; at?: string } = {}): RuleEvent => {
    const id = `om_${++seq}`;
    return { key: `lark:${id}`, kind: "message", at: over.at ?? new Date().toISOString(), via: over.via ?? "bot", bot: "main",
      chat: { id: GROUP, name: "项目 A 讨论群", kind: "group", ...over.chat }, sender: over.sender ?? { id: "ou_wang", name: "小王", kind: "user" },
      message: { id, text, type: "text", mentionsOwner: false, mentionsBot: false, topicId: null, ...over.message } } as RuleEvent;
  };
  const rule = (userId: string, over: Record<string, unknown> = {}) => saveOwnRule(app, userId, undefined, {
    name: "退款", description: "有人说退款就告诉我", enabled: true, trigger: { event: "message" },
    conditions: { field: "message.text", op: "contains", value: "退款" }, judge: "code", actions: [{ type: "notify" }], ...over }, "user");
  const notices = async (userId: string) => (await all<{ id: string; title: string; body: string; context: string }>(app.db, "select id, title, body, context from notifications where user_id = ? order by rowid", userId))
    .map((n) => ({ ...n, ...JSON.parse(n.context) as { urgency?: string; replacedBy?: string; runId?: string } }));
  const queued = async (kind = "agent") => seqMap(await all<{ id: string }>(app.db, "select id from runs where kind = ? and status = 'queued' order by rowid", kind), (r) => getRun(app, r.id));
  const handle = async (id: string) => {
    const job = await getRun(app, id);
    const out = await __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} } as never);
    await run(app.db, "update runs set status = 'done' where id = ?", id);
    return out as Record<string, unknown>;
  };
  const tell = (...events: RuleEvent[]) => dispatchOwnRules(app, events);
  const firings = async (userId: string) => (await ownRules(app, userId)).rules.flatMap((r) => r.firings);
  /** 库里哪儿都没有这句话：触发不了的，连日志也不留。 */
  const nowhere = async (text: string) => {
    for (const [table, cols] of [["rule_firings", "summary || reason || results"], ["notifications", "title || body"], ["runs", "title || input || output"], ["audit_events", "coalesce(detail, '')"]])
      expect((await one<{ n: number }>(app.db, `select count(*) n from ${table} where instr(${cols}, ?) > 0`, text))!.n, table).toBe(0);
  };
  return { app, role, sent, botGroups, said, rule, notices, queued, handle, tell, firings, nowhere };
}

export async function grant(app: App, userId: string, capability: string, effect: "allow" | "deny" | null = "allow") {
  await run(app.db, "delete from member_capability_overrides where user_id = ? and capability = ?", userId, capability);
  if (effect) await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,'global','',?,'2020-01-01','owner','2020-01-01')", userId, capability, effect);
}

/** 群成员名单里加上他；`since` 是他哪一刻进群。 */
export async function join(app: App, chat: string, userId: string, since: number | null = null) {
  const at = new Date().toISOString();
  await run(app.db, "insert or replace into lark_chat_member_sync(chat_id, checked_at, ok) values(?,?,1)", chat, at);
  await run(app.db, "insert or replace into lark_chat_members(chat_id, user_id, since_ms, listed_at) values(?,?,?,?)", chat, userId, since, at);
  forgetReaders(app);
}
export async function leave(app: App, chat: string, userId: string) {
  await run(app.db, "delete from lark_chat_members where chat_id = ? and user_id = ?", chat, userId);
}
