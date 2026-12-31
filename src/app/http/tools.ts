import { downloadRequest } from "../../kernel/agent/credentials/downloads.ts";
import { loginProfile } from "../../kernel/agent/credentials/browser/grants.ts";
import { ownBrowserRun } from "../../kernel/agent/credentials/browser/requests.ts";
import { noteLiveToolInput } from "../../loops/chat/live-progress.ts";
import { digest, executableName } from "../../kernel/agent/commands/operation-policy.ts";
import { shellToolRuns } from "../../adapters/backends/doubao/doubao-cli.ts";
import { join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { createMcpServer } from "../../kernel/tools/mcp-server.ts";
import { addRunEvent, getRun } from "../../kernel/agent/run/runs.ts";
import { afterCompaction } from "../../kernel/agent/session/recovery.ts";
import { atHand, callTool, contextToolNames, mcpTools, onToolTokenRevoked, outsideCommandTurn, toolContextForToken } from "../../agents/tools.ts";
import type { App } from "../../core/app.ts";
import { one, dbTurn, dbRead } from "../../core/db.ts";
import { sameCommandIdentity, executionPermit, pendingExecution } from "../../kernel/agent/commands/command-executor.ts";
import { approvedExecution, credentialExecution, lendResource, memberExecution, ownerFallback, prepareUnknownRetry, readOnlyCall } from "../../kernel/agent/credentials/credential-execution.ts";
import { borrowedAiLogin, credentialCommand, credentialOutcome, guestCredential, outcomeSchema, reportable } from "../../kernel/agent/credentials/credential-outcome.ts";
import { commandGate, gateBurst } from "../../kernel/agent/commands/command-gate.ts";
import { sawCommandGate } from "../../kernel/agent/commands/command-gate-watch.ts";
import { isTaped, recordCommand } from "../../loops/improve/evals/tape.ts";
import { TAPE_BODY_LIMIT, tapeFilesSchema } from "../../loops/improve/evals/tape-files.ts";
import { liveCommand } from "../../loops/improve/evals/live-command.ts";
import { COMMAND_OUTPUT_LIMIT, HttpError } from "../../core/util.ts";
import { loopbackIp, viaProxy } from "../../kernel/http/origin.ts";
import { bearerToken, bearerToken as bearer } from "../../kernel/identity/http.ts";
import { cloudRequest, cloudUsage, revokeCloud } from "../../kernel/agent/backends/cloud-tools.ts";
import { cloudBackendStatus, cloudAddress, cloudAddressHint, checkCloudAddress, confirmProbe, probeCloud, probeReceipt } from "../../kernel/agent/backends/cloud-probe.ts";
import { externalCaller, externalToolBackend } from "../../kernel/identity/external-tools.ts";
import { checkBearer } from "../../kernel/identity/login/authenticators.ts";
import { toolRelay } from "../../kernel/peers/peer-acp.ts";
import { nameForOthers, OWNER } from "../../core/users.ts";
import { assignmentValid, beneficiaryFor } from "../../kernel/identity/run-subjects.ts";
import { searchRun } from "../../context/search/trace.ts";
import { q, who } from "../../kernel/http/request.ts";

export function registerToolRoutes(server: FastifyInstance, app: App) {
  server.route({ method: ["GET", "POST"], url: "/api/cloud-tools/challenge/:nonce", handler: async (req, reply) => {
    reply.header("cache-control", "no-store");
    const query = (req.query as { args?: string }).args;
    let args = req.body;
    if (req.method === "GET" && query) {
      try { args = JSON.parse(query); } catch { throw new HttpError(400, "args 需要 JSON 参数对象"); }
    }
    return probeReceipt(app, (req.params as { nonce: string }).nonce, req.method, req.headers.authorization, args);
  } });
  server.get("/api/cloud-tools", async req => dbTurn(async () => {
    const url = cloudAddress(app);
    let addressError = url ? null : cloudAddressHint(app);
    if (url) await checkCloudAddress(app, url).catch(e => { addressError = e.message; });
    return { ...app.config.agents.cloudTools, ...await cloudUsage(app), url, addressError,
      profiles: await cloudBackendStatus(app, (req.query as { userId?: string }).userId ?? who(req)) };
  }));
  server.post("/api/cloud-tools/revoke", async () => ({ revoked: await revokeCloud(app) }));
  // Who has authorized 豆包云端 AI, and asking those who have not (agents/doubao-members.ts).
  server.get("/api/cloud-tools/members", async () => dbTurn(async () => ({ members: await (await import("../../adapters/backends/doubao/doubao-members.ts")).doubaoMembers(app) })));
  server.post("/api/cloud-tools/members/ask", async req => {
    const { userIds } = z.object({ userIds: z.array(z.string()).max(500).optional() }).strict().parse(req.body ?? {});
    return (await import("../../adapters/backends/doubao/doubao-members.ts")).askDoubaoMembers(app, who(req), userIds);
  });
  server.post("/api/cloud-tools/probe", async req => {
    const body = z.object({ backend: z.string(), userId: z.string().optional() }).parse(req.body);
    return probeCloud(app, body.backend, undefined, body.userId ?? who(req));
  });
  server.post("/api/cloud-tools/probe/confirm", async req => {
    const { backend, id, userId } = z.object({ backend: z.string(), id: z.string(), userId: z.string().optional() }).parse(req.body);
    return confirmProbe(app, backend, id, userId ?? who(req), who(req));
  });
  server.get("/api/me/cloud-tools", async req => dbRead(async () => ({ profiles: await cloudBackendStatus(app, who(req)) })));
  server.post("/api/me/cloud-tools/probe", async req => {
    const body = z.object({ backend: z.string() }).strict().parse(req.body);
    return probeCloud(app, body.backend, undefined, who(req));
  });
  server.post("/api/me/cloud-tools/probe/confirm", async req => {
    const body = z.object({ backend: z.string(), id: z.string() }).strict().parse(req.body);
    return confirmProbe(app, body.backend, body.id, who(req));
  });
  // ---------------------------------------------------------------- tools/MCP
  // A run's token, or a stand-in for another device's tools (its agent runs here, core/peer-acp.ts).
  const toolBackend = async (req: FastifyRequest) => {
    const relay = toolRelay(bearer(req));
    if (relay) return relay;
    const ctx = await toolContextForToken(app, bearer(req));
    if (!ctx) {
      // Someone's own Agent on their own computer, with their credential (docs/v2/app/remote-clients.md).
      await checkBearer(app, bearer(req));
      const caller = await externalCaller(app, req);
      if (caller) return externalToolBackend(app, caller);
      if (!bearer(req).startsWith("ot_")) throw new HttpError(401, bearer(req) ? "凭据无效或已过期（API 令牌被撤销，或 JWT 过期、没有对应的鉴权插件）" : "需要凭据：Authorization: Bearer <令牌>");
      // Tokens live in memory: an agent session kept across a restart still holds the old one.
      console.warn(`[omem] 工具调用被拒：令牌无效（${req.method} ${req.url}；常见于服务重启前开的 Agent 会话）`);
      throw new HttpError(401, "无效的工具令牌");
    }
    return { list: async () => atHand(mcpTools(await contextToolNames(ctx))), call: (name: string, args: unknown) => tracedCall(ctx, name, args) };
  };
  /**
   * Each call an agent makes from outside the process is recorded on its run when it arrives and
   * when it returns (`tool-call`), so a call the agent shows as hanging can be told apart: never
   * reached omem (no start), stuck in omem (start, no end), or slow to get back (both, short).
   */
  const tracedCall = async (ctx: NonNullable<Awaited<ReturnType<typeof toolContextForToken>>>, name: string, args: unknown) => {
    const label = name === "omem_call" ? `omem_call → ${String((args as { tool?: unknown } | null)?.tool ?? "")}` : name;
    const runId = ctx.runId && await one(app.db, "select 1 from runs where id = ?", ctx.runId) ? ctx.runId : null;
    const started = Date.now();
    if (runId) {
      noteLiveToolInput(app, runId, label, name === "omem_call" ? (args as { args?: unknown })?.args : args);
      await addRunEvent(app, runId, "tool-call", { name: label, phase: "start" });
    }
    // A backend that shows nothing of its own work (the Doubao CLI): its omem calls are its steps.
    const step = runId && shellToolRuns.has(runId) ? `omem-${started}-${Math.random().toString(36).slice(2, 8)}` : null;
    if (step) await addRunEvent(app, runId!, "tool", { id: step, title: label, kind: "omem", status: "in_progress", input: JSON.stringify(args ?? {}).slice(0, 2000) });
    let ok = false;
    let deniedCapability: string | undefined;
    try {
      const r = await searchRun.run(runId ?? "", () => callTool(ctx, name, args));
      deniedCapability = r.deniedCapability;
      ok = !r.isError;
      if (ok) r.text += await afterCompaction(ctx, name === "omem_call" ? String((args as { tool?: string })?.tool) : name);
      return r;
    } finally {
      const ms = Date.now() - started;
      if (runId) await addRunEvent(app, runId, "tool-call", { name: label, phase: "end", ms, ok, deniedCapability });
      if (step) await addRunEvent(app, runId!, "tool", { id: step, title: label, kind: "omem", status: ok ? "completed" : "failed" });
      if (ms > 60_000) console.warn(`[omem] 工具 ${label} 用了 ${Math.round(ms / 1000)} 秒${runId ? `（运行 ${runId}）` : ""}`);
    }
  };
  const cloudCaller = async (req: FastifyRequest) => {
    const token = req.headers["x-omem-run-ticket"] ? bearerToken(req) : String(req.headers["x-omem-identity"] ?? bearerToken(req));
    try { return await (await import("../../kernel/identity/login/cloud-identity.ts")).authenticateCloudIdentity(app, token); }
    catch { return undefined; } // The grant's binding check records a failure against this turn.
  };
  server.get("/api/tools", async (req, reply) => dbTurn(async () => {
    if (req.headers["x-omem-run-ticket"] || req.headers.authorization?.startsWith("Bearer oct_")) {
      reply.header("cache-control", "no-store");
      return cloudRequest(app, String(req.headers["x-omem-run-ticket"] ?? bearer(req)), "header", undefined, undefined, await cloudCaller(req));
    }
    return { tools: await (await toolBackend(req)).list() };
  }));
  server.post("/api/tools/:name", async (req, reply) => {
    const { name } = req.params as { name: string };
    if (req.headers["x-omem-run-ticket"] || req.headers.authorization?.startsWith("Bearer oct_")) {
      reply.header("cache-control", "no-store");
      return cloudRequest(app, String(req.headers["x-omem-run-ticket"] ?? bearer(req)), "header", name, req.body, await cloudCaller(req));
    }
    return (await toolBackend(req)).call(name, req.body);
  });
  const signedTool = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
    const { key, name } = req.params as { key: string; name?: string };
    let args: unknown;
    try { args = JSON.parse((req.query as { args?: string }).args ?? "{}"); }
    catch { throw new HttpError(400, "args 需要 JSON 参数对象"); }
    return cloudRequest(app, key, "url", name, args, await cloudCaller(req));
  };
  server.get("/api/tools/turn/:key", (a, b) => dbTurn(() => signedTool(a, b)));
  server.get("/api/tools/turn/:key/:name", (a, b) => dbTurn(() => signedTool(a, b)));
  const mcp = async (req: FastifyRequest, reply: FastifyReply) => {
    const mcpServer = createMcpServer(await toolBackend(req), String(req.headers["user-agent"] ?? "").split("/")[0]);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on("close", () => {
      void transport.close();
      void mcpServer.close();
    });
    await mcpServer.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  };
  server.post("/mcp", mcp);
  server.get("/mcp", async (_req, reply) => reply.status(405).send({ error: "use POST" }));
  server.get("/api/downloads/:source/:ticket/*", { exposeHeadRoute: false, compress: false }, (req, reply) => dbTurn(() => downloadRequest(app, req, reply)));
  // A protected command an agent's process is about to run (agents/command-gate.ts): only from this
  // machine, only with a run's token; a long poll while the approver decides.
  server.post("/api/command-gate", async (req, reply) => {
    const out = await gateCommand(req, reply);
    if (out.decision !== "allow") return out;
    const ctx = await toolContextForToken(app, bearer(req));
    // A recorded run (evals/tape.ts): its wrapper sends what the command printed when it ends.
    const taped = await isTaped(app, ctx?.runId) ? { tape: true } : {};
    // Any other command of a run that may report why one failed: the wrapper says when it fails (command-trouble.ts).
    const watch = !out.report && !out.execution && ctx?.runId && ctx.actor === "agent" && !ctx.view && (!ctx.tools || ctx.tools.has("report_command_trouble")) ? { watch: true } : {};
    // …and also when it succeeds, when a report about this very command waits for proof (command-learning.ts).
    const b = req.body as { command?: string; args?: string[] };
    const watchOk = "watch" in watch && ctx && typeof b.command === "string" && Array.isArray(b.args) &&
      await (await import("../../kernel/agent/commands/command-trouble.ts")).watchSuccess(ctx, b.command, b.args) ? { watchOk: true } : {};
    return { ...out, ...taped, ...watch, ...watchOk };
  });
  server.post("/api/command-gate/failed", async req => {
    const ctx = await gateCaller(req);
    const b = q(z.object({ command: z.string().min(1).max(200), args: z.array(z.string().max(100_000)).max(10_000).default([]), cwd: z.string().max(4000).default(""),
      code: z.number().int(), output: z.string().max(COMMAND_OUTPUT_LIMIT).default("") }), req.body);
    return (await import("../../kernel/agent/commands/command-trouble.ts")).commandFailed(ctx, b);
  });
  server.post("/api/command-gate/tape", { bodyLimit: TAPE_BODY_LIMIT, onRequest: async req => { await gateCaller(req); } }, async req => {
    const ctx = await gateCaller(req);
    const b = q(z.object({ command: z.string().min(1).max(200), args: z.array(z.string().max(100_000)).max(10_000).default([]), code: z.number().int(), stdout: z.string().max(400_000).default(""), stderr: z.string().max(400_000).default(""), files: tapeFilesSchema.optional(), cut: z.boolean().optional(), ms: z.number().int().nonnegative().optional() }), req.body);
    if (ctx.runId && await isTaped(app, ctx.runId)) recordCommand(app, ctx.runId, b);
    return { ok: true };
  });
  const gateCommand = async (req: FastifyRequest, reply: FastifyReply): Promise<{ decision: string } & Record<string, unknown>> => {
    const s = req.raw.socket;
    if (viaProxy(req.raw) || !(loopbackIp(req.ip ?? "") || (!!s.remoteAddress && s.remoteAddress === s.localAddress))) throw new HttpError(403, "命令拦截只接受本机的请求");
    const ctx = await toolContextForToken(app, bearer(req));
    if (!ctx) throw new HttpError(401, "无效的运行令牌（服务重启后，重启前开的 Agent 会话要重新开始）");
    // The wrapper gives up within seconds on a host that says nothing: tell it now that this one is on it (rules, a plugin's judgement, an approval card).
    reply.raw.writeProcessing?.();
    const b = q(z.object({ desktopPort: z.number().int().min(1).max(65535).optional(), stream: z.boolean().optional(), credentialExecution: z.boolean().optional(), retryDenied: z.boolean().optional(), retryUnknown: z.boolean().optional(), command: z.string().min(1).max(200), args: z.array(z.string().max(100_000)).max(10_000).default([]), cwd: z.string().max(4000).default(""), approver: z.string().max(200).optional(), reason: z.string().max(2000).optional() }), req.body);
    sawCommandGate(app, ctx.runId, b.command);
    const burst = gateBurst([ctx.runId ?? digest(bearer(req)), b.command, digest(b.args)].join("\n"));
    if (burst) {
      if (ctx.runId && burst === "first") await addRunEvent(app, ctx.runId, "status", { text: `命令 ${b.command} 一分钟内以同样的参数请求了 60 次以上，疑似进程在循环启动自己，已拒绝。` });
      return { decision: "deny", message: "同一条命令一分钟内重复了 60 次以上，疑似在循环启动自己，omem 拒绝执行。" };
    }
    // No approval or lending during evaluation. Only a declared read-only replay miss can run live.
    if (ctx.view?.tape) {
      const { tape, commandReplay } = ctx.view;
      const token = bearer(req);
      const active = async () => {
        const current = await toolContextForToken(app, token);
        return !s.destroyed && current?.runId === ctx.runId && current?.view === ctx.view;
      };
      const recorded = tape.recordedCommand(b.command, b.args);
      const queried = recorded ? null : await liveCommand(ctx, b, active, () => reply.raw.writeProcessing?.());
      const r = queried ?? recorded ?? tape.missedCommand(b.command, b.args);
      const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
      return { decision: "allow", execution: queried ?? { ...r, stdout: b64(r.stdout), stderr: b64(r.stderr) },
        ...(commandReplay && { restore: { root: commandReplay.root, privateTmp: !!ctx.commandSandbox?.workspace.privateTmp } }),
        ...(queried && { notice: "实时查询：结果可能包含提问之后的数据。" }) };
    }
    const { holder, guestLoan, preApproval, ownerWrite, ...decision } = await commandGate(app, ctx, b, ctx.runId ? undefined : digest(bearer(req)));
    if (decision.decision !== "allow") return decision;
    const notRun = async (message: string) => {
      await preApproval?.finish(message);
      return { decision: "deny", message };
    };
    // The backend's own check between turns (a CLI looking at its plugin sources when it starts): no login is
    // supplied for it and no one is asked to sign in because it failed.
    if (b.credentialExecution && outsideCommandTurn(ctx) && credentialCommand(b.command, b.args)) {
      if (ctx.runId) await addRunEvent(app, ctx.runId, "status", { text: `Agent 后端在两轮之间自己运行了 ${[b.command, ...b.args.slice(0, 2)].join(" ")}，不是这一轮的工作，omem 没有为它提供登录` });
      return notRun("这是 Agent 后端自己在两轮之间运行的命令，不是这一轮的工作，omem 不为它提供登录");
    }
    // The holder approved this call on a card or shared a login for a guest query.
    if (holder) {
      const held = credentialCommand(b.command, b.args);
      if (!held || !b.credentialExecution || !ctx.runId) return notRun("这条命令要用批准人的登录执行，这里没法这样执行");
      reply.raw.writeProcessing?.();
      const token = bearer(req), runId = ctx.runId, controller = new AbortController(), cancel = () => controller.abort();
      const unsubscribe = onToolTokenRevoked(token, cancel);
      s.once("close", cancel);
      const live = async () => !controller.signal.aborted && !s.destroyed && (await toolContextForToken(app, token))?.runId === runId;
      let failure: string | undefined = "未能确认执行结果";
      try {
        const result = await approvedExecution(ctx, held, b.args, holder, live, controller.signal, b.cwd,
          { guestLoan, approvedBy: preApproval?.approvedBy });
        if (result.decision === "deny") {
          failure = result.message;
          return result;
        }
        failure = result.failure;
        return { decision: result.decision, execution: result.execution, notice: result.notice };
      } finally {
        s.off("close", cancel);
        unsubscribe();
        await preApproval?.finish(failure);
      }
    }
    // A turn answering a colleague: the gate allows a declared command only after the owner approved it.
    const allowed = async () => b.stream ? await executionPermit(ctx, bearer(req), b, !!await guestCredential(ctx, b.command, b.args)) : undefined;
    // A rule's run switched to a member who agreed (rules/run-as.ts): declared commands run on their login.
    const registered = app.config.security.protectedCommands.some(c => executableName(c.name) === executableName(b.command));
    const entry = credentialCommand(b.command, b.args);
    const runAs = ctx.runId && (b.credentialExecution || registered) ? await import("../../loops/rules/run-as.ts") : null;
    if (!await assignmentValid(ctx.runId)) return { decision: "deny", message: "账号授权已失效，请先切回自己的身份" };
    const member = runAs?.actingAs(ctx.runId);
    if ((b.retryDenied || b.retryUnknown) && (member || !entry || !b.credentialExecution || !(reportable(ctx) || borrowedAiLogin(ctx))))
      return { decision: "deny", message: "这条命令不能借用别人的登录" };
    if (runAs && member && entry && b.credentialExecution && ctx.runId) {
      const runId = ctx.runId;
      const ruleId = ((await getRun(app, runId)).input as { rule?: { id?: string } }).rule?.id ?? "";
      reply.raw.writeProcessing?.();
      const token = bearer(req), controller = new AbortController(), cancel = () => controller.abort();
      const unsubscribe = onToolTokenRevoked(token, cancel);
      s.once("close", cancel);
      const { operationRules, commandRules } = app.config.security;
      const live = async () => !controller.signal.aborted && !s.destroyed && (await toolContextForToken(app, token))?.runId === runId && runAs.actingAs(runId) === member && await assignmentValid(runId) &&
        operationRules === app.config.security.operationRules && commandRules === app.config.security.commandRules;
      try {
        return await memberExecution({ ...ctx, runId, commandCwd: b.cwd }, entry, b.args, member, ruleId, live, controller.signal, () => runAs.consented(app, ruleId, member));
      } finally { s.off("close", cancel); unsubscribe(); }
    }
    if (registered && (member || (!entry && !sameCommandIdentity(ctx))))
      return { decision: "deny", message: `${await nameForOthers(app, OWNER)}登记的命令只能在发起人自己的账号环境中执行` };
    const reports = reportable(ctx);
    // A member's run on the owner's AI login: a declared command still runs on his own login (or not at all).
    const borrowed = borrowedAiLogin(ctx);
    if (reports || borrowed || ownerFallback(app, ctx)) {
      if (entry && b.credentialExecution) {
        // Extend the wrapper's offline timeout only once the authenticated host answers.
        reply.raw.writeProcessing?.();
        const token = bearer(req), rules = app.config.security.operationRules, legacy = app.config.security.commandRules;
        const controller = new AbortController();
        const cancel = () => controller.abort();
        const unsubscribe = onToolTokenRevoked(token, cancel);
        s.once("close", cancel);
        const live = async () => {
          const current = await toolContextForToken(app, token);
          return !controller.signal.aborted && !s.destroyed && current?.runId === ctx.runId && current?.commandTurn === ctx.commandTurn &&
            rules === app.config.security.operationRules && legacy === app.config.security.commandRules;
        };
        try {
          const loan = await credentialExecution(ctx, entry, b.args, live, controller.signal, !!b.stream, b.cwd, b.retryDenied, b.retryUnknown, ownerWrite);
          if (!await live()) return { decision: "deny", message: "运行或操作规则已变化，请重新执行" };
          if (loan && "decision" in loan && loan.decision === "deny") return { decision: loan.decision, message: loan.message };
          const mode = app.config.credentials.lending;
          const retryRead = mode !== "off" && (mode === "auto" || ctx.userId !== OWNER) && !!await lendResource(ctx, entry, b.args, b.cwd) ||
            ownerFallback(app, ctx) && (await readOnlyCall(ctx, entry, b.args, b.cwd)).read;
          // His own login in the run's executor: the wrapper reports the outcome, which counts as his.
          if (loan && "executor" in loan) return { ...decision, report: true, retryRead, permit: await allowed() };
          const execution = loan && "execution" in loan ? loan.execution : undefined;
          // Nothing ran on his login and the owner fallback did not take it: the agent's environment holds the owner's login.
          if (borrowed && !execution && !(loan && "ownerHome" in loan && loan.ownerHome))
            return { decision: "deny", message: (loan && "notice" in loan && loan.notice) || `这一轮的 AI 借用的是${await nameForOthers(app, OWNER)}的登录，这条命令要用发起人自己的登录，没有执行` };
          // Outcomes are reported only for the requester's own environment (the owner's HOME is not theirs).
          return { ...decision, report: reports, retryRead: reports && retryRead, ...loan, permit: execution ? undefined : await allowed() };
        } finally { s.off("close", cancel); unsubscribe(); }
      }
      if (entry) return borrowed ? { decision: "deny", message: `这一轮的 AI 借用的是${await nameForOthers(app, OWNER)}的登录，这条命令要经 omem 用发起人自己的登录运行` } : { ...decision, report: reports, permit: await allowed() };
    }
    return { ...decision, permit: await allowed() };
  };
  // A request a page is about to send in a browser an agent drives (agents/http-gate.ts): the same
  // callers as the command gate — this machine, a run's token. GET says which requests to ask about.
  const gateCaller = async (req: FastifyRequest) => {
    const s = req.raw.socket;
    if (viaProxy(req.raw) || !(loopbackIp(req.ip ?? "") || (!!s.remoteAddress && s.remoteAddress === s.localAddress))) throw new HttpError(403, "请求拦截只接受本机的请求");
    const ctx = await toolContextForToken(app, bearer(req));
    if (!ctx) throw new HttpError(401, "无效的运行令牌（服务重启后，重启前开的 Agent 会话要重新开始）");
    return ctx;
  };
  server.addContentTypeParser("application/x-omem-stdin", (_req, payload, done) => done(null, payload));
  server.post("/api/command-gate/stream/:permit", async (req, reply) => {
    await gateCaller(req);
    const execute = pendingExecution(bearer(req), (req.params as { permit: string }).permit);
    if (!execute || req.headers["content-type"] !== "application/x-omem-stdin") throw new HttpError(403, "需要本轮未使用的命令授权");
    reply.hijack();
    try { await execute(req.raw, reply.raw); }
    catch (e) {
      if (!reply.raw.headersSent) reply.raw.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      reply.raw.end((e as Error).message);
    }
  });
  server.post("/api/credentials/outcome", async req => {
    const ctx = await gateCaller(req);
    // A borrowed-AI run's sandbox ran the declared command on the requester's login (credential execution).
    if (!ctx.runId || !(reportable(ctx) || borrowedAiLogin(ctx) && ctx.commandSandbox)) throw new HttpError(403, "需要发起人自己账号的本机运行");
    const call = q(outcomeSchema, req.body), requester = beneficiaryFor(ctx);
    // Run by the backend itself between turns: its failure says nothing about anyone's login.
    if (outsideCommandTurn(ctx)) return {};
    const { executionId, ...result } = await credentialOutcome(app, requester, ctx.runId, call);
    const unknownEntry = credentialCommand(call.command, call.args);
    if (unknownEntry && await prepareUnknownRetry({ ...ctx, runId: ctx.runId }, unknownEntry, call.args,
      { execution: { code: call.code, stdout: call.stdout ?? "", stderr: call.stderr ?? Buffer.from(call.output).toString("base64") },
        output: call.output, executionId })) return { ...result, retryUnknown: true };
    if (result.reason !== "denied" || app.config.credentials.lending === "off" || (await import("../../loops/rules/run-as.ts")).actingAs(ctx.runId)) return result;
    const entry = credentialCommand(call.command, call.args);
    if (!entry || !await lendResource(ctx, entry, call.args, call.cwd)) return result;
    return requester === OWNER && app.config.credentials.lending !== "auto"
      ? { ...result, notice: "需要继续查时，可原样再运行一次；omem 会按设置尝试借用有权限的登录。" }
      : { ...result, retryDenied: true };
  });
  server.post("/api/remote/agent-browser", async req => {
    const ctx = await gateCaller(req);
    if (!ctx.browserProfilesRoot || !ctx.runId) throw new HttpError(403, "只有本机受管运行可以登记浏览器");
    const b = q(z.object({ profile: z.string().regex(/^[\p{L}\p{N}_-]{1,40}$/u).or(z.string().regex(loginProfile)), pageId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) }).strict(), req.body);
    const login = loginProfile.test(b.profile);
    if (login && !await ownBrowserRun(ctx)) throw new HttpError(403, "只有成员自己的任务可以打开专用浏览器");
    const { registerAgentBrowser } = await import("../../adapters/remote/browser/agent-browser.ts");
    const viewer = ctx.commandSandbox && (await import("../../kernel/agent/commands/desktop-executor.ts")).desktopViewer(bearer(req), login ? b.profile : undefined);
    if (ctx.commandSandbox && !viewer) throw new HttpError(409, "请先在本轮桌面执行器打开浏览器");
    const token = bearer(req);
    // A profile someone lent to this run (remote/lending.ts) registers under its alias, from its owner's real directory.
    const { lendForAlias, LENT_ROOT } = await import("../../adapters/remote/lending.ts");
    const lend = await lendForAlias(ctx, b.profile);
    const lent = lend && { id: lend.id, lender: lend.lender, mode: lend.mode, dir: lend.dir, launchDir: join(LENT_ROOT, lend.alias) };
    return registerAgentBrowser(app, { ...b, viewer, root: viewer?.login?.root ?? ctx.browserProfilesRoot, userId: ctx.userId, runId: ctx.runId, spaceId: ctx.spaceId,
      onRunEnd: release => onToolTokenRevoked(token, release), ...(lent ? { lent } : {}) });
  });
  server.get("/api/operation-gate/http", async (req) => dbTurn(async () => (await import("../../kernel/agent/commands/http-gate.ts")).httpScope(app, await gateCaller(req))));
  server.post("/api/operation-gate/http", async (req) => {
    const ctx = await gateCaller(req);
    const b = q(z.object({
      method: z.string().min(1).max(20), url: z.string().min(1).max(8192), body: z.string().max(70_000).optional(), bodyTruncated: z.boolean().optional(),
      contentType: z.string().max(200).optional(), page: z.object({ url: z.string().max(8192).optional(), title: z.string().max(500).optional() }).optional(), session: z.string().max(200).optional(),
    }), req.body);
    return (await import("../../kernel/agent/commands/http-gate.ts")).httpGate(app, ctx, b, ctx.runId ? undefined : digest(bearer(req)));
  });
}
