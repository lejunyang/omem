import { z } from "zod";
import { loginKeepSchema, loginIdentitySchema, loginSettingsSchema, loginOriginMatches } from "../../../../src/adapters/remote/bridge/browser-login-contract.ts";
import { matchesAnyHost } from "../host-patterns.ts";
import { normalizeMatchPatterns, type UserStateProfile } from "./user-state-profiles.ts";
export type { LoginIdentity, LoginSettings, LoginStateResult, LoginSwitchResult } from "../../../../src/adapters/remote/bridge/browser-login-contract.ts";

// 扩展编辑页可只改一个字段或清回整份；助手提议仍使用原有必带 keep 的契约。
export const userStateSettingsSchema = z.object({ ...loginSettingsSchema.shape,
  keep: loginKeepSchema.nullable().optional(), identity: loginIdentitySchema.nullable().optional(),
}).strict().refine(value => !!value.profile || !!value.name, "新档案需要名字");
export type UserStateSettings = z.infer<typeof userStateSettingsSchema>;

/** 编辑页与助手共用字段校验和站点边界，扩展消息允许部分更新。 */
export function validateUserStateSettings(raw: unknown, sites: string[]) {
  const settings = userStateSettingsSchema.parse(raw);
  if (normalizeMatchPatterns(settings.sites).length !== settings.sites.length) throw new Error("登录态站点规则无效");
  if (settings.identity && (!loginOriginMatches(settings.sites, settings.identity.url) || !matchesAnyHost(sites, settings.identity.url)))
    throw new Error("身份探针须在档案的同源站点和助手站点名单里");
  return settings;
}
/** keep 缺省沿用整份快照；显式空列表表示这一类不存。 */
export function keptStorage(profile: Pick<UserStateProfile, "keep">, area: "localStorage" | "sessionStorage", values: Record<string, string>) {
  return profile.keep ? Object.fromEntries(Object.entries(values).filter(([key]) => profile.keep![area].includes(key))) : values;
}
export function restrictUserStateProfile(profile: UserStateProfile): UserStateProfile {
  if (!profile.keep) return profile;
  return { ...profile, cookieJar: profile.cookieJar.filter(cookie => profile.keep!.cookies.includes(cookie.name)),
    storageByScope: Object.fromEntries(Object.entries(profile.storageByScope).map(([key, entry]) => [key, { ...entry,
      localStorage: keptStorage(profile, "localStorage", entry.localStorage),
      sessionStorageByTab: Object.fromEntries(Object.entries(entry.sessionStorageByTab).map(([tab, values]) => [tab, keptStorage(profile, "sessionStorage", values)]))
    }])) };
}
