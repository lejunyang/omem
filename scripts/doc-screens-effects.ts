/**
 * Demo data for the “效果” tab of 团队跟踪, made up, on the board seedTracking (scripts/doc-screens-tracking.ts) filled in:
 * four weeks of posts nobody answers much, reminders that came and went, three items that dropped the same step of the
 * team's flow, a few levels a person changed. Then one daily look, which proposes what it finds.
 */
import type { App } from "../src/core/app.ts";
import { all, one, run } from "../src/core/db.ts";
import { upsertItem } from "../src/context/items/store.ts";
import { setTierByPerson } from "../src/context/items/tracking/classify.ts";
import { reviewEffects } from "../src/context/items/tracking/effects/propose.ts";
import { addPost, setPost, type Post } from "../src/context/items/tracking/push/posts.ts";
import { NOTHING, saveSignals, storedSignals } from "../src/context/items/tracking/signals/store.ts";
import { workdayHour } from "../src/kernel/runs/work-hours.ts";
import { saveFlow } from "../src/loops/flows/definitions.ts";
import { startFlow } from "../src/loops/flows/engine.ts";
import { reviewTemplates } from "../src/loops/flows/team/template-proposal.ts";
import { changeStep } from "../src/loops/flows/team/steps.ts";

const SPACE = "project-a", DAY = 86_400_000;
const FLOW = `id: shop-delivery
name: 商城需求交付
space: ${SPACE}
description: 一件需求从开发到上线怎么走。
stages:
  - { id: code, name: 开发, by: owner, done: confirm }
  - { id: look, name: 视觉验收, by: { person: team-wang } }
  - { id: test, name: 测试, by: { person: team-chen }, gate: confirm }
  - { id: release, name: 上线, by: wait }
`;

export async function seedEffects(app: App) {
  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString(), itemOf = async (key: string) => (await one<{ item_id: string }>(app.db, "select item_id from external_item_links where external_key=?", key))!.item_id;
  const team = { spaceId: SPACE, chatId: "oc_demo_plan", chatName: "项目 A 排期群" }, need = { ...team, chatId: "oc_demo_need", chatName: "项目 A 需求群" };
  let n = 0;
  const post = async (days: number, p: Pick<Post, "kind" | "text"> & Partial<Pick<Post, "items">>, more: Partial<Post> = {}) => {
    const at = ago(days), { id } = await addPost(app, { ...(p.kind === "nudge" ? need : team), day: at.slice(0, 10), why: "", ...p });
    await setPost(app, id, { state: "sent", askId: "ask_demo", decidedBy: "owner", decidedAt: at, sentAt: more.state && more.state !== "sent" ? null : at, messageId: `om_effect_${++n}`, ...more });
    await run(app.db, "update team_posts set created_at=? where id=?", at, id);
  };
  const reply = (days: number) => ({ outcome: { reply: { by: "team-lin", at: ago(days) } } });
  for (const d of [5, 8, 12, 15, 19, 22, 26]) await post(d, { kind: "status", text: "「项目 A」的需求现在到哪了：共 11 件" }, d === 12 ? { edited: true } : {});
  for (const d of [6, 13, 20]) await post(d, { kind: "change", text: "《地址簿去重》：有了提醒「停太久」" }, d === 13 ? { outcome: { disliked: ago(13) } } : {});
  const about = async (key: string) => ({ kind: "nudge" as const, text: "《优惠券叠加规则调整》停了 5 个工作日，现在怎么样了，还差什么？", items: [{ itemId: await itemOf(key), userId: "team-wang", text: "", key: `demo:${key}`, title: "" }] });
  for (const [d, key] of [[6, "S-1004"], [9, "S-1005"], [12, "S-1009"], [14, "S-1002"], [16, "S-1003"], [20, "S-1012"], [23, "S-1007"]] as const) await post(d, await about(key), d % 2 ? {} : reply(d - 1));
  await post(11, await about("S-1005"), { state: "dropped" }); await post(17, await about("S-1011"), { state: "failed", reason: "他今天已经说过进展" });

  const stored = await storedSignals(app, SPACE), past = (key: string, name: string, days: number, kept: number) => ({ key, object: null, name, source: "团队标准", since: ago(days), seen: ago(days), until: ago(days - kept) });
  for (const [key, name, days, kept, id] of [["S-1001", "停太久", 24, 2, "stuck"], ["S-1002", "停太久", 20, 4, "stuck"], ["S-1003", "停太久", 17, 1, "stuck"], ["S-1006", "停太久", 15, 3, "stuck"], ["S-1010", "停太久", 12, 5, "stuck"], ["S-1003", "快到期还没提测", 13, 2, "soon"], ["S-1010", "快到期还没提测", 10, 1, "soon"]] as const) {
    const had = (await storedSignals(app, SPACE)).get(await itemOf(key)) ?? stored.get(await itemOf(key)) ?? NOTHING;
    await saveSignals(app, await itemOf(key), { ...had, past: [...had.past, past(`team:${id}`, name, days, kept)] }, new Date().toISOString());
  }
  await run(app.db, "insert into signal_feedback(id,space_id,item_id,signal,label,user_id,facts,at) values('sfb_demo',?,?,'team:stuck','停太久','team-chen','{}',?)", SPACE, await itemOf("S-1006"), ago(14));

  await saveFlow(app, FLOW, "owner");
  for (const [i, title] of ["会员等级展示", "满减文案可配置", "订单备注加长", "快递单号识别", "收藏夹分组", "优惠券过期提醒"].entries()) {
    const { id } = await upsertItem(app, undefined, { spaceId: SPACE, userId: "team-lin", title }, "user");
    await startFlow(app, id, "shop-delivery", { actor: "owner", userId: "team-lin" });
    if (i > 2) await changeStep(app, id, { op: "remove", stage: "look" }, "team-lin");
    else if (i === 1) await changeStep(app, id, { op: "gate", stage: "test", gate: "auto" }, "team-lin");
    await run(app.db, "update item_flows set started_at=? where item_id=?", ago(20 - i * 3), id);
  }
  // How long each stage took: the reviews kept when a flow ends, six of them.
  for (const [i, [code, look, test]] of [[3, 0, 1], [2, 1, 2], [4, 0, 1], [3, 2, 1], [5, 1, 3], [2, 0, 1]].entries()) {
    const { id } = await upsertItem(app, undefined, { spaceId: SPACE, userId: "team-lin", title: `走完的需求 ${i + 1}`, status: "done" }, "user");
    let at = 60 - i * 5;
    const stage = (name: string, key: string, days: number, stuck = 0) => ({ id: key, name, state: "done", enteredAt: ago(at), doneAt: ago(at -= days), blocks: Array.from({ length: stuck }, () => ({ at: "", minutes: 60, waitingOn: null, note: "" })), skipped: false, recorded: false });
    const stages = [stage("开发", "code", code), stage("视觉验收", "look", look, Number(i < 3)), stage("测试", "test", test, Number(i === 4)), stage("上线", "release", 1)];
    await run(app.db, "insert into item_flow_reviews(item_id,started_at,flow_id,user_id,ended_at,how,review,updated_at) values(?,?,'shop-delivery','team-lin',?,'completed',?,?)", id, ago(60 - i * 5), ago(at), JSON.stringify({ stages }), ago(at));
  }
  const tweaks = await all<{ id: string }>(app.db, "select id from items where space_id=? and tier='tweak' order by id limit 2", SPACE);
  for (const { id } of tweaks) await setTierByPerson(app, id, "normal", "team-lin", "user");

  let at = new Date(new Date().setHours(11, 0, 0, 0));
  while (await workdayHour(app, at) === null) at = new Date(at.getTime() + DAY);
  await reviewEffects(app, at);
  await reviewTemplates(app, at);
}
