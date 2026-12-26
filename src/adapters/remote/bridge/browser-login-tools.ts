import { z } from "zod";
import { hostMatches } from "../../../kernel/agent/commands/operation-policy.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { OWNER } from "../../../core/users.ts";
import { cancelAsk, createAsk, registerAskHandler } from "../../../kernel/asks/asks.ts";
import { signalDecision, waitDecision } from "../../../kernel/agent/commands/command-gate.ts";
import {
  LOGIN_STATE_CAPABILITY, loginIdentitySchema, loginKeepSchema, loginOriginMatches, loginSitesSchema,
  loginStateResultSchema, loginSettingsSchema, loginSwitchResultSchema, type LoginSettings,
} from "./browser-login-contract.ts";
import { HttpError } from "../../../core/util.ts";
import { browserBridge, browserId } from "./browser-bridge.ts";
import { browserTarget, material } from "../browser/browser-tools.ts";

const target = { browserId: browserId.optional(), tabId: z.number().int().nonnegative().optional() };
const stateSchema = z.object({ ...target });
const proposeSchema = z.object({ ...target, profile: z.string().min(1).max(128).optional(), name: z.string().trim().min(1).max(160).optional(),
  sites: loginSitesSchema, keep: loginKeepSchema, identity: loginIdentitySchema.optional(),
  reason: z.string().trim().min(1).max(500) });
const switchSchema = z.object({ ...target, action: z.enum(["capture", "apply", "disable"]),
  profile: z.string().min(1).max(128).optional(), name: z.string().trim().min(1).max(160).optional() });
const unsupported = "这台浏览器的扩展版本不支持登录态通道，请更新 Chrome 扩展后重新连接";
const summary = z.object({ id: z.string().max(128), name: z.string().max(160) });

/** 三个登录态工具都要先确认这台浏览器连得上、认登录态通道，并且页在名单里。 */
async function targetOf(ctx: ToolContext, args: { browserId?: string; tabId?: number }) {
  const found = await browserTarget(ctx, args, { sameUrl: true });
  if (typeof found === "string") return found;
  if (!found.browser.capabilities.includes(LOGIN_STATE_CAPABILITY)) return unsupported;
  return found;
}

/** 档案的站点规则要落在浏览器认的站点名单里；证书探针还要与档案同源。 */
function siteWithin(site: string, allowedHosts: string[]) {
  const host = /^(?:(?:https?|\*):\/\/)?([^/:]+)/.exec(site)?.[1]?.toLowerCase();
  if (!host || host === "*") return false;
  return allowedHosts.some(listed => listed === host || hostMatches(listed, host.replace(/^\*\./, "")));
}

/** 卡片和「操作」页上的摘要：站点、键名、身份探针和理由，没有任何值。 */
function proposalBody(settings: LoginSettings, reason: string) {
  const rows = (list: string[]) => list.length ? list.join("、") : "这一类不存";
  return {
    档案: settings.name ?? settings.profile ?? "",
    站点: settings.sites.join("、"),
    "Cookie 键": rows(settings.keep.cookies),
    本地存储键: rows(settings.keep.localStorage),
    会话存储键: rows(settings.keep.sessionStorage),
    身份探针: settings.identity ? `${settings.identity.url} 的 ${settings.identity.path}` : "不设",
    理由: reason,
  };
}

export const loginStateTool = {
  name: "browser_login_state",
  description: "看一个标签页的登录态：档案清单（名字、站点、在不在用、存哪些键）、这一页的 Cookie 和存储键名（只有名字和长度）、档案设了身份探针时的当前账号名。",
  schema: stateSchema,
  async handler(ctx: ToolContext, a: z.output<typeof stateSchema>) {
    const found = await targetOf(ctx, a);
    if (typeof found === "string") return found;
    const reply = await browserBridge(ctx.app).send(ctx, found.browser.browserId, "login-state",
      { action: "inspect", origin: found.page.origin, expiresAt: found.deadline }, found.tabId, found.deadline, undefined, "看这个页面的登录态");
    if (!reply.ok) return material(ctx, reply, found.deadline);
    const state = loginStateResultSchema.safeParse(reply.result);
    if (!state.success) return "扩展返回的登录态摘要不完整，请更新扩展或重新连接后再试";
    return material(ctx, { ...reply, result: state.data }, found.deadline);
  },
};

export const loginProposeTool = {
  name: "browser_login_propose",
  description: "提议这个站点的登录由哪些 Cookie 和存储键构成、用哪个接口的哪个字段认账号名；总要本人确认，保存后这份档案只存只切列出的键。",
  write: true,
  schema: proposeSchema,
  async handler(ctx: ToolContext, a: z.output<typeof proposeSchema>) {
    const found = await targetOf(ctx, a);
    if (typeof found === "string") return found;
    const settings = loginSettingsSchema.parse({ profile: a.profile, name: a.name, sites: a.sites, keep: a.keep, identity: a.identity });
    if (!withinAllowedSites(found.browser.sites, settings)) return "设定里的站点有的不在助手能用的名单里，请本人在扩展里放行后再试";
    // 提议改的是这个站点上的档案设定，所以必须和正在看的那一页对得上。
    const tabUrl = found.page.origin + "/";
    if (!loginOriginMatches(settings.sites, tabUrl)) return "设定的站点和这个标签页不是同一处，请在这个站点的标签页上提议";
    const body = proposalBody(settings, a.reason);
    const ask = await createAsk(ctx.app, {
      runId: ctx.runId, userId: OWNER, kind: "approval", allowText: false,
      question: [
        "保存这份登录态设定吗？",
        `档案：${body.档案 || "新建一份"}`,
        `站点：${body.站点}`,
        `Cookie 键：${body["Cookie 键"]}`,
        `本地存储键：${body.本地存储键}`,
        `会话存储键：${body.会话存储键}`,
        `身份探针：${body.身份探针}`,
        `助手给的理由：${body.理由}`,
        "保存后这份档案存和切只接管列出的键；Cookie 和存储的值仍只留在浏览器里。",
      ].join("\n\n"),
      options: [{ label: "存成这份设定" }, { label: "不用" }],
      tool: "browser_login_propose", args: body,
      context: { handler: "browser-login-propose",
        browser: { browserId: found.browser.browserId, method: "POST", host: found.page.host, path: "/login-state/propose",
          rule: "登录态设定", body: JSON.stringify(body), reason: a.reason },
        settings, expiresAt: new Date(found.deadline).toISOString() },
    });
    const answered = await waitApproval(ctx, ask.id, found.deadline);
    if (!answered) return "本人还没确认，这份设定没有保存。";
    if (!answered.approved) return "本人没同意，这份设定没有保存。";
    const reply = await browserBridge(ctx.app).send(ctx, found.browser.browserId, "login-state",
      { action: "configure", origin: found.page.origin, settings, reason: a.reason }, found.tabId, found.deadline, undefined,
      `保存登录态设定${settings.name ? `「${settings.name}」` : ""}`);
    if (!reply.ok) return material(ctx, reply, found.deadline);
    const saved = z.object({ profile: summary }).safeParse(reply.result);
    if (!saved.success) return "扩展返回的档案不完整，请更新扩展或重新连接后再试";
    return `已保存登录态设定：档案「${saved.data.profile.name}」（${saved.data.profile.id}）。这份档案存和切只接管列出的键，值仍只在浏览器里。`;
  },
};

export const loginSwitchTool = {
  name: "browser_login_switch",
  description: "存下这个标签页现在的登录、切到某份档案或停用当前档案。算一次写操作：本人在场默认放行，不在场要批准，操作规则可以拒绝。",
  write: true,
  schema: switchSchema,
  async handler(ctx: ToolContext, a: z.output<typeof switchSchema>) {
    if (a.action === "apply" && !a.profile) throw new HttpError(400, "切到某份档案时要给 profile（browser_login_state 里的档案 id）");
    if (a.action === "capture" && !a.profile && !a.name) throw new HttpError(400, "存成新的一份要给 name，存到已有档案要给 profile");
    const found = await targetOf(ctx, a);
    if (typeof found === "string") return found;
    const title = a.action === "capture" ? (a.name ? `把现在的登录存成「${a.name}」` : "把现在的登录存成一份")
      : a.action === "apply" ? "切到登录态档案" : "停用登录态档案";
    const reply = await browserBridge(ctx.app).send(ctx, found.browser.browserId, "login-state",
      { action: a.action, origin: found.page.origin, ...(a.profile ? { profileId: a.profile } : {}), ...(a.name ? { name: a.name } : {}) },
      found.tabId, found.deadline, undefined, title);
    if (!reply.ok) return material(ctx, reply, found.deadline);
    const parsed = loginSwitchResultSchema.safeParse(reply.result);
    if (!parsed.success) return "扩展返回的登录态结果不完整，请更新扩展或重新连接后再试";
    return material(ctx, { ...reply, result: parsed.data }, found.deadline);
  },
};

/** 设定里的站点都要在浏览器认的名单里；身份探针还要求 GET、同源，由共享模型校验。 */
function withinAllowedSites(allowed: string[], settings: LoginSettings) {
  if (!settings.sites.every(site => siteWithin(site, allowed))) return false;
  if (!settings.identity) return true;
  const url = new URL(settings.identity.url);
  return allowed.some(site => hostMatches(site, url.hostname)) && loginOriginMatches(settings.sites, settings.identity.url);
}

/**
 * 等本人点确认。这条提问有自己的处理入口（只记审计并按下面的方式唤醒等待方），
 * 不走工具审批那一套；超时就撤掉，免得卡片一直挂着却被当没提过。
 */
async function waitApproval(ctx: ToolContext, askId: string, deadline: number) {
  const ask = await waitDecision(askId, Math.max(1, deadline - Date.now()));
  if (ask) return ask;
  await cancelAsk(ctx.app, askId, "登录态设定没等到确认");
  return null;
}

registerAskHandler("browser-login-propose", async (app, ask, context) => {
  signalDecision(ask);
  const browser = (context.browser ?? {}) as { browserId?: string; host?: string; path?: string };
  await audit(app, ask.answeredBy ?? OWNER, "browser.login.propose", String(browser.host ?? ""), {
    browserId: browser.browserId, runId: ask.runId, path: browser.path, askId: ask.id, approved: ask.approved, reason: "approval",
  });
});
