import type { OperationRule } from "../../../core/config.ts";
import type { App } from "../../../core/app.ts";
import { gateOperation, type Decision } from "./command-gate.ts";
import { currentRules, digest, operationWho, ruleApplies } from "./operation-policy.ts";
import type { ToolContext } from "../../tools/context.ts";

/**
 * Where the HTTP operation rules are acted on (docs/v2/kernel/command-gate.md, “网页请求”): a browser session
 * an agent drives through aad pauses a page's request, asks here with the run's token, and sends it
 * only on `allow`. Two calls: which requests to ask about at all (so the browser intercepts as little
 * as it can), and one request's decision. The decision is the same gate as a command's: the rules in
 * order, an approval card when a rule asks for one, a grant used once.
 */
export type HttpWatch = { host: string | null; methods: string[] | null };

/**
 * The requests worth pausing for this caller: every rule that could say something other than “send it”
 * (`allow` rules only open a gap in a wider rule: that wider rule is what puts the request here).
 * `revision` changes whenever the answer could.
 */
export async function httpWatch(app: App, ctx: ToolContext): Promise<{ revision: string; watch: HttpWatch[] }> {
  const who = await operationWho(ctx);
  return browserRuleWatch(app, r => ruleApplies(r, who));
}

/** What the gate's GET answers: the caller's own watch, and for a run with a lent browser profile (remote/lending.ts) its owner's rules and held writes. */
export async function httpScope(app: App, ctx: ToolContext) {
  const own = await httpWatch(app, ctx);
  return ctx.runId ? await (await import("../../../adapters/remote/lending.ts")).lendWatch(app, ctx, own) : own;
}

export function browserRuleWatch(app: App, applies: (r: OperationRule) => boolean) {
  const rules = currentRules(app).filter(r => r.enabled && r.match.kind === "http" &&
    (!r.match.source || r.match.source === "browser") && r.action !== "allow" && applies(r));
  const seen = new Set<string>();
  const watch: HttpWatch[] = [];
  for (const r of rules) {
    if (r.match.kind !== "http") continue;
    const entry = { host: r.match.host.toLowerCase(), methods: r.match.methods?.length ? [...new Set(r.match.methods.map((m) => m.toUpperCase()))].sort() : null };
    const key = JSON.stringify(entry);
    if (!seen.has(key)) { seen.add(key); watch.push(entry); }
  }
  return { revision: digest(rules.map((r) => [r.id, r.revision])).slice(0, 16), watch };
}

export type HttpGateRequest = { method: string; url: string; body?: string; contentType?: string; page?: { url?: string; title?: string }; session?: string };

/** A JSON body as the rules' `body.jsonPath` reads it; anything else matches no body rule. */
export function parsedBody(req: Pick<HttpGateRequest,"body"|"contentType">): unknown {
  if (!req.body) return undefined;
  const looksJson = /json/i.test(req.contentType ?? "") || /^\s*[[{]/.test(req.body);
  if (!looksJson) return undefined;
  try { return JSON.parse(req.body); } catch { return undefined; }
}

/** One request about to leave a page: let it go, stop it, or stop it until someone approves. */
export async function httpGate(app: App, ctx: ToolContext, req: HttpGateRequest, session?: string): Promise<Decision> {
  let url: URL;
  try { url = new URL(req.url); } catch { return { decision: "deny", message: "请求的地址不是有效的 URL，无法按规则判断" }; }
  if (!/^https?:$/.test(url.protocol)) return { decision: "allow" };
  // The browser on a profile lent to this run is judged as its owner; the run's own browsers as before, except
  // that what a lend made them pause and their own rules never named goes on at once.
  if (ctx.runId) {
    const lent = await (await import("../../../adapters/remote/lending.ts")).lendGate(app, ctx, req, (await httpWatch(app, ctx)).watch);
    if (lent) return lent;
  }
  const page = [req.page?.title, req.page?.url].filter(Boolean).join(" · ");
  return gateOperation(app, ctx, { kind: "http", source: "browser", method: req.method.toUpperCase(), url: url.href, body: parsedBody(req) }, { page }, session ?? req.session);
}
