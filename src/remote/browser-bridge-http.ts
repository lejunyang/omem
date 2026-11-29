import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../core/app.ts";
import { HttpError } from "../core/util.ts";
import { browserBridge, browserId, helloSchema } from "./browser-bridge.ts";

function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]!.message);
  return parsed.data;
}

export function registerBrowserBridge(server: FastifyInstance, app: App) {
  // The API's owner check validates the bearer identity; insist on the extension's token transport too.
  const token = async (req: FastifyRequest) => {
    if (!req.headers.authorization?.startsWith("Bearer om_")) throw new HttpError(401, "请用本人的扩展令牌连接");
  };
  const options = { preHandler: token };
  const bridge = browserBridge(app);
  server.post("/api/browser/bridge/hello", options, async req => bridge.hello(parse(helloSchema, req.body)));
  server.get("/api/browser/bridge/poll", options, async req => {
    const q = parse(z.object({ browser: browserId, presence: z.enum(["0", "1"]) }), req.query);
    return bridge.poll(q.browser, q.presence === "1");
  });
  server.post("/api/browser/bridge/result", { ...options, bodyLimit: 8 * 1024 * 1024 }, async req => {
    const { taskId, ...value } = parse(z.object({
      taskId: z.string().uuid(), ok: z.boolean(), error: z.string().optional(),
      result: z.record(z.string(), z.unknown()).optional(), truncated: z.array(z.string().max(64)).max(8).optional(),
    }), req.body);
    return bridge.result(taskId, value);
  });
}
