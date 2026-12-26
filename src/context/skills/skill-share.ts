import type { App } from "../../core/app.ts";
import { withinTx } from "../../core/db.ts";
import { userName } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { mayOwnSkills, personalSkillVersion, readPersonalSkill, readPersonalSkillFile, teamHasName } from "./personal-skills.ts";
import { applyProposalContent } from "../profiles/proposals/apply.ts";
import { createProposal, proposalContent } from "../profiles/proposals/store.ts";
import { decisionMakers } from "../../kernel/identity/decisions.ts";
import { checkShare, checkShareTarget, requestShareReview, SHARE_ALL, shareDecision, shareWhere } from "./share/review.ts";
export { shareRefsOutside } from "./share/review.ts";

/**
 * A person's own skill offered to the team (docs/v2/context/personal-skills.md 第 5 节). What goes to the team is
 * the version the person confirmed: its text with what is only theirs taken out, by them or by their
 * assistant. It waits as a proposal (proposals.ts, kind `share`) for whoever manages skills; adopted, it
 * becomes a team skill — of one space, or of the whole library — and the person's own copy goes.
 * Someone who manages skills themselves needs no proposal: theirs is moved at once.
 */
export type ShareInput = { source: string; to: string; name?: string; description?: string; body?: string; note?: string };

const NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
/**
 * Offer `input.source`, one of `userId`'s own skills, to the team. Returns the proposal's id, or
 * `applied` when the person manages skills and it became a team skill at once.
 */
export async function proposeShare(app: App, userId: string, input: ShareInput, runId: string | null): Promise<{ id: string | null; applied: boolean; name: string; where: string }> {
  const to = input.to === "all" ? SHARE_ALL : input.to;
  await checkShareTarget(app, userId, to);
  if (!await mayOwnSkills(app, userId)) throw new HttpError(403, "你还不能提个人技能");
  const own = readPersonalSkill(app, userId, input.source);
  const name = input.name?.trim() || own.name;
  if (!NAME.test(name)) throw new HttpError(400, `名称不合法：${name}（小写字母、数字、连字符）`);
  if (teamHasName(app, name)) throw new HttpError(409, `团队里已经有名为 ${name} 的技能或分组：提的时候换一个名字（name），或者去提改那个团队技能`);
  const references = Object.fromEntries(own.files.filter((f) => /^references\/.+\.md$/.test(f)).map((f) => [f, readPersonalSkillFile(app, userId, own.name, f)]));
  const content = proposalContent.share.parse({
    sourceVersion: personalSkillVersion(app, own),
    from: userId, source: own.name, name, to,
    description: input.description?.trim() || own.description,
    body: input.body?.trim() || own.body,
    references,
    note: input.note?.trim() ?? "",
  });
  await checkShare(app, content);
  const reviewers = await decisionMakers(app, shareDecision(to));
  if (!reviewers.length) throw new HttpError(409, "当前没有人可以采纳这个技能");
  const where = await shareWhere(app, to);
  if (await can(app, userId, "agents.manage") && reviewers.includes(userId)) {
    await applyProposalContent(app, "assistant", "share", content, undefined, userId);
    return { id: null, applied: true, name, where };
  }
  const who = await userName(app, userId);
  return withinTx(app.db, async () => {
    const id = await createProposal(app, { target: "assistant", kind: "share", title: `${who} 的技能「${name}」提给${where}`, reason: content.note, content, runId });
    await requestShareReview(app, id, content);
    return { id, applied: false, name, where };
  });
}
