import { deletePersonalSkill, listPersonalSkills, mayOwnSkills, PERSONAL_SKILL_LIMITS, readPersonalSkill, readPersonalSkillFile, savePersonalSkill, setPersonalSkillStatus, takeBackSkill } from "../personal-skills.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { shareAskProposal } from "../share/review.ts";
import { q, who } from "../../../kernel/http/request.ts";

export function registerPersonalSkillRoutes(server: FastifyInstance, app: App) {
  const personalSkillSummaries = (userId: string) => listPersonalSkills(app, userId, { includeDrafts: true })
    .map(({ name, description, status, files, shadowed }) => ({ name, description, status, files, shadowed }));
  const personalSkillEditor = (req: FastifyRequest) => {
    const userId = who(req);
    if (!mayOwnSkills(app, userId)) throw new HttpError(403, "没有编辑个人技能的权限，请联系本人开通");
    return userId;
  };
  const personalSkillStatus = z.enum(["active", "draft"]);
  server.get("/api/my/skills", async req => {
    const userId = who(req);
    return { skills: personalSkillSummaries(userId), limits: PERSONAL_SKILL_LIMITS, allowed: mayOwnSkills(app, userId) };
  });
  server.get<{ Params: { name: string } }>("/api/my/skills/:name", async req => readPersonalSkill(app, who(req), req.params.name));
  server.put<{ Params: { name: string } }>("/api/my/skills/:name", async req => {
    const userId = personalSkillEditor(req);
    const b = q(z.object({ description: z.string(), body: z.string(), status: personalSkillStatus.optional(), files: z.record(z.string(), z.string()).optional() }), req.body);
    return savePersonalSkill(app, userId, { name: req.params.name, ...b }, "user");
  });
  server.put<{ Params: { name: string } }>("/api/my/skills/:name/status", async req => {
    const userId = personalSkillEditor(req);
    const { status } = q(z.object({ status: personalSkillStatus }), req.body);
    return setPersonalSkillStatus(app, userId, req.params.name, status, "user");
  });
  server.delete<{ Params: { name: string } }>("/api/my/skills/:name", async req => {
    const userId = personalSkillEditor(req);
    // One their assistant wrote and they threw away: it is not written again by itself for a while (tools.ts save_skill scope=personal).
    const own = readPersonalSkill(app, userId, req.params.name);
    const byAgent = (await import("../personal-skills.ts")).personalSkillByAgent(app, userId, req.params.name);
    deletePersonalSkill(app, userId, req.params.name, "user");
    if (byAgent) {
      const { contentVersion, recordChoice } = await import("../../items/choices.ts");
      recordChoice(app, { userId, kind: "skill", target: `personal:${req.params.name}`, version: contentVersion(own.body.trim()), choice: "drop", via: "web" });
    }
    return { ok: true };
  });
  server.get<{ Params: { name: string } }>("/api/my/skills/:name/file", async req => {
    const { path } = q(z.object({ path: z.string() }), req.query);
    return { raw: readPersonalSkillFile(app, who(req), req.params.name, path) };
  });
  // 数据页: who has skills of their own and how much they are used, what is worth offering to the team now, and what was offered.
  server.get("/api/skills/personal-stats", async () => {
    const m = await import("../skill-promote.ts");
    const shares = all<{ status: string; n: number }>(app.db, "select status, count(*) n from profile_proposals where kind = 'share' group by status");
    return { people: m.personalSkillStats(app).filter((p) => p.skills > 0), hints: await m.promoteHints(app), shares: Object.fromEntries(shares.map((s) => [s.status, s.n])) };
  });
  // An old share card (#/ui/<askId>) opens the same unified proposal with the card's own credentials.
  server.get<{ Params: { askId: string } }>("/api/skills/share-asks/:askId/proposal", async req => shareAskProposal(app, req.params.askId, who(req)));
  server.post<{ Params: { name: string } }>("/api/skills/:name/take-back", async req => takeBackSkill(app, req.params.name, who(req)));
  server.get<{ Params: { id: string } }>("/api/members/:id/skills", async req => ({ skills: personalSkillSummaries(req.params.id) }));
  server.get<{ Params: { id: string; name: string } }>("/api/members/:id/skills/:name", async req => readPersonalSkill(app, req.params.id, req.params.name));
}
