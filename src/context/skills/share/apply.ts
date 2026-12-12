import type { App } from "../../../core/app.ts";
import { findSpace, updateSpace } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { saveSkill, spaceSkillNames } from "../../../kernel/agent/prompt/specs.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { decisionMakers } from "../../../kernel/identity/decisions.ts";
import { deletePersonalSkill, findPersonalSkill, mayOwnSkills, personalSkillVersion, teamHasName } from "../personal-skills.ts";
import { shareSchema } from "./schema.ts";
import { checkShare, SHARE_ALL, shareDecision, shareWhere } from "./review.ts";

export function applyShare(app: App, content: unknown, adopted?: string, by?: string) {
  const s = shareSchema.parse(content);
  if (!by || !decisionMakers(app, shareDecision(s.to)).includes(by)) throw new HttpError(403, "你不能决定这个目标的团队技能");
  checkShare(app, s);
  if (!mayOwnSkills(app, s.from)) throw new HttpError(403, "提议人已经不能使用个人技能");
  const original = findPersonalSkill(app, s.from, s.source);
  if (!original || personalSkillVersion(app, original) !== s.sourceVersion)
    throw new HttpError(409, "个人技能已更改或无法确认原版本，请提议人重新提交");
  if (teamHasName(app, s.name)) throw new HttpError(409, `团队里已经有名为 ${s.name} 的技能或分组，请换个名字`);
  const space = s.to === SHARE_ALL ? null : findSpace(app, s.to);
  saveSkill(app, { name: s.name, description: s.description, body: s.body, files: s.references, status: "active", ...(adopted ? { adopted } : {}) }, "user");
  if (space && !spaceSkillNames(space.settings).includes(s.name)) updateSpace(app, space.id, { settings: { ...space.settings, skills: [...spaceSkillNames(space.settings), s.name] } });
  // One copy: the person's own goes once the team has it.
  deletePersonalSkill(app, s.from, s.source, "user");
  if (adopted) notify(app, { userId: s.from, title: `你提给团队的技能「${s.name}」被采纳了`, body: `现在是${shareWhere(app, s.to)}的技能，你自己那份已经收掉；以后想改它的做法，照常和助手说。`, urgency: "later" });
}

// The existing proposal service consumes the skills API through its one skills import.
export { authorizeShare, closeShareReview, remindShareReview, SHARE_ALL, shareDecision, shareWhere } from "./review.ts";
export { shareSchema, shareChange, offeredVersion } from "./schema.ts";
