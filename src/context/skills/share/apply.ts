import type { App } from "../../../core/app.ts";
import { findSpace, updateSpace } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { userName } from "../../../core/users.ts";
import { saveSkill, spaceSkillNames } from "../../../kernel/agent/prompt/specs.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { decisionMakers } from "../../../kernel/identity/decisions.ts";
import { deletePersonalSkill, findPersonalSkill, mayOwnSkills, personalSkillVersion, teamHasName } from "../personal-skills.ts";
import { shareSchema } from "./schema.ts";
import { checkShare, SHARE_ALL, shareDecision, shareWhere } from "./review.ts";

export async function applyShare(app: App, content: unknown, adopted?: string, by?: string, notifyAdoption = true) {
  const s = shareSchema.parse(content);
  if (!by || !(await decisionMakers(app, shareDecision(s.to))).includes(by)) throw new HttpError(403, "你不能决定这个目标的团队技能");
  await checkShare(app, s);
  if (!await mayOwnSkills(app, s.from)) throw new HttpError(403, "提议人已经不能使用个人技能");
  const original = findPersonalSkill(app, s.from, s.source);
  if (!original || personalSkillVersion(app, original) !== s.sourceVersion)
    throw new HttpError(409, "个人技能已更改或无法确认原版本，请提议人重新提交");
  if (teamHasName(app, s.name)) throw new HttpError(409, `团队里已经有名为 ${s.name} 的技能或分组，请换个名字`);
  const space = s.to === SHARE_ALL ? null : await findSpace(app, s.to);
  await saveSkill(app, { name: s.name, description: s.description, body: s.body, files: s.references, status: "active", ...(adopted ? { adopted } : {}) }, "user");
  if (space && !spaceSkillNames(space.settings).includes(s.name)) await updateSpace(app, space.id, { settings: { ...space.settings, skills: [...spaceSkillNames(space.settings), s.name] } });
  // One copy: the person's own goes once the team has it.
  deletePersonalSkill(app, s.from, s.source, "user");
  if (adopted && notifyAdoption) await notify(app, { userId: s.from, title: `你提给团队的技能「${s.name}」被采纳了`, body: `现在是${await shareWhere(app, s.to)}的技能，你自己那份已经收掉；以后想改它的做法，照常和助手说。`, urgency: "later" });
}

/** The person who offered it hears what became of it; their own skill stays theirs. */
export async function notifyShareRejection(app: App, content: unknown, by: string, reason?: string) {
  const s = shareSchema.safeParse(content);
  if (s.success) await notify(app, { userId: s.data.from, title: `你提给团队的技能「${s.data.name}」没有被采纳`, body: [reason?.trim() && `${await userName(app, by)}说：${reason.trim()}`, "它还是你自己的技能，照常能用；内容改过之后可以再提。"].filter(Boolean).join("\n"), urgency: "later" });
}

// The existing proposal service consumes the skills API through its one skills import.
export { authorizeShare, closeShareReview, prepareShare, remindShareReview, SHARE_ALL, shareDecision, shareWhere } from "./review.ts";
export { shareSchema, shareChange, offeredVersion } from "./schema.ts";
