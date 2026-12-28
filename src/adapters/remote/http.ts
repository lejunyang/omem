import { dbTurn } from "../../core/db.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can, isOwner } from "../../kernel/identity/permissions.ts";
import type { RequestAuth } from "../../kernel/identity/http.ts";
import { browserProfilesFor, loginProfile } from "../../kernel/agent/credentials/browser/grants.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { installed as emulatorInstalled } from "./emulator/release.ts";
import { allowed as canEmulate } from "./emulator/sessions.ts";
import { changeGrant, grantCandidates } from "./grants.ts";
import { ask } from "../../kernel/agent/jobs.ts";
import type { App } from "../../core/app.ts";
import { desktopControl, deviceControl, installArgs, installTool, installUnavailable } from "../../core/tools.ts";
import { HttpError } from "../../core/util.ts";
import { attachRecording, getDemo, listDemos, requireDemo, startDemo, stopDemo } from "./demos.ts";
import { importRecording, importSchema } from "./import.ts";
import { fromExtension, getRecording, listRecordings, markInterrupted, readRecording, updateRecording, type Recording } from "./recording/recordings.ts";
import { revokeLend, voidLendsAfterRestart } from "./lending.ts";
import { browserProfiles, browserWindowAvailable, closeAll, closeSession, getSession, listDevices, listSessions, mayBrowse, navigate, openBrowser, openDesktop, openDevice, openProfiles, openProviderDevice, ownsAgentBrowser, restartViewer, screens, sessionView, startRecording, stopRecording, viewerAccess, viewerPath } from "./sessions.ts";
import { deleteProfile, listProfiles, profilesRoot, renameProfile, setExpiry, sweepExpired } from "./profiles.ts";
import { existsSync, readdirSync } from "node:fs";
import { cachedProbe, deviceViewerArgs, probeRunning, probeVideo, readSettings, remoteSettingsSchema, saveSettings, viewerArgs } from "./settings.ts";
import { connectDevice, deviceSerial } from "./devices/aactl.ts";
import { hasDeviceProvider, mayUseProviders } from "./devices/access.ts";
import { listDeviceProviders } from "./devices/leases.ts";

import { REMOTE_BASE, proxyHttp, viewerCookie } from "./proxy.ts";
export { REMOTE_BASE, attachRemoteUpgrade } from "./proxy.ts";

/** One person's long-lived profiles (sessions.ts profileDir): the owner's, or those under `@<user>`. */
const profiles = (app: App, userId: string) => {
  const dir = profilesRoot(app, userId);
  return existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith("@")).map((d) => d.name) : [];
};
/** Is allowed to open browser sessions of their own (sessions.ts mayBrowse). */
const browsesFor = (app: App) => async (userId: string) => {
  if (!await mayBrowse(app, userId)) throw new HttpError(403, "没有使用远程浏览器的权限");
};

/** The message that hands a finished recording to the assistant in the page's conversation. */
export function organizeText(r: Recording, about?: { item?: { id: string; title: string } }) {
  const s = r.summary;
  if (r.status === "failed") return `刚才的录制（${r.id}）没有完成：${String(s.error ?? "原因不明")}。`;
  const ext = fromExtension(r);
  const what = ext ? `我自己的 Chrome 里（从 ${r.target || "当前页面"} 开始）` : r.kind === "browser" ? `浏览器（${r.target || "页面"}）` : `窗口（${r.target}）`;
  return [
    `我录好了要教你的操作（录制 ${r.id}，在${what}）：${r.goal || "见对话里我说的"}。`,
    `一共 ${s.actions ?? 0} 个动作${s.marks ? `、${s.marks} 处我加的标记（说明那里看的是什么）` : ""}${s.requests ? `，记下 ${s.requests} 个请求` : ""}${ext && s.requests && !s.responseBodies ? "（没开 DevTools 面板，没有响应体）" : ""}。录的时候可能有试错和多余的操作，请只留下真正完成这件事的步骤和接口。`,
    about?.item ? `这次录的是事项「${about.item.title}」（${about.item.id}）里要做的事。` : "",
    "请按技能 skill-from-recording 看这次录制，先跟我确认流程、每次会变的值和成功的标志，再保存成技能。",
  ].filter(Boolean).join("\n");
}

async function organize(app: App, r: Recording, userId: string, conversationId?: string | null, about?: Parameters<typeof organizeText>[1]) {
  const sent = await ask(app, { text: organizeText(r, about), conversationId: conversationId ?? r.conversationId ?? undefined, userId });
  await updateRecording(app, r.id, { conversationId: sent.conversationId });
  return sent;
}

export async function registerRemoteRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const ownerOnly = async (userId: string) => {
    if (!await isOwner(app, userId)) throw new HttpError(403, "只有本人能打开桌面、直连本机设备或使用本机浏览器的登录");
  };
  const browses = browsesFor(app);
  await markInterrupted(app);
  // Nothing lent to a run survives a restart (lending.ts).
  await voidLendsAfterRestart(app);
  // Temporary profiles past their date go once nothing uses them (profiles.ts).
  const sweep = () => void dbTurn(() => sweepExpired(app, openProfiles)).then(gone => {
    if (gone.length) console.log(`[omem] 删除了到期的临时浏览器资料：${gone.join("、")}`);
  }).catch(() => {});
  const sweeping = setInterval(sweep, 60 * 60_000);
  sweeping.unref();
  setTimeout(sweep, 60_000).unref();
  server.addHook("onClose", async () => clearInterval(sweeping));
  const q = <T>(schema: z.ZodType<T>, v: unknown): T => {
    const r = schema.safeParse(v ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    return r.data;
  };
  const view = async (s: ReturnType<typeof getSession>, reply: FastifyReply, userId: string) => {
    const access = await viewerAccess(app, s, userId);
    reply.header("set-cookie", viewerCookie(app, s.id, userId, access)).header("cache-control", "no-store");
    return { ...sessionView(s, s.kind === "device" && !await isOwner(app, userId)),
      src: access.grantId || access.masked ? `/remote/${s.id}/?token=viewer&lang=zh` : viewerPath(s) };
  };

  // Desktop and Android control in Settings → Devices.
  for (const { component, tool, control } of [
    { component: "desktop", tool: "aad", control: desktopControl },
    { component: "device", tool: "aactl", control: deviceControl },
  ]) {
    const status = () => ({ ...control.status(), spec: control.spec() });
    server.get(`/api/${component}`, async () => status());
    server.post(`/api/${component}/install`, async () => {
      const unavailable = installUnavailable(tool);
      if (unavailable) throw new HttpError(409, unavailable);
      if (installTool(tool)) {
        const installed = status();
        if (installed.installed) return installed;
      }
      const args = installArgs(tool).map(a => a.includes("{") ? `"${a}"` : a).join(" ");
      throw new HttpError(500, `安装失败：在终端运行 omem setup ${component} 看详细输出（或 osdk ${args}）`);
    });
  }

  server.get("/api/remote", async (req) => {
    const status = desktopControl.status();
    const device = deviceControl.status();
    const user = who(req), desktop = await isOwner(app, user), may = await mayBrowse(app, user);
    const emulator = moduleEnabled("emulator") && (await canEmulate(app, user) || await canEmulate(app, user, true)) &&
      ((desktop && (status.installed || device.installed)) || await emulatorInstalled(app.home));
    return { available: status.installed, version: status.version,
      device: { available: device.installed, version: device.version, providers: await hasDeviceProvider(app, user) },
      emulator, sessions: await listSessions(app, user), profiles: may ? profiles(app, user) : [],
      browserLogins: may ? (await browserProfilesFor(app, user)).filter(p => p.enabled) : [], mayBrowse: may, desktop, windowAvailable: browserWindowAvailable() };
  });
  server.get("/api/remote/devices", async req => dbTurn(async () => {
    const userId = who(req);
    if (!await mayUseProviders(app, userId)) throw new HttpError(403, "没有使用插件设备的权限");
    const devices = await isOwner(app, userId) ? await listDevices(userId) : [];
    return { devices, providers: await listDeviceProviders(app, userId) };
  }));
  server.post("/api/remote/devices/connect", async req => {
    await ownerOnly(who(req));
    const { address } = q(z.object({ address: z.string().trim().max(512) }), req.body);
    return { serial: await connectDevice(address) };
  });
  const grantFields = z.object({ mode: z.enum(["view", "operate"]), hours: z.number().positive().optional() });
  server.get("/api/remote/grant-candidates", async req => {
    const actor = who(req);
    if (!await mayBrowse(app, actor) && !ownsAgentBrowser(actor)) throw new HttpError(403, "只有能管理远程会话的人可以选成员");
    return grantCandidates(app, actor);
  });
  server.post("/api/remote/sessions/:id/grants", async req => {
    const { id } = req.params as { id: string };
    return changeGrant(app, getSession(id), who(req), q(grantFields.extend({ userId: z.string().min(1) }), req.body));
  });
  server.patch("/api/remote/sessions/:id/grants/:grantId", async req => {
    const { id, grantId } = req.params as { id: string; grantId: string };
    return changeGrant(app, getSession(id), who(req), q(grantFields.partial().strict().refine(b => b.mode || b.hours), req.body), grantId);
  });
  server.delete("/api/remote/sessions/:id/grants/:grantId", async req => {
    const { id, grantId } = req.params as { id: string; grantId: string };
    return changeGrant(app, getSession(id), who(req), null, grantId);
  });
  server.get("/api/remote/screens", async (req) => (await ownerOnly(who(req)), screens()));
  // One's own long-lived profiles with what they take and whether something has them open; delete,
  // rename (the old name stays an alias), keep for a while (temporary) or for good.
  const profileName = z.string().min(1).max(40);
  server.get("/api/remote/profiles", async (req) => (await browses(who(req)), listProfiles(app, who(req), openProfiles(who(req)))));
  server.delete("/api/remote/profiles/:name", async (req) => {
    await browses(who(req));
    return deleteProfile(app, who(req), q(profileName, (req.params as { name: string }).name), openProfiles(who(req)));
  });
  server.patch("/api/remote/profiles/:name", async (req) => {
    const userId = who(req);
    await browses(userId);
    const name = q(profileName, (req.params as { name: string }).name);
    const b = q(z.object({ name: profileName.optional(), keepDays: z.number().int().min(1).max(365).nullable().optional() }).strict().refine(b => b.name !== undefined || b.keepDays !== undefined), req.body);
    let current = name, renamed: Awaited<ReturnType<typeof renameProfile>> | null = null;
    if (b.name && b.name !== name) {
      renamed = await renameProfile(app, userId, name, b.name, openProfiles(userId));
      current = renamed.name;
    }
    const kept = b.keepDays !== undefined ? setExpiry(app, userId, current, b.keepDays) : null;
    return { ok: true, name: current, ...(renamed ? { mentions: renamed.mentions } : {}), ...(kept ? { expiresAt: kept.expiresAt } : {}) };
  });
  // This machine's own browser profiles, whose logins a session can start from a copy of.
  server.get("/api/remote/browser-profiles", async (req) => (await ownerOnly(who(req)), browserProfiles()));
  // How sessions are shown: each user's picture settings, and which video codecs work here.
  server.get("/api/remote/settings", async (req) => (await browses(who(req)), { settings: await readSettings(app, who(req)), video: await cachedProbe(app), probing: probeRunning() }));
  server.put("/api/remote/settings", async (req) => (await browses(who(req)), await saveSettings(app, who(req), q(remoteSettingsSchema.partial(), req.body))));
  server.post("/api/remote/settings/probe", async (req) => (await browses(who(req)), probeVideo(app)));
  server.post("/api/remote/sessions", async (req, reply) => {
    if ((req.body as { kind?: unknown } | null)?.kind === "device") {
      const userId = who(req);
      if (!await mayUseProviders(app, userId)) throw new HttpError(403, "没有使用设备的权限");
      const b = q(z.object({
        serial: deviceSerial.optional(), provider: z.string().min(1).max(128).optional(), key: z.string().min(1).optional(),
        minutes: z.number().int().positive().optional(), title: z.string().max(200).optional(),
      }).refine(b => b.provider ? !b.serial : !!b.serial && b.key === undefined && b.minutes === undefined,
        "请选择已连接的设备或一个设备来源"), req.body);
      if (!b.provider) await ownerOnly(userId);
      const title = b.title?.slice(0, 60);
      const s = b.provider ? await openProviderDevice(app, { ...b, provider: b.provider, userId, title })
        : await openDevice(app, { serial: b.serial!, userId, title });
      return view(s, reply, userId);
    }
    const b = q(z.object({
      kind: z.enum(["browser", "desktop"]),
      url: z.string().max(2048).optional(),
      browser: z.enum(["chrome", "edge", "brave"]).optional(),
      profile: z.string().max(40).or(z.string().regex(loginProfile)).optional(),
      keepDays: z.number().int().min(1).max(365).optional(),
      copyFrom: z.object({ browser: z.enum(["chrome", "edge", "brave"]), id: z.string().min(1).max(100) }).optional(),
      closeRunning: z.boolean().optional(),
      visible: z.boolean().optional(),
      monitor: z.number().int().min(0).optional(),
      window: z.string().max(200).optional(),
      title: z.string().max(200).optional(),
      forMembers: z.boolean().optional(),
    }), req.body);
    const userId = who(req);
    // Someone other than the owner only ever gets a browser, never this machine's screen.
    if (b.kind === "desktop" || b.copyFrom || b.forMembers) await ownerOnly(userId);
    await browses(userId);
    if (b.profile && loginProfile.test(b.profile)) {
      const auth = (req as FastifyRequest & { auth?: RequestAuth }).auth;
      if (auth?.via !== "session" || auth.restricted || auth.userId !== userId) throw new HttpError(403, "请在自己的远程页打开专用浏览器");
    }
    const settings = await readSettings(app, userId);
    const viewer = viewerArgs(settings, b.kind, await cachedProbe(app));
    const s = b.kind === "browser"
      ? await openBrowser(app, { url: b.url || undefined, browser: b.browser ?? (settings.browser || undefined), profile: b.profile || undefined, temporaryDays: b.keepDays, copyFrom: b.copyFrom, closeRunning: b.closeRunning, visible: b.visible, viewer, userId, forMembers: b.forMembers })
      : await openDesktop(app, { monitor: b.monitor, window: b.window, title: b.title?.slice(0, 60), viewer, userId });
    return view(s, reply, userId);
  });
  server.post("/api/remote/sessions/:id/view", async (req, reply) => view(getSession((req.params as { id: string }).id), reply, who(req)));
  // The session's viewer again, with the settings as they are now.
  server.post("/api/remote/sessions/:id/viewer", async (req, reply) => {
    const userId = who(req);
    const s = getSession((req.params as { id: string }).id, userId);
    const settings = await readSettings(app, userId);
    const args = s.kind === "device" ? deviceViewerArgs(settings) : viewerArgs(settings, s.kind, await cachedProbe(app));
    return view(await restartViewer(app, s.id, userId, args), reply, userId);
  });
  server.post("/api/remote/sessions/:id/navigate", async (req) => navigate(app, (req.params as { id: string }).id, q(z.object({ url: z.string().min(1).max(2048) }), req.body).url, who(req)));
  server.delete("/api/remote/sessions/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    // The owner of a lent profile takes it back: the borrowing run's browsers close and the lend ends (lending.ts).
    const lend = getSession(id).lend;
    if (lend && lend.lender === who(req) && getSession(id).userId !== who(req)) { await revokeLend(app, lend.id, who(req)); return { ok: true }; }
    const session = getSession(id, who(req));
    if (session.device?.lease) await viewerAccess(app, session, who(req));
    else await browses(who(req));
    await closeSession(app, id);
    return { ok: true };
  });
  server.post("/api/remote/sessions/:id/recording", async (req) => {
    const b = q(z.object({ goal: z.string().max(2000).default(""), window: z.string().max(200).optional(), conversationId: z.string().optional() }), req.body);
    return startRecording(app, (req.params as { id: string }).id, { ...b, userId: who(req) });
  });
  // Stopping hands the recording to the assistant in the page's conversation (organize).
  server.delete("/api/remote/sessions/:id/recording", async (req) => {
    const o = q(z.object({ conversationId: z.string().optional(), organize: z.enum(["0", "1"]).default("1") }), req.query);
    const userId = who(req);
    const r = await stopRecording(app, getSession((req.params as { id: string }).id, userId));
    if (o.organize === "0") return { recording: r, conversationId: r.conversationId };
    const sent = await organize(app, r, userId, o.conversationId);
    return { recording: await getRecording(app, r.id), conversationId: sent.conversationId };
  });
  server.get("/api/remote/recordings", async (req) => listRecordings(app, who(req)));
  // A recording made in the owner's own Chrome by the omem extension (import.ts): kept, then handed to
  // the assistant like a stopped one, in a 关注's conversation when one is named.
  server.post("/api/remote/recordings/import", async (req) => {
    const b = q(importSchema, req.body);
    const userId = who(req);
    // Made during a demonstration: it goes on that timeline and waits for the demonstration's stop.
    if (b.demoId) {
      const demo = await requireDemo(app, b.demoId, userId);
      if (b.segment && demo.status !== "active") throw new HttpError(409, "演示已结束，请刷新后再保存录制");
      const r = await importRecording(app, userId, { ...b, conversationId: demo.conversationId },
        recording => attachRecording(app, demo.id, recording, b.startedAt ?? null, userId));
      return { recording: await getRecording(app, r.id), conversationId: demo.conversationId, demoId: demo.id };
    }
    const context = b.contextId ? await (await import("../../loops/intake/listen.ts")).requireContext(app, b.contextId) : null;
    const item = b.itemId ? await (await import("../../context/items/store.ts")).getItem(app, b.itemId) : null;
    if (context && context.userId !== userId || item && item.userId !== userId) throw new HttpError(403, "只能关联自己的关注和事项");
    if (b.conversationId && (await (await import("../../kernel/agent/session/threads.ts")).findThread(app, b.conversationId))?.userId !== userId)
      throw new HttpError(403, "只能关联自己的会话");
    const r = await importRecording(app, userId, b);
    if (!b.organize) return { recording: r, conversationId: null };
    const sent = await organize(app, r, userId, b.conversationId ?? context?.conversationId, item ? { item: { id: item.id, title: item.title } } : undefined);
    return { recording: await getRecording(app, r.id), conversationId: sent.conversationId };
  });
  // Demonstrations (demos.ts): the owner shows how a piece of work goes; one at a time.
  server.get("/api/demos", async (req) => listDemos(app, who(req)));
  server.post("/api/demos", async (req) => {
    const b = q(z.object({ goal: z.string().max(2000), contextId: z.string().max(100).nullable().optional(), itemId: z.string().max(100).nullable().optional() }), req.body);
    return startDemo(app, who(req), b);
  });
  server.get("/api/demos/:id", async (req) => getDemo(app, (req.params as { id: string }).id, who(req)));
  server.post("/api/demos/:id/stop", async (req) => {
    const b = q(z.object({ organize: z.enum(["skill", "lessons", "none"]).default("skill") }), req.body);
    return stopDemo(app, who(req), (req.params as { id: string }).id, b.organize);
  });
  server.get("/api/remote/recordings/:id", async (req) => {
    const r = await getRecording(app, (req.params as { id: string }).id, who(req));
    return { ...r, text: await readRecording(app, r.id, who(req), { part: "summary" }) };
  });
  server.post("/api/remote/recordings/:id/organize", async (req) => {
    const b = q(z.object({ conversationId: z.string().optional() }), req.body);
    const r = await getRecording(app, (req.params as { id: string }).id, who(req));
    const sent = await organize(app, r, who(req), b.conversationId);
    return { conversationId: sent.conversationId };
  });

  // The viewer itself, raw: no body parsing, the check above instead of the /api auth hook.
  return server.register(async (raw) => {
    raw.removeAllContentTypeParsers();
    raw.addContentTypeParser("*", (_req, _payload, done) => done(null));
    const pass = async (req: FastifyRequest, reply: FastifyReply) => {
      reply.hijack();
      await proxyHttp(app, req.raw, reply.raw);
    };
    raw.all(`${REMOTE_BASE}/:id`, (a, b) => dbTurn(() => pass(a, b)));
    raw.all(`${REMOTE_BASE}/:id/*`, (a, b) => dbTurn(() => pass(a, b)));
  });
}

export const closeRemote = closeAll;
