import { dbLater, dbAfter } from "../../../../core/db.ts";
import { larkConfig, type LarkConfig } from "../module/config.ts";
import { rawModuleSection } from "../../../../kernel/modules/config.ts";
import { featuresOf } from "../../../../kernel/identity/features.ts";
import { larkProvider } from "../auth/lark.ts";
import type { App } from "../../../../core/app.ts";
import { reactionEventsQuiet } from "../cards/lark-feedback.ts";
import { DOC_SCOPES } from "../docs/lark-doc-events.ts";
import { DOUBAO_REQUIRED, DOUBAO_SCOPES } from "../../../backends/doubao/doubao-scopes.ts";
import { doubaoTokenSource } from "../../../backends/doubao/doubao-auth.ts";
import { HttpError } from "../../../../core/util.ts";
import { decisionMakers } from "../../../../kernel/identity/decisions.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { checkLarkApp, larkAppSecret, larkEventLink, larkScopeLink, LARK_BOT_ADDONS, LARK_BOT_CALLBACKS, LARK_BOT_EVENTS, registerLarkBot, saveLarkSecret, type LarkCheck } from "../lark-setup.ts";

/**
 * Whether each bot app has what omem's code uses: permissions (tenant scopes) and the event and
 * callback subscriptions. Read from the app's own application info (application v6, which lists
 * granted scopes and `event.subscribed_events`); when Feishu does not say, a heuristic stands in:
 * bot messages were sent for a week and not a single reaction event arrived.
 *
 * Fixing: missing scopes have a console link that applies for exactly those; "update by scan"
 * re-runs Feishu's app registration for the existing app (the owner scans and confirms), which
 * applies omem's scopes, events and callbacks in one go; events also have a link to the app's
 * event-subscription page. A new subscription takes effect once a new app version is published.
 */
export type BotCheck = {
  ref: string;
  appId: string;
  name?: string;
  error?: string;
  scopes: { missing: string[]; unknown: boolean; link: string | null };
  /**
   * The main app only (people connect their Feishu through it, docs/v2/kernel/multi-user.md): user-identity
   * scopes of the connection features the app does not have yet, which a person turning that feature
   * on would meet as error 20027. Absent when the app's scopes could not be read.
   */
  members?: { missing: string[]; features: string[]; link: string | null };
  /** The main app only: what rules on document changes need (lark-doc-events.ts); absent when unreadable. */
  docs?: { missing: string[]; link: string | null };
  /** Every app: Doubao OpenAPI through it (user scopes required / optional, one link) and whether the owner authorized through it. */
  doubao?: { missing: string[]; optional: string[]; link: string | null; authorized: boolean };
  events: {
    /** null: the app info did not list them. */
    subscribed: string[] | null;
    missing: { name: string; label: string; optional?: boolean }[];
    /** Subscribed, but not in the version online yet. */
    unpublished: string[];
    mode: string | null;
    link: string;
  };
  callbacks: { subscribed: string[] | null; missing: { name: string; label: string }[]; mode: string | null };
  /** No reaction events for a week while the bots kept posting: the subscription is probably missing. */
  reactionsQuiet: Awaited<ReturnType<typeof reactionEventsQuiet>>;
};

function botApps(app: App) {
  const cfg = larkConfig(app);
  const out: { ref: string; appId: string; secret?: string }[] = [];
  if (cfg.appId) out.push({ ref: "main", appId: cfg.appId, secret: larkAppSecret(app.home, cfg.appId, cfg.appSecretEnv) });
  for (const b of cfg.bots.filter((x) => x.enabled))
    out.push({ ref: b.id, appId: b.appId, secret: larkAppSecret(app.home, b.appId, `OMEM_LARK_APP_SECRET_${b.id.toUpperCase().replace(/-/g, "_")}`) });
  return out;
}

const norm = (s: string) => s.trim().toLowerCase();

function missingEvents(subscribed: string[] | null | undefined) {
  if (!subscribed) return [];
  const have = new Set(subscribed.map(norm));
  return LARK_BOT_EVENTS.filter(e => !have.has(norm(e.name)));
}

/** One app's check result into what the settings page shows. Pure (tests feed it a fake check). */
export async function summarizeCheck(app: App, ref: string, appId: string, check: LarkCheck): Promise<BotCheck> {
  const scopesMissing = check.scopesUnknown ? [] : check.missingScopes;
  // The app info does not always list its events; the version online does (what Feishu delivers anyway).
  const subscribed = check.events ?? check.publishedEvents ?? null;
  const published = check.events && check.publishedEvents ? new Set(check.publishedEvents.map(norm)) : null;
  const cbHave = new Set((check.callbacks ?? []).map(norm));
  return {
    ref,
    appId,
    name: check.botName,
    ...(check.error ? { error: check.error } : {}),
    scopes: { missing: scopesMissing, unknown: !!check.scopesUnknown, link: scopesMissing.length ? larkScopeLink(appId, scopesMissing) : check.scopesUnknown ? larkScopeLink(appId, LARK_BOT_ADDONS.scopes.tenant) : null },
    events: {
      subscribed,
      missing: missingEvents(subscribed),
      unpublished: subscribed && published ? subscribed.filter((e) => !published.has(norm(e))) : [],
      mode: check.eventMode ?? null,
      link: larkEventLink(appId),
    },
    callbacks: { subscribed: check.callbacks ?? null, missing: check.callbacks ? LARK_BOT_CALLBACKS.filter((c) => !cbHave.has(norm(c.name))) : [], mode: check.callbackMode ?? null },
    reactionsQuiet: await reactionEventsQuiet(app),
    ...(check.grantedScopes ? { doubao: await doubaoScopes(app, appId, new Set(check.grantedScopes)) } : {}),
    ...(ref === "main" && check.grantedScopes ? { members: memberScopes(appId, new Set(check.grantedScopes)), docs: docScopes(appId, new Set(check.grantedScopes)) } : {}),
  };
}

function memberScopes(appId: string, have: Set<string>) {
  // What every login asks for (the email, to recognize accounts made ahead of time) counts as a feature here.
  const login = { id: "login", label: "登录（读邮箱）", description: "", scopes: larkProvider.identityScopes };
  const lacking = [login, ...featuresOf("lark")].filter((f) => f.scopes.some((s) => !have.has(s)));
  const missing = [...new Set(lacking.flatMap((f) => f.scopes.filter((s) => !have.has(s))))];
  return { missing, features: lacking.map((f) => f.label), link: missing.length ? larkScopeLink(appId, missing, undefined, "user") : null };
}

/** Doubao OpenAPI through this app: which user scopes it still lacks, one link for all of them, and whether the owner authorized through it. */
async function doubaoScopes(app: App, appId: string, have: Set<string>) {
  const missing = DOUBAO_REQUIRED.filter((s) => !have.has(s));
  const optional = DOUBAO_SCOPES.filter((s) => !DOUBAO_REQUIRED.includes(s) && !have.has(s));
  return { missing, optional, link: missing.length || optional.length ? larkScopeLink(appId, [...missing, ...optional], undefined, "user") : null,
    // The owner, through this app: `omem doubao auth`, or (the main bot) the account page connection.
    authorized: !!await doubaoTokenSource(app, (await hostAccount(app)).userId, { env: { DOUBAO_APP_ID: appId } }) };
}

function docScopes(appId: string, have: Set<string>) {
  const missing = DOC_SCOPES.filter((s) => !have.has(s));
  return { missing, link: missing.length ? larkScopeLink(appId, missing) : null };
}

/** The application info and the online version as Feishu returns them (scopes and events only, no secrets). */
export async function rawAppInfo(app: App, ref: string, request: typeof fetch = fetch) {
  const b = botApps(app).find((x) => x.ref === ref);
  if (!b?.secret) return { error: `没有启用的飞书机器人 ${ref} 或它的 App Secret` };
  const base = "https://open.feishu.cn/open-apis";
  const t = (await (await request(`${base}/auth/v3/tenant_access_token/internal`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ app_id: b.appId, app_secret: b.secret }) })).json()) as { tenant_access_token?: string; code?: number; msg?: string };
  if (!t.tenant_access_token) return { error: `${t.code} ${t.msg}` };
  const headers = { authorization: `Bearer ${t.tenant_access_token}` };
  const info = (await (await request(`${base}/application/v6/applications/${b.appId}?lang=zh_cn`, { headers })).json()) as { code?: number; msg?: string; data?: { app?: Record<string, any> } };
  const a = info.data?.app ?? {};
  const version = a.online_version_id ? ((await (await request(`${base}/application/v6/applications/${b.appId}/app_versions/${a.online_version_id}?lang=zh_cn`, { headers })).json()) as { code?: number; msg?: string; data?: { app_version?: Record<string, any> } }) : null;
  const v = version?.data?.app_version ?? {};
  return {
    code: info.code,
    msg: info.msg,
    appKeys: Object.keys(a),
    scopes: a.scopes ?? null,
    event: a.event ?? null,
    onlineVersion: a.online_version_id ?? null,
    versionCode: version?.code ?? null,
    versionKeys: Object.keys(v),
    versionScopes: v.scopes ?? null,
    versionEvents: v.events ?? null,
    versionEventInfos: v.event_infos ?? null,
    versionStatus: v.status ?? null,
  };
}

export async function checkLarkBots(app: App, request?: typeof fetch): Promise<BotCheck[]> {
  const out: BotCheck[] = [];
  for (const b of botApps(app)) {
    if (!b.secret) {
      out.push({ ...await summarizeCheck(app, b.ref, b.appId, { missingScopes: [], scopesUnknown: true }), error: `没有 ${b.appId} 的 App Secret：运行 omem setup → 渠道 → 飞书` });
      continue;
    }
    out.push(await summarizeCheck(app, b.ref, b.appId, await checkLarkApp(b.appId, b.secret, request)));
  }
  return out;
}

/** Resolve the owner from the binding, never from the body of the request. Secrets are
 * indexed by app id, so an ambiguous binding (even to a disabled bot) cannot be updated. */
export async function scanTarget(app: App, ref: string, userId: string): Promise<string | null> {
  // A pending binding may have duplicate ids: inspect its fields before rejecting ambiguity below.
  const raw = rawModuleSection(app, "lark");
  if (!raw || typeof raw !== "object") return null;
  const { appId: main, bots } = raw as Record<string, unknown>;
  if (main !== undefined && typeof main !== "string") return null;
  if (!Array.isArray(bots) || !bots.every((b): b is Pick<LarkConfig["bots"][number], "id" | "appId" | "enabled" | "userId"> =>
    b && typeof b === "object" && typeof b.id === "string" && typeof b.appId === "string"
      && typeof b.enabled === "boolean" && (b.userId === undefined || typeof b.userId === "string"))) return null;
  const bindings = [{ id: "main", appId: main, enabled: !!main, userId: undefined }, ...bots];
  const matches = bindings.filter(b => b.id === ref);
  if (matches.length !== 1 || !matches[0].enabled) return null;
  const [bot] = matches;
  const appId = bot.appId;
  if (!appId || bindings.some(b => b !== bot && b.appId === appId)) return null;
  const ownerId = bot.userId ?? (await hostAccount(app)).userId;
  return ownerId === userId && (await decisionMakers(app, { action: "assistant.bind", ownerId })).includes(userId) ? appId : null;
}

/** Return the QR link immediately. The user, bot or app can change before the scan completes. */
export async function updateLarkBotByScan(app: App, ref: string, userId: string): Promise<{ url: string; expiresInMinutes: number } | { error: string }> {
  const { notify } = await import("../../../../kernel/asks/notify.ts");
  const appId = await scanTarget(app, ref, userId);
  if (!appId) throw new HttpError(403, "只能更新自己已绑定并启用的机器人");
  const stillMine = async () => await scanTarget(app, ref, userId) === appId;
  return await new Promise((resolve) => {
    const controller = new AbortController();
    let issued = false;
    registerLarkBot({ appId, signal: controller.signal, onQr: (url, expires) => dbLater(async () => {
      if (!await stillMine()) {
        resolve({ error: "机器人绑定或账号权限已变化，请刷新后重试" });
        controller.abort();
        return;
      }
      issued = true;
      resolve({ url, expiresInMinutes: Math.round(expires / 60) });
    }) })
      .then(async (creds) => dbAfter(async () => {
        if (!issued || creds.appId !== appId || !await stillMine()) throw new Error("机器人绑定或账号权限已变化");
        const before = await checkLarkApp(creds.appId, creds.appSecret).catch(() => null);
        if (!await stillMine()) throw new Error("机器人绑定或账号权限已变化");
        saveLarkSecret(app.home, { ...creds, name: before?.botName });
        // An assistant's receipt needs no access to other accounts or the installation's usage.
        const events = missingEvents(before?.events ?? before?.publishedEvents);
        const gaps = [...(before?.missingScopes ?? []), ...events.filter(e => !e.optional).map(e => e.name)];
        const unknown = !before || before.error || before.scopesUnknown;
        await notify(app, {
          userId,
          title: `飞书机器人 ${ref} 的权限和事件已更新`,
          body: gaps.length ? `仍缺：${gaps.join("、")}（可能在等管理员审批，或要在开发者后台发布新版本）`
            : unknown ? "已保存应用凭据，暂时无法核对权限和事件订阅。" : "权限和事件订阅已补齐。新订阅在应用发布新版本后生效。",
          // Something is still missing: the owner has a step to take. All there: a result to know of.
          urgency: gaps.length ? "normal" : "later",
        });
      }))
      .catch(() => dbAfter(async () => {
        if (!issued) return resolve({ error: "未能生成扫码链接，请稍后重试" });
        if ((await decisionMakers(app, { action: "assistant.bind", ownerId: userId })).includes(userId))
          await notify(app, { userId, title: "飞书机器人未能更新", body: "请检查扫码是否过期、助手是否仍归你且已启用，然后重试。" });
      }));
  });
}
