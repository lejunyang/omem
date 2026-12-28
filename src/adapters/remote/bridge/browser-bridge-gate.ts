import { redactedBodyPaths } from "./browser-bridge-redact.ts";
import { z } from "zod";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { cancelAsk } from "../../../kernel/asks/asks.ts";
import { gateOperation, type Decision } from "../../../kernel/agent/commands/command-gate.ts";
import { browserRuleWatch, parsedBody } from "../../../kernel/agent/commands/http-gate.ts";
import { digest } from "../../../kernel/agent/commands/operation-policy.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { redactBody, redactUrl } from "../recording/redact.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { browserBridge, browserId, webUrl, writeMethods } from "./browser-bridge.ts";
import { normalizeReplayResult, replayProgressSchema } from "../browser/browser-replay.ts";

/**
 * 判定请求里的地址还接受扩展用固定协议表达的操作（登录态的 `omem-extension://<主机>/login-state/<动作>`），
 * 下游按主机和路径匹配操作规则；页面本身的地址仍按 http(s) 校验（`page.url`）。
 */
const judgedUrl = z.string().max(8192).refine(value => {
  // 无效地址是调用参数错误，让 schema 返回失败，不能把 URL 构造异常变成 500。
  if (!URL.canParse(value)) return false;
  const protocol = new URL(value).protocol;
  return protocol === "http:" || protocol === "https:" || protocol === "omem-extension:";
}, "判定地址不是 http(s) 或 omem-extension 地址");

export const judgeSchema = z.object({
  browserId, requestId: z.string().min(1).max(128).optional(), runId: z.string().max(128).optional(), taskId: z.string().uuid().optional(), askId: z.string().max(128).optional(),
  method: z.enum(["GET", "HEAD", ...writeMethods]), url: judgedUrl, presence: z.boolean(),
  body: z.string().max(65536).optional(), bodyTruncated: z.boolean().optional(), redactedBodyPaths: z.array(z.string().max(512)).max(256).optional(), contentType: z.string().max(256).optional(),
  progress: z.union([replayProgressSchema, z.object({ stoppedAt: z.string().max(128), steps: z.array(z.object({
    id: z.string().max(128), ok: z.boolean(), data: z.unknown().optional(),
  })).max(100) })]).optional(),
  skill: z.string().max(48).optional(),
  page: z.object({ url: webUrl, title: z.string().max(500).optional() }).optional(),
});
const browserContext = (app: App, userId: string): ToolContext => ({ app, runId: null, role: "assistant", userId, spaceId: personalSpaceId(userId), spaces: [personalSpaceId(userId)], actor: "agent", tools: null });

export function bridgeWatch(app: App, userId: string) {
  // Before polling there is no run space or backend. Include every such scope the extension user could use.
  const { revision, watch } = browserRuleWatch(app, r =>
    (!r.scope?.members || r.scope.members.includes(userId)) && (!r.scope?.roles || r.scope.roles.includes("assistant")));
  return { revision: digest([userId, revision, writeMethods]).slice(0, 16), watch, siteWriteMethods: writeMethods };
}

export async function judgeBrowser(app: App, userId: string, req: z.infer<typeof judgeSchema>): Promise<Decision> {
  const bridge = browserBridge(app, userId);
  const present = bridge.isPresent(req.browserId) && req.presence;
  const job = bridge.claimed(req.browserId, req.taskId, req.runId);
  const ctx = job?.ctx ?? browserContext(app, userId);
  const url = new URL(redactUrl(req.url));
  const body = redactBody(req.body);
  const masked = redactedBodyPaths(body, req.body, req.redactedBodyPaths);
  url.hostname = url.hostname.replace(/\.$/, "");
  const finish = async (d: Decision) => {
    await audit(app, userId, "browser.judge", req.method + " " + url.host + url.pathname, {
      runId: ctx.runId, browserId: req.browserId, method: req.method, host: url.host, path: url.pathname,
      decision: d.decision, reason: d.reason, askId: d.askId,
    });
    return d;
  };
  if ((req.taskId || req.runId) && !job)
    return finish({ decision: "deny", reason: "default", message: "任务已失效，请停止操作" });
  if (job && !await job.permitted()) return finish({ decision: "deny", reason: "default", message: "浏览器操作权限已变化" });
  if (req.method === "GET" || req.method === "HEAD") return finish({ decision: "allow", reason: "default" });
  if (userId !== ctx.userId || job?.task.kind === "fetch" && ["GET", "HEAD"].includes(String(job.task.args.method)))
    return finish({ decision: "deny", reason: "default", message: "这次网页查询只允许读取" });
  if (job?.task.kind === "replay" && !req.taskId) return finish({ decision: "deny", reason: "default", message: "回放的写请求需要带原 taskId" });
  if (job?.task.kind === "replay") normalizeReplayResult(job.task, { ok: false, result: { ...req.progress, reason: "pending" } });
  const page = req.page ? new URL(req.page.url) : null;
  const requestKey = digest([userId, req.browserId, req.requestId, job?.task.taskId, ctx.runId, req.method, url.href, req.contentType, req.bodyTruncated, body, masked]);
  const decision = await gateOperation(app, ctx, { kind: "http", source: "browser", method: req.method, url: url.href, body: parsedBody({ ...req, body }), redactedBodyPaths: masked, bodyTruncated: req.bodyTruncated },
    { page: page ? page.origin + page.pathname : "", browser: { body, browserId: req.browserId, present, requestKey, askId: req.askId,
      skill: job?.task.kind === "replay" ? job.task.skill : undefined,
      expiresAt: job?.task.expiresAt ?? Date.now() + app.config.browserBridge.timeoutSeconds * 1000 } });
  if (job) {
    if (!bridge.claimed(req.browserId, job.task.taskId)) {
      if (decision.askId) await cancelAsk(app, decision.askId, "浏览器任务已结束");
      return finish({ decision: "deny", reason: "default", message: "浏览器任务已结束" });
    }
    if (decision.decision === "pending" && decision.askId) {
      const id = decision.askId;
      bridge.hold(job, id, () => cancelAsk(app, id, "浏览器任务已结束"), req.progress);
    }
  }
  return finish(decision);
}

export async function browserPending(app: App, userId: string, id: string) {
  const pending = await all<{ askId: string; runId: string | null; method: string; host: string; path: string; rule: string | null; body: string | null; reason: string | null; remember: number }>(app.db, `select id askId,run_id runId, json_extract(context,'$.browser.method') method,
    json_extract(context,'$.browser.host') host,json_extract(context,'$.browser.path') path,json_extract(context,'$.browser.rule') rule,
    json_extract(context,'$.browser.body') body,json_extract(context,'$.browser.reason') reason,
    coalesce(json_extract(context,'$.ownerChoices'),0) remember
    from asks where user_id=? and status='pending' and json_type(context,'$.browser')='object' and json_extract(context,'$.browser.browserId')=?
    and json_extract(context,'$.expiresAt')>? order by created_at limit 256`, userId, id, new Date().toISOString());
  return { pending: pending.map(row => ({ ...row, body: row.body ?? undefined, reason: row.reason ?? undefined, remember: row.remember === 1 })) };
}
