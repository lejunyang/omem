import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { q } from "../../kernel/http/request.ts";
import { previewWatch, watchChange, watchQuery, watchSigned } from "./maintenance/policy.ts";
import { offerWatch } from "./maintenance/proposal.ts";
import { watchReport } from "./maintenance/report.ts";
import { confirmedChange, factChange, previewFacts } from "./records/change.ts";
import { proposeFacts } from "./records/proposal.ts";
import { signedIn } from "./access.ts";
import { catalog, previewTopic } from "./preview.ts";
import { proposeTopic } from "./proposal.ts";
import { readTopic } from "./read.ts";
import { change, id, query, sealed, spaceArg } from "./schema.ts";

export function register(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const view = (req: FastifyRequest) => signedIn(app, q(z.object({ space: spaceArg }), req.params).space, who(req));
  server.get("/api/topics/:space", req => catalog(view(req), q(z.strictObject({ topic: id.optional() }), req.query).topic));
  server.post("/api/topics/:space/preview", req => {
    const c = view(req);
    return previewTopic(c, { space: c.space, ...q(change.omit({ space: true }), req.body) });
  });
  server.post("/api/topics/:space/propose", req => {
    const c = view(req);
    return proposeTopic(c, { space: c.space, ...q(sealed.omit({ space: true }), req.body) }, null);
  });
  server.get("/api/topics/:space/watch", req => watchReport(view(req), q(watchQuery.omit({ space: true }), req.query).topic));
  server.post("/api/topics/:space/watch/preview", req => {
    const c = view(req);
    return previewWatch(c, { space: c.space, ...q(watchChange.omit({ space: true }), req.body) });
  });
  server.post("/api/topics/:space/watch/propose", req => {
    const c = view(req);
    return offerWatch(c, { space: c.space, ...q(watchSigned.omit({ space: true }), req.body) }, null);
  });
  server.post("/api/topics/:space/records/preview", req => {
    const c = view(req);
    return previewFacts(c, { space: c.space, ...q(factChange.omit({ space: true }), req.body) });
  });
  server.post("/api/topics/:space/records/propose", req => {
    const c = view(req);
    return proposeFacts(c, { space: c.space, ...q(confirmedChange.omit({ space: true }), req.body) }, null);
  });
  server.post("/api/topics/:space/read", req => {
    const c = view(req);
    return readTopic(c, { space: c.space, ...q(query.omit({ space: true }), req.body) });
  });
}
