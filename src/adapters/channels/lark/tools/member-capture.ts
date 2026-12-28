import type { CapturePolicy } from "../../../../core/config.ts";
import { seqFilter, seqMap } from "../../../../core/seq.ts";
import { personalSpaceId } from "../../../../core/users.ts";
import { HttpError } from "../../../../core/util.ts";
import { scheduleIngest } from "../../../../kernel/agent/jobs.ts";
import { captureSpace } from "../../../../kernel/identity/capture-space.ts";
import { audit, requirePerm } from "../../../../kernel/identity/permissions.ts";
import type { ToolContext } from "../../../../kernel/tools/context.ts";
import { writeSpace } from "../../../../kernel/tools/scope.ts";
import { ownTurn } from "../../../../kernel/tools/turn.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { monthOf, persistChatMessages, timeMs } from "../messages/lark-messages.ts";
import { larkPrivateChat } from "../messages/lark-send.ts";
import { larkConfig } from "../module/config.ts";
import { chatCapture, kindSeen, type LarkChat } from "../personal/chats.ts";
import { fetchMessages } from "../personal/messages.ts";
import { listedChats, setMine } from "../personal/my-capture.ts";
import { hear } from "../personal/screen.ts";

async function mine(ctx: ToolContext, ids: string[], on: boolean) {
  if (!await ownTurn(ctx)) throw new HttpError(403, "只能由本人要求更改或补采自己的会话");
  await requirePerm(ctx.app, ctx.userId, "connector.use");
  const listed = await listedChats(ctx.app, ctx.userId);
  return seqMap([...new Set(ids)], async id => {
    const chat = listed.chats.find(c => c.chatId === id);
    if (!chat || chat.kind === "own-bot" || chat.kind === "bot" && await larkPrivateChat(ctx.app, id))
      throw new HttpError(403, "只能选择自己飞书连接中可采集的会话");
    if (on && !listed.on(chat)) throw new HttpError(403, "请先在账号页打开这类会话的采集");
    return chat;
  });
}

async function destination(ctx: ToolContext, id: string) {
  await writeSpace(ctx, id, "sources.edit");
  if (id !== personalSpaceId(ctx.userId)) await requirePerm(ctx.app, ctx.userId, "capture.route", id);
}

export async function setChat(ctx: ToolContext, chatId: string, collect: CapturePolicy | null, space?: string) {
  const { app, userId } = ctx;
  const [chat] = await mine(ctx, [chatId], !!collect && collect !== "skip");
  const does = await (await chatCapture(app, userId))(chat);
  const personal = personalSpaceId(userId);
  const target = space ?? (await does.place()).spaceId;
  if (collect && collect !== "skip") await destination(ctx, target);
  if (space && space !== personal && space !== await captureSpace(app, "lark", chatId, userId))
    throw new HttpError(403, "只能归入已获准采集的关联空间");
  if (space && space !== personal && does.scope.value === "private")
    throw new HttpError(403, "请先在个人采集设置中确认这个会话可以共享");
  const scope = !space || space === personal && does.scope.value === "private" ? undefined : space === personal ? "mine" : "shared";
  await setMine(app, userId, chatId, { name: chat.name, collect, scope });
  return `已更新自己对「${chat.name}」的采集设置（${collect ?? "恢复默认"}）`;
}

/** Historical messages are screened just like a live capture, but never advance its cursor or trigger replies. */
export async function backfillMine(ctx: ToolContext, ids?: string[], days?: number, ingest = false) {
  if (!ids?.length || ids.length > 5 || !days || days > 31) throw new HttpError(400, "个人补采每次选 1 至 5 个会话，days 填 1 至 31 天");
  const { app, userId } = ctx;
  const chats = await mine(ctx, ids, true);
  const to = Date.now(), from = to - days * 86400_000;
  const me = await larkOpenIdOf(app, userId);
  const check = async (chat: LarkChat) => {
    await requirePerm(app, userId, "lark.backfill");
    await requirePerm(app, userId, "connector.use");
    const does = await (await chatCapture(app, userId))(chat);
    const { spaceId } = await does.place();
    await destination(ctx, spaceId);
    if (ingest) await requirePerm(app, userId, "sources.digest", spaceId);
    return does;
  };
  const results: string[] = [];
  for (const chat of chats) {
    const { chatId, name } = chat;
    const window = await (await check(chat)).window(from, to);
    if (!window) { results.push(`${name}：按个人设置跳过`); continue; }
    const fetched = await fetchMessages(["+chat-messages-list", "--chat-id", chatId, "--order", "asc"], window.from, window.to,
      { requireComplete: true, capture: { app, chatId } });
    const kind = kindSeen(chat.kind, fetched, me);
    const [live] = await mine(ctx, [chatId], true);
    const capture = await check({ ...live, kind });
    const messages = await seqFilter(fetched, async m => m.chat_id === chatId && timeMs(m.create_time) >= from && timeMs(m.create_time) <= to && await capture.may(m));
    const heard = await hear(app, { userId, chatId, name, does: capture, space: async () => (await capture.place()).spaceId, messages });
    const does = heard.scope ? capture.lean(heard.scope) : capture;
    const place = await does.place(), { spaceId } = place;
    await destination(ctx, spaceId);
    const owner = larkConfig(app).ownerOpenId || undefined;
    const self = spaceId === personalSpaceId(userId) ? me ?? "" : owner;
    const kept = await seqFilter(heard.messages, async m => heard.policy(m, (await capture.of(m)).value) !== "skip");
    const written: string[] = [];
    const months = new Map<string, typeof kept>();
    for (const m of kept) {
      const month = monthOf(timeMs(m.create_time));
      if (!months.has(month)) months.set(month, []);
      months.get(month)!.push(m);
    }
    for (const [archive, batch] of months) {
      await requirePerm(app, userId, "lark.backfill");
      await requirePerm(app, userId, "connector.use");
      await destination(ctx, spaceId);
      const r = await persistChatMessages(app, { chatId, ...place, name, chat: { mode: chat.mode, kind }, messages: batch,
        owner, self, archive, scope: does.said, scopeBy: does.scopeBy, keeps: capture.keeps, ...heard.store });
      await does.stored(r.id);
      if (r.id && r.status !== "unchanged") written.push(r.id);
    }
    if (ingest && written.length) {
      await requirePerm(app, userId, "sources.digest", spaceId);
      await scheduleIngest(app, spaceId, written, "", { origin: "个人补采的飞书历史消息" });
    }
    await audit(app, userId, "capture.history", chatId, { days, spaceId, runId: ctx.runId, written });
    results.push(`${name}：筛选后 ${kept.length} 条，更新 ${written.length} 份历史材料`);
  }
  return results.join("\n");
}
