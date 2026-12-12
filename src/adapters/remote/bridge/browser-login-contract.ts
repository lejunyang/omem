import { redactUrl } from "../recording/redact.ts";
import { z } from "zod";
import { jsonPathPattern } from "../../../kernel/base/json-path.ts";

export const LOGIN_STATE_CAPABILITY = "bridge-v1:login-state";
const key = z.string().min(1).max(256);
const keys = z.array(key).max(200);
export const loginKeepSchema = z.object({ cookies: keys, localStorage: keys, sessionStorage: keys }).strict();
export const loginIdentitySchema = z.object({
  url: z.httpUrl().max(8192).refine(value => {
    const url = new URL(value);
    return !url.username && !url.password && !url.hash && redactUrl(value) === url.href;
  }, "身份探针地址不能带凭据或片段"),
  path: z.string().min(2).max(500).regex(jsonPathPattern), label: z.string().max(200).optional(),
}).strict();
// 与登录态现有规则的协议、主机、端口和路径形式一致；在边界拒绝无效规则。
export const loginSitesSchema = z.array(z.string().min(1).max(512).regex(/^(?:(?:https?|\*):\/\/)?(?:\*|(?:\*\.)?[a-zA-Z0-9.-]+)(?::(?:\*|\d{1,5}))?(?:\/[^\s?#]*)?$/)
  .refine(value => { const port = /:(\d+)(?:\/|$)/.exec(value)?.[1]; return !port || Number(port) <= 65535; })).min(1).max(64);
export const loginSettingsSchema = z.object({
  profile: z.string().min(1).max(128).optional(), name: z.string().trim().min(1).max(160).optional(),
  sites: loginSitesSchema, keep: loginKeepSchema, identity: loginIdentitySchema.optional(),
}).strict().refine(v => !!v.profile || !!v.name, "新档案需要名字");
export type LoginKeep = z.infer<typeof loginKeepSchema>;
export type LoginIdentity = z.infer<typeof loginIdentitySchema>;
export type LoginSettings = z.infer<typeof loginSettingsSchema>;
export type LoginAction = "capture" | "apply" | "disable";

/** 用真实站点作 host，固定路径作动作；HTTP 操作规则无需新增一种匹配模型。 */
export function loginOperationUrl(origin: string, action: LoginAction | "propose"): string {
  return `omem-extension://${new URL(origin).host}/login-state/${action}`;
}
/** 探针匹配来源，不受档案的页面路径影响；执行时还须与被操作页同源。 */
export function loginOriginMatches(sites: string[], value: string): boolean {
  const url = new URL(value);
  return sites.some(site => {
    const match = /^(?:(https?|\*):\/\/)?([^/:]+)(?::(\*|\d+))?/.exec(site);
    if (!match) return false;
    const [, scheme, host, port] = match;
    const hostname = url.hostname.toLowerCase();
    const target = host.toLowerCase();
    return (!scheme || scheme === "*" || `${scheme}:` === url.protocol)
      && (target === "*" || target === hostname || (target.startsWith("*.") && (hostname === target.slice(2) || hostname.endsWith(target.slice(1)))))
      && (!port || port === "*" || String(Number(port)) === (url.port || (url.protocol === "https:" ? "443" : "80")));
  });
}
const profileSummary = z.object({ id: z.string().max(128), name: z.string().max(160) });
const label = z.object({ label: z.string().max(200) });
const reasons = z.array(z.enum(["parent_domain_permission", "session_storage_no_snapshot", "cross_site_iframe", "cookie_not_applied"])).max(4);
export const loginStateResultSchema = z.object({
  profiles: z.array(profileSummary.extend({ sites: loginSitesSchema, active: z.boolean(), updatedAt: z.number(), keep: loginKeepSchema.optional(), identity: loginIdentitySchema.optional() })).max(200),
  cookies: z.array(z.object({ name: key, domain: z.string().max(256), path: z.string().max(512), httpOnly: z.boolean(), secure: z.boolean(), session: z.boolean(), partitioned: z.boolean(), valueLength: z.number().int().nonnegative() })).max(200),
  localStorage: z.array(z.object({ key, valueLength: z.number().int().nonnegative() })).max(200),
  sessionStorage: z.array(z.object({ key, valueLength: z.number().int().nonnegative() })).max(200),
  identity: label.optional(), reasons: reasons.optional(),
});
export const loginSwitchResultSchema = z.object({
  ok: z.boolean(), profile: profileSummary.nullable(), changed: z.object({ cookies: z.number().int().nonnegative(), storageKeys: z.number().int().nonnegative() }),
  identity: label.optional(), needsReload: z.boolean(), otherMatchedTabs: z.number().int().nonnegative(), reasons: reasons.optional(),
});
export type LoginStateResult = z.infer<typeof loginStateResultSchema>;
export type LoginSwitchResult = z.infer<typeof loginSwitchResultSchema>;
