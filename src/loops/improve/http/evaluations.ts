import { seqFilter } from "../../../core/seq.ts";
import { dbRead } from "../../../core/db.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { allProfiles } from "../../../core/config.ts";
import { OWNER } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { q, who } from "../../../kernel/http/request.ts";

export async function registerEvaluationRoutes(server: FastifyInstance, app: App) {
  // Nightly replay (agents/replay.ts): status, recent replays and their verdicts, run one by hand, adopt / ignore a suggestion.
  server.get("/api/replays", async (req) => dbRead(async () => {
    const o = q(z.object({ limit: z.coerce.number().int().min(1).max(200).default(30) }), req.query ?? {});
    const m = await import("../replay.ts");
    const status = await m.replayStatus(app);
    if (who(req) !== OWNER) {
      const { enabled, cron, lastRunAt, days28, max, pendingEffects } = status;
      return { status: { enabled, cron, lastRunAt, days28, max, pendingEffects }, replays: [] };
    }
    return { status, replays: await m.listReplays(app, { limit: o.limit }) };
  }));
  server.post("/api/replays/run", async (req) => {
    const { REPLAY_AXES } = await import("../../../core/config.ts");
    const b = q(z.object({ runId: z.string().regex(/^r[0-9a-z]{6,40}$/).optional(), axis: z.enum(REPLAY_AXES).optional() }), req.body ?? {});
    return (await import("../replay.ts")).scheduleReplays(app, b, who(req));
  });
  server.post("/api/replay-effects/:id/:action", async (req) => {
    const p = q(z.object({ id: z.string().regex(/^re[0-9a-z]{6,40}$/), action: z.enum(["adopt", "ignore"]) }), req.params);
    return (await import("../replay.ts")).resolveEffect(app, p.id, p.action, who(req));
  });
  // The evaluation set (src/evals, docs/v2/loops/evals.md): the owner's cases, evaluations of them under
  // one or more configurations, and the retrieval measure on their evidence. All the owner's.
  const { evalPairingSchema } = await import("../evals/pairing.ts");
  const evalConfigSchema = z.object({
    label: z.string().max(80).default(""),
    pairing: evalPairingSchema.optional(),
    ai: z.object({ profile: z.string().min(1).max(80), model: z.string().max(120).optional(), effort: z.string().max(20).optional() }).optional(),
    role: z.object({ rev: z.string().regex(/^[0-9a-f]{7,40}$/).optional(), source: z.boolean().optional(), text: z.string().max(200_000).optional() }).optional(),
    skills: z.array(z.object({ name: z.string().min(1).max(80), mode: z.enum(["add", "off"]), rev: z.string().regex(/^[0-9a-f]{7,40}$/).optional() })).max(12).optional(),
    note: z.string().max(4000).optional(),
  });
  const evalCaseId = z.string().regex(/^ec[0-9a-z]{6,40}$/);
  const evalRunId = z.string().regex(/^ev[0-9a-z]{6,40}$/);
  const evalSourceRunId = z.string().regex(/^r[0-9a-z]{6,40}$/);
  const evalRange = { scope: z.enum(["session", "turn"]).optional(), from: evalSourceRunId.optional(), to: evalSourceRunId.optional() };
  server.get("/api/evals/status", async () => dbRead(async () => {
    const [{ evalStatus }, { collectStatus }] = await Promise.all([import("../evals/run.ts"), import("../evals/cases.ts")]);
    return { ...await evalStatus(app), lastCollect: await collectStatus(app) };
  }));
  server.get("/api/evals/options", async (req) => dbRead(async () => {
    const userId = who(req);
    const [{ resolveRunProfile }, { roleHistory }, { listSkills }] = await Promise.all([import("../../../kernel/agent/run/runner.ts"), import("../../../kernel/agent/prompt/builtin-roles.ts"), import("../../../kernel/agent/prompt/specs.ts")]);
    const { backendAvailable } = await import("../../../kernel/agent/backends/availability.ts");
    let assistant: { profile: string; model?: string; effort?: string } | null = null;
    try { const p = await resolveRunProfile(app, { userId, actor: { role: "assistant" } }); assistant = { profile: p.id, model: p.model, effort: p.effort }; } catch {}
    return {
      assistant,
      profiles: (await seqFilter(allProfiles(app.config), (p) => backendAvailable(p, app.home, app, userId))).map((p) => ({ id: p.id, model: p.model ?? null, effort: p.effort ?? null })),
      roleVersions: roleHistory(app, "assistant").slice(0, 20),
      skills: listSkills(app, { includeDrafts: true }).map((x) => ({ name: x.name, status: x.status })),
    };
  }));
  server.get("/api/evals/cases", async (req) => {
    const o = q(z.object({ status: z.enum(["active", "stale", "retired", "all"]).default("all"), tag: z.string().max(40).optional(), q: z.string().max(200).optional(), addedBy: z.enum(["owner", "assistant"]).optional(), run: z.string().regex(/^r[0-9a-z]{6,40}$/).optional() }), req.query ?? {});
    const { listCases } = await import("../evals/cases.ts");
    const cases = await listCases(app, { userId: who(req), status: o.status, tag: o.tag, q: o.q, addedBy: o.addedBy, runId: o.run });
    return { cases: cases.map(({ context: _c, original, turns, ...c }) => ({ ...c, turnCount: turns.length || 1, original: { ai: original.ai ?? null, said: original.said ?? null, emoji: original.emoji ?? [], resolvedAt: original.resolvedAt } })) };
  });
  server.get("/api/evals/cases/preview", async (req) => {
    const { runId, ...range } = q(z.object({ runId: evalSourceRunId, ...evalRange }), req.query ?? {});
    return (await import("../evals/turns.ts")).previewCase(app, runId, range, who(req));
  });
  server.post("/api/evals/cases", async (req, reply) => {
    const b = q(z.object({ runId: evalSourceRunId, ...evalRange, reference: z.string().max(20_000).optional(), rubric: z.array(z.string().max(600)).max(20).optional(), tags: z.array(z.string().max(30)).max(12).optional(), replayId: z.string().regex(/^rp[0-9a-z]{6,40}$/).optional(), evolutionId: z.string().max(80).optional() }), req.body ?? {});
    const { collectCase, CaseAlreadyCollected } = await import("../evals/cases.ts");
    const { runId, ...input } = b;
    try { return await collectCase(app, runId, { ...input, by: "owner", userId: who(req) }); }
    catch (e) {
      if (!(e instanceof CaseAlreadyCollected)) throw e;
      return reply.status(409).send({ error: e.message, caseId: e.caseId });
    }
  });
  server.get("/api/evals/cases/:id", async (req) => (await import("../evals/cases.ts")).caseMaterials(app, q(z.object({ id: evalCaseId }), req.params).id, who(req)));
  server.get("/api/evals/cases/:id/frozen", async (req) => {
    const o = q(z.object({ kind: z.enum(["source", "page", "call"]), ref: z.string().min(1).max(300) }), req.query ?? {});
    return (await import("../evals/cases.ts")).frozenPiece(app, q(z.object({ id: evalCaseId }), req.params).id, o.kind, o.ref, who(req));
  });
  server.patch("/api/evals/cases/:id", async (req) => {
    const b = q(z.object({ reference: z.string().max(20_000).optional(), rubric: z.array(z.string().max(600)).max(20).optional(), tags: z.array(z.string().max(30)).max(12).optional(), pinned: z.boolean().optional(), status: z.literal("active").optional() }), req.body ?? {});
    return (await import("../evals/cases.ts")).updateCase(app, q(z.object({ id: evalCaseId }), req.params).id, b, who(req));
  });
  server.delete("/api/evals/cases/:id", async (req) => {
    await (await import("../evals/cases.ts")).deleteCase(app, q(z.object({ id: evalCaseId }), req.params).id, who(req));
    return { ok: true };
  });
  server.get("/api/evals/runs", async (req) => ({ runs: await (await import("../evals/run.ts")).listEvals(app, { userId: who(req) }) }));
  server.post("/api/evals/runs", async (req) => {
    const b = q(z.object({ set: z.string().max(200).optional(), caseIds: z.array(evalCaseId).max(200).optional(), configs: z.array(evalConfigSchema).min(1).max(4), title: z.string().max(120).optional() }), req.body ?? {});
    return (await import("../evals/run.ts")).startEval(app, { ...b, userId: who(req) });
  });
  server.get("/api/evals/runs/:id", async (req) => (await import("../evals/run.ts")).getEval(app, q(z.object({ id: evalRunId }), req.params).id, who(req)));
  server.get("/api/evals/runs/:id/compare", async (req) => {
    const o = q(z.object({ a: z.string().regex(/^[A-D]$/), b: z.string().regex(/^[A-D]$/) }), req.query ?? {});
    return (await import("../evals/run.ts")).compareConfigs(app, q(z.object({ id: evalRunId }), req.params).id, o.a, o.b, who(req));
  });
  server.post("/api/evals/retrieval", async (req) => {
    const b = q(z.object({ set: z.string().max(200).optional(), caseIds: z.array(evalCaseId).max(500).optional(), experience: z.boolean().optional(), rerank: z.boolean().optional() }), req.body ?? {});
    return (await import("../evals/retrieval.ts")).evalRetrieval(app, { ...b, userId: who(req) });
  });
  // What was measured on frozen libraries (worlds/results.ts): made by the scripts, looked at here.
  const evals = async () => (await import("../evals/cases.ts")).evalsDir(app), results = () => import("../worlds/results.ts");
  const resultId = z.object({ id: z.string().regex(/^e[0-9a-z]{6,40}$/) });
  server.get("/api/evals/results", async () => {
    const { listResults, RESULT_KINDS } = await results();
    return { kinds: RESULT_KINDS, results: listResults(await evals()).map(({ replays, notes, lines, ...r }) => ({ ...r, replays: replays.length, notes: notes.length, main: lines.filter((l) => l.group === lines[0].group) })) };
  });
  server.get("/api/evals/results/:id", async (req) => {
    const { readResult, readResultFile, RESULT_KINDS } = await results(), { id } = q(resultId, req.params);
    const result = readResult(await evals(), id);
    return { ...result, kindLabel: RESULT_KINDS[result.kind], report: readResultFile(await evals(), id, "report.md") };
  });
  server.get("/api/evals/results/:id/file", async (req) => {
    const { path } = q(z.object({ path: z.string().min(1).max(300) }), req.query ?? {});
    const text = (await results()).readResultFile(await evals(), q(resultId, req.params).id, path);
    if (text === null) throw new HttpError(404, "没有这个文件，或者太大了，直接到评测目录里看");
    return { text };
  });
  server.delete("/api/evals/results/:id", async (req) => {
    (await results()).dropResult(await evals(), q(resultId, req.params).id);
    return { ok: true };
  });
}
