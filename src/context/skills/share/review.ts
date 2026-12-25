import { createAsk, lapseAsk } from "../../../kernel/asks/asks.ts";
import type { SkillShare } from "./schema.ts";
import { offeredVersion, shareChange, shareSchema } from "./schema.ts";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { findSpace } from "../../../core/spaces.ts";
import { accessibleSpaces, activeUser, findUser, userName } from "../../../core/users.ts";
import { HttpError, sha256, stableJson } from "../../../core/util.ts";
import { addressedTo, requireAnswerer, type AnswerPolicy } from "../../../kernel/asks/recipients.ts";
import { spaceContext } from "../../../kernel/identity/context-ownership.ts";
import { resourceSpace } from "../../../kernel/identity/permissions.ts";
import { decisionMakers, type Decision } from "../../../kernel/identity/decisions.ts";
import { findPersonalSkill, personalSkillVersion } from "../personal-skills.ts";

export const SHARE_ALL = "*";
export const shareWhere = async (app: App, to: string) => to === SHARE_ALL ? "全库" : `空间「${(await findSpace(app, to))?.name ?? to}」`;
export const shareDecision = (to: string): Decision => to === SHARE_ALL ? { action: "agents.manage" } : { action: "space.manage", spaceId: to };

export async function checkShareTarget(app: App, userId: string, to: string) {
  if (!activeUser(await findUser(app, userId))) throw new HttpError(403, "提议人已停用");
  if (to === SHARE_ALL) return;
  const space = await spaceContext(app, "skill", to);
  const readable = await accessibleSpaces(app, userId);
  if (space?.level !== "space" || (readable && !readable.includes(to)))
    throw new HttpError(400, `没有可以提过去的空间 ${to}。填你能读的团队空间的 id，或 all（全库）`);
}

export async function shareRefsOutside(app: App, text: string, to: string): Promise<string[]> {
  const bad: string[] = [];
  for (const ref of new Set(text.match(/\b(?:src|mem):[A-Za-z0-9_-]+/g))) {
    const [kind, id] = ref.split(":");
    const context = kind === "src" ? "source" : "memory";
    const spaceId = await resourceSpace(app, context, id);
    const home = spaceId ? await spaceContext(app, context, spaceId) : null;
    if (home?.level !== "space" || (to !== SHARE_ALL && home.spaceId !== to)) bad.push(ref);
  }
  return bad;
}

/** Recheck the final text, including changes made in the adoption dialog. */
export async function checkShare(app: App, s: SkillShare) {
  await checkShareTarget(app, s.from, s.to);
  const outside = await shareRefsOutside(app, [s.description, s.body, ...Object.values(s.references), s.note].join("\n"), s.to);
  if (outside.length) throw new HttpError(400, `技能引用了${await shareWhere(app, s.to)}读不到的材料或记忆：${outside.slice(0, 8).join("、")}。去掉这些引用，或换成那里读得到的`);
}

// The card must show the literal version offered, including Markdown files, without rendering links or images.
function literal(text: string) {
  const width = (text.match(/~+/g) ?? []).reduce((n, s) => Math.max(n, s.length + 1), 3);
  const fence = "~".repeat(width);
  return [fence, text, fence].join("\n");
}

type Review = { id: string; context: string; user_id: string };
async function pendingReview(app: App, proposal: string) {
  return one<Review>(app.db, "select id,context,user_id from asks where status='pending' and json_extract(context,'$.shareProposal')=?", proposal);
}

export async function canReviewShare(app: App, proposal: string, to: string, userId: string) {
  const review = await pendingReview(app, proposal);
  return review ? await addressedTo(app, review, userId) : (await decisionMakers(app, shareDecision(to))).includes(userId);
}

export async function closeShareReview(app: App, proposal: string, reason: string) {
  const previous = await pendingReview(app, proposal);
  if (previous) await lapseAsk(app, previous.id, reason);
}

export async function remindShareReview(app: App, proposal: string, title: string, expires: string) {
  const review = await pendingReview(app, proposal);
  if (!review) return;
  const { decision, users } = JSON.parse(review.context).answerPolicy as AnswerPolicy;
  for (const userId of await decisionMakers(app, decision)) {
    if (users.includes(userId)) await notify(app, { userId, askId: review.id, title: "技能提议即将到期",
      body: `${title}。请在 ${expires} 前决定是否采纳。`, link: `#/ui/${review.id}`, urgency: "later" });
  }
}

export async function requestShareReview(app: App, proposal: string, s: SkillShare) {
  await closeShareReview(app, proposal, "提议人重新提交了技能");
  const title = `${await userName(app, s.from)} 想把自己的技能「${s.name}」提给${await shareWhere(app, s.to)}`;
  const question = [title, literal([s.description, s.note].filter(Boolean).join("\n")), "技能正文", literal(s.body),
    ...Object.entries(s.references).map(([path, text]) => literal(path + "\n\n" + text)),
    "采纳后，这个版本会成为团队技能，提议人原来的个人副本会收掉。"].join("\n\n");
  const ask = await createAsk(app, {
    runId: null, conversationId: null, decision: shareDecision(s.to), question,
    options: [{ label: "采纳" }, { label: "不采纳" }], allowText: false,
    context: { handler: "skill-share", shareProposal: proposal, shareVersion: sha256(stableJson(s)), noCard: true },
  });
  for (const userId of ask.answerers!) await notify(app, { userId, askId: ask.id, title, link: `#/ui/${ask.id}`,
    body: "打开提议查看团队版全文和附带的说明，再决定是否采纳。", urgency: "later" });
}

/** The evolution page and a saved card must agree on both the recipient and the version. */
export async function authorizeShare(app: App, proposal: string, s: SkillShare, by: string, askId?: string) {
  const review = await pendingReview(app, proposal);
  if ((s.sourceVersion && !review) || (askId && review?.id !== askId)) throw new HttpError(409, "技能提议已更新，请打开新提议");
  if (review) {
    const context = JSON.parse(review.context);
    await requireAnswerer(app, context, by);
    if (context.shareVersion !== sha256(stableJson(s))) throw new HttpError(409, "技能提议内容已变，请重新提交");
  }
  if (!(await decisionMakers(app, shareDecision(s.to))).includes(by)) throw new HttpError(403, "你不能决定这份技能提议");
}

/** Authorize the offered version before applying the adopter's edits. */
export async function prepareShare(app: App, proposal: string, content: unknown, by: string, change?: Partial<Pick<SkillShare, "name" | "description" | "body" | "to">>, askId?: string) {
  await authorizeShare(app, proposal, shareSchema.parse(content), by, askId);
  const edits = shareChange.parse(change ?? {});
  return shareSchema.parse({ ...content as SkillShare, ...Object.fromEntries(Object.entries(edits).filter(([, v]) => v !== undefined)) });
}

/**
 * The proposal an old share card (`#/ui/<askId>`) stands for, without a new question or any write: the
 * caller must still be on its list and hold the decision, and the card must be the open one for the
 * pending offer at the version it showed. `version` is the proposal's version, which the unified
 * detail and decide routes compare; the card's own version stays with the question and is checked there.
 */
export async function shareAskProposal(app: App, askId: string, userId: string) {
  const ask = await one<{ status: string; context: string | null }>(app.db, "select status,context from asks where id=?", askId);
  const context = JSON.parse(ask?.context ?? "{}");
  if (!ask || context.handler !== "skill-share" || typeof context.shareProposal !== "string") throw new HttpError(404, "没有这张技能分享提问");
  const row = await one<{ body: string; status: string }>(app.db, "select body,status from profile_proposals where kind='share' and id=?", context.shareProposal);
  const share = row ? shareSchema.parse(JSON.parse(row.body)) : null;
  await requireAnswerer(app, context, userId);
  if (share && !(await decisionMakers(app, shareDecision(share.to))).includes(userId)) throw new HttpError(403, "你不能决定这份技能提议");
  // Only the offer's open question passes: answered, lapsed and superseded cards all fail here.
  if (!share || row!.status !== "pending" || (await pendingReview(app, context.shareProposal))?.id !== askId)
    throw new HttpError(409, "这张技能提问已经失效，请打开最新的提议");
  if (context.shareVersion !== sha256(stableJson(share))) throw new HttpError(409, "技能提议内容已变，请重新提交");
  // Adoption replaces the person's own copy at the offered version; once that copy changed, the card can't be adopted.
  // The same check adoption makes: the version covers the whole entry (status included) and every attachment.
  const original = findPersonalSkill(app, share.from, share.source);
  if (!original || personalSkillVersion(app, original) !== share.sourceVersion)
    throw new HttpError(409, "个人技能已更改，请提议人重新提交");
  return { ref: { kind: "skill.share", id: context.shareProposal as string }, askId, version: offeredVersion(share) };
}

/** The unified detail route with a card's credentials; each parameter is encoded on its own. */
export const proposalDetailLink = (ref: { kind: string; id: string }, askId: string, version: string) =>
  `#/evolution?proposal=${encodeURIComponent(`${ref.kind}:${ref.id}`)}&ask=${encodeURIComponent(askId)}&version=${encodeURIComponent(version)}`;
