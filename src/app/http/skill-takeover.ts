import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { configSchema, saveConfig } from "../../core/config.ts";
import { requireHostAccount } from "../../kernel/identity/space-jobs.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { q, who } from "../../kernel/http/request.ts";

/**
 * Taking over the agents' own skill folders (context/skills/agent-skills.ts): the setting and putting the
 * folders back stay with the core, so the owner can still undo what the takeover wrote with the skills module off.
 */
export function registerSkillTakeOverRoutes(server: FastifyInstance, app: App) {
  const ownerSkills = (req: FastifyRequest) => requireHostAccount(app, who(req));
  server.put("/api/agent-skills/settings", async (req) => {
    await ownerSkills(req);
    const b = q(z.object({ takeOver: z.boolean().optional(), everyMinutes: z.number().int().min(1).max(1440).optional(), extraDirs: z.array(z.string().min(1)).max(20).optional(), autoOrganize: z.boolean().optional() }), req.body);
    const next = configSchema.parse({ ...app.config, agentSkills: { ...app.config.agentSkills, ...b } });
    await saveConfig(next, app.home);
    Object.assign(app.config, next);
    const m = await import("../../context/skills/agent-skills.ts");
    // Turned on: the first sweep right away, not at the next tick. With the skills module off there are no ticks, nor this sweep.
    if (b.takeOver && moduleEnabled("skills")) await m.tickAgentSkills(app);
    return m.takeOverStatus(app);
  });
  server.post("/api/agent-skills/restore", async (req) => {
    await ownerSkills(req);
    const b = q(z.object({ backup: z.string().optional() }), req.body ?? {});
    const r = (await import("../../context/skills/agent-skills.ts")).restoreAgentSkills(app, b.backup);
    if (app.config.agentSkills.takeOver) {
      const next = configSchema.parse({ ...app.config, agentSkills: { ...app.config.agentSkills, takeOver: false } });
      await saveConfig(next, app.home);
      Object.assign(app.config, next);
    }
    return r;
  });
}
