import { seqFilter } from "../../core/seq.ts";
import { dbRead } from "../../core/db.ts";
import { pluginBackendStatus } from "./backends/catalog.ts";
import { commandQueries } from "./credentials/command-queries.ts";
import { decideBrowserLogin } from "./credentials/browser/requests.ts";
import { allCredentials, answerCredentialInput, logoutCredential, myCredentials, setCredentialSharing, startCredentialLogin } from "./credentials/credentials.ts";
import type { RequestAuth } from "../identity/http.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { allProfiles, configSchema, saveConfig } from "../../core/config.ts";
import { findUser, OWNER } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { audit, isOwner } from "../identity/permissions.ts";
import { accountEntry, allAccounts, checkAccount, isAiMember, myAccounts, readMyQuota, removeAccount, saveToken, sendLoginInput, startLogin } from "./accounts/accounts.ts";
import { sandboxSupport } from "./sandbox/sandbox.ts";
import { memberAi, setMemberAi } from "./accounts/member-ai.ts";
import { backendAvailable } from "./backends/availability.ts";

/**
 * Each person's own AI accounts over HTTP (docs/v2/kernel/agent-accounts.md). `/api/me/…` always acts on the
 * caller's own account folder, so a member can never reach another's; the overview, the rules and
 * removing a member's login are the owner's (src/kernel/identity/routes.ts).
 */
export function registerAgentAccountRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const kindOf = (req: FastifyRequest) => (req.params as { kind: string }).kind;
  server.get("/api/credentials", async req => myCredentials(app, who(req)));
  server.post("/api/credentials/:kind/login", async req => startCredentialLogin(app, who(req), kindOf(req)));
  // What the person typed or picked for their own login's question (a token, which method): only from their
  // own page (a browser session, or this machine's page for the owner), never with an API token, so a run or a
  // script holding one cannot answer for them. The value goes to the waiting login and nowhere else.
  server.post("/api/credentials/:kind/login/input", async req => {
    const via = (req as FastifyRequest & { auth?: RequestAuth }).auth?.via;
    if (via !== "session" && via !== "local") throw new HttpError(403, "只能在自己的网页上填写");
    const body = z.object({ id: z.string().min(1).max(64), value: z.string().max(65_536) }).safeParse(req.body ?? {});
    if (!body.success) throw new HttpError(400, "要填的内容格式不对");
    return answerCredentialInput(app, who(req), kindOf(req), body.data.id, body.data.value);
  });
  server.put("/api/credentials/:kind/sharing", async req => setCredentialSharing(app, who(req), kindOf(req), req.body));
  server.put("/api/credentials/:kind/browser", async req => {
    const auth = (req as FastifyRequest & { auth?: RequestAuth }).auth;
    if (auth?.via !== "session" || auth.restricted || auth.userId !== who(req)) throw new HttpError(403, "只能在自己的账号页决定浏览器授权");
    return decideBrowserLogin(app, auth.userId, kindOf(req), req.body);
  });
  server.delete("/api/credentials/:kind", async req => {
    await logoutCredential(app, who(req), kindOf(req));
    return { ok: true };
  });
  server.get("/api/credentials/all", async () => allCredentials(app));
  server.get("/api/credentials/queries", async req => dbRead(async () => {
    const { command } = req.query as { command?: string };
    if (!command) throw new HttpError(400, "要给 command");
    return { queries: await commandQueries(command) };
  }));
  // What omem learned from the agent's reports about failed commands (agents/command-learning.ts): one plugin's, or `host=1` for other commands.
  server.get("/api/command-troubles/learned", async req => {
    const { plugin, host } = req.query as { plugin?: string; host?: string };
    if (!host && !plugin) throw new HttpError(400, "要给 plugin 或 host=1");
    return (await import("../../loops/improve/command-learning.ts")).learnedExamples(app, host ? null : plugin!);
  });
  server.delete("/api/command-troubles/learned/:id", async req =>
    (await import("../../loops/improve/command-learning.ts")).deleteExample(app, (req.params as { id: string }).id));
  server.delete("/api/credentials/:user/:kind", async req => {
    const { user, kind } = req.params as { user: string; kind: string };
    if (!await findUser(app, user) || user === OWNER) throw new HttpError(404, "没有这个成员");
    await logoutCredential(app, user, kind, who(req));
    return { ok: true };
  });

  const backendId = (req: FastifyRequest) => (req.params as { backend: string }).backend;
  const backendOf = (req: FastifyRequest) => {
    const id = backendId(req);
    if (!accountEntry(app, id)) throw new HttpError(404, `后端 ${id} 不能按人登录`);
    return id;
  };
  /** The caller, when they can have accounts of their own here. */
  const member = async (req: FastifyRequest) => {
    const userId = who(req);
    if (userId === OWNER || await isOwner(app, userId)) throw new HttpError(400, "本人用这台机器上已有的登录，不用在这里登录");
    const s = sandboxSupport();
    if (!s.ok) throw new HttpError(400, `这台机器不能按人登录 AI 账号：${s.reason}`);
    return userId;
  };

  server.get("/api/me/agent-accounts", async (req) => dbRead(async () => {
    const id = who(req);
    return { ...await myAccounts(app, id), ...(await isAiMember(app, id) ? {
      ai: await memberAi(app, id),
      profiles: (await seqFilter(allProfiles(app.config), p => backendAvailable(p, app.home, app, id))).map(p => ({ id: p.id, name: p.name ?? p.id, pluginBackend:pluginBackendStatus(p) })),
    } : {}) };
  }));
  server.put("/api/me/agent-accounts/settings", async req => setMemberAi(app, who(req), req.body));
  // `method`: the backend's own login (`native`, the default) or a plugin's (`<plugin>:<id>`).
  server.post("/api/me/agent-accounts/:backend/login", async (req) => {
    const userId = await member(req);
    const body = z.object({ method: z.string().max(80).optional() }).safeParse(req.body ?? {});
    if (!body.success) throw new HttpError(400, "登录方式不对");
    return startLogin(app, userId, backendOf(req), body.data.method || "native");
  });
  // The code the authorization page showed, for a login that waits for it (Claude Code's).
  server.post("/api/me/agent-accounts/:backend/login/input", async (req) => {
    const userId = await member(req);
    const body = z.object({ text: z.string().min(1).max(4000) }).safeParse(req.body ?? {});
    if (!body.success) throw new HttpError(400, "要粘贴授权码");
    return sendLoginInput(app, userId, backendOf(req), body.data.text);
  });
  server.post("/api/me/agent-accounts/:backend/token", async (req) => {
    const userId = await member(req);
    const body = z.object({ token: z.string().min(1).max(4096) }).safeParse(req.body ?? {});
    if (!body.success) throw new HttpError(400, "要粘贴令牌");
    return saveToken(app, userId, backendOf(req), body.data.token);
  });
  server.post("/api/me/agent-accounts/:backend/check", async (req) => {
    const userId = await member(req);
    return checkAccount(app, userId, backendOf(req));
  });
  // The plan quota of their own account, read now in their sandbox.
  server.post("/api/me/agent-accounts/:backend/quota", async (req) => {
    const userId = await member(req);
    return { quota: await readMyQuota(app, userId, backendOf(req)) };
  });
  server.delete("/api/me/agent-accounts/:backend", async (req) => {
    const userId = await member(req);
    await removeAccount(app, userId, backendId(req));
    return { ok: true };
  });

  server.get("/api/agent-accounts", async () => dbRead(async () => allAccounts(app)));
  server.get("/api/agent-accounts/members", async () => app.config.agents.members);
  // The order editor replaces order and login. Keep background settings unless sent.
  server.put("/api/agent-accounts/members", async req => {
    const body = configSchema.shape.agents.unwrap().shape.members.safeParse(req.body);
    if (!body.success) throw new HttpError(400, "成员 AI 顺序或登录方式格式有误");
    const next = configSchema.parse(structuredClone(app.config));
    const sent = req.body ?? {};
    if (!Object.hasOwn(sent, "spaceWork")) body.data.spaceWork = next.agents.members.spaceWork;
    if (!Object.hasOwn(sent, "backgroundShared")) body.data.backgroundShared = next.agents.members.backgroundShared;
    next.agents.members = body.data;
    const saved = await saveConfig(next, app.home, candidate => candidate);
    Object.assign(app.config, saved);
    await audit(app, who(req), "settings.update", "settings", { changes: { members: ["agents.members"] } });
    return app.config.agents.members;
  });
  server.put("/api/agent-accounts/:backend/policy", async (req) => {
    const backend = backendOf(req);
    const body = z.object({ policy: z.enum(["owner", "own", "own-or-other"]) }).safeParse(req.body ?? {});
    if (!body.success) throw new HttpError(400, "规则只能是 owner（借用本人的）、own（只能用自己的）或 own-or-other（没登录时换别的后端）");
    const next = configSchema.parse(structuredClone(app.config));
    next.agents.accounts = { ...next.agents.accounts, [backend]: body.data.policy };
    await saveConfig(next, app.home);
    Object.assign(app.config, next);
    return { backend, policy: body.data.policy };
  });
  // Whether members who have not logged in to this backend are told to (agents.accountReminders).
  server.put("/api/agent-accounts/:backend/reminder", async (req) => {
    const backend = backendOf(req);
    const body = z.object({ on: z.boolean() }).safeParse(req.body ?? {});
    if (!body.success) throw new HttpError(400, "要给出 on：true 提醒成员登录，false 不提醒");
    const next = configSchema.parse(structuredClone(app.config));
    next.agents.accountReminders = { ...next.agents.accountReminders, [backend]: body.data.on };
    await saveConfig(next, app.home);
    Object.assign(app.config, next);
    await audit(app, who(req), "settings.update", "settings", { changes: { accountReminders: [`agents.accountReminders.${backend}`] } });
    return { backend, on: body.data.on };
  });
  server.delete("/api/agent-accounts/:user/:backend", async (req) => {
    const { user } = req.params as { user: string };
    if (!await findUser(app, user) || user === OWNER) throw new HttpError(404, "没有这个成员");
    await removeAccount(app, user, backendId(req), who(req));
    return { ok: true };
  });
}
