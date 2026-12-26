/**
 * Demo data for deleting on purpose (web/src/modules/erasure), made up: a private chat of 小林 with memories, pages and
 * items written from it, notes much was written from, deletions at every stage, what is not collected again, and
 * requests about what others brought into 示例商城. scripts/doc-screens.ts calls it before its shots.
 */
import type { App } from "../src/core/app.ts";
import { one, run } from "../src/core/db.ts";
import { persistChatMessages, type LarkMessage } from "../src/adapters/channels/lark/messages/lark-messages.ts";
import { conclude } from "../src/context/erasure/rewrite.ts";
import { confirm, goOn, undo } from "../src/context/erasure/service.ts";
import { upsertItem } from "../src/context/items/store.ts";
import { remember } from "../src/context/memory/store.ts";
import { upsertSource } from "../src/context/sources/store.ts";
import { writePage } from "../src/context/wiki/pages/storage.ts";
import { decideProposal, submitProposal } from "../src/kernel/proposals/service.ts";

export type EraseDemo = { chat: string; notes: string; team: string; stuck: string; hidden: string };

/** `member`: someone with the shop in reach. */
export async function seedErasures(app: App, member: string): Promise<EraseDemo> {
  const space = `personal-${member}`, hours = (n: number) => new Date(Date.now() - n * 3600_000);
  const doc = async (key: string, title: string, text: string, spaceId = space, by = member) =>
    (await upsertSource(app, { spaceId, kind: "doc", uri: `https://tenant.larkoffice.com/docx/DemoErase${key}`, title, text, meta: { documentId: `erase_${key}`, capturedBy: by } })).id;
  const talk = async (chat: string, name: string, lines: [number, string, string][], mode: "p2p" | "group" = "p2p") => {
    await persistChatMessages(app, { chatId: chat, spaceId: space, name, chat: { mode, kind: mode }, userId: member, messages: lines.map(([ago, who, content], i) =>
      ({ message_id: `om_${chat}_${i}`, chat_id: chat, msg_type: "text", content, create_time: hours(ago).toISOString(), sender: { id: `ou_${who === "小林" ? member : who}`, name: who, sender_type: "user" } }) as LarkMessage) });
    return (await one<{ id: string }>(app.db, "select id from sources where uri = ? and space_id = ?", `lark:${chat}`, space))!.id;
  };
  const say = (subject: string, content: string, ...refs: string[]) => remember(app, { spaceId: space, kind: "fact", subject, content, sourceRefs: refs, userId: member });

  const chat = await talk("oc_erase_qing", "阿青", [
    [31, "阿青", "周末搬家，新地址先别跟组里说"], [30.8, "小林", "好，要帮忙吗？"], [30.7, "阿青", "周六上午十点，两个人就够"], [30.5, "阿青", "搬完可能要请两天假"],
    [30.2, "小林", "那下周的发布我来盯"], [29.8, "阿青", "发布清单在共享文档里，照着勾就行"], [6, "阿青", "搬家的事改到下周六了"], [5.8, "小林", "行，发布的事不变？"], [5.7, "阿青", "不变，周四照常发"], [5.5, "小林", "收到"],
  ]);
  const plan = await doc("Release", "项目 A 发布清单", "# 项目 A 发布清单\n\n周四照常发布，发布前跑一遍回归。\n值班的人盯两个小时。");
  await say("阿青搬家", "阿青下周六上午搬家，新地址先不跟组里说", `src:${chat}#L1-L3`, `src:${chat}#L7`);
  await say("阿青请假", "阿青搬完家可能请两天假", `src:${chat}#L4`);
  await say("项目 A 发布日", "项目 A 每周四发布，搬家那周由小林盯", `src:${chat}#L5`, `src:${plan}#L3`);
  await upsertItem(app, undefined, { spaceId: space, kind: "todo", title: "帮阿青搬家", detail: "下周六上午十点", sourceRefs: [`src:${chat}#L3`], userId: member });
  await writePage(app, space, "people/qing", { meta: { title: "阿青", summary: "项目 A 的发布负责人" }, body: `阿青下周六搬家，新地址先不说。[聊天](src:${chat}#L1)` });
  await writePage(app, space, "release/duty", { meta: { title: "项目 A 怎么发布", summary: "发布的日子、清单和谁来盯" }, body: `## 什么时候发\n\n每周四照常发布，发布前跑一遍回归。[清单](src:${plan}#L3)\n\n## 谁来盯\n\n阿青请假的那周由小林盯。[聊天](src:${chat}#L4-L5)\n\n值班的人盯两个小时。[清单](src:${plan}#L4)` });

  // One that much was written from.
  const notes = await doc("Notes", "客服复盘会记录合集：部分发货退款、优惠分摊和售后时效，从九月到十二月", Array.from({ length: 80 }, (_, i) => `第 ${i + 1} 条结论：售后单 ${i + 1} 类问题的处理口径，由客服组定。`).join("\n"));
  for (let i = 0; i < 64; i++) await say(`售后口径 ${i + 1}`, `售后单第 ${i + 1} 类问题由客服组定口径`, `src:${notes}#L${i + 1}`, ...(i % 4 ? [] : [`src:${plan}#L3`]));

  // Every stage: one that can be taken back, one with a page nobody managed to write, one done, one taken back.
  const wiped = async (at: number, id: string) => { await goOn(app); await run(app.db, "update erasures set hidden_at = ?, erased_at = ? where id = ?", hours(at).toISOString(), hours(at - 1).toISOString(), id); };
  const health = await talk("oc_erase_health", "小李", [[80, "小李", "体检报告出来了，血糖有点高，别跟别人说"], [79, "小林", "那下周的分享改期吧"], [78, "小李", "改到二十号"]]);
  const roster = await doc("Roster", "分享排期", "每两周一次分享，下一次二十号，由小李讲。");
  await writePage(app, space, "share/plan", { meta: { title: "组内分享怎么排" }, body: `## 频率\n\n每两周一次。[排期](src:${roster}#L1)\n\n## 下一次\n\n小李体检以后改到二十号。[聊天](src:${health}#L2-L3)\n\n由小李讲。[排期](src:${roster}#L1)` });
  await writePage(app, space, "share/health", { meta: { title: "小李这个月的安排" }, body: `二十号有分享。[排期](src:${roster}#L1)\n\n体检报告出来以后先休息一周。[聊天](src:${health}#L1)` });
  await say("分享改期", "小李的分享改到二十号", `src:${health}#L3`, `src:${roster}#L1`);
  const stuck = await confirm(app, member, { scope: { kind: "chat", source: health }, now: true });
  await wiped(50, stuck.id);
  await run(app.db, "update erasure_items set detail = json_set(detail, '$.stuck', json('[6]'), '$.tries', 2) where erasure_id = ? and ref = ?", stuck.id, `${space}/share/plan`);
  await conclude(app, stuck.id);

  const old = await doc("Old", "去年的年终总结（草稿）", "写得不好，重写过了");
  await wiped(200, (await confirm(app, member, { scope: { kind: "sources", sources: [{ id: old }] }, now: true })).id);
  const wrong = await doc("Wrong", "我的读书笔记", "第三章讲的是怎么拆需求");
  const back = await confirm(app, member, { scope: { kind: "sources", sources: [{ id: wrong }] } });
  await undo(app, member, back.id);
  const group = await talk("oc_erase_group", "项目 A 复盘", [[28, "小王", "这次上线比上次顺"], [27, "小林", "我这周状态不太好，后面的活先别排我"], [26.9, "小林", "具体的事不方便在群里说"], [26, "小王", "好，先排小吴"]], "group");
  await say("小林这周的状态", "小林这周状态不好，活先不排给他", `src:${group}#L2-L3`);
  const hidden = await confirm(app, member, { scope: { kind: "messages", source: group, messages: ["om_oc_erase_group_1", "om_oc_erase_group_2"] } });
  await goOn(app);

  // What others brought into the shop: asked for, and said no to.
  const team = await doc("Team", "项目 A 周会纪要 · 第 50 周", "# 项目 A 周会纪要\n\n小林说他下个月可能转岗，先不公开。\n页面联调周三完成。", "shop", "xiaowu");
  const split = await doc("Split", "项目 A 分工", "小林负责页面，小吴负责接口。", "shop", "xiaowu");
  const ask = (source: string, reason: string) => submitProposal(app, { userId: member, runId: null }, { kind: "erase-request", input: { source, reason } });
  const no = await ask(split, "已经不是我负责了");
  await decideProposal(app, { userId: "owner", runId: null }, no.ref, { version: no.version, action: "reject", note: "分工要留着备查，新的分工写在下一份里" });
  await ask(team, "转岗的事还没定，不想留在团队空间里");
  return { chat, notes, team, stuck: stuck.id, hidden: hidden.id };
}
