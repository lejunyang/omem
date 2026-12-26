import { seqMap } from "../../core/seq.ts";
import { skillDisplayTally } from "../../loops/improve/replay-skills.ts";
import { deleteSkillFile, saveSkillFile, deleteSkill, listSkills, setSkillStatus, saveSkill } from "../../kernel/agent/prompt/specs.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { bound } from "../../context/skills/module/bound.ts";
import { HttpError } from "../../core/util.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { sharedSkillReader } from "../../context/skills/shared-reader.ts";
import { hostAccount, requireHostAccount } from "../../kernel/identity/space-jobs.ts";
import { q, who } from "../../kernel/http/request.ts";

export function registerSkillRoutes(server: FastifyInstance, app: App) {
  const readerOf = async (req: FastifyRequest) => {
    const reader = await sharedSkillReader(app, who(req));
    return { reader, skill: reader.detail((req.params as { name: string }).name) };
  };
  server.get("/api/skills/:name/files", async req => {
    const { reader, skill } = await readerOf(req);
    return reader.files(skill);
  });
  server.get("/api/skills/:name/file", async req => {
    const { reader, skill } = await readerOf(req);
    return { raw: reader.file(skill, q(z.object({ path: z.string() }), req.query).path) };
  });
  server.put("/api/skills/:name/file", async (req) => {
    const b = q(z.object({ path: z.string(), raw: z.string(), create: z.boolean().optional() }), req.body);
    await saveSkillFile(app, (req.params as { name: string }).name, b.path, b.raw, b.create);
    return { ok: true };
  });
  server.delete("/api/skills/:name/file", async (req) => {
    await deleteSkillFile(app, (req.params as { name: string }).name, q(z.object({ path: z.string() }), req.query).path);
    return { ok: true };
  });
  server.get("/api/skills", async req => {
    // Bodies stay out of the list: with the agents' skills taken over there are hundreds.
    const { loadSkillGroups, skillEnabled } = await import("../../context/skills/skill-groups.ts");
    const groups = loadSkillGroups(app);
    const reader = await sharedSkillReader(app, who(req));
    const { manage, outside } = reader;
    // `mark`: the assistant made or changed it and its text is still that (agents/behavior-changes.ts skillMarks). The owner's to see, as 进化 is.
    const marks = who(req) === (await hostAccount(app)).userId ? await (await import("../../loops/improve/behavior-changes.ts")).skillMarks(app) : null;
    // `builtin`: a skill omem ships; `files` are the ones that differ from this omem's version and stay as they are.
    const { builtinSkillState } = await import("../../kernel/agent/prompt/specs.ts"), root = (await import("../../setup.ts")).packageRoot();
    // A skill mounted on spaces is listed for those who read one of them (and for whoever manages skills).
    return seqMap(listSkills(app, { includeDrafts: manage, exclude: outside }).filter(reader.visible), async ({ body: _b, files: _f, dir, ...s }) => {
      const builtin = manage && builtinSkillState(app, root, s.name);
      return { ...s, ...(manage ? { dir } : {}), canEdit: manage, canDelete: manage, group: groups.skills[s.name]?.group ?? null, purpose: groups.skills[s.name]?.purpose ?? "", enabled: skillEnabled(groups, s.name), replay: await skillDisplayTally(app, s.name), ...(marks?.has(s.name) ? { mark: marks.get(s.name) } : {}), ...(builtin ? { builtin } : {}) };
    });
  });
  // The skill page's “换成内置新版”: omem's version over the library copy of a built-in skill.
  server.post("/api/skills/:name/builtin-reset", async (req) => {
    if (!await can(app, who(req), "agents.manage")) throw new HttpError(403, "没有管理技能的权限");
    const { resetBuiltinSkill } = await import("../../kernel/agent/prompt/specs.ts");
    const { body: _b, files: _f, ...s } = resetBuiltinSkill(app, (await import("../../setup.ts")).packageRoot(), (req.params as { name: string }).name);
    return s;
  });
  // The agents' own skill folders and the groups (agents/agent-skills.ts, docs/v2/context/agent-skills.md).
  const ownerSkills = (req: FastifyRequest) => requireHostAccount(app, who(req));
  server.get("/api/skill-groups", async () => {
    const m = await import("../../context/skills/agent-skills.ts");
    return { groups: m.listSkillGroups(app), takeOver: await m.takeOverStatus(app) };
  });
  server.get("/api/skill-groups/:id", async (req) => (await import("../../context/skills/agent-skills.ts")).readSkillGroup(app, (req.params as { id: string }).id));
  server.put("/api/skill-groups/:id", async (req) => {
    await ownerSkills(req);
    const b = q(z.object({ title: z.string().max(80).optional(), description: z.string().max(2000).optional(), enabled: z.boolean().optional() }), req.body);
    return (await import("../../context/skills/agent-skills.ts")).organizeSkills(app, { groups: [{ id: (req.params as { id: string }).id, ...b }] }, "user");
  });
  server.put("/api/skill-groups", async (req) => {
    await ownerSkills(req);
    const b = q(z.object({ skills: z.array(z.object({ name: z.string(), group: z.string().nullable().optional(), purpose: z.string().max(80).nullable().optional(), enabled: z.boolean().optional() })).max(1000) }), req.body);
    return (await import("../../context/skills/agent-skills.ts")).organizeSkills(app, { skills: b.skills }, "user");
  });
  server.post("/api/agent-skills/sweep", async (req) => {
    await ownerSkills(req);
    const b = q(z.object({ dryRun: z.boolean().optional() }), req.body ?? {});
    return (await import("../../context/skills/agent-skills.ts")).sweepNow(app, b);
  });
  // The skill organizer (src/context/skills/roles/skill-organizer.md) now: the skills waiting for it, or one whole group again.
  server.post("/api/agent-skills/organize", async (req) => {
    const { userId } = await ownerSkills(req);
    const b = q(z.object({ group: z.string().optional() }), req.body ?? {});
    const r = await (await import("../../context/skills/agent-skills.ts")).queueSkillOrganize(app, userId, b);
    return { runId: r.id };
  });
  // Turning a skill off here is the owner's decision: the nightly replay does not try it out again (specs.ts setSkillStatus).
  server.put("/api/skills/:name/status", async (req) => setSkillStatus(app, (req.params as { name: string }).name, q(z.object({ status: z.enum(["active", "draft"]) }), req.body).status, "user"));
  server.get("/api/skills/:name", async (req) => (await readerOf(req)).skill);
  server.put("/api/skills/:name", async (req) => {
    const b = q(z.object({ description: z.string(), body: z.string(), status: z.enum(["active", "draft"]).optional() }), req.body);
    return saveSkill(app, { name: (req.params as { name: string }).name, ...b }, "user");
  });
  server.delete("/api/skills/:name", async (req) => {
    await deleteSkill(app, (req.params as { name: string }).name, "user");
    return { ok: true };
  });
}

// The skills module registers these through its manifest (src/context/skills/module/http.ts).
bound.registerSkillRoutes = registerSkillRoutes;
