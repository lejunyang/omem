import { seqFlatMap, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { nameForOthers } from "../../../../core/users.ts";
import { HttpError, webLink } from "../../../../core/util.ts";
import { createAsk, registerAskHandler, setAskResult } from "../../../../kernel/asks/asks.ts";
import { notify } from "../../../../kernel/asks/notify.ts";
import { findItem, getItem, isClosed, type Item } from "../../store.ts";
import { tierIdOf } from "../classify.ts";
import { dayOf } from "../days.ts";
import { handTo } from "../people.ts";
import { milestonesOf, openWaits } from "../plan/store.ts";
import { tiersOf } from "../tiers.ts";

/** 拆完以后告诉各人（docs/v2/loops/team-tracking.md 4.2）：一个人的几件合成一张卡，逐件能退回给线的主人。不答就是认了。 */
const ASK = "breakdown-assign", DAYS = 3;

export async function tellOwners(app: App, line: Item, by: string, items: Item[]) {
  const tiers = new Map((await tiersOf(app, line.spaceId)).tiers.map(t => [t.id, t.label])), waits = await openWaits(app, items.map(i => i.id), new Date()), stones = await milestonesOf(app, line.id);
  const url = webLink(app, `#/work/${encodeURIComponent(line.id)}`), who = await nameForOthers(app, by);
  for (const userId of new Set(items.map(i => i.userId))) {
    if (userId === by) continue;
    const mine = items.filter(i => i.userId === userId);
    const lines = (await seqMap(mine, async i => {
      const m = stones.find(x => x.needs.some(n => "items" in n.who && n.who.items.includes(i.id)));
      return `- **${i.title}**${[tiers.get(await tierIdOf(app, i.id) ?? ""), i.dueAt && `计划 ${dayOf(app, i.dueAt).slice(5).replace("-", "/")} 做完`, waits.has(i.id) && `先等${waits.get(i.id)!.map(w => `「${w.title}」`).join("")}`, m && `里程碑「${m.name}」`].filter(Boolean).map(x => `，${x}`).join("")}`;
    })).join("\n");
    const said = `${who}把「${line.title}」拆开了，这 ${mine.length} 件分给你：\n\n${lines}`;
    // 主人没有地方可退，只告诉他。
    if (userId === line.userId) { await notify(app, { userId, entity: "item", title: `「${line.title}」有 ${mine.length} 件归你`, body: said, link: `#/work/${line.id}`, urgency: "normal" }); continue; }
    await createAsk(app, {
      runId: null, conversationId: null, userId, allowText: false,
      question: `${said}\n\n哪件不是你做的，勾上再提交，它就回到${await nameForOthers(app, line.userId)}那里。都没错就不用答，${DAYS} 天后这张卡自己收起来。`,
      ui: { head: { title: "这几件分给你", subtitle: line.title }, links: [{ text: "看这条线", url }], submitLabel: "退回勾上的",
        fields: mine.map((i, n) => ({ id: `r${n}`, type: "toggle" as const, label: `「${i.title}」不是我的`, required: false })) },
      context: { handler: ASK, itemId: line.id, items: mine.map(i => i.id), expiresAt: new Date(Date.now() + DAYS * 86_400_000).toISOString() },
    });
  }
}
registerAskHandler(ASK, async (app, ask, ctx) => {
  const line = await getItem(app, String(ctx.itemId)), me = await nameForOthers(app, ask.userId);
  const back = (await seqFlatMap((ctx.items as string[]).filter((_, i) => ask.value?.[`r${i}`] === true), async id => await findItem(app, id) ?? [])).filter(i => i.userId === ask.userId && !isClosed(i.status));
  for (const i of back) await handTo(app, i, line.userId, `${me}说不是他的，先回到线的主人这里`);
  if (back.length) await notify(app, { userId: line.userId, entity: "item", title: `${me}退回了「${line.title}」里的 ${back.length} 件`, body: `${back.map(i => `- ${i.title}`).join("\n")}\n\n先放在你名下，到线页上换个人。`, link: `#/work/${line.id}`, urgency: "normal" });
  await setAskResult(app, ask.id, back.length ? `退回了：${back.map(i => `「${i.title}」`).join("")}` : "都归你做");
}, (_app, ask, _ctx, by) => { if (by !== ask.userId) throw new HttpError(403, "只有分到的人能回答"); });
