import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { who } from "../../kernel/http/request.ts";
import { applyPreset, listPresets, previewPresetApplication, requirePresetAccess } from "../preset-apply.ts";

const applyBody = z.strictObject({ revision: z.string().regex(/^[a-f0-9]{64}$/) });
const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;

export function registerPresetRoutes(server: FastifyInstance, app: App) {
  server.get("/api/presets", req => listPresets(app, who(req)));
  server.post("/api/presets/:id/preview", req => previewPresetApplication(app, who(req), idOf(req)));
  server.post("/api/presets/:id/apply", async req => {
    const userId = who(req);
    await requirePresetAccess(app, userId);
    const body = applyBody.safeParse(req.body);
    if (!body.success) throw new HttpError(400, "只接受刚才预览显示的 revision");
    return applyPreset(app, userId, idOf(req), body.data.revision);
  });
}
