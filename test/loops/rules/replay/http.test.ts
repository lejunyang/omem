import { expect, it, onTestFinished } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, linkIdentity } from "../../../../src/core/users.ts";
import { setChatSettings } from "../../../../src/kernel/agent/session/threads.ts";
import { saveRule } from "../../../../src/loops/rules/store.ts";
import type { RuleInput } from "../../../../src/loops/rules/types.ts";
import { testApp } from "../../../helpers.ts";

const rule: RuleInput = {
  name: "退款提醒", description: "提到退款就提醒",
  conditions: { field: "message.text", op: "contains", value: "退款" },
  actions: [{ type: "notify" }],
};

async function fixture(edit = true) {
  const app = await testApp();
  const { id } = await createUser(app, { id: "reader", name: "小林" });
  await linkIdentity(app, id, "lark", "ou_reader");
  if (edit) await run(app.db, `insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at)
    values(?,'rules.edit','global','','allow',current_timestamp,'owner',current_timestamp)`, id);
  const server = await startServer(app, { port: 0, quiet: true });
  onTestFinished(async () => {
    await server.close();
    app.db.close();
  });
  const headers = { authorization: `Bearer ${await createApiToken(app, id, "test")}` };
  const post = (payload: Record<string, unknown>) => server.inject({ method: "POST", url: "/api/rules/replay", headers, payload });
  const join = (chat: string, since: number) => run(app.db,
    "insert into lark_chat_members(chat_id,user_id,since_ms,listed_at) values(?,?,?,?)", chat, id, since, new Date().toISOString());
  const message = (mid: string, chat: string, time: number, kind = "user") => run(app.db,
    `insert into lark_messages(message_id,chat_id,sender_name,sender_kind,msg_type,content,create_ms,resources,reactions,mentions)
     values(?,?,?,?,'text','退款',?,'{}','[]','[]')`, mid, chat, "小王", kind, time);
  return { app, id, post, join, message };
}

it("成员没有改规则权限时，回放返回 403", async () => {
  const { post } = await fixture(false);
  expect((await post({ oldRule: rule, rule })).statusCode).toBe(403);
});

it("已保存规则、旧稿或新稿涉及不可见空间时，取样前就返回 403", async () => {
  const { app, post } = await fixture();
  await createSpace(app, { id: "project-b", name: "项目 B" });
  const hidden = await saveRule(app, { ...rule, spaceId: "project-b" });
  const condition = { any: [{ not: { field: "doc.space", op: "in", value: ["project-b"] } }] };
  const action = { type: "agent", space: "project-b" };
  for (const outside of [{ ...rule, spaceId: "project-b" }, { ...rule, conditions: condition }, { ...rule, actions: [action] }]) {
    expect((await post({ oldRule: outside, rule })).statusCode).toBe(403);
    expect((await post({ oldRule: rule, rule: outside })).statusCode).toBe(403);
  }
  expect((await post({ oldRule: hidden.id, rule })).statusCode).toBe(403);
});

it("成员回放只看在群期间的消息，入群前的发言不影响跳过条件，离群后立即失去可见性", async () => {
  const { app, id, post, join, message } = await fixture();
  const at = Date.now() - 10_000;
  await join("oc_group", at);
  await message("om_earlier", "oc_group", at - 1, "owner");
  await message("om_allowed", "oc_group", at);
  await message("om_elsewhere", "oc_other", at + 1);
  const payload = {
    oldRule: { ...rule, conditions: { field: "message.text", op: "contains", value: "发票" } },
    rule: { ...rule, trigger: { unless: ["owner-engaged"] } },
  };
  expect((await post(payload)).json()).toMatchObject({
    checked: 1, compared: 1, oldHits: 0, newHits: 1,
    newOnly: { total: 1, samples: [{ messageId: "om_allowed" }] },
  });
  expect((await post({ ...payload, chatId: "oc_other" })).json()).toMatchObject({ checked: 0 });
  await run(app.db, "delete from lark_chat_members where chat_id=? and user_id=?", "oc_group", id);
  expect((await post({ ...payload, chatId: "oc_group" })).json()).toMatchObject({ checked: 0 });
});

it("规则换空间后，两版共用两个空间的消息，各自只命中本空间", async () => {
  const { app, id, post, join, message } = await fixture();
  const at = Date.now() - 10_000;
  for (const [spaceId, name] of [["project-a", "项目 A"], ["project-b", "项目 B"]]) {
    await createSpace(app, { id: spaceId, name });
    await addMember(app, spaceId, id, "editor");
    const chatId = `oc_${spaceId}`;
    await setChatSettings(app, "lark", chatId, { spaceId });
    await join(chatId, at - 3 * 86400_000);
    await message(`om_${spaceId}`, chatId, at);
  }
  await message("om_older", "oc_project-a", at - 2 * 86400_000);
  await join("oc_other", at);
  await message("om_other", "oc_other", at);
  const oldRule = (await saveRule(app, { ...rule, spaceId: "project-a" })).id;
  const payload = { oldRule, rule: { ...rule, spaceId: "project-b" } };
  const response = await post({ ...payload, days: 1 });
  expect(response.json()).toMatchObject({
    checked: 2, compared: 2, oldHits: 1, newHits: 1,
    oldOnly: { total: 1, samples: [{ messageId: "om_project-a" }] },
    newOnly: { total: 1, samples: [{ messageId: "om_project-b" }] },
  });
  expect((await post({ ...payload, chatId: "oc_project-a" })).json()).toMatchObject({ checked: 2, oldHits: 2, newHits: 0 });
});
