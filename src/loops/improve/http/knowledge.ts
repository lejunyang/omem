import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { q, who } from "../../../kernel/http/request.ts";
import { keyId, labelHistory, listLabels, reviewDraft, reviewRequest, saveDraft, submission } from "../evals/knowledge/expectations.ts";
import { cohortId, cohortRequest, listCohorts, saveCohort } from "../evals/knowledge/cohorts.ts";
import { readReport, reportHistory, reportId, runKnowledge, runRequest } from "../evals/knowledge/reports.ts";
import { importDiagnostics, importRequest } from "../evals/knowledge/diagnostics.ts";
import { availableWorlds } from "../evals/knowledge/experiment.ts";

const page = z.object({ offset: z.coerce.number().int().nonnegative().max(1_000_000).default(0) });
const casePath = z.object({ id: z.string().regex(/^ec[0-9a-z]{6,40}$/) });

export function registerKnowledgeRoutes(server: FastifyInstance, app: App) {
  server.post("/api/evals/knowledge/import", req => importDiagnostics(app, who(req), q(importRequest, req.body)));
  server.get("/api/evals/cases/:id/expectations", req =>
    labelHistory(app, who(req), q(casePath, req.params).id));
  server.post("/api/evals/cases/:id/expectations", req =>
    saveDraft(app, who(req), q(casePath, req.params).id, q(submission, req.body)));
  server.get("/api/evals/expectations", req => listLabels(app, who(req), q(page, req.query).offset));
  server.post("/api/evals/expectations/:id/review", req =>
    reviewDraft(app, who(req), q(z.object({ id: keyId }), req.params).id, q(reviewRequest, req.body)));
  server.get("/api/evals/cohorts", async req => ({
    ...await listCohorts(app, who(req), q(page, req.query).offset), worlds: await availableWorlds(app, who(req)),
  }));
  server.post("/api/evals/cohorts", req => saveCohort(app, who(req), q(cohortRequest, req.body)));
  server.get("/api/evals/cohorts/:id/reports", req =>
    reportHistory(app, who(req), q(z.object({ id: cohortId }), req.params).id, q(page, req.query).offset));
  server.post("/api/evals/knowledge", req => runKnowledge(app, who(req), q(runRequest, req.body)));
  server.get("/api/evals/knowledge/:id", req =>
    readReport(app, who(req), q(z.object({ id: reportId }), req.params).id,
      q(z.object({ baseline: reportId.optional() }), req.query).baseline));
}
