/**
 * Demo data for 规则 → 我的规则 as a member, made up: three rules of their own with what the first one did lately, the
 * group they and the bot are both in, and a few messages there. scripts/doc-screens.ts calls it before the shot.
 */
import type { App } from "../src/core/app.ts";
import { run } from "../src/core/db.ts";
import { linkIdentity } from "../src/core/users.ts";
import { createRun } from "../src/kernel/agent/run/runs.ts";
import { saveOwnRule } from "../src/loops/rules/members/personal.ts";
import { recordFiring } from "../src/loops/rules/store.ts";

const CHAT = "oc_demo_oncall";

export async function seedOwnRules(app: App, member: string) {
  const at = new Date().toISOString();
  for (const capability of ["rules.own", "rules.own.ai"])
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,'global','','allow',?,'owner',?)", member, capability, at, at);
  await linkIdentity(app, member, "lark", `ou_${member}`, { appId: "cli_demo" });
  await run(app.db, "insert or replace into lark_chat_member_sync(chat_id,checked_at,ok) values(?,?,1)", CHAT, at);
  await run(app.db, "insert or replace into lark_chat_members(chat_id,user_id,listed_at) values(?,?,?)", CHAT, member, at);

  const save = (rule: Record<string, unknown>) => saveOwnRule(app, member, undefined, { judge: "code", enabled: true, ...rule }, "user");
  await save({ name: "周五整理我的进展", description: "每周五下午把我这周做完的和没做完的列给我", trigger: { event: "schedule", cron: "0 16 * * 5" }, actions: [{ type: "agent", task: "列出我这周做完的、没做完的和下周要接着做的" }] });
  await save({ name: "编码没跑成告诉我", description: "我交办的编码失败了告诉我", trigger: { event: "omem", omemTypes: ["run.failed"] }, conditions: { field: "omem.kind", op: "in", value: ["code"] }, actions: [{ type: "notify" }] });
  const asked = await save({
    name: "有人问退款先查一下", description: "值班群里有人问退款，先让助手查清楚再告诉我",
    trigger: { event: "message", waitMinutes: 2, unless: ["answered"] },
    conditions: { all: [{ field: "chat.id", op: "equals", value: CHAT }, { field: "message.text", op: "contains", value: "退款" }] },
    actions: [{ type: "agent", task: "查一下是哪种退款、口径写在哪，给我一句能直接回的话", reply: "draft" }],
  });
  const looked = await createRun(app, { kind: "agent", userId: member, spaceId: `personal-${member}`, title: "规则「有人问退款先查一下」", input: {} });
  await run(app.db, "update runs set status = 'done', started_at = ?, finished_at = ?, output = ? where id = ?", at, at, JSON.stringify({ text: "部分发货只退未发货那几行的实付，口径在《退款规则》第三节。" }), looked.id);
  await recordFiring(app, { ruleId: asked.id, eventKey: "lark:om_demo_own_1", judgedBy: "code", reason: "消息里提到退款", summary: "群「示例商城值班群」里 小王：部分发货的退款金额按哪个口径算？", results: [{ action: "agent", ok: true, detail: "交给助手，要发的话先给你看", runId: looked.id }] });
  await recordFiring(app, { ruleId: asked.id, eventKey: "lark:om_demo_own_2", judgedBy: "code", reason: "消息里提到退款", summary: "群「示例商城值班群」里 小李：退款单导不出来", results: [{ action: "skip", ok: true, detail: "已经有人回复了" }] });
  return asked.id;
}
