import type { ActuatorLocator } from "../bridge/bridge-protocol.ts";
import { matchesAnyHost } from "../host-patterns.ts";

export interface ActuatorCandidate { role: string; name: string; text: string; css: string; frame?: string }
export type Located = { index: number; candidates: ActuatorCandidate[]; rank: number; reason?: never } | { reason: "missing" | "ambiguous"; candidates: ActuatorCandidate[]; rank?: number; index?: never };
const normalized = (s: string) => s.replace(/\s+/g, " ").trim();
/** 只有上一级零命中才降级；语义命中多个时不能偷偷用 CSS 消歧。 */
export function locateCandidates(rows: ActuatorCandidate[], locator: ActuatorLocator, cssMatches: number[] = []): Located {
  const choose = (indices: number[], rank: number): Located | undefined => indices.length === 0 ? undefined : indices.length === 1
    ? { index: indices[0]!, candidates: [], rank }
    : { reason: "ambiguous", candidates: indices.slice(0, 20).map(i => rows[i]!), rank };
  if (locator.role || locator.name) {
    const result = choose(rows.flatMap((r, i) => (!locator.role || r.role === locator.role) && (!locator.name || normalized(r.name) === normalized(locator.name)) ? [i] : []), 0);
    if (result) return result;
  }
  if (locator.text) {
    const result = choose(rows.flatMap((r, i) => normalized(r.text) === normalized(locator.text!) ? [i] : []), 1) ??
      choose(rows.flatMap((r, i) => normalized(r.text).includes(normalized(locator.text!)) ? [i] : []), 2);
    if (result) return result;
  }
  return choose(cssMatches, 3) ?? { reason: "missing", candidates: rows.filter(r => r.role === locator.role || (locator.name && r.name.includes(locator.name))).slice(0, 20) };
}
export const LOGIN_RULES = [
  { id: "password", selector: 'input[type="password"]', description: "页面出现密码输入框" },
  { id: "otp", selector: 'input[autocomplete="one-time-code"]', description: "页面要求输入一次性验证码" },
  { id: "captcha", selector: '[id*="captcha" i],[class*="captcha" i],[data-sitekey],iframe[src*="captcha" i]', description: "页面出现验证码容器" }
] as const;
export function loginReason(input: { visibleRules: readonly string[]; url: string; sites: readonly string[] }): string | undefined {
  const rule = LOGIN_RULES.find(rule => input.visibleRules.includes(rule.id));
  if (rule) return rule.description;
  try {
    const url = new URL(input.url);
    if (!matchesAnyHost(input.sites, url) && /(^|[.-])(login|signin|sso|auth|accounts)([.-]|$)/i.test(url.hostname)) return "页面跳到了名单外的登录站点";
  } catch { /* 非网页由名单硬闸拒绝。 */ }
}
/** 地址预期采用 * 通配，其他正则字符按字面处理。 */
export function actuatorPattern(pattern: string, value: string): boolean {
  return new RegExp("^" + pattern.split("*").map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$").test(value);
}
export class ActuatorError extends Error {
  readonly reason: string;
  readonly candidates: ActuatorCandidate[];
  constructor(reason: string, message: string, candidates: ActuatorCandidate[] = []) {
    super(message); this.reason = reason; this.candidates = candidates;
  }
}
