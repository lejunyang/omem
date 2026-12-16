import type { FastifyInstance } from "fastify";
import type { App } from "../../../core/app.ts";
import { takeBackSkill } from "../personal-skills.ts";
import { shareAskProposal } from "../share/review.ts";
import { who } from "../../../kernel/http/request.ts";

/**
 * Sharing one's own skill with the team stays with the core (share/review.ts decides who may decide):
 * an old share card and taking a shared skill back keep working with the skills module off.
 */
export function registerSkillShareRoutes(server: FastifyInstance, app: App) {
  // An old share card (#/ui/<askId>) opens the same unified proposal with the card's own credentials.
  server.get<{ Params: { askId: string } }>("/api/skills/share-asks/:askId/proposal", async req => shareAskProposal(app, req.params.askId, who(req)));
  server.post<{ Params: { name: string } }>("/api/skills/:name/take-back", async req => takeBackSkill(app, req.params.name, who(req)));
}
