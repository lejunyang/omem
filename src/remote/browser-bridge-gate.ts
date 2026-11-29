import { z } from "zod";
import type { ToolContext } from "../agents/tools.ts";
import { cancelAsk } from "../agents/asks.ts";
import { gateOperation, type Decision } from "../agents/command-gate.ts";
import { browserRuleWatch, parsedBody } from "../agents/http-gate.ts";
import { digest } from "../agents/operation-policy.ts";
import { audit } from "../auth/permissions.ts";
import { browserLarkHost, excludedBrowserHosts, larkBrowserMessage } from "../channels/lark-host.ts";
import type { App } from "../core/app.ts";
import { all } from "../core/db.ts";
import { OWNER } from "../core/users.ts";
import { browserBridge, browserId, webUrl, writeMethods } from "./browser-bridge.ts";

export const judgeSchema = z.object({
  browserId, runId: z.string().max(128).optional(), taskId: z.string().uuid().optional(), askId: z.string().max(128).optional(),
  method: z.enum(["GET", "HEAD", ...writeMethods]), url: webUrl, presence: z.boolean(),
  body: z.string().max(65536).optional(), bodyTruncated: z.boolean().optional(), contentType: z.string().max(256).optional(),
  progress: z.object({ stoppedAt: z.string().max(128), steps: z.array(z.object({
    id: z.string().max(128), ok: z.boolean(), data: z.unknown().optional(),
  })).max(100) }).optional(),
  page: z.object({ url: webUrl, title: z.string().max(500).optional() }).optional(),
});
const ownerContext = (app: App): ToolContext => ({ app, runId: null, role: "assistant", userId: OWNER, spaceId: "personal", spaces: null, actor: "agent", tools: null });

export function bridgeWatch(app: App) {
  // Before polling there is no run space or backend. Include every such scope the owner could use.
  const { revision, watch } = browserRuleWatch(app, r =>
    (!r.scope?.members || r.scope.members.includes(OWNER)) && (!r.scope?.roles || r.scope.roles.includes("assistant")));
  const excludedHosts = excludedBrowserHosts(app);
  return { revision: digest([revision, excludedHosts, writeMethods]).slice(0, 16), watch, siteWriteMethods: writeMethods, excludedHosts };
}

export async function judgeBrowser(app: App, req: z.infer<typeof judgeSchema>): Promise<Decision> {
  const bridge = browserBridge(app);
  const present = bridge.isPresent(req.browserId) && req.presence;
  const job = bridge.claimed(req.browserId, req.taskId, req.runId);
  const ctx = job?.ctx ?? ownerContext(app);
  const url = new URL(req.url);
  url.hostname = url.hostname.replace(/\.$/, "");
  const finish = (d: Decision) => {
    audit(app, OWNER, "browser.judge", req.method + " " + url.host + url.pathname, {
      runId: ctx.runId, browserId: req.browserId, method: req.method, host: url.host, path: url.pathname,
      decision: d.decision, reason: d.reason, askId: d.askId,
    });
    return d;
  };
  if ((req.taskId || req.runId) && !job)
    return finish({ decision: "deny", reason: "default", message: "任务已失效，请停止操作" });
  if (req.method === "GET" || req.method === "HEAD") return finish({ decision: "allow", reason: "default" });
  const excluded = excludedBrowserHosts(app);
  const page = req.page ? new URL(req.page.url) : null;
  if (browserLarkHost(excluded, url.hostname) || (page && browserLarkHost(excluded, page.hostname)))
    return finish({ decision: "deny", reason: "rule", message: larkBrowserMessage });
  const requestKey = digest([req.browserId, job?.task.taskId, ctx.runId, req.method, url.href, req.contentType, req.bodyTruncated, req.body]);
  const decision = await gateOperation(app, ctx, { kind: "http", source: "browser", method: req.method, url: url.href, body: parsedBody(req), bodyTruncated: req.bodyTruncated },
    { page: page ? page.origin + page.pathname : "", browser: { browserId: req.browserId, present, requestKey, askId: req.askId,
      expiresAt: job?.task.expiresAt ?? Date.now() + app.config.browserBridge.timeoutSeconds * 1000 } });
  if (job) {
    if (!bridge.claimed(req.browserId, job.task.taskId)) {
      if (decision.askId) cancelAsk(app, decision.askId, "浏览器任务已结束");
      return finish({ decision: "deny", reason: "default", message: "浏览器任务已结束" });
    }
    if (decision.decision === "pending" && decision.askId) {
      const id = decision.askId;
      bridge.hold(job, id, () => cancelAsk(app, id, "浏览器任务已结束"), req.progress);
    }
  }
  return finish(decision);
}

export function browserPending(app: App, id: string) {
  return { pending: all(app.db, `select id askId,run_id runId, json_extract(context,'$.browser.method') method,
    json_extract(context,'$.browser.host') host,json_extract(context,'$.browser.path') path,json_extract(context,'$.browser.rule') rule
    from asks where status='pending' and json_type(context,'$.browser')='object' and json_extract(context,'$.browser.browserId')=?
    and json_extract(context,'$.expiresAt')>? order by created_at limit 256`, id, new Date().toISOString()) };
}
