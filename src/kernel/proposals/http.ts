import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { q, who } from "../http/request.ts";
import { libraryView } from "./library-target.ts";
import { listProposalKinds } from "./registry.ts";
import { decideProposal, listVisibleProposals, readProposalDetail, submitDraft, submitProposal } from "./service.ts";

const text = z.string().min(1);
const ref = z.object({ kind: text, id: text });
const level = z.discriminatedUnion("level", [
  z.object({ level: z.literal("personal"), spaceId: text }),
  z.object({ level: z.literal("space"), spaceId: text }),
  z.object({ level: z.literal("library") }),
]);
const query = z.object({
  state: z.enum(["draft", "pending", "processing", "applied", "rejected", "expired", "withdrawn"]).optional(),
  space: text.optional(), kind: text.optional(), cursor: text.optional(), limit: z.coerce.number().int().min(1).max(200).default(50),
});
const versioned = z.object({ version: text, askId: text.optional(), note: z.string().default("") });

/** Submission metadata is host-owned, even when a provider accepts an open input object. */
function proposalInput(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const { userId, from, approvers, origin, ...content } = input as Record<string, unknown>;
  return content;
}

export function registerProposalRoutes(server: FastifyInstance, app: App) {
  server.get("/api/proposal-kinds", async req => {
    who(req);
    return listProposalKinds().map(kind => ({ id: kind.id, label: kind.label,
      promotions: kind.promotions ?? [], librarySpace: kind.librarySpace === true, actions: kind.create ? ["create"] : [] }));
  });
  server.get("/api/proposals", async req => listVisibleProposals(app, { userId: who(req), runId: null }, q(query, req.query)));
  // Whether "提到全库" can be offered: the library is set, and which shared space it is.
  server.get("/api/proposals/library", async req => { who(req); return libraryView(app); });
  server.get("/api/proposals/:kind/:id", async req => {
    const expected = q(z.object({ ask: text.optional(), version: text.optional() }), req.query);
    const detail = await readProposalDetail(app, { userId: who(req), runId: null }, q(ref, req.params));
    // The link carries the proposal's version; the question's own version is checked by its provider through `ask`.
    if ((expected.ask !== undefined && expected.ask !== detail.review?.askId) ||
      (expected.version !== undefined && expected.version !== detail.proposal.version)) {
      throw new HttpError(409, "这张提问或提议版本已经失效，请重新打开提议");
    }
    return detail;
  });
  server.post("/api/proposals", async req => {
    const body = q(z.object({ kind: text, input: z.unknown() }), req.body);
    try {
      return await submitProposal(app, { userId: who(req), runId: null }, { kind: body.kind, input: proposalInput(body.input) });
    } catch (error) {
      if (error instanceof z.ZodError) throw new HttpError(400, error.message);
      throw error;
    }
  });
  server.post("/api/proposals/:kind/:id/decide", async req => decideProposal(app, { userId: who(req), runId: null },
    q(ref, req.params), q(versioned.extend({ action: z.enum(["adopt", "reject"]), change: z.unknown().optional() }), req.body)));
  server.post("/api/proposals/:kind/:id/submit", async req => {
    const body = q(z.object({ version: text, to: level.optional() }), req.body);
    const to = body.to?.level === "personal" ? { ...body.to, userId: who(req) } : body.to;
    return submitDraft(app, { userId: who(req), runId: null }, q(ref, req.params), { version: body.version, to });
  });
  for (const action of ["withdraw", "undo"] as const) {
    server.post(`/api/proposals/:kind/:id/${action}`, async req => decideProposal(app, { userId: who(req), runId: null },
      q(ref, req.params), { ...q(versioned, req.body), action }));
  }
}
