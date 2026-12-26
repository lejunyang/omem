import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { dbAfter, dbEvent, one } from "../../../../core/db.ts";
import { HttpError, untilAbort } from "../../../../core/util.ts";
import { notify, type Notification } from "../../../asks/notify.ts";
import { audit } from "../../../identity/permissions.ts";
import { activeAssignment, runUser } from "../../../identity/run-subjects.ts";
import type { ToolContext } from "../../../tools/context.ts";
import { credentialMethod, type CredentialMethod } from "../credential-registry.ts";
import { alreadyResumed, clearCredentialWaits, credentialReady, waitForCredential } from "../credential-wait.ts";
import { browserCredentialLogin, modelLoginLifetime } from "../credentials.ts";
import { browserLoginView, browserRequests, eligible, enableBrowserLogin, forgetBrowserLogin,
  loginProfile, requestKey, validatedSession, type BrowserRequest } from "./grants.ts";

const waitKind = (kind: string) => "browser/" + kind;
const stale = () => new HttpError(409, "这条浏览器申请已经结束，请刷新账号页");
const declined = new WeakMap<App, Map<string, number>>();
const deniedKey = (runId: string, kind: string) => runId + "/" + kind;
const duration = 11 * 60_000;
export const awaitingBrowserLogin = "已向你申请浏览器登录，授权完成后原对话会自动继续。请停在这里，不要另发登录链接或让人扫码";

async function pending(app: App, id: string, m: CredentialMethod, task?: { target: string; runId: string }) {
  const { kind, name, signal } = m;
  const key = requestKey(id, kind), requests = browserRequests(app);
  // An interrupted request from an earlier process cannot be approved by this one.
  const requestId = randomUUID(), stop = new AbortController();
  let resolve!: (allowed: boolean) => void;
  const result = new Promise<boolean>(done => { resolve = done; });
  let notice: Notification | undefined;
  const expire = () => dbEvent(() => request.finish("expired"));
  let timer = setTimeout(expire, duration).unref();
  const request: BrowserRequest = {
    id: requestId, signal: AbortSignal.any([stop.signal, signal]), ...task, until: Date.now() + duration, approving: false, result,
    shorten(until) {
      if (requests.get(key) !== request || until >= request.until) return;
      request.until = until;
      clearTimeout(timer);
      timer = setTimeout(expire, Math.max(0, until - Date.now())).unref();
    },
    async finish(outcome) {
      if (requests.get(key) !== request) return;
      clearTimeout(timer);
      signal.removeEventListener("abort", expire);
      requests.delete(key);
      request.approving = false;
      const allowed = outcome === "allowed";
      if (!allowed) stop.abort();
      resolve(allowed);
      if (allowed) await credentialReady(app, id, waitKind(kind), name,
          "[授权] 已建好你的专用浏览器资料 @" + kind + "。用 aad omem-browser open @" + kind + " --url 原来的网址 接着做刚才的任务，不用再申请登录。");
      else {
        await clearCredentialWaits(app, id, waitKind(kind));
        if (task) {
          let refused = declined.get(app);
          if (!refused) declined.set(app, refused = new Map());
          for (const [k, until] of refused) if (until <= Date.now()) refused.delete(k);
          refused.set(deniedKey(task.runId, kind), Date.now() + duration);
        }
      }
      await audit(app, id, "credentials.browser." + outcome, kind, { requestId, runId: task?.runId, target: task?.target, origin: m.provides.browser!.origin });
      if (notice) await notify(app, { userId: id, replaces: notice.id, plain: true, personal: true, link: "#/account", urgency: "silent",
        title: name + (allowed ? " · 已允许浏览器使用" : " · 未开启浏览器登录"),
        body: allowed ? "专用资料已就绪。可在账号页随时关闭。" :
          outcome === "failed" ? "没能完成登录或验证，请在账号页重试。" : outcome === "denied" ? "你已拒绝申请。" :
            outcome === "expired" ? "申请已过期。" : "申请已取消。", tone: allowed ? "done" : "warning" });
    },
  };
  requests.set(key, request);
  signal.addEventListener("abort", expire, { once: true });
  await clearCredentialWaits(app, id, waitKind(kind));
  // Only the host goes into the private notice, never the URL path, query or untrusted task text.
  if (task) {
    const origin = m.provides.browser!.origin;
    notice = await notify(app, { userId: id, title: "允许远程浏览器使用" + name + "？",
      body: "助手要打开 " + task.target + "。同意后，助手今后可用你的身份操作接入 " +
        new URL(origin).hostname + " 的网站。专用资料只供你和你的助手使用。退出或重新登录后失效，也可随时在账号页关闭。",
      link: "#/account?browser=" + requestId, linkText: "查看申请", browserLogin: { kind, origin, requestId },
      urgency: "urgent", plain: true, waited: true, personal: true });
  }
  return request;
}

export async function ownBrowserRun(ctx: ToolContext) {
  return !!ctx.runId && !!ctx.commandSandbox && ctx.actor === "agent" && ctx.role !== "guest" && !ctx.incomingWork && !ctx.boardAccess &&
    (!ctx.commandTurns || !!ctx.commandTurn) &&
    !activeAssignment(ctx.runId) && await runUser(ctx.app, ctx.runId) === ctx.userId &&
    !!await one(ctx.app.db, "select 1 from runs where id=? and status='running'", ctx.runId);
}

/** The protected desktop command is the only way an agent can ask. It cannot approve. */
export async function requestBrowserLogin(ctx: ToolContext, args: string[], signal: AbortSignal) {
  const profile = args[2];
  if (args[0] !== "omem-browser" || args[1] !== "open" || !profile?.startsWith("@")) return null;
  const { app, userId: id, runId } = ctx;
  const kind = profile.slice(1), m = credentialMethod(kind);
  if (!runId || !loginProfile.test(profile) || !m || !await ownBrowserRun(ctx) || !await eligible(app, id, m))
    return "当前任务不能使用这份专用浏览器资料";
  const raw = args.length === 5 && args[3] === "--url" ? args[4] :
    args.length === 4 && args[3]?.startsWith("--url=") ? args[3].slice(6) : undefined;
  const url = raw && URL.canParse(raw) ? new URL(raw) : undefined;
  if (!url || url.protocol !== "https:" || url.username || url.password)
    return "专用资料只接受 --url 加要访问的 HTTPS 网址";
  if ((await browserLoginView(app, id, m))?.enabled) return null;
  if ((declined.get(app)?.get(deniedKey(runId, kind)) ?? 0) > Date.now() || await alreadyResumed(app, id, waitKind(kind), runId, id))
    return "浏览器登录已停止，请勿重复申请";
  const requests = browserRequests(app), key = requestKey(id, kind);
  const request = requests.get(key) ?? await pending(app, id, m, { target: url.host, runId });
  // A conversation can survive a command timeout. Other tasks keep this exact command waiting.
  if (await waitForCredential(app, id, waitKind(kind), runId, id, kind)) return awaitingBrowserLogin;
  const allowed = await untilAbort(signal, () => request.result);
  return allowed && await ownBrowserRun(ctx) && (await browserLoginView(app, id, m))?.enabled ? null : "浏览器申请已结束，未打开网页";
}

const decision = z.object({
  action: z.enum(["allow", "deny", "revoke"]), origin: z.string().max(256), requestId: z.string().uuid().optional(),
}).strict();

export async function decideBrowserLogin(app: App, id: string, kind: string, input: unknown) {
  const parsed = decision.safeParse(input);
  if (!parsed.success) throw new HttpError(400, "请选择是否允许浏览器使用登录");
  const { action, origin, requestId } = parsed.data;
  const m = credentialMethod(kind);
  if (!m?.provides.browser || m.provides.browser.origin !== origin || !await eligible(app, id, m))
    throw new HttpError(403, "此账号不能授权该浏览器登录");
  const requests = browserRequests(app), key = requestKey(id, kind);
  const current = requests.get(key);
  if (action === "revoke") {
    await current?.finish("cancelled");
    await forgetBrowserLogin(app, id, kind);
    await audit(app, id, "credentials.browser.revoke", kind, { origin });
    return { enabled: false };
  }
  if (current?.id !== requestId || (current && current.until <= Date.now())) throw stale();
  if (action === "deny") {
    if (!current) throw stale();
    await current.finish("denied");
    return { enabled: false };
  }
  if (current?.approving) throw stale();
  const request = current ?? await pending(app, id, m);
  request.approving = true;
  const ensureCurrent = async () => {
    if (requests.get(key) !== request || request.until <= Date.now() || !await eligible(app, id, m)) throw stale();
  };
  const approve = async (lifetime: AbortSignal) => {
    const signal = AbortSignal.any([lifetime, request.signal]);
    await ensureCurrent();
    const session = await validatedSession(app, id, m, signal);
    await ensureCurrent();
    if (signal.aborted) throw stale();
    if (!session) return false;
    await enableBrowserLogin(app, id, m, session, signal);
    await request.finish("allowed");
    return true;
  };
  try {
    const prepared = await request.preparing;
    await ensureCurrent();
    if (await approve(modelLoginLifetime(app, id, kind))) return { enabled: true };
    await ensureCurrent();
    const attempt = request.joining ?? await browserCredentialLogin(app, id, kind, request.signal, prepared ?? undefined);
    // The member can close this tab immediately. Only this successful attempt can finish the consent.
    void attempt.finished.then(lifetime => dbAfter(async () => {
      if (!lifetime || !await approve(lifetime)) await request.finish("failed");
    })).catch(() => dbEvent(() => request.finish("failed")));
    const reply = await attempt.reply;
    return { enabled: false, ...reply };
  } catch (error) {
    await request.finish("failed");
    throw error;
  }
}
