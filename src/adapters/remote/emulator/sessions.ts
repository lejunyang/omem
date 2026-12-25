import { dbTurn, dbLater } from "../../../core/db.ts";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { WebSocket } from "ws";
import type { App } from "../../../core/app.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { capabilityAccess } from "../../../kernel/identity/capabilities.ts";
import { audit, can, isOwner } from "../../../kernel/identity/permissions.ts";
import { loopbackAdb } from "./adb.ts";
import { loadRelease, type Package } from "./bundle.ts";
import type { Manual, Result, State } from "./commands.ts";

export const createOptions = z.strictObject({
  mode: z.enum(["browser", "host"]),
  name: z.string().trim().min(1).max(32).regex(/^[\p{L}\p{N}._ -]+$/u).default("Android"),
  memory: z.union([z.literal(2048), z.literal(3072), z.literal(4096)]).default(3072),
  network: z.boolean().default(false),
  adb: z.boolean().default(false),
});
type Options = z.infer<typeof createOptions>;
type Pending = { id: string; kind: Manual["kind"]; finish: (err?: Error, data?: Result) => void };
export type Phone = Options & {
  id: string; userId: string; spaceId: string; scope: string; clientKey: string; ticket?: string; release: Package;
  state: State; socket?: WebSocket; relay?: WebSocket; onConnect?: () => void; lastSeen: number; pending?: Pending; ws: Set<WebSocket>;
  bridge?: ReturnType<typeof loopbackAdb>; adbFailed?: boolean; shutdown?: () => void;
  chat?: string; access: "off" | "chat" | "direct"; grantedAt: number;
};
const all = new WeakMap<App, Map<string, Phone>>();
export function phones(app: App) {
  let byId = all.get(app);
  if (!byId) all.set(app, byId = new Map());
  return byId;
}
export const base = (p: Phone) => `/phone/${p.id}/`;
export const cookie = (p: Phone) => `omem_phone=${p.clientKey}; Path=${base(p)}; HttpOnly; SameSite=Strict`;
const random = () => randomBytes(24).toString("hex");

export async function allowed(app: App, userId: string, hosted = false, network = false) {
  const u = await capabilityAccess(app, userId, null);
  return u.active && u.kind === "person" && u.preset !== "viewer" && u.preset !== "observer" &&
    !!u.source(hosted ? "emulator.host" : "emulator.browser") &&
    (!network || !!u.source("emulator.network")) && await can(app, userId, "space.read", personalSpaceId(userId));
}
export async function owns(app: App, userId: string, id: string) {
  const phone = phones(app).get(id);
  if (!phone || phone.userId !== userId) throw new HttpError(404, "没有这台模拟器，或已离线");
  if (!await allowed(app, userId, phone.mode === "host", phone.network)) throw new HttpError(403, "没有使用这台模拟器的权限");
  return phone;
}

export async function createPhone(app: App, userId: string, opts: Options): Promise<Phone> {
  const permitted = async () => await allowed(app, userId, opts.mode === "host", opts.network) &&
    (!opts.adb || (opts.mode === "host" && await isOwner(app, userId)));
  if (!await permitted()) throw new HttpError(403, "没有使用此模拟器配置的权限");
  const release = await loadRelease(app.home).catch(() => { throw new HttpError(409, "找不到已校验的镜像，请在服务端运行 omem setup emulator"); });
  if (!await permitted()) throw new HttpError(403, "使用模拟器的权限已失效");
  const scope = "phone-" + createHash("sha256").update(JSON.stringify([userId, opts.mode, opts.name, opts.memory, opts.network])).digest("hex");
  const mine = [...phones(app).values()].filter(p => p.userId === userId);
  if (mine.some(p => p.scope === scope)) throw new HttpError(409, "这台模拟器已打开，请先停止或换一个名字");
  if (mine.length >= 4) throw new HttpError(409, "最多同时打开四台模拟器，请先停止一台");
  const phone: Phone = {
    ...opts, id: randomBytes(16).toString("hex"), userId, spaceId: personalSpaceId(userId), scope, release,
    clientKey: random(), ticket: opts.mode === "host" ? random() : undefined,
    state: { phase: "starting", width: 0, height: 0, saved: false }, lastSeen: Date.now(),
    ws: new Set(), access: "off", grantedAt: 0,
  };
  phones(app).set(phone.id, phone);
  await audit(app, userId, "emulator.start", phone.id, { mode: opts.mode, memory: opts.memory, network: opts.network, adb: opts.adb });
  return phone;
}

export function view(p: Phone) {
  return {
    id: p.id, name: p.name, mode: p.mode, memory: p.memory, network: p.network, adb: p.bridge?.address,
    debugging: p.adb ? (p.adbFailed ? "failed" : p.bridge?.address ? "listening" : "waiting") : undefined,
    ...p.state, access: p.access, conversationId: p.chat, spaceId: p.spaceId,
  };
}

export async function stop(app: App, p: Phone) {
  if (!phones(app).delete(p.id)) return;
  p.access = "off";
  p.pending?.finish(new HttpError(409, "模拟器已断开"));
  p.bridge?.close();
  for (const ws of p.ws) ws.terminate();
  p.shutdown?.();
  await audit(app, p.userId, "emulator.stop", p.id);
}

const stateSchema = z.strictObject({
  phase: z.enum(["starting", "restoring", "ready", "saving", "failed"]),
  width: z.number().int().min(0).max(4096), height: z.number().int().min(0).max(4096),
  saved: z.boolean(), problem: z.string().max(128).optional(),
});

function validImage(value: unknown, mime: "png" | "jpeg"): value is string {
  if (typeof value !== "string" || value.length > 8 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  return mime === "png" ? value.startsWith("iVBORw0KGgo") : value.startsWith("/9j/");
}

export function attachControl(app: App, p: Phone, ws: WebSocket) {
  if (p.socket) return ws.terminate();
  p.socket = ws;
  p.lastSeen = Date.now();
  p.onConnect?.();
  ws.on("pong", () => { p.lastSeen = Date.now(); });
  ws.on("close", () => dbLater(() => stop(app, p)));
  ws.on("message", (raw, binary) => {
    if (binary) return ws.terminate();
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.state) {
        p.state = stateSchema.parse(msg.state);
        return;
      }
      if (typeof msg.debugging === "boolean" && p.adb && p.mode === "host" && !p.bridge) {
        if (msg.debugging) p.bridge = loopbackAdb(ws);
        else p.adbFailed = true;
        return;
      }
      const pending = p.pending;
      if (!pending || msg.id !== pending.id) return;
      const { result } = msg;
      if (!msg.failed && result) {
        switch (pending.kind) {
          case "screen": if (validImage(result.png, "png")) return pending.finish(undefined, { png: result.png }); break;
          case "frame": if (validImage(result.jpeg, "jpeg")) return pending.finish(undefined, { jpeg: result.jpeg }); break;
          case "save": if (result.saved === true) return pending.finish(undefined, { saved: true }); break;
          default: return pending.finish(undefined, {});
        }
      }
      const message = pending.kind !== "save" ? "模拟器未能完成操作"
        : msg.reason === "display" ? "画面仍在变化，未能存档。请暂停视频或回到静止画面后重试"
        : "存档未完成，请等待启动或安装结束，并检查剩余空间";
      pending.finish(new HttpError(409, message));
    } catch { ws.terminate(); }
  });
}

export async function send(p: Phone, action: Manual) {
  const ws = p.socket;
  if (!ws || ws.readyState !== ws.OPEN || p.state.phase !== "ready") throw new HttpError(409, "Android 尚未就绪或已离线");
  if ("x" in action && (action.x >= p.state.width || action.y >= p.state.height ||
    (action.kind === "swipe" && (action.toX >= p.state.width || action.toY >= p.state.height)))) throw new HttpError(400, "坐标超出了屏幕");
  if (p.pending?.kind === "frame" && action.kind !== "frame") p.pending.finish(new HttpError(409, "画面正在更新"));
  if (p.pending) throw new HttpError(409, "上一条操作还没有结束");
  const id = random();
  return new Promise<Result>((ok, fail) => {
    const timer = setTimeout(() => finish(new HttpError(504, "模拟器操作超时，请检查手机画面")), action.kind === "save" ? 190000 : 25000);
    function finish(err?: Error, data?: Result) {
      if (p.pending?.id !== id) return;
      clearTimeout(timer);
      p.pending = undefined;
      if (err) fail(err);
      else ok(data!);
    }
    p.pending = { id, finish, kind: action.kind };
    ws.send(JSON.stringify({ id, action }), err => { if (err) finish(new HttpError(409, "手机已离线")); });
  });
}
