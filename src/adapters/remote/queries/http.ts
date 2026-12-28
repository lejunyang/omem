import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { isOwner } from "../../../kernel/identity/permissions.ts";
import { requireHostAccount } from "../../../kernel/identity/space-jobs.ts";
import { q } from "../../../kernel/http/request.ts";
import { managedProfiles } from "./managed.ts";
import { browserBridge } from "../bridge/browser-bridge.ts";
import { getRecording, listRecordings, recordingEndpoints } from "../recording/recordings.ts";
import { active, changeGrant, definitions, eligible, groups, members, removeQuery, saveQueries, usage } from "./store.ts";
import { confirmed, consume, preview } from "./preview.ts";
import { grantSchema, inputSchema, nameSchema, parameters, requestSchema } from "./contract.ts";

export async function options(app: App, user: string, id: string) {
  await requireHostAccount(app, user);
  const r = await getRecording(app, id, user);
  if (r.status !== "done") throw new HttpError(409, "录制还没完成");
  return recordingEndpoints(r.dir).filter(e => !e.noise && e.method === "GET").flatMap(e => {
    for (const req of e.requests) {
      const url = URL.parse(req.url);
      if (!url || Number(req.status) !== 200 || url.username || url.password || url.hash) continue;
      const params = [...url.searchParams].map(([name, value]) => ({ name, value, mode: "fixed" }));
      const draft = requestSchema.omit({ browserId: true }).safeParse({ origin: url.origin, path: url.pathname, params });
      if (draft.success) return [{ ...draft.data, step: req.step }];
    }
    return [];
  }).slice(0, 200);
}
export async function list(app: App, user: string) {
  const manage = await isOwner(app, user);
  const all = await definitions(app);
  const lending = app.config.credentials.lending;
  const records = await usage(app, user, manage);
  if (!manage) {
    const available = lending === "off" || !await eligible(app, user) ? [] :
      all.flatMap(q => q.grants.filter(g => active(g) && g.members.includes(user)).map(g => ({
        id: q.id, name: q.name, fields: q.fields.map(f => f.path), chat: g.chat, expires: g.expires, audience: g.audience,
      })));
    const visible = new Set(available.map(g => g.chat));
    return { manage, records, lending, available, groups: visible.size ? (await groups(app)).filter(g => visible.has(g.id)) : [] };
  }
  await requireHostAccount(app, user);
  return { manage, lending, records, profiles: managedProfiles(app, user), queries: all.filter(q => q.owner === user), members: await members(app, user), groups: await groups(app),
    browsers: browserBridge(app, user).list().map(({ browserId, name, sites }) => ({ browserId, name, sites })),
    recordings: (await listRecordings(app, user, 200)).filter(r => r.status === "done").map(({ id, goal, createdAt, skill }) => ({ id, goal, createdAt, skill })),
  };
}
const idOf = (req: FastifyRequest) => q(z.object({ id: z.string().uuid() }), req.params).id;
export function registerQueries(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  server.get("/api/queries/list", async req => list(app, who(req)));
  server.get("/api/queries/recordings/:id", async req => options(app, who(req), q(z.object({ id: z.string().max(128) }), req.params).id));
  server.post("/api/queries/preview", async req => {
    const { request, input } = q(z.strictObject({ request: requestSchema, input: inputSchema }), req.body);
    parameters(request, input);
    return preview(app, who(req), request, input);
  });
  server.post("/api/queries/create", async req => {
    const user = who(req);
    await requireHostAccount(app, user);
    const selection = z.strictObject({
      name: nameSchema, token: z.string().uuid(), fields: z.array(z.string().max(600)).min(1).max(30),
    });
    const { selections, grant } = q(z.strictObject({
      selections: z.array(selection).min(1).max(5), grant: grantSchema.optional(),
    }), req.body);
    const tokens = selections.map(s => s.token);
    if (new Set(tokens).size !== tokens.length) throw new HttpError(400, "不能重复使用同一次试查");
    const items = selections.map(s => ({ name: s.name, ...confirmed(app, user, s.token, s.fields) }));
    if (new Set(items.map(t => JSON.stringify([t.request.origin, t.request.browserId, t.identity]))).size !== 1)
      throw new HttpError(409, "请用同一个网站、浏览器和账号试查这组接口");
    const ids = await saveQueries(app, user, items, grant);
    consume(tokens);
    return { ids };
  });
  server.post("/api/queries/:id/grants", async req => {
    const change = q(z.union([
      z.strictObject({ action: z.literal("add"), grant: grantSchema }),
      z.strictObject({ action: z.literal("mode"), grantId: z.string().uuid(), since: z.number().int().positive(), mode: grantSchema.shape.mode }),
      z.strictObject({ action: z.literal("audience"), grantId: z.string().uuid(), since: z.number().int().positive(), audience: grantSchema.shape.audience }),
      z.strictObject({ action: z.enum(["pause", "resume", "revoke"]), grantId: z.string().uuid() }),
    ]), req.body);
    await changeGrant(app, who(req), idOf(req), change);
    return { ok: true };
  });
  server.delete("/api/queries/:id", async req => {
    await removeQuery(app, who(req), idOf(req));
    return { ok: true };
  });
}
