import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { listVisibleProposals, readProposalDetail } from "../../../kernel/proposals/service.ts";
import type { ProposalKind } from "../../../kernel/proposals/types.ts";
import { findSkill } from "../../../kernel/agent/prompt/specs.ts";
import { findPersonalSkill, mayOwnSkills, personalSkillVersion, readPersonalSkillFile } from "../personal-skills.ts";
import { applyShare } from "../share/apply.ts";
import { checkShare } from "../share/review.ts";
import { shareSchema } from "../share/schema.ts";

const inputSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
  runs: z.number().int().positive(), days: z.number().int().min(1).max(60),
}).strict();
const changeSchema = z.object({ name: inputSchema.shape.name, sourceVersion: z.string().min(1) }).strict();

async function source(app: App, userId: string, name: string) {
  if (!await mayOwnSkills(app, userId)) throw new HttpError(403, "自己的技能功能已关闭");
  const skill = findPersonalSkill(app, userId, name);
  if (!skill || skill.status !== "active" || skill.shadowed)
    throw new HttpError(409, "技能已移除、停用或被团队技能替代，请重新确认");
  return skill;
}

/** Usage nominates only a reference to the owner's version; it never offers private text for publication. */
export const skillHintProposalKind: ProposalKind = {
  id: "skill.hint", label: "技能候选", store: "proposals", schema: inputSchema,
  promotions: [{ from: "personal", to: "space" }],
  async create(app, input, caller) {
    if (!app.config.agents.skillPromote.enabled) throw new HttpError(409, "技能晋升提示已关闭");
    const { name, runs, days } = inputSchema.parse(input);
    const skill = await source(app, caller.userId, name);
    return {
      ref: { kind: "skill.hint", id: "" },
      from: { level: "personal", userId: caller.userId, spaceId: personalSpaceId(caller.userId) }, to: null,
      title: `技能「${name}」的团队候选`, change: { name, sourceVersion: personalSkillVersion(app, skill) },
      origin: { type: "host", userId: caller.userId, runId: null }, evidence: { refs: [], usage: { runs, days } },
      state: "draft", nativeState: "draft", version: "", decision: null, decided: null,
      expiresAt: null, undoUntil: null, resultRefs: [], createdAt: "",
    };
  },
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: "skill.hint" }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: "skill.hint", id }),
  decision: (_app, p) => p.to?.level === "space" ? { action: "space.manage", spaceId: p.to.spaceId } : null,
  async validate(app, p) {
    if (p.from.level !== "personal" || p.from.userId !== p.origin.userId)
      throw new HttpError(403, "只能提议自己的技能");
    if (p.expiresAt && Date.parse(p.expiresAt) <= Date.now()) throw new HttpError(409, "技能候选已到期，请重新确认");
    const { name, sourceVersion } = changeSchema.parse(p.change);
    const skill = await source(app, p.from.userId, name);
    if (personalSkillVersion(app, skill) !== sourceVersion)
      throw new HttpError(409, "技能内容已变化，请重新确认");
    if (p.to) {
      if (p.to.level !== "space") throw new HttpError(400, "技能候选请选择团队空间");
      await checkShare(app, shareSchema.parse({
        from: p.from.userId, source: name, name, sourceVersion, to: p.to.spaceId,
        description: skill.description, body: skill.body,
        references: Object.fromEntries(skill.files.map(path => [path, readPersonalSkillFile(app, skill.userId, name, path)])),
      }));
    }
  },
  // Once submitted, whoever decides reads the version the owner confirmed, never a later private edit.
  async preview(app, p) {
    const { name, sourceVersion } = changeSchema.parse(p.change);
    const named = [{ label: "候选技能", before: null, after: name }];
    if (p.state === "draft" || p.to?.level !== "space" || p.from.level !== "personal") return named;
    const skill = findPersonalSkill(app, p.from.userId, name);
    if (skill?.status !== "active" || skill.shadowed || personalSkillVersion(app, skill) !== sourceVersion)
      return [...named, { label: "提示", before: null, after: "内容已变化，需提议人重新确认" }];
    const team = findSkill(app, name);
    return [
      { label: "描述", before: team?.description ?? null, after: skill.description },
      { label: "技能正文", before: team?.body ?? null, after: skill.body },
      ...skill.files.map(path => ({ label: path, before: null, after: readPersonalSkillFile(app, skill.userId, name, path) })),
    ];
  },
  async adopt(app, p, caller) {
    if (p.from.level !== "personal" || p.to?.level !== "space")
      throw new HttpError(400, "技能候选须从个人提交到团队空间");
    const { name, sourceVersion } = changeSchema.parse(p.change);
    const skill = await source(app, p.from.userId, name);
    if (personalSkillVersion(app, skill) !== sourceVersion)
      throw new HttpError(409, "技能内容已变化，请重新确认");
    const share = shareSchema.parse({
      from: p.from.userId, source: name, name, sourceVersion, to: p.to.spaceId,
      description: skill.description, body: skill.body,
      references: Object.fromEntries(skill.files.map(path => [path, readPersonalSkillFile(app, skill.userId, name, path)])),
    });
    // The kernel settles the record and notifies its owner after this file-backed write.
    await applyShare(app, share, p.ref.id, caller.userId, false);
    return { ...p, resultRefs: [`skill:${name}`], undoUntil: null };
  },
  summary(p) {
    const { name } = changeSchema.parse(p.change);
    return { text: p.title, link: `#/agents?tab=skills&mine=${encodeURIComponent(name)}` };
  },
};
