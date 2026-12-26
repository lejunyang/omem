import { dbTurn } from "../../../core/db.ts";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { App } from "../../../core/app.ts";
import type { AgentProfile, OperationRule } from "../../../core/config.ts";
import { nameForOthers, OWNER, userName } from "../../../core/users.ts";
import { GUARD_REFUSAL, refusedAddress } from "../../../adapters/remote/bridge/browser-guard.ts";
import { entryForProfile } from "../backends/catalog.ts";
import { gateOperation, type Decision } from "../commands/command-gate.ts";
import { parsedBody } from "../commands/http-gate.ts";
import { currentRules, decide, digest, field, fingerprint, hostMatches, operationWho, ruleApplies, type Operation, type OperationWho } from "../commands/operation-policy.ts";
import { ownAddresses, privateAddress, type Destination, type Refusal } from "./egress-proxy.ts";
import type { ToolContext } from "../../tools/context.ts";

/** The built-in rule for private addresses no rule speaks for (docs/v2/kernel/command-gate.md). */
export const PRIVATE_RULE = "内网地址需要显式放行";

export function backendHosts(profile: AgentProfile) {
  const entry = entryForProfile(profile);
  // A third party's key: its own address only, never the agent vendor's (api.openai.com, chatgpt.com…).
  const hosts = new Set(profile.keyModels ? [] : entry?.egressHosts ?? []);
  for (const key of ["OPENAI_BASE_URL", "ANTHROPIC_BASE_URL", "GOOGLE_GEMINI_BASE_URL", "OMEM_AI_BASE_URL"]) {
    const value = profile.env[key];
    if (value) { const url = new URL(value); if (/^https?:$/.test(url.protocol)) hosts.add(url.host); }
  }
  return hosts;
}

/** How a destination is judged, shared by the proxy's check and the side-effect-free verdict. */
function judge(app: App, who: OperationWho, d: Destination, own: Set<string>, source: "agent" | "executor") {
  const op: Operation = { kind: "http", source, method: d.method, url: d.url.href, tunnel: d.tunnel, body: parsedBody({ body: d.body?.toString(), contentType: d.contentType }) };
  const owner = who.member === OWNER;
  const remote = !!d.ip && !refusedAddress(d);
  const backend = source === "agent" && (!d.private || (owner && remote)) && own.has(d.url.host);
  // A desktop executor mounts only the run's own person's browser profiles (desktop-executor.ts), so a member's
  // browser there carries only their own logins: a company's sites on remote private addresses follow the
  // default policy for them as for the owner. This machine's own and link-local addresses still need a rule.
  const explicit = d.private && !(remote && source === "executor");
  function resolution() {
    const result = decide(app, op, who);
    if (result.rule && result.action !== "unavailable" && (!explicit || result.action !== "log")) return { decision: result, fallback: false, summaryOnly: false, unsure: false };
    const unsure = result.action === "unavailable";
    const config = app.config.security.egress;
    const action = explicit ? "deny" : unsure ? config.tunnelWhenUnsure : config.default;
    const title = explicit ? PRIVATE_RULE : unsure ? "隧道内的请求条件不可见" : "默认出网策略";
    const rule: OperationRule = { id: "egress/" + digest([d.url.host, title, result.rule?.id, result.rule?.revision, action]), enabled: true, revision: 1, title, action, match: { kind: "http", host: d.url.hostname } };
    return { decision: { rule, action }, fallback: true, summaryOnly: !explicit && !unsure && action === "allow", unsure: unsure && !explicit };
  }
  return { op, backend, resolution };
}

/**
 * What the run's proxy would do with this destination now, without asking anyone or writing an audit row
 * (desktop-executor.ts looks at a page's address before opening it). `unsure`: a fallback for conditions a
 * tunnel hides decided it, so the proxy may decide otherwise on what it sees.
 */
export async function egressVerdict(ctx: ToolContext, d: Destination, source: "agent" | "executor" = "agent", own = new Set<string>()) {
  const { backend, resolution } = judge(ctx.app, await operationWho(ctx), d, own, source);
  if (backend) return { action: "allow" as const, unsure: false };
  const { decision, unsure } = resolution();
  const action = decision.action === "log" ? "allow" as const : decision.action as "allow" | "deny" | "approve";
  return { action, rule: decision.rule?.title || decision.rule?.id, unsure };
}

/**
 * A member's run is about to open `raw` in a browser in its desktop executor, whose proxy is going to refuse
 * it (a company site on a private address, docs/v2/kernel/command-gate.md): why, and who can change it. Asks no one
 * and writes nothing; a host that does not resolve, or a verdict the proxy may change on what it sees, is
 * left to the proxy. The owner's runs are left to the proxy too.
 */
export async function refusedBrowserUrl(ctx: ToolContext, raw: string, resolve = async (host: string) => (await lookup(host)).address) {
  const member = (await operationWho(ctx)).member;
  if (member === OWNER) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  url.hostname = url.hostname.replace(/\.$/, "");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let ip: string;
  let timer: NodeJS.Timeout | undefined;
  const slow = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("解析超时")), 5000); });
  try { ip = isIP(host) ? host : await Promise.race([resolve(host), slow]); } catch { return null; } finally { clearTimeout(timer); }
  const local = ownAddresses()(ip);
  const tunnel = url.protocol === "https:";
  const d: Destination = { url, method: tunnel ? "CONNECT" : "GET", tunnel, private: local || privateAddress(ip), local, ip };
  if (refusedAddress(d)) return browserRefusalText(ctx.app, member, host, { reason: GUARD_REFUSAL });
  const verdict = await egressVerdict(ctx, d, "executor");
  if (verdict.action !== "deny" || verdict.unsure) return null;
  return browserRefusalText(ctx.app, member, host, { rule: verdict.rule, private: d.private });
}

/**
 * Why a browser of this run could not reach `host`, and who can change that. The agent tells the person
 * instead of retrying or working around it (desktop-executor.ts, command-trouble.ts).
 */
export async function browserRefusalText(app: App, member: string, host: string, r: Partial<Refusal>) {
  const owner = member === OWNER ? "本人" : await nameForOthers(app, OWNER);
  const forWhom = member === OWNER ? "" : `这一轮是替${await userName(app, member)}运行的：`;
  const tail = "不要换浏览器资料或换路径绕开。";
  if (r.reason === GUARD_REFUSAL)
    return `${forWhom}浏览器不能访问运行 omem 的这台机器上的地址（${host}），没有设置能放开。这一步请${owner}自己发起；${tail}`;
  if (r.approval)
    return `${forWhom}访问 ${host} 要${owner}批准（规则「${r.rule}」），这次没有批准${r.reason ? `：${r.reason}` : ""}。需要的话请${owner}批准后再试；${tail}`;
  if (r.rule)
    return `${forWhom}omem 的出网规则「${r.rule}」不允许这一轮的浏览器访问 ${host}。要访问请${owner}在 设置 → 安全 → 操作规则 放行 ${host} 或改这条规则后再试；${tail}`;
  return `${forWhom}omem 的出网代理拒绝了这一轮的浏览器访问 ${host}${r.reason ? `：${r.reason}` : ""}。${tail}`;
}

export async function egressPolicy(ctx: ToolContext, own: Set<string>, signal?: AbortSignal, source: "agent" | "executor" = "agent") {
  const { app } = ctx;
  const who = await operationWho(ctx);
  const pending = new Map<string, Promise<Decision>>();
  return {
    needsBody(url: URL) {
      return currentRules(app).some(r => r.match.kind === "http" && (!r.match.source || r.match.source === source) && r.match.body && ruleApplies(r, who) && hostMatches(r.match.host, url.hostname));
    },
    async check(d: Destination) {
      const settings = app.config.security.egress;
      const { op, backend, resolution } = judge(app, who, d, own, source);
      if (backend) return { allowed: true, backend };
      const { decision: initial, fallback, summaryOnly } = resolution();
      const evaluate = () => resolution().decision;
      const bodyRule = initial.rule?.match.kind === "http" && initial.rule.match.body;
      const value = bodyRule && field(op.body, bodyRule.jsonPath);
      const fieldSummary = bodyRule ? bodyRule.jsonPath + " = " + (value !== null && typeof value === "object" ? "（结构化值）" : String(value).slice(0, 100)) : undefined;
      const rule = initial.rule?.title || initial.rule?.id;
      const ask = () => {
        const timeout = AbortSignal.timeout(settings.waitSeconds * 1000);
        const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
        return new Promise<Decision>((resolve, reject) => {
          const abort = () => resolve({ decision: "deny", message: signal?.aborted ? "运行已结束" : "出网审批超时，请求已拒绝" });
          if (stop.aborted) { abort(); return; }
          stop.addEventListener("abort", abort, { once: true });
          dbTurn(() => gateOperation(app, ctx, op, {}, undefined, { evaluate, fallback, signal: stop, fieldSummary, waitSeconds: settings.waitSeconds }))
            .then(resolve, reject).finally(() => stop.removeEventListener("abort", abort));
        });
      };
      if (initial.action !== "approve") {
        // Default-allow traffic is recorded once per host in the run summary.
        if (summaryOnly) return { allowed: true };
        const answer = await ask();
        return { allowed: answer.decision === "allow", reason: answer.message, rule };
      }
      const key = digest([initial.rule!.id, initial.rule!.revision, fingerprint(op, initial.rule!)]);
      let group = pending.get(key);
      if (!group) {
        if (pending.size >= 16) return { allowed: false, reason: "出网审批等待数已达上限", rule, approval: true };
        group = ask().finally(() => pending.delete(key));
        pending.set(key, group);
      }
      const answer = await group;
      return { allowed: answer.decision === "allow", reason: answer.message, rule, approval: true };
    }
  };
}
