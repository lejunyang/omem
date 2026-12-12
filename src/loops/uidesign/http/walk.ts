import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { walkPage, WALK_PROBE_CHARS } from "../walk.ts";

/**
 * “走查这一页” for the browser extension's side panel (docs/v2/loops/ui-design.md §8.6, loops/uidesign/walk.ts):
 * without `probe` it says where the page would be checked and with what; with it, the page is checked
 * (and compared with `baseline`) and kept as checks. The extension signs in with the person's token;
 * everything keeps to the spaces they may read.
 */
export function registerUiDesignWalkRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const schema = z.strictObject({
    url: z.string().min(1).max(4000),
    space: z.string().min(1).max(100).optional(),
    baseline: z.string().min(1).max(2000).optional(),
    // One of the space's specs instead of the one picked by the page's address and viewport (uidesign.specs).
    spec: z.string().min(1).max(64).optional(),
    // The viewport width the extension reports, for the first step (the probe carries its own).
    width: z.number().int().min(1).max(20_000).optional(),
    // The extension's collect result as JSON text (the channel's 3 MB budget; walk.ts says why when it is over).
    probe: z.string().min(2).max(WALK_PROBE_CHARS + 1).optional(),
  });
  // A body a little over the probe's budget (JSON escaping of its text); past that Fastify refuses with 413.
  server.post("/api/uidesign/walk", { bodyLimit: WALK_PROBE_CHARS * 2 }, async (req) => {
    const r = schema.safeParse(req.body ?? {});
    if (!r.success) {
      const big = r.error.issues.some((i) => i.path[0] === "probe" && i.code === "too_big");
      throw new HttpError(big ? 413 : 400, big ? "页面太大，快照超过了 3 MB：只走查页面的一块，或者先收起长列表再试" : r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "请求"}：${i.message}`).join("；"));
    }
    return walkPage(app, who(req), r.data);
  });
}
