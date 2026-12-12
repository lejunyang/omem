import { bridgeWatch, browserPending, judgeBrowser, judgeSchema } from "./browser-bridge-gate.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { OWNER } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { browserBridge, browserId, helloSchema } from "./browser-bridge.ts";
import { takeUploadFile, uploadFileStream } from "./browser-files.ts";

function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]!.message);
  return parsed.data;
}

export function registerBrowserBridge(server: FastifyInstance, app: App) {
  // The API's owner check validates the bearer identity; insist on the extension's token transport too.
  const token = async (req: FastifyRequest) => {
    if (!req.headers.authorization?.startsWith("Bearer om_")) throw new HttpError(401, "请用本人的扩展令牌连接");
    if ((req as FastifyRequest & { userId?: string }).userId !== OWNER) throw new HttpError(403, "只有本人可以连接浏览器");
  };
  const options = { preHandler: token };
  const bridge = browserBridge(app);
  server.get("/api/browser/bridge/watch", options, async () => bridgeWatch(app));
  server.post("/api/browser/bridge/judge", { ...options, bodyLimit: 8 * 1024 * 1024 }, async req => judgeBrowser(app, parse(judgeSchema, req.body)));
  server.get("/api/browser/bridge/pending", options, async req => browserPending(app, parse(z.object({ browser: browserId }), req.query).browser));
  server.post("/api/browser/bridge/hello", options, async req => bridge.hello(parse(helloSchema, req.body)));
  server.get("/api/browser/bridge/poll", options, async (req, reply) => {
    const q = parse(z.object({ browser: browserId, presence: z.enum(["0", "1"]) }), req.query);
    const controller = new AbortController();
    const close = () => controller.abort();
    reply.raw.once("close", close);
    try { return await bridge.poll(q.browser, q.presence === "1", controller.signal); }
    finally { reply.raw.off("close", close); }
  });
  // 上传步骤的文件：一次性地址（browser-files.ts），只给登记时指定的那台浏览器。
  server.get("/api/browser/bridge/files/:token", options, async (req, reply) => {
    const { token: id } = parse(z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/) }), req.params);
    const ticket = takeUploadFile(id, parse(z.object({ browser: browserId }), req.query).browser);
    reply.header("content-type", ticket.type).header("content-length", String(ticket.size)).header("cache-control", "no-store")
      .header("x-omem-file-name", encodeURIComponent(ticket.name));
    return reply.send(uploadFileStream(ticket));
  });
  server.post("/api/browser/bridge/ack", options, async req => {
    const input = parse(z.object({ browser: browserId, taskId: z.string().uuid() }), req.body);
    return bridge.acknowledge(input.browser, input.taskId);
  });
  server.post("/api/browser/bridge/presence", options, async req => {
    const input = parse(z.object({ browser: browserId, presence: z.boolean() }), req.body);
    return bridge.presence(input.browser, input.presence);
  });
  server.post("/api/browser/bridge/result", { ...options, bodyLimit: 8 * 1024 * 1024 }, async req => {
    const { taskId, ...value } = parse(z.object({
      taskId: z.string().uuid(), ok: z.boolean(), error: z.string().optional(),
      result: z.record(z.string(), z.unknown()).optional(), truncated: z.array(z.string().max(64)).max(8).optional(),
    }), req.body);
    return bridge.result(taskId, value);
  });
}
