import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { q } from "../../../../kernel/http/request.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";
import { nodeId } from "../../../../kernel/peers/peers.ts";
import { trackingOf } from "../settings.ts";
import { backToConfirm } from "./direct.ts";
import { sendFromHere } from "./here.ts";
import { pushView } from "./view.ts";

/** 推送和推进的接口（docs/v2/loops/team-tracking.md 第 13 节），权限在 ../module.ts；设置跟着 `PUT /api/tracking/:space`。 */
export function registerPushRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const space = (req: FastifyRequest) => (req.params as { space: string }).space;
  server.get("/api/tracking/:space/posts", async req => pushView(app, space(req), who(req)));
  server.post("/api/tracking/:space/posts/here", async req => {
    await sendFromHere(app, space(req), (await trackingOf(app, space(req))).push);
    await audit(app, who(req), "tracking.push-here", space(req), { node: nodeId(app) });
    return { ok: true };
  });
  server.post("/api/tracking/:space/posts/confirm", async req => {
    const { kind, chatId } = q(z.object({ kind: z.enum(["status", "change", "nudge", "hello"]), chatId: z.string().min(1) }), req.body);
    await backToConfirm(app, { spaceId: space(req), kind, chatId }, who(req));
    return { ok: true };
  });
}
