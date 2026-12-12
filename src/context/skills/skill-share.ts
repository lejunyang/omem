import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { findSpace } from "../../core/spaces.ts";
import { accessibleSpaces, OWNER, userName } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { readPersonalSkill, readPersonalSkillFile } from "./personal-skills.ts";
import { applyProposalContent, createProposal, SHARE_ALL, shareWhere, type SkillShare } from "../../kernel/proposals/proposals.ts";
import { loadSkillGroups } from "./skill-groups.ts";
import { findSkill } from "../../kernel/agent/prompt/specs.ts";

/**
 * A person's own skill offered to the team (docs/v2/context/personal-skills.md 第 5 节). What goes to the team is
 * the version the person confirmed: its text with what is only theirs taken out, by them or by their
 * assistant. It waits as a proposal (proposals.ts, kind `share`) for whoever manages skills; adopted, it
 * becomes a team skill — of one space, or of the whole library — and the person's own copy goes.
 * Someone who manages skills themselves needs no proposal: theirs is moved at once.
 */
export type ShareInput = { source: string; to: string; name?: string; description?: string; body?: string; note?: string };

const NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
const REF = /\b(src|mem):([A-Za-z0-9_-]+)/g;

/**
 * What the text cites must be readable where the skill goes: material and memories of that space, or,
 * for the whole library, of a space that is nobody's personal one. Returns the citations that are not.
 */
export function shareRefsOutside(app: App, text: string, to: string): string[] {
  const bad: string[] = [];
  for (const m of new Set([...text.matchAll(REF)].map((x) => x[0]))) {
    const [kind, id] = m.split(":");
    const space = one<{ space_id: string }>(app.db, kind === "src" ? "select space_id from sources where id = ?" : "select space_id from memories where id = ?", id)?.space_id;
    const ok = !!space && (to === SHARE_ALL ? findSpace(app, space)?.kind !== "personal" : space === to);
    if (!ok) bad.push(m);
  }
  return bad;
}

/** Where a skill of `userId` may be offered: everyone, or a space they read that is not a personal one. */
function checkTarget(app: App, userId: string, to: string) {
  if (to === SHARE_ALL) return;
  const space = findSpace(app, to);
  const readable = accessibleSpaces(app, userId);
  if (!space || space.kind === "personal" || (readable && !readable.includes(to))) throw new HttpError(400, `没有可以提过去的空间 ${to}：填你能读的团队空间的 id，或 all（全库）`);
}

/**
 * Offer `input.source`, one of `userId`'s own skills, to the team. Returns the proposal's id, or
 * `applied` when the person manages skills and it became a team skill at once.
 */
export function proposeShare(app: App, userId: string, input: ShareInput, runId: string | null): { id: string | null; applied: boolean; name: string; where: string } {
  const own = readPersonalSkill(app, userId, input.source);
  const to = input.to === "all" ? SHARE_ALL : input.to;
  checkTarget(app, userId, to);
  const name = input.name?.trim() || own.name;
  if (!NAME.test(name)) throw new HttpError(400, `名称不合法：${name}（小写字母、数字、连字符）`);
  if (findSkill(app, name) || loadSkillGroups(app).groups[name]) throw new HttpError(409, `团队里已经有名为 ${name} 的技能或分组：提的时候换一个名字（name），或者去提改那个团队技能`);
  const references = Object.fromEntries(own.files.filter((f) => /^references\/.+\.md$/.test(f)).map((f) => [f, readPersonalSkillFile(app, userId, own.name, f)]));
  const content: SkillShare = {
    from: userId, source: own.name, name, to,
    description: input.description?.trim() || own.description,
    body: input.body?.trim() || own.body,
    references,
    note: input.note?.trim() ?? "",
  };
  const outside = shareRefsOutside(app, [content.body, ...Object.values(references)].join("\n"), to);
  if (outside.length) throw new HttpError(400, `正文引用了${shareWhere(app, to)}读不到的材料或记忆：${outside.slice(0, 8).join("、")}。去掉这些引用，或换成那里读得到的`);
  const where = shareWhere(app, to);
  if (can(app, userId, "agents.manage")) {
    applyProposalContent(app, "assistant", "share", content);
    return { id: null, applied: true, name, where };
  }
  const who = userName(app, userId);
  const id = createProposal(app, { target: "assistant", kind: "share", title: `${who} 的技能「${name}」提给${where}`, reason: content.note, content, runId });
  notify(app, { userId: OWNER, title: `${who} 想把自己的技能「${name}」提给${where}`, body: [content.description, content.note && `他说：${content.note}`, "在进化页里看全文，采纳后变成团队技能，他自己那份随之收掉。"].filter(Boolean).join("\n"), link: "#/evolution", runId, urgency: "later" });
  return { id, applied: false, name, where };
}
