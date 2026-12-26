import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { audit, can, isOwner } from "../../../kernel/identity/permissions.ts";
import { grant } from "./access.ts";
import { action } from "./commands.ts";
import { chromium, launchHosted } from "./host.ts";
import { installed, version } from "./release.ts";
import { allowed, base, cookie, createOptions, createPhone, owns, phones, send, stop, view } from "./sessions.ts";
import { registerTransport } from "./transport.ts";

function check<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, "模拟器参数不正确，请检查设备名、内存和操作");
  return result.data;
}

export function registerEmulator(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const get = (req: FastifyRequest) => owns(app, who(req), (req.params as { id: string }).id);
  registerTransport(server, app);
  server.get("/api/emulator/status", async (req, reply) => {
    const user = who(req);
    const browser = await allowed(app, user), host = await allowed(app, user, true);
    if (!browser && !host) throw new HttpError(403, "没有运行 Android 模拟器的权限");
    reply.header("Cache-Control", "no-store");
    const network = await can(app, user, "emulator.network");
    return {
      installed: await installed(app.home), version, browser, host, chromium: host && !!chromium(),
      network, adb: host && await isOwner(app, user), chat: await can(app, user, "ask.send"),
      phones: [...phones(app).values()].filter(p => p.userId === user &&
        (p.mode === "host" ? host : browser) && (!p.network || network)).map(view),
    };
  });
  server.post("/api/emulator/phones", async (req, reply) => {
    const p = await createPhone(app, who(req), check(createOptions, req.body));
    reply.header("Cache-Control", "no-store");
    if (p.mode === "host") {
      try { await launchHosted(app, p); }
      catch (err) { await stop(app, p); throw err; }
      return view(p);
    }
    reply.header("set-cookie", cookie(p));
    return { ...view(p), src: base(p) };
  });
  server.post("/api/emulator/phones/:id/access", async req => {
    const p = await get(req);
    const { access } = check(z.strictObject({ access: z.enum(["off", "chat", "direct"]) }), req.body);
    await grant(app, p, access);
    return view(p);
  });
  server.post("/api/emulator/phones/:id/act", async req => {
    const p = await get(req);
    const a = check(z.union([action, z.strictObject({ kind: z.literal("save") })]), req.body);
    if (a.kind !== "screen" && a.kind !== "save" && p.access !== "off") await grant(app, p, "off");
    const result = await send(p, a);
    await audit(app, p.userId, "emulator.manual", p.id, { kind: a.kind });
    return result;
  });
  server.get("/api/emulator/phones/:id/frame", { compress: false }, async (req, reply) => {
    const p = await get(req);
    if (p.mode !== "host") throw new HttpError(404, "没有服务端画面");
    const frame = await send(p, { kind: "frame" });
    return reply.header("Cache-Control", "private, no-store").send(frame);
  });
  server.delete("/api/emulator/phones/:id", async req => {
    const p = await get(req);
    if (p.state.phase === "saving") throw new HttpError(409, "请等待存档完成");
    await stop(app, p);
    return { ok: true };
  });
}
