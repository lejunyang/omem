import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../core/app.ts";
import { accessibleSpaces } from "../core/users.ts";
import { siteQuerySchema } from "./hosts.ts";
import { deleteMockSet, getMockSet, listMockSets, mockRevisions, noteSchema, parseMock, publishMockSet,
  revertMockSet, revisionSchema, saveMockSet, snapshotSchema } from "./store.ts";

export function registerMockRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;
  const publish = (result: { id: string; space: string; revision: number }) => {
    publishMockSet(app, result.id, result.space);
    return result;
  };
  server.get("/api/mocks", async req => {
    const query = parseMock(siteQuerySchema, req.query);
    return { sets: listMockSets(app, { ...query, spaces: accessibleSpaces(app, who(req)) }) };
  });
  server.get("/api/mocks/:id", async req => getMockSet(app, id(req)));
  server.post("/api/mocks", async req => {
    const { space, note, ...data } = parseMock(snapshotSchema.extend({
      space: z.string().min(1).max(100), note: noteSchema.default("新建集"),
    }), req.body);
    return publish(saveMockSet(app, data, { space, baseRevision: 0, user: who(req), note }));
  });
  server.put("/api/mocks/:id", async req => {
    const { baseRevision, note, ...data } = parseMock(snapshotSchema.extend({
      baseRevision: revisionSchema, note: noteSchema.default("保存集"),
    }), req.body);
    const set = getMockSet(app, id(req));
    return publish(saveMockSet(app, data, { id: set.id, space: set.space, baseRevision, user: who(req), note }));
  });
  server.delete("/api/mocks/:id", async req => {
    deleteMockSet(app, id(req), who(req));
    return { ok: true };
  });
  server.get("/api/mocks/:id/revisions", async req => {
    getMockSet(app, id(req));
    return { revisions: mockRevisions(app, id(req)) };
  });
  server.post("/api/mocks/:id/revert", async req => {
    const { revision, baseRevision } = parseMock(z.strictObject({ revision: revisionSchema, baseRevision: revisionSchema }), req.body);
    return publish(revertMockSet(app, id(req), revision, baseRevision, who(req)));
  });
}
