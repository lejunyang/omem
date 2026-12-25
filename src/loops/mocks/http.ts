import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { accessibleSpaces } from "../../core/users.ts";
import { decideProposal, listProposals, previewProposal } from "./proposals.ts";
import { siteQuerySchema } from "./hosts.ts";
import { deleteMockSet, getMockSet, getMockSpace, listMockSets, mockRevisions, noteSchema, parseMock, publishMockSet,
  revertMockSet, revisionSchema, saveMockSet, snapshotSchema } from "./store.ts";

export function registerMockRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;
  const publish = async (result: { id: string; space: string; revision: number }) => {
    await publishMockSet(app, result.id, result.space);
    return result;
  };
  server.get("/api/mocks", async req => {
    const query = parseMock(siteQuerySchema, req.query);
    return { sets: await listMockSets(app, { ...query, spaces: await accessibleSpaces(app, who(req)) }) };
  });
  server.get("/api/mocks/:id", async req => getMockSet(app, id(req)));
  server.post("/api/mocks", async req => {
    const { space, note, ...data } = parseMock(snapshotSchema.extend({
      space: z.string().min(1).max(100), note: noteSchema.default("新建集"),
    }), req.body);
    return publish(await saveMockSet(app, data, { space, baseRevision: 0, user: who(req), note }));
  });
  server.put("/api/mocks/:id", async req => {
    const { baseRevision, note, ...data } = parseMock(snapshotSchema.extend({
      baseRevision: revisionSchema, note: noteSchema.default("保存集"),
    }), req.body);
    const setId = id(req);
    return publish(await saveMockSet(app, data, { id: setId, space: await getMockSpace(app, setId), baseRevision, user: who(req), note }));
  });
  server.delete("/api/mocks/:id", async req => {
    await deleteMockSet(app, id(req), who(req));
    return { ok: true };
  });
  server.get("/api/mocks/:id/revisions", async req => {
    await getMockSpace(app, id(req));
    return { revisions: await mockRevisions(app, id(req)) };
  });
  server.post("/api/mocks/:id/revert", async req => {
    const { revision, baseRevision } = parseMock(z.strictObject({ revision: revisionSchema, baseRevision: revisionSchema }), req.body);
    return publish(await revertMockSet(app, id(req), revision, baseRevision, who(req)));
  });
  server.get("/api/mocks/:id/proposals", async req => {
    const { proposal, after } = parseMock(z.strictObject({
      proposal: z.string().max(80).optional(), after: z.string().max(80).optional(),
    }), req.query);
    return proposal ? await previewProposal(app, id(req), proposal) : { proposals: await listProposals(app, id(req), after) };
  });
  server.post("/api/mocks/:id/proposals/:pid/accept", async req =>
    decideProposal(app, id(req), (req.params as { pid: string }).pid, who(req), true));
  server.post("/api/mocks/:id/proposals/:pid/reject", async req =>
    decideProposal(app, id(req), (req.params as { pid: string }).pid, who(req), false));
}
