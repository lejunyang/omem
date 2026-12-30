import type { App } from "../../../core/app.ts";
import { one, run, setKv } from "../../../core/db.ts";
import { audit, can } from "../../../kernel/identity/permissions.ts";
import { createAsk, registerAskHandler, reviseAsk } from "../../../kernel/asks/asks.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { findUser, listUsers, OWNER, userName, type User } from "../../../core/users.ts";
import { HttpError, now, truncate, webLink } from "../../../core/util.ts";
import { itemAccess } from "../access.ts";
import { recordChange } from "../changes/changes.ts";
import { changeFilter, displayName, viewerOf } from "./member-work.ts";
import { addItemEvent, getItem, isClosed, type Item } from "../store.ts";
import { rootOf } from "../tree.ts";

/**
 * The assistant asks a member, for the requester, how one of their lines or items is going
 * (`ask_member_progress`, docs/v2/kernel/multi-user.md “成员的线”). The host checks who may be asked, makes one
 * question that belongs to the member (their 等我的 on the web; their private chat with omem's bot when
 * they have a Feishu identity: the bot's identity, never the owner's), and keeps one open question per
 * item and person: asking again revises it. The answer, word for word, becomes a change of the item
 * (`origin: member`, keyed by the question, so a replay adds nothing) and the owner is told in the
 * not-urgent notifications. “现在说不了” is kept too: the same item is not asked of them again for a while.
 */
export const PROGRESS_HANDLER = "member-progress";
export const UNABLE_OPTION = "现在说不了";
/** After “现在说不了”, the same item is not asked of the same person again for this long. */
export const PROGRESS_COOLDOWN_MS = 3 * 86_400_000;

/** 机器人替团队问的，不是谁的助手来问的。 */
export const isTeamAsk = (c: { teamLineId?: unknown; nudge?: unknown }) => !!(c.teamLineId || c.nudge);

const COOL = (itemId: string, userId: string) => `member_progress_unable:${itemId}:${userId}`;

/** The person, by omem id or exact name. */
async function memberOf(app: App, who: string): Promise<User | null> {
  return await findUser(app, who) ?? (await listUsers(app)).find((u) => u.name === who.trim()) ?? null;
}

/** Whether this person may be asked about this item, and where they open it; throws why not. */
export async function checkProgressAsk(app: App, itemId: string, recipient: string | ((item: Item) => Promise<string>), by: string): Promise<{ item: Item; member: User; link: string }> {
  const item = await one(app.db, "select 1 from items where id = ?", itemId) ? await getItem(app, itemId) : null;
  if (!item) throw new HttpError(404, `没有这件事项：${itemId}`);
  if (item.userId !== by || !await can(app, by, "items.progress.ask", item.spaceId) || !await itemAccess(app, by, item, "read"))
    throw new HttpError(403, "只能问自己有权询问的线或事项的进展");
  if (isClosed(item.status) || item.status === "candidate") throw new HttpError(409, "这件事已经结束了（或还只是候选），不用再问进展");
  const who = typeof recipient === "string" ? recipient : await recipient(item);
  const member = await memberOf(app, who);
  if (!member || member.id === by) throw new HttpError(400, `没有这个成员：${who}（写 omem 用户的 id 或名字）`);
  if (member.disabledAt || member.status !== "active" || member.kind !== "person") throw new HttpError(400, `${member.name} 现在不能用 omem`);
  if (member.role === "observer") throw new HttpError(403, `${member.name} 是只读的观察者，不能回答进展`);
  // They read it on the work page (the line, item by item), or as an item they may read.
  const sees = changeFilter(app, await viewerOf(app, member.id));
  const onLine = await sees(item.id);
  if (!onLine && !await itemAccess(app, member.id, item, "read")) {
    // The line it hangs under may be theirs to read: ask about that instead.
    const root = await rootOf(app, item.id);
    const line = root !== item.id && await sees(root) ? await getItem(app, root) : null;
    throw new HttpError(403, line
      ? `${member.name} 读不到「${item.title}」，但看得到它所在的线「${line.title}」（${line.id}）：改问这条线，问题里说清是哪一部分`
      : `${member.name} 读不到「${item.title}」：先让 ta 能读这件事所在的空间`);
  }
  return { item, member, link: webLink(app, onLine ? `#/work/${encodeURIComponent(item.id)}` : `#/items/${encodeURIComponent(item.id)}`) };
}

/** When they last said they cannot say now, if within the cooldown. */
export async function unableSince(app: App, itemId: string, userId: string, at = Date.now()) {
  const v = (await one<{ value: string }>(app.db, "select value from kv where key = ?", COOL(itemId, userId)))?.value;
  return v && at - Date.parse(v) < PROGRESS_COOLDOWN_MS ? v : null;
}

const questionText = async (app: App, item: Item, question: string, link: string, by: string) =>
  `「${item.title}」的进展：${question.trim()}\n\n[打开这件事](${link})\n\n你的回答会原样记到这件事上，并告诉${await displayName(app, by)}。`;

/** 提问归收件人。发起运行可能对他不可见，只在上下文里记来源。 */
export async function createProgressAsk(app: App, itemId: string, userId: string, question: string, context: Record<string, unknown>) {
  return (await createAsk(app, {
    runId: null, conversationId: null, userId, question, options: [{ label: UNABLE_OPTION }], allowText: true,
    context: { handler: PROGRESS_HANDLER, progressItem: itemId, ...context },
  })).id;
}

/** Before asking for approval, and again at delivery. Changing a personal question edits the existing card. */
export async function progressAvailability(app: App, item: Item, memberId: string, by: string) {
  const { blocked, reminderAllowed } = await import("./reminder-budget.ts");
  const open = await one<{ id: string; question: string }>(app.db, `select id,question from asks where status = 'pending' and user_id = ? and json_extract(context, '$.handler') = ?
    and json_extract(context, '$.progressItem') = ? and json_extract(context, '$.askedBy') = ? order by created_at desc limit 1`, memberId, PROGRESS_HANDLER, item.id, by);
  const target = { userId: memberId, itemId: item.id, lastProgressAt: item.updatedAt };
  const why = open ? await reminderAllowed(app, target, new Date(), false) ? null : "当前不宜修改提问，请先核对进展和权限"
    : await blocked(app, [target], new Date(), false);
  return { open, why };
}

export async function askMemberProgress(app: App, input: { itemId: string; member: string; question: string; runId?: string | null; by: string; verify?: (item: Item) => Promise<void> }) {
  const { member } = await checkProgressAsk(app, input.itemId, input.member, input.by);
  const { delivering } = await import("./reminder-budget.ts");
  const sent = await delivering(app, member.id, async () => {
    const { item, link } = await checkProgressAsk(app, input.itemId, member.id, input.by);
    const since = await unableSince(app, item.id, member.id);
    if (since) throw new HttpError(409, `${member.name} 在 ${since.slice(0, 10)} 说了现在说不了，${PROGRESS_COOLDOWN_MS / 86_400_000} 天内不再问同一件事`);
    const { open, why } = await progressAvailability(app, item, member.id, input.by);
    if (why) throw new HttpError(409, why);
    const text = await questionText(app, item, input.question, link, input.by);
    await input.verify?.(item);
    let askId: string, updated = false;
    if (open) {
      if (open.question !== text) await reviseAsk(app, open.id, text);
      askId = open.id;
      updated = true;
    } else {
      askId = await createProgressAsk(app, item.id, member.id, text, { askedBy: input.by, toName: member.name, fromRun: input.runId ?? null });
    }
    await audit(app, input.by, "member-progress.ask", member.id, { itemId: item.id, askId, updated, runId: input.runId ?? null, question: truncate(input.question, 300) });
    return { askId, updated, member: { id: member.id, name: member.name }, item: { id: item.id, title: item.title } };
  });
  if (!sent) throw new HttpError(409, "正在给这位成员发送提醒，请先核对送达记录");
  return sent;
}

registerAskHandler(PROGRESS_HANDLER, async (app, ask, ctx) => {
  const itemId = String(ctx.progressItem ?? "");
  if (!await one(app.db, "select 1 from items where id = ?", itemId)) return;
  const item = await getItem(app, itemId);
  const who = await userName(app, ask.userId);
  const team = isTeamAsk(ctx);
  const said = team && ask.choice === null ? ask.answer! : ask.answer?.replace(new RegExp(`^${UNABLE_OPTION}：?`), "").trim() ?? "";
  const asker = typeof ctx.askedBy === "string" ? ctx.askedBy : OWNER;
  if (!team) await checkProgressAsk(app, item.id, ask.userId, asker);
  if ((ask.choice === 0 && !said) || (team && said === UNABLE_OPTION)) {
    await setKv(app.db, COOL(item.id, ask.userId), now());
    await addItemEvent(app, item.id, "note", `问了${who}进展，${who}说现在说不了`, team ? "host" : "user");
    if (team) return;
    await notify(app, { userId: asker, title: `${who}现在说不了「${truncate(item.title, 30)}」的进展`, body: `${PROGRESS_COOLDOWN_MS / 86_400_000} 天内不再问 ta 这件事。`, urgency: "later", link: `#/work/${item.id}` });
    return;
  }
  await run(app.db, "delete from kv where key = ?", COOL(item.id, ask.userId));
  // The answer word for word, once: keyed by this question.
  const change = await recordChange(app, { itemId: item.id, type: "info", origin: "member", source: `ask:${ask.id}`,
    summary: `${who}${ctx.together ? "（一起回答的）" : ""}：${said}`, detail: said, runId: null });
  if (change?.created) await (await import("../commitments/store.ts")).newProgress(app, item, change.id);
  if (team) return; // 共同的线由 tellLineChanges 汇总通知，别的回答就在那个群里。
  await notify(app, { userId: asker, title: `${who}回了「${truncate(item.title, 30)}」的进展`, body: truncate(said, 1500), urgency: "later", link: `#/work/${item.id}` });
}, (_app, ask, _ctx, by) => {
  if (by !== ask.userId) throw new HttpError(403, "只有被问的人能回答");
});
