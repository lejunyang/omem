import { enabledModules } from "../kernel/modules/host.ts";
import { modulePublicRoutes, routeKey } from "../auth/routes.ts";
import { noteLiveToolInput } from "../agents/live-progress.ts";
import { groupsSchema, policySchema } from "../core/ai-policy-schema.ts";
import { policyBackends, policyUsage, validatePolicy } from "../agents/ai-policy.ts";
import { classIds, runClasses } from "../agents/run-classes.ts";
import { MAX_ATTACHMENT_BYTES } from "../agents/attachments.ts";
import { embeddingId, modelChange, replaceIndex, retainedIndexPreview } from "../search/embedding-index.ts";
import { testEmbedding, resumeEmbedding } from "../search/embeddings.ts";
import { itemRunSummary } from "../items/places.ts";
import { ruleVisible, ruleSummary } from "../rules/visibility.ts";
import { changedSettings, sectionByPath, sections, settingsPatch, settingsView, ownerSettings, type Section } from "../auth/settings-sections.ts";
import { capabilityAccess, spacesWithCapability, memberCapabilities } from "../auth/capabilities.ts";
import { storedFileReadable } from "../auth/stored-files.ts";
import { itemAccess, itemScope, requireItem, writableParents } from "../items/access.ts";
import { randomUUID as operationId } from "node:crypto";
import { currentRules, digest, enforcedBy, executableName, saveOperationRules } from "../agents/operation-policy.ts";
import { disableRulePack, enableRulePack, listRulePacks } from "../agents/rule-packs.ts";
import { networkInterfacesView, networkPoliciesView, pollNetworkPolicies, refreshNetworkPolicies, stopNetworkPolicies } from "../agents/network-policy.ts";
import { lessonInput, listLessons, saveLesson, removeLesson } from "../agents/code-lessons.ts";
import { ROLE_TOOLS, TOOL_GROUPS } from "../agents/tool-help.ts";
import { skillDisplayTally } from "../agents/replay-skills.ts";
import { outcomeBreakdown } from "../core/notify-outcome.ts";
import { approvalStreak, rungOf } from "../agents/approval-ladder.ts";
import { toolAlwaysApproves } from "../agents/tools.ts";
import { addIgnoreRule } from "../core/notify-lessons.ts";
import { shellToolRuns } from "../agents/doubao-cli.ts";
import { generateWiki } from "../wiki/generate.ts";
import { coverage, uncovered, runCoverage } from "../wiki/coverage.ts";
import { presentHits } from "../search/present.ts";
import { spawnSync } from "node:child_process";
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { symbolRelations } from "../sources/callgraph.ts";
import { agentSpecSchema, splitFrontmatter, deleteSkillFile, listSkillFiles, readSkillFile, saveSkillFile, DEFAULT_SPEC_TOOLS, deleteAgentSpec, deleteSkill, listAgentSpecs, listSkills, readAgentSpec, readRaw, readSkill, saveAgentSpec, setSkillStatus, saveRaw, saveSkill } from "../agents/specs.ts";
import { deletePersonalSkill, listPersonalSkills, mayOwnSkills, PERSONAL_SKILL_LIMITS, readPersonalSkill, readPersonalSkillFile, savePersonalSkill, setPersonalSkillStatus, takeBackSkill } from "../agents/personal-skills.ts";
import { listMcpServers, saveMcpServer, deleteMcpServer } from "../agents/mcp-servers.ts";
import { testMcpServer } from "../agents/mcp-test.ts";
import { customizeRole, followRoleSource, isBuiltinRole, listRoleStates, mergeRole, resetRole, roleTools, saveRoleOverride, setRoleFullAccess, setRoleMcp, setRoleTools } from "../agents/builtin-roles.ts";
import { profileDetail } from "../agents/profiles.ts";
import { cachedProbe, cachedProbeViews } from "../agents/probe.ts";
import { applyProposal, attachSkills, profileExists, rejectProposal } from "../agents/proposals.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join, resolve, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import fastifyCompress from "@fastify/compress";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { applyCodeRun, codeApplyTargets, codeDiffView, codeFolders, codeRunsAt, codeRepos, createBranchReview, discardCodeRun } from "../agents/code.ts";
import { attachPluginStreams, registerHookRoutes, registerPluginRoutes } from "../plugins/http.ts";
import { IDE_BASE, IdeNotReady, attachIdeUpgrade, ensureIdeWeb, ideCli, ideFolder, newIdeSession, proxyIde, detachIdeWeb } from "./ide-web.ts";
import { attachRemoteUpgrade, closeRemote, registerRemoteRoutes } from "../remote/http.ts";
import { attachPreviewUpgrade, registerPreviewRoutes } from "./preview-http.ts";
import { startPreviewPort, stopPreviewPort } from "./preview-open.ts";
import { eventStreamWriter } from "./event-stream.ts";
import { checkProviderEdit, configureTarget, decideProviderWrite, externalView, providerState, syncTarget, targetInput, targetsOf } from "../items/providers.ts";
import { itemProviders } from "../plugins/process-hooks.ts";
import { registerArtifactRoutes } from "./artifact-http.ts";
import { registerBrowserBridge } from "../remote/browser-bridge-http.ts";
import { registerSiteRoutes } from "../mocks/sites.ts";
import { registerTabPlanRoutes } from "../remote/browser-tabs-plan.ts";
import { registerMockAssistRoute } from "../mocks/assist.ts";
import { registerBrowserWatchRoutes } from "../browser/http.ts";
import { registerMockRoutes } from "../mocks/http.ts";
import { registerUiDesignSpecRoutes } from "../uidesign/http.ts";
import { isFigmaPluginChannel, registerFigmaPluginRoutes } from "../uidesign/figma-plugin/http.ts";
import { MockConflict } from "../mocks/store.ts";
import { registerDesignRoutes } from "./design-http.ts";
import { registerAgentAccountRoutes } from "./agent-accounts-http.ts";
import { registerFlowRoutes, itemFlowSummaries } from "../flows/http.ts";
import { registerLongTaskRoutes } from "./long-tasks-http.ts";
import { registerStudyRoutes } from "../studies/http.ts";
import { actCodeGit, codeGitActionSchema, readCodeGit } from "../agents/code-git.ts";
import { branchIndexes, dropWorktreeSpace, indexBranch } from "../agents/worktree-index.ts";
import {
  addSourceNote, applyAttentionRulesToExisting, deleteAttentionRule, LEVEL_LABELS, LEVELS, levelCounts, levelOf, listAttentionRules, NOTE_KINDS, removeSourceNote,
  saveAttentionRule, selectSources, setAttention, setNodeLevel, sourceFilter, sourceNotes, reviewQueue, reviewSourceNote, reviewNodeLevel, reviewLevelAudit,
} from "../sources/attention.ts";
import { defaultBaseRef, fetchBranchAsync, git, isGitRepo, listBranches } from "../core/git.ts";
import { checkoutBranch, cloneRepository, initRepository } from "../core/repositories.ts";
import { ask, conversationMessages, scheduleIngest, scheduleSpaceSync, stalePages, type PageBrief } from "../agents/jobs.ts";
import { createMcpServer } from "../agents/mcp-server.ts";
import { listAgentProfiles, loadRole, profileFor, resolveRunProfile } from "../agents/runner.ts";
import type { RoleName } from "../core/config.ts";
import { frontLane, workingTurn } from "../agents/inbox.ts";
import { addRunEvent, cancelRun, countRuns, runsInLane, createRun, getRun, listRuns, reviewRounds, runAis, queueReason, runEvents, runUser } from "../agents/runs.ts";
import { callTool, contextToolNames, mcpTools, onToolTokenRevoked, outsideCommandTurn, toolContextForToken, toolList } from "../agents/tools.ts";
import type { App, AppEvent } from "../core/app.ts";
import { all, one, run, tx } from "../core/db.ts";
import { clearOperationFact, listOperationFacts, operationEffectSchema, operationFactSchema, operationPluginSchema, setOperationFact } from "../agents/operation-facts.ts";
import { forgetRelayErrors, keyPaused, relayRequest, relayStats } from "../core/ai-relay.ts";
import { aiRateLimitStats } from "../core/ai-rate-limit.ts";
import { useRelayBase } from "../core/ai-relay-addr.ts";
import { protectedCommandsSchema } from "../core/protected-commands.ts";
import { declaredPaths } from "../agents/credential-registry.ts";
import { allProfiles, keyBackendsOf, keyedProfiles, providerFormats, providerModels, legacyCommand, migrateCommands, operationRulesSchema, roleGroups, operationScopeSchema, commandRuleSchema, configSchema, egressSchema, ownSandboxSchema, fullAccessMode, networkPolicySchema, outletSettings, prepareConfigSave, saveConfig } from "../core/config.ts";
import { sameCommandIdentity, executionPermit, pendingExecution } from "../agents/command-executor.ts";
import { approvedExecution, credentialExecution, lendResource, memberExecution, ownerFallback, prepareUnknownRetry, readOnlyCall } from "../agents/credential-execution.ts";
import { borrowedAiLogin, credentialCommand, credentialOutcome, guestCredential, outcomeSchema, reportable } from "../agents/credential-outcome.ts";
import { approverChoices, commandGate, commandGateDir, gateBurst } from "../agents/command-gate.ts";
import { sawCommandGate } from "../agents/command-gate-watch.ts";
import { isTaped, recordCommand } from "../evals/tape.ts";
import { TAPE_BODY_LIMIT, tapeFilesSchema } from "../evals/tape-files.ts";
import { liveCommand } from "../evals/live-command.ts";
import { listNotifications, markRead, notificationHistory } from "../core/notify.ts";
import { deleteIgnoreRule, listIgnoreRules } from "../core/notify-lessons.ts";
import { defaultSchedule, listSchedules, nextRuns, rezoneScheduler, scheduleLabels, triggerSchedule, upsertSchedule } from "../core/scheduler.ts";
import { asksBackfillConfig, pendingAsks } from "../search/asks-backfill.ts";
import { businessOf, createSpace, deleteSpace, findSpace, getSpace, listSpaces, spaceContent, relatedSpaces, relateSpaces, setSpaceParent, spaceFamily, unrelateSpaces, updateSpace } from "../core/spaces.ts";
import { COMMAND_OUTPUT_LIMIT, HttpError, slugify, useProcessZone, validZone } from "../core/util.ts";
import { loopbackIp, trustedLocal, viaProxy } from "./origin.ts";
import { listenSecure, type SecureListener } from "./secure.ts";
import { AUTH_LIMITED, AUTH_PUBLIC, bearerToken, registerAuthRoutes, resolveAuth, type RequestAuth } from "../auth/http.ts";
import { cloudRequest, cloudUsage, revokeCloud, holdCloudGrants, registerCloudLifecycle } from "../agents/cloud-tools.ts";
import { registerRunGitRoutes, RUN_GIT_ROUTE } from "../agents/run-git-http.ts";
import { cleanStaleRunGit, closeAllRunGit } from "../agents/run-git.ts";
import { cloudBackendStatus, cloudAddress, cloudAddressHint, checkCloudAddress, confirmProbe, probeCloud, probeReceipt } from "../agents/cloud-probe.ts";
import { externalCaller, externalToolBackend } from "../auth/external-tools.ts";
import { checkBearer } from "../auth/authenticators.ts";
import { checkRoute, requestReviewAudience } from "../auth/routes.ts";
import { restrictedSourceFilter, hiddenSourceIds, sourceReadable, hitFilter, setVisibility, sourceVisible, viewersOf, visibleHits } from "../auth/visibility.ts";
import { registerFederationRoutes } from "../core/federation-http.ts";
import { registerWorkHoursRoutes } from "../core/work-hours-http.ts";
import { registerCodeIndexRoutes } from "../sources/code-index-http.ts";
import { audit, can, canAccessRun, runAudience, canReadRun, globalPerms, isOwner, requirePerm, runReadableSpaces, spacesWith } from "../auth/permissions.ts";
import { readerAccessNow } from "../auth/chat-readers.ts";
import { ACP_PATH, closeAcpServing, serveAcp, toolRelay } from "../core/peer-acp.ts";
import { listShares, readShare, revokeShare } from "../core/shares.ts";
import { accessibleSpaces, addMember, canWrite, findUser, getUser, nameForOthers, OWNER, personalSpaceId, scopeFor, userForToken, userName, wordingForOthers } from "../core/users.ts";
import { browserContext, browserContextSchema } from "../search/browser-context.ts";
import { getGoal, goalSummary, listGoals, upsertGoal } from "../learn/goals.ts";
import { runWrites, visibleRunEvent, writeVisible } from "../agents/run-writes.ts";
import { createCard, dueCards, listCards, reviewCard, studyStats, updateCard } from "../learn/cards.ts";
import { refExcerpt } from "../items/evidence.ts";
import { getItem, ITEM_KINDS, itemEvents, listItems, upsertItem } from "../items/store.ts";
import { queueCodeWork } from "../agents/code-delegate.ts";
import { addMaterials, itemsOfRun, materialViews, removeMaterials, workItem, type MaterialView } from "../items/materials.ts";
import { getMemory, listMemories, memoryHistory, memoryTags, remember, retract, supersede, updateMemoryText } from "../memory/store.ts";
import { memoryQualityStats, recentRejections } from "../memory/quality.ts";
import { ensureFolder, listFolders, moveMemories, normalizeFolder, relocateFolder, removeFolder, unfiledCount } from "../memory/folders.ts";
import { search } from "../search/search.ts";
import { searchProviderStatus } from "../search/providers.ts";
import { testReranker, rerankStatus } from "../search/rerank.ts";
import { modelSource } from "../search/local-models.ts";
import { searchRun } from "../search/trace.ts";
import { closeReadProcess } from "../search/read-process.ts";
import { stopSpawner } from "../core/spawner.ts";
import { importFile, importText, importUrl } from "../sources/import.ts";
import { readRunFile, type RunFile } from "../agents/run-file.ts";
import { deleteSource, getSource, listSourcePaths, listSources, readSource, resolveSourceUris, sourceOutline } from "../sources/store.ts";
import { anchorsOf, anchorSummary, citeView, holderCiteList } from "../sources/cite-anchors.ts";
import { MAX_INPUT, parserList, kindList, checkKind } from "../plugins/formats.ts";
import { APPEND_ONLY, pageExists, deletePage, listPages, movePages, pageContext, pageVersion, readPage, replacePageAsks, spaceGuide, staleDetail, syncWiki, wikiNav, writePage, writeSpaceGuide } from "../wiki/store.ts";
import { upkeepStatus } from "../wiki/upkeep.ts";
import { mark } from "../core/loop-monitor.ts";
import { CATEGORY_KINDS, categoryStatus, decisionStatus, decisionStatuses, findAnthropicUrl, inheritedKeyVars, keyHint, keyOf, MODEL_CACHE_MS, type ModelField, modelChoices, readKeys, noteModelAccess, readModelCache, refreshModels, setKey, testProvider, tryBackendModel } from "../core/ai-keys.ts";

/** GET /api/share/<token>: exactly this, no query, no other path under it. */
const SHARE_ROUTE = /^\/api\/share\/[A-Za-z0-9_-]{43}$/;

const here = dirname(fileURLToPath(import.meta.url));
function webDist() {
  for (const c of [resolve(here, "../../web/dist"), resolve(here, "../../../web/dist")]) if (existsSync(join(c, "index.html"))) return c;
  return null;
}

const q = <T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> => {
  const r = schema.safeParse(value ?? {});
  if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return r.data;
};

const bearer = bearerToken;
/** `METHOD /path` of every /api route registered so far. */
export const registeredRoutes = new Set<string>();

/** Agents' calls to omem's tools being answered now: a restart lets them finish first (drainToolCalls). */
let toolCallsInFlight = 0;
const TOOL_CALL = /^\/(?:mcp|api\/(?:tools|command-gate|operation-gate))(?:\/|\?|$)/;
/**
 * Wait (at most `ms`) for the tool calls omem is answering to finish. On a restart the agents that live
 * on (agents/hosted.ts) already hold their new calls; this lets the ones in progress come back to them.
 */
export async function drainToolCalls(ms: number) {
  const until = Date.now() + ms;
  while (toolCallsInFlight > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  return toolCallsInFlight;
}

export async function startServer(app: App, opts: { port?: number; host?: string; quiet?: boolean; secure?: boolean } = {}) {
  (await import("../agents/command-learning.ts")).cancelPluginChangeAsks(app);
  registerCloudLifecycle(app);
  await cleanStaleRunGit(app);
  const server = Fastify({ logger: false, bodyLimit: 50 * 1024 * 1024 });
  server.addHook("onRequest", async (req, reply) => {
    if (!TOOL_CALL.test(req.url)) return;
    toolCallsInFlight++;
    // A response's close: sent in full, or the caller went away.
    reply.raw.once("close", () => { toolCallsInFlight--; });
  });
  let secure: SecureListener | null = null;
  // The preview port (server/preview-open.ts): previews opened by path, beside omem's own port.
  let previewPort: import("node:http").Server | null = null;
  let stopPreviewMock: (() => void) | undefined;
  // Each preview's own port (server/preview-direct.ts, `preview.ports`).
  let directPorts: import("./preview-direct.ts").DirectPorts | null = null;
  server.addHook("onClose", async () => {
    holdCloudGrants(app);
    await closeAllRunGit(app, true);
    const s = secure;
    secure = null;
    await s?.close();
    const pv = previewPort;
    previewPort = null;
    await stopPreviewPort(pv);
    const dp = directPorts;
    directPorts = null;
    await dp?.stop();
    stopPreviewMock?.();
  });
  // Every API route, for test/route-perms.test.ts: each must say what it needs (src/auth/routes.ts).
  server.addHook("onRoute", (r) => {
    if (r.url.startsWith("/api/")) for (const m of [r.method].flat()) registeredRoutes.add(`${m} ${r.url}`);
  });
  await server.register(fastifyCompress, { encodings: ["gzip"], threshold: 1024, globalDecompression: false });
  server.addHook("onClose", async () => {
    stopNetworkPolicies(app);
    closeReadProcess(app);
    stopSpawner();
    const { releaseBackgroundSessions } = await import("../agents/background-sessions.ts");
    await releaseBackgroundSessions(app);
    const { stopSessionCleanup } = await import("../agents/session-cleanup.ts");
    await stopSessionCleanup(app);
  });
  await server.register(fastifyMultipart, { limits: { fileSize: MAX_INPUT } });

  server.setErrorHandler((error: Error & { statusCode?: number; status?: number }, req, reply) => {
    const status = error instanceof HttpError ? error.status : (error.statusCode ?? 500);
    if (status >= 500) console.error(error);
    // A member reading a refusal: “本人” there is the owner, by name.
    const message = error instanceof HttpError && (req as { userId?: string }).userId !== OWNER ? wordingForOthers(app, error.message) : error.message;
    reply.status(status).send({ error: message, ...(error instanceof MockConflict ? { revision: error.revision } : {}) });
  });

  // API auth (src/auth/http.ts): a token, a login session, or this machine (the owner, unless a
  // token is configured). What each route needs is in src/auth/routes.ts, checked once the body is
  // parsed (some rules find the space in it).
  server.decorateRequest("userId", "owner");
  server.addHook("onRequest", async (req, reply) => {
    const route = req.routeOptions.url;
    mark(`${req.method} ${route ?? req.url.split("?")[0]}`);
    if (route === RUN_GIT_ROUTE) return; // Run credentials only, including Basic; never a login session.
    if (route?.startsWith("/api/hooks/")) return;
    // omem's Figma plugin: its own token only, never a login session (uidesign/figma-plugin/http.ts).
    if (isFigmaPluginChannel(route)) return;
    if (modulePublicRoutes.has(routeKey(req)) || modulePublicRoutes.has(`* ${route}`)) return;
    const token = bearer(req);
    if (typeof token === "string" && token.startsWith("oct_") && !(req.headers.authorization?.startsWith("Bearer oct_") &&
      ((req.method === "GET" && route === "/api/tools") || (req.method === "POST" && route === "/api/tools/:name"))))
      throw new HttpError(403, "云端凭据只能用于 GET /api/tools（看工具和参数）和 POST /api/tools/<工具名>（正文是 JSON 参数），请求头 Authorization: Bearer <凭据>");
    if (req.routeOptions.url === "/api/cloud-tools/challenge/:nonce" || req.routeOptions.url === "/api/auth/whoami") return;
    // Tool routes check their own (per-run) token.
    // So does the code change notification (its hook token, sources/code-index-http.ts).
    if (req.routeOptions.url === "/api/credentials/outcome" || req.routeOptions.url === "/api/remote/agent-browser") return; // Authenticated by gateCaller.
    // The API-key relay checks its own per-backend token (core/ai-relay.ts).
    if (!req.url.startsWith("/api/") || /^\/api\/(tools|command-gate|operation-gate|code-index\/notify|hooks|ai\/relay)(\/|\?|$)/.test(req.url)) return;
    // A credential omem did not issue: an authenticator plugin checks it first (src/auth/authenticators.ts).
    await checkBearer(app, bearerToken(req));
    // The one read without a token: a share link (core/shares.ts) carries its own, and the route
    // returns only the snapshot that share holds.
    if (req.method === "GET" && SHARE_ROUTE.test(req.url)) return;
    // A run artifact's file: its URL carries its key (a report page's own files come without a cookie).
    if ((req.method === "GET" || req.method === "HEAD") && /^\/api\/artifacts\/[a-z0-9]+\.[\w-]+\//.test(req.url)) return;
    // Logging in has to work before there is anyone; those routes look themselves.
    if (AUTH_PUBLIC.test(req.url)) return;
    const auth = resolveAuth(app, req);
    if (!auth) return void reply.status(401).send({ error: app.config.auth.enabled ? "请先登录" : "需要访问令牌", login: app.config.auth.enabled });
    const r = req as FastifyRequest & { userId: string; auth: RequestAuth };
    r.userId = auth.userId;
    r.auth = auth;
    const u = findUser(app, auth.userId);
    if ((u?.status === "pending" || auth.restricted) && !AUTH_LIMITED.test(req.url))
      return void reply.status(403).send({ error: u?.status === "pending" ? "账号还在等 omem 的主人批准" : "请先绑定主要登录方", code: u?.status === "pending" ? "pending" : "restricted" });
  });
  server.addHook("preHandler", async (req) => {
    const r = req as FastifyRequest & { auth?: RequestAuth; userId: string };
    if (!r.auth || !req.url.startsWith("/api/")) return;
    if (!req.routeOptions.url?.startsWith("/api/")) throw new HttpError(404, "not found");
    await checkRoute(app, req, r.userId);
  });
  const who = (req: FastifyRequest) => (req as FastifyRequest & { userId?: string }).userId ?? OWNER;
  const authOf = (req: FastifyRequest) => (req as FastifyRequest & { auth?: RequestAuth }).auth ?? null;
  registerAuthRoutes(server, app, who, authOf);
  server.get("/api/modules", async () => enabledModules().map(({ id, label, description }) => ({ id, label, description })));
  server.post("/api/auth/whoami", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const body = z.object({ probe: z.string().uuid().optional() }).parse(req.body ?? {});
    return (await import("../auth/cloud-identity.ts")).cloudWhoami(app, bearerToken(req), body.probe);
  });
  registerFederationRoutes(server, app, who);
  registerCodeIndexRoutes(server, app, who);
  registerWorkHoursRoutes(server, app);
  (await import("../web/routes.ts")).registerWebRoutes(server, app, who);
  registerRunGitRoutes(server, app);
  // Plugin callbacks from outside (plugins/hooks.ts): the secret in the path, no login.
  await registerHookRoutes(server, app);

  // ------------------------------------------------------------------- shares
  server.get("/api/share/:token", async (req, reply) => {
    reply.header("cache-control", "no-store").header("x-robots-tag", "noindex").header("referrer-policy", "no-referrer");
    const share = readShare(app, (req.params as { token: string }).token);
    if (!share) return reply.status(404).send({ error: "这个分享链接无效、已撤销或已过期" });
    return { ...share, timezone: app.config.timezone };
  });
  server.get("/api/shares", async (req) => ({ shares: listShares(app, who(req)), webUrl: !!app.config.webUrl?.trim(), expiryDays: app.config.shares.expiryDays }));
  server.delete("/api/shares/:id", async (req) => {
    revokeShare(app, (req.params as { id: string }).id, who(req));
    return { ok: true };
  });
  server.get("/api/me/sessions/settings", async req => (await import("../agents/turn-others.ts")).sessionOthersSettings(app, who(req)));
  server.put("/api/me/sessions/settings", async req => (await import("../agents/turn-others.ts")).saveSessionOthers(app, who(req), req.body));

  server.get("/api/me", async (req) => {
    const u = getUser(app, who(req));
    // What the page may offer: global permissions, and the spaces this person writes or manages.
    const { caps, spaceCaps, ownSpaceCaps } = memberCapabilities(app, u.id);
    const { memberTelemetry } = await import("../plugins/telemetry-members.ts");
    // Built-in modules that are off here (kernel/modules): the page hides their entries.
    const modulesOff = (await import("../kernel/modules/host.ts")).disabledModuleIds();
    return { ...u, modulesOff, telemetry: memberTelemetry(app, u.id), ownerName: nameForOthers(app, OWNER), caps, spaceCaps, ownSpaceCaps, spaces: accessibleSpaces(app, u.id), perms: globalPerms(app, u.id), writes: spacesWith(app, u.id, "memory.write"), wiki: spacesWith(app, u.id, "wiki.write"), manages: spacesWith(app, u.id, "space.manage"), via: authOf(req)?.via ?? "local", restricted: !!authOf(req)?.restricted, timezone: app.config.timezone };
  });

  server.route({ method: ["GET", "POST"], url: "/api/cloud-tools/challenge/:nonce", handler: async (req, reply) => {
    reply.header("cache-control", "no-store");
    const query = (req.query as { args?: string }).args;
    let args = req.body;
    if (req.method === "GET" && query) {
      try { args = JSON.parse(query); } catch { throw new HttpError(400, "args 需要 JSON 参数对象"); }
    }
    return probeReceipt(app, (req.params as { nonce: string }).nonce, req.method, req.headers.authorization, args);
  } });
  server.get("/api/cloud-tools", async req => {
    const url = cloudAddress(app);
    let addressError = url ? null : cloudAddressHint(app);
    if (url) await checkCloudAddress(app, url).catch(e => { addressError = e.message; });
    return { ...app.config.agents.cloudTools, ...cloudUsage(app), url, addressError,
      profiles: cloudBackendStatus(app, (req.query as { userId?: string }).userId ?? who(req)) };
  });
  server.post("/api/cloud-tools/revoke", async () => ({ revoked: revokeCloud(app) }));
  // Who has authorized 豆包云端 AI, and asking those who have not (agents/doubao-members.ts).
  server.get("/api/cloud-tools/members", async () => ({ members: (await import("../agents/doubao-members.ts")).doubaoMembers(app) }));
  server.post("/api/cloud-tools/members/ask", async req => {
    const { userIds } = z.object({ userIds: z.array(z.string()).max(500).optional() }).strict().parse(req.body ?? {});
    return (await import("../agents/doubao-members.ts")).askDoubaoMembers(app, who(req), userIds);
  });
  server.post("/api/cloud-tools/probe", async req => {
    const body = z.object({ backend: z.string(), userId: z.string().optional() }).parse(req.body);
    return probeCloud(app, body.backend, undefined, body.userId ?? who(req));
  });
  server.post("/api/cloud-tools/probe/confirm", async req => {
    const { backend, id, userId } = z.object({ backend: z.string(), id: z.string(), userId: z.string().optional() }).parse(req.body);
    return confirmProbe(app, backend, id, userId ?? who(req), who(req));
  });
  server.get("/api/me/cloud-tools", async req => ({ profiles: cloudBackendStatus(app, who(req)) }));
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
    const ctx = toolContextForToken(app, bearer(req));
    if (!ctx) {
      // Someone's own Agent on their own computer, with their credential (docs/v2/remote-clients.md).
      await checkBearer(app, bearer(req));
      const caller = externalCaller(app, req);
      if (caller) return externalToolBackend(app, caller);
      if (!bearer(req).startsWith("ot_")) throw new HttpError(401, bearer(req) ? "凭据无效或已过期（API 令牌被撤销，或 JWT 过期、没有对应的鉴权插件）" : "需要凭据：Authorization: Bearer <令牌>");
      // Tokens live in memory: an agent session kept across a restart still holds the old one.
      console.warn(`[omem] 工具调用被拒：令牌无效（${req.method} ${req.url}；常见于服务重启前开的 Agent 会话）`);
      throw new HttpError(401, "无效的工具令牌");
    }
    return { list: async () => mcpTools(contextToolNames(ctx)), call: (name: string, args: unknown) => tracedCall(ctx, name, args) };
  };
  /**
   * Each call an agent makes from outside the process is recorded on its run when it arrives and
   * when it returns (`tool-call`), so a call the agent shows as hanging can be told apart: never
   * reached omem (no start), stuck in omem (start, no end), or slow to get back (both, short).
   */
  const tracedCall = async (ctx: NonNullable<ReturnType<typeof toolContextForToken>>, name: string, args: unknown) => {
    const label = name === "omem_call" ? `omem_call → ${String((args as { tool?: unknown } | null)?.tool ?? "")}` : name;
    const runId = ctx.runId && one(app.db, "select 1 from runs where id = ?", ctx.runId) ? ctx.runId : null;
    const started = Date.now();
    if (runId) {
      noteLiveToolInput(app, runId, label, name === "omem_call" ? (args as { args?: unknown })?.args : args);
      addRunEvent(app, runId, "tool-call", { name: label, phase: "start" });
    }
    // A backend that shows nothing of its own work (the Doubao CLI): its omem calls are its steps.
    const step = runId && shellToolRuns.has(runId) ? `omem-${started}-${Math.random().toString(36).slice(2, 8)}` : null;
    if (step) addRunEvent(app, runId!, "tool", { id: step, title: label, kind: "omem", status: "in_progress", input: JSON.stringify(args ?? {}).slice(0, 2000) });
    let ok = false;
    let deniedCapability: string | undefined;
    try {
      const r = await searchRun.run(runId ?? "", () => callTool(ctx, name, args));
      deniedCapability = r.deniedCapability;
      ok = !r.isError;
      return r;
    } finally {
      const ms = Date.now() - started;
      if (runId) addRunEvent(app, runId, "tool-call", { name: label, phase: "end", ms, ok, deniedCapability });
      if (step) addRunEvent(app, runId!, "tool", { id: step, title: label, kind: "omem", status: ok ? "completed" : "failed" });
      if (ms > 60_000) console.warn(`[omem] 工具 ${label} 用了 ${Math.round(ms / 1000)} 秒${runId ? `（运行 ${runId}）` : ""}`);
    }
  };
  const cloudCaller = async (req: FastifyRequest) => {
    const token = req.headers["x-omem-run-ticket"] ? bearerToken(req) : String(req.headers["x-omem-identity"] ?? bearerToken(req));
    try { return await (await import("../auth/cloud-identity.ts")).authenticateCloudIdentity(app, token); }
    catch { return undefined; } // The grant's binding check records a failure against this turn.
  };
  server.get("/api/tools", async (req, reply) => {
    if (req.headers["x-omem-run-ticket"] || req.headers.authorization?.startsWith("Bearer oct_")) {
      reply.header("cache-control", "no-store");
      return cloudRequest(app, String(req.headers["x-omem-run-ticket"] ?? bearer(req)), "header", undefined, undefined, await cloudCaller(req));
    }
    return { tools: await (await toolBackend(req)).list() };
  });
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
  server.get("/api/tools/turn/:key", signedTool);
  server.get("/api/tools/turn/:key/:name", signedTool);
  const mcp = async (req: FastifyRequest, reply: FastifyReply) => {
    const mcpServer = createMcpServer(await toolBackend(req));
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
  // A protected command an agent's process is about to run (agents/command-gate.ts): only from this
  // machine, only with a run's token; a long poll while the approver decides.
  server.post("/api/command-gate", async (req, reply) => {
    const out = await gateCommand(req, reply);
    if (out.decision !== "allow") return out;
    const ctx = toolContextForToken(app, bearer(req));
    // A recorded run (evals/tape.ts): its wrapper sends what the command printed when it ends.
    const taped = isTaped(app, ctx?.runId) ? { tape: true } : {};
    // Any other command of a run that may report why one failed: the wrapper says when it fails (command-trouble.ts).
    const watch = !out.report && !out.execution && ctx?.runId && ctx.actor === "agent" && !ctx.view && (!ctx.tools || ctx.tools.has("report_command_trouble")) ? { watch: true } : {};
    // …and also when it succeeds, when a report about this very command waits for proof (command-learning.ts).
    const b = req.body as { command?: string; args?: string[] };
    const watchOk = "watch" in watch && ctx && typeof b.command === "string" && Array.isArray(b.args) &&
      (await import("../agents/command-trouble.ts")).watchSuccess(ctx, b.command, b.args) ? { watchOk: true } : {};
    return { ...out, ...taped, ...watch, ...watchOk };
  });
  server.post("/api/command-gate/failed", async req => {
    const ctx = gateCaller(req);
    const b = q(z.object({ command: z.string().min(1).max(200), args: z.array(z.string().max(100_000)).max(10_000).default([]), cwd: z.string().max(4000).default(""),
      code: z.number().int(), output: z.string().max(COMMAND_OUTPUT_LIMIT).default("") }), req.body);
    return (await import("../agents/command-trouble.ts")).commandFailed(ctx, b);
  });
  server.post("/api/command-gate/tape", { bodyLimit: TAPE_BODY_LIMIT, onRequest: async req => { gateCaller(req); } }, async req => {
    const ctx = gateCaller(req);
    const b = q(z.object({ command: z.string().min(1).max(200), args: z.array(z.string().max(100_000)).max(10_000).default([]), code: z.number().int(), stdout: z.string().max(400_000).default(""), stderr: z.string().max(400_000).default(""), files: tapeFilesSchema.optional(), cut: z.boolean().optional(), ms: z.number().int().nonnegative().optional() }), req.body);
    if (isTaped(app, ctx.runId)) recordCommand(app, ctx.runId, b);
    return { ok: true };
  });
  const gateCommand = async (req: FastifyRequest, reply: FastifyReply): Promise<{ decision: string } & Record<string, unknown>> => {
    const s = req.raw.socket;
    if (viaProxy(req.raw) || !(loopbackIp(req.ip ?? "") || (!!s.remoteAddress && s.remoteAddress === s.localAddress))) throw new HttpError(403, "命令拦截只接受本机的请求");
    const ctx = toolContextForToken(app, bearer(req));
    if (!ctx) throw new HttpError(401, "无效的运行令牌（服务重启后，重启前开的 Agent 会话要重新开始）");
    // The wrapper gives up within seconds on a host that says nothing: tell it now that this one is on it (rules, a plugin's judgement, an approval card).
    reply.raw.writeProcessing?.();
    const b = q(z.object({ desktopPort: z.number().int().min(1).max(65535).optional(), stream: z.boolean().optional(), credentialExecution: z.boolean().optional(), retryDenied: z.boolean().optional(), retryUnknown: z.boolean().optional(), command: z.string().min(1).max(200), args: z.array(z.string().max(100_000)).max(10_000).default([]), cwd: z.string().max(4000).default(""), approver: z.string().max(200).optional(), reason: z.string().max(2000).optional() }), req.body);
    sawCommandGate(app, ctx.runId, b.command);
    const burst = gateBurst([ctx.runId ?? digest(bearer(req)), b.command, digest(b.args)].join("\n"));
    if (burst) {
      if (ctx.runId && burst === "first") addRunEvent(app, ctx.runId, "status", { text: `命令 ${b.command} 一分钟内以同样的参数请求了 60 次以上，疑似进程在循环启动自己，已拒绝。` });
      return { decision: "deny", message: "同一条命令一分钟内重复了 60 次以上，疑似在循环启动自己，omem 拒绝执行。" };
    }
    // No approval or lending during evaluation. Only a declared read-only replay miss can run live.
    if (ctx.view?.tape) {
      const { tape, commandReplay } = ctx.view;
      const token = bearer(req);
      const active = () => {
        const current = toolContextForToken(app, token);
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
    const { holder, ...decision } = await commandGate(app, ctx, b, ctx.runId ? undefined : digest(bearer(req)));
    if (decision.decision !== "allow") return decision;
    // The backend's own check between turns (a CLI looking at its plugin sources when it starts): no login is
    // supplied for it and no one is asked to sign in because it failed.
    if (b.credentialExecution && outsideCommandTurn(ctx) && credentialCommand(b.command, b.args)) {
      if (ctx.runId) addRunEvent(app, ctx.runId, "status", { text: `Agent 后端在两轮之间自己运行了 ${[b.command, ...b.args.slice(0, 2)].join(" ")}，不是这一轮的工作，omem 没有为它提供登录` });
      return { decision: "deny", message: "这是 Agent 后端自己在两轮之间运行的命令，不是这一轮的工作，omem 不为它提供登录" };
    }
    // Approved on a card in the business chat by someone else who holds a login for it: it runs on his login here.
    if (holder) {
      const held = credentialCommand(b.command, b.args);
      if (!held || !b.credentialExecution || !ctx.runId) return { decision: "deny", message: "这条命令要用批准人的登录执行，这里没法这样执行" };
      reply.raw.writeProcessing?.();
      const token = bearer(req), runId = ctx.runId, controller = new AbortController(), cancel = () => controller.abort();
      const unsubscribe = onToolTokenRevoked(token, cancel);
      s.once("close", cancel);
      const live = () => !controller.signal.aborted && !s.destroyed && toolContextForToken(app, token)?.runId === runId;
      try {
        return await approvedExecution(ctx, held, b.args, holder, live, controller.signal, b.cwd);
      } finally { s.off("close", cancel); unsubscribe(); }
    }
    // A turn answering a colleague: the gate allows a declared command only after the owner approved it.
    const allowed = () => b.stream ? executionPermit(ctx, bearer(req), b, !!guestCredential(ctx, b.command, b.args)) : undefined;
    // A rule's run switched to a member who agreed (rules/run-as.ts): declared commands run on their login.
    const registered = app.config.security.protectedCommands.some(c => executableName(c.name) === executableName(b.command));
    const entry = credentialCommand(b.command, b.args);
    const runAs = ctx.runId && (b.credentialExecution || registered) ? await import("../rules/run-as.ts") : null;
    const member = runAs?.actingAs(ctx.runId);
    if ((b.retryDenied || b.retryUnknown) && (member || !entry || !b.credentialExecution || !(reportable(ctx) || borrowedAiLogin(ctx))))
      return { decision: "deny", message: "这条命令不能借用别人的登录" };
    if (runAs && member && entry && b.credentialExecution && ctx.runId) {
      const runId = ctx.runId;
      const ruleId = (getRun(app, runId).input as { rule?: { id?: string } }).rule?.id ?? "";
      reply.raw.writeProcessing?.();
      const token = bearer(req), controller = new AbortController(), cancel = () => controller.abort();
      const unsubscribe = onToolTokenRevoked(token, cancel);
      s.once("close", cancel);
      const live = () => !controller.signal.aborted && !s.destroyed && toolContextForToken(app, token)?.runId === runId && runAs.actingAs(runId) === member;
      try {
        return await memberExecution({ ...ctx, runId }, entry, b.args, member, ruleId, live, controller.signal, () => runAs.consented(app, ruleId, member));
      } finally { s.off("close", cancel); unsubscribe(); }
    }
    if (registered && (member || (!entry && !sameCommandIdentity(ctx))))
      return { decision: "deny", message: `${nameForOthers(app, OWNER)}登记的命令只能在发起人自己的账号环境中执行` };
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
        const live = () => {
          const current = toolContextForToken(app, token);
          return !controller.signal.aborted && !s.destroyed && current?.runId === ctx.runId && current?.commandTurn === ctx.commandTurn &&
            rules === app.config.security.operationRules && legacy === app.config.security.commandRules;
        };
        try {
          const loan = await credentialExecution(ctx, entry, b.args, live, controller.signal, !!b.stream, b.cwd, b.retryDenied, b.retryUnknown);
          if (!live()) return { decision: "deny", message: "运行或操作规则已变化，请重新执行" };
          if (loan && "decision" in loan && loan.decision === "deny") return { decision: loan.decision, message: loan.message };
          const retryRead = (ctx.userId ?? OWNER) !== OWNER && (app.config.credentials.lending !== "off" && !!await lendResource(ctx, entry, b.args, b.cwd) ||
            ownerFallback(app, ctx) && (await readOnlyCall(ctx, entry, b.args, b.cwd)).read);
          // His own login in the run's executor: the wrapper reports the outcome, which counts as his.
          if (loan && "executor" in loan) return { ...decision, report: true, retryRead, permit: allowed() };
          const execution = loan && "execution" in loan ? loan.execution : undefined;
          // Nothing ran on his login and the owner fallback did not take it: the agent's environment holds the owner's login.
          if (borrowed && !execution && !(loan && "ownerHome" in loan && loan.ownerHome))
            return { decision: "deny", message: (loan && "notice" in loan && loan.notice) || `这一轮的 AI 借用的是${nameForOthers(app, OWNER)}的登录，这条命令要用发起人自己的登录，没有执行` };
          // Outcomes are reported only for the requester's own environment (the owner's HOME is not theirs).
          return { ...decision, report: reports, retryRead: reports && retryRead, ...loan, permit: execution ? undefined : allowed() };
        } finally { s.off("close", cancel); unsubscribe(); }
      }
      if (entry) return borrowed ? { decision: "deny", message: `这一轮的 AI 借用的是${nameForOthers(app, OWNER)}的登录，这条命令要经 omem 用发起人自己的登录运行` } : { ...decision, report: reports, permit: allowed() };
    }
    return { ...decision, permit: allowed() };
  };
  // A request a page is about to send in a browser an agent drives (agents/http-gate.ts): the same
  // callers as the command gate — this machine, a run's token. GET says which requests to ask about.
  const gateCaller = (req: FastifyRequest) => {
    const s = req.raw.socket;
    if (viaProxy(req.raw) || !(loopbackIp(req.ip ?? "") || (!!s.remoteAddress && s.remoteAddress === s.localAddress))) throw new HttpError(403, "请求拦截只接受本机的请求");
    const ctx = toolContextForToken(app, bearer(req));
    if (!ctx) throw new HttpError(401, "无效的运行令牌（服务重启后，重启前开的 Agent 会话要重新开始）");
    return ctx;
  };
  server.addContentTypeParser("application/x-omem-stdin", (_req, payload, done) => done(null, payload));
  server.post("/api/command-gate/stream/:permit", async (req, reply) => {
    gateCaller(req);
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
    const ctx = gateCaller(req);
    // A borrowed-AI run's sandbox ran the declared command on the requester's login (credential execution).
    if (!ctx.runId || !(reportable(ctx) || borrowedAiLogin(ctx) && ctx.commandSandbox)) throw new HttpError(403, "需要发起人自己账号的本机运行");
    const call = q(outcomeSchema, req.body), requester = ctx.userId ?? OWNER;
    // Run by the backend itself between turns: its failure says nothing about anyone's login.
    if (outsideCommandTurn(ctx)) return {};
    const result = await credentialOutcome(app, requester, ctx.runId, call);
    const unknownEntry = credentialCommand(call.command, call.args);
    if (unknownEntry && await prepareUnknownRetry({ ...ctx, runId: ctx.runId }, unknownEntry, call.args,
      { execution: { code: call.code, stdout: call.stdout ?? "", stderr: call.stderr ?? Buffer.from(call.output).toString("base64") },
        output: call.output, unrecognized: result.unrecognized })) return { ...result, retryUnknown: true };
    if (result.reason !== "denied" || app.config.credentials.lending === "off" || (await import("../rules/run-as.ts")).actingAs(ctx.runId)) return result;
    const entry = credentialCommand(call.command, call.args);
    if (!entry || !await lendResource(ctx, entry, call.args, call.cwd)) return result;
    return requester === OWNER
      ? { ...result, notice: "需要继续查时，可原样再运行一次；omem 会按设置尝试借用有权限的登录。" }
      : { ...result, retryDenied: true };
  });
  server.post("/api/remote/agent-browser", async req => {
    const ctx = gateCaller(req);
    if (!ctx.browserProfilesRoot || !ctx.runId) throw new HttpError(403, "只有本机受管运行可以登记浏览器");
    const b = q(z.object({ profile: z.string().regex(/^[\p{L}\p{N}_-]{1,40}$/u), pageId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) }).strict(), req.body);
    const { registerAgentBrowser } = await import("../remote/agent-browser.ts");
    const viewer = ctx.commandSandbox && (await import("../agents/desktop-executor.ts")).desktopViewer(bearer(req));
    if (ctx.commandSandbox && !viewer) throw new HttpError(409, "请先在本轮桌面执行器打开浏览器");
    const token = bearer(req);
    // A profile someone lent to this run (remote/lending.ts) registers under its alias, from its owner's real directory.
    const { lendForAlias, LENT_ROOT } = await import("../remote/lending.ts");
    const lend = lendForAlias(ctx, b.profile);
    const lent = lend && { id: lend.id, lender: lend.lender, mode: lend.mode, dir: lend.dir, launchDir: join(LENT_ROOT, lend.alias) };
    return registerAgentBrowser(app, { ...b, viewer, root: ctx.browserProfilesRoot, userId: ctx.userId ?? "owner", runId: ctx.runId, spaceId: ctx.spaceId,
      onRunEnd: release => onToolTokenRevoked(token, release), ...(lent ? { lent } : {}) });
  });
  server.get("/api/operation-gate/http", async (req) => (await import("../agents/http-gate.ts")).httpScope(app, gateCaller(req)));
  server.post("/api/operation-gate/http", async (req) => {
    const ctx = gateCaller(req);
    const b = q(z.object({
      method: z.string().min(1).max(20), url: z.string().min(1).max(8192), body: z.string().max(70_000).optional(), bodyTruncated: z.boolean().optional(),
      contentType: z.string().max(200).optional(), page: z.object({ url: z.string().max(8192).optional(), title: z.string().max(500).optional() }).optional(), session: z.string().max(200).optional(),
    }), req.body);
    return (await import("../agents/http-gate.ts")).httpGate(app, ctx, b, ctx.runId ? undefined : digest(bearer(req)));
  });
  server.get("/api/security/rule-packs", async () => ({ packs: listRulePacks(app) }));
  server.post("/api/security/rule-packs/:id/enable", async (req) => {
    const { id } = req.params as { id: string };
    const { scope, confirmation } = q(z.object({ scope: operationScopeSchema, confirmation: z.string().length(64) }).strict(), req.body);
    enableRulePack(app, id, scope, confirmation);
    audit(app, who(req), "operation.pack.enable", id, { scope, confirmation });
    return { ok: true };
  });
  server.post("/api/security/rule-packs/:id/disable", async (req) => {
    const { id } = req.params as { id: string };
    disableRulePack(app, id);
    audit(app, who(req), "operation.pack.disable", id);
    return { ok: true };
  });
  // conformance: the sandbox conformance matrix's last result (agents/sandbox-conformance.ts) and whether it is of the current fingerprint.
  server.get("/api/security/sandbox", async () => ({ ...(await import("../agents/own-run.ts")).sandboxStatus(app),
    conformance: (await import("../agents/sandbox-conformance.ts")).conformanceStatus(app) }));
  server.post("/api/security/sandbox/conformance", async req => {
    const { namedReport, runConformance } = await import("../agents/sandbox-conformance.ts");
    const report = await runConformance(app, { force: true });
    audit(app, who(req), "sandbox.conformance.run", "security", { fingerprint: report.fingerprint, available: report.available });
    // Just run on the current fingerprint: not stale.
    return { ...namedReport(report), stale: false };
  });
  server.get("/api/security/sandbox/grants", async () => {
    const { listGrants } = await import("../agents/sandbox-grants.ts");
    return { grants: listGrants(app) };
  });
  server.delete("/api/security/sandbox/grants/:id", async req => {
    const { id } = req.params as { id: string };
    const { revokeGrant } = await import("../agents/sandbox-grants.ts");
    const grant = revokeGrant(app, who(req), id);
    return { grant };
  });
  server.delete("/api/security/sandbox/layers/:identity", async req => {
    const { identity } = req.params as { identity: string };
    const { homeStore, clearHomeLayer } = await import("../agents/sandbox-home.ts");
    const { canonical } = await import("../agents/own-sandbox.ts");
    clearHomeLayer(homeStore(canonical(app.home), canonical(homedir()), identity));
    audit(app, who(req), "sandbox.layer.clear", identity);
    return { ok: true };
  });
  server.put("/api/security/sandbox", async req => {
    const { fullAccess, confirmAll, ...settings } = q(ownSandboxSchema.extend({
      fullAccess: fullAccessMode, confirmAll: z.boolean().optional(),
    }), req.body);
    const { normalizeSandbox } = await import("../agents/own-sandbox.ts");
    const { sandboxStatus } = await import("../agents/own-run.ts");
    let ownSandbox;
    try {
      // The mode can still be saved on a machine without the sandbox (it travels with the config); its directories cannot be checked there.
      if (sep !== "/" && (settings.writable.length || settings.hidden.length || settings.loginPaths?.length)) throw new Error("沙箱只在 Linux 上有，这台机器上配不了目录");
      ownSandbox = normalizeSandbox({ ...app.config.agents.ownSandbox, ...settings }, homedir(), app.home);
    } catch (e) { throw new HttpError(400, (e as Error).message); }
    const next = { ...app.config, agents: { ...app.config.agents, ownSandbox, fullAccess } };
    const status = saveConfig(next, app.home, candidate => {
      if ((fullAccess === "all" || candidate.agents.fullAccess === "all") && confirmAll !== true)
        throw new HttpError(400, "完全访问选 all 需要明确确认 confirmAll");
      try {
        const dirs = normalizeSandbox(candidate.agents.ownSandbox, homedir(), app.home);
        for (const path of dirs.writable) if (!statSync(path, { throwIfNoEntry: false })?.isDirectory())
          throw new Error("可写目录需要先在本机建好：" + path);
        for (const path of dirs.hidden) if (existsSync(path) && !statSync(path).isDirectory())
          throw new Error("隐藏项必须是目录：" + path);
        return sandboxStatus(app, candidate);
      } catch (e) { throw new HttpError(400, (e as Error).message); }
    });
    Object.assign(app.config, next);
    audit(app, who(req), "sandbox.settings", "security", { ...next.agents.ownSandbox, fullAccess: next.agents.fullAccess });
    // The sandbox settings are part of the conformance matrix's fingerprint: run it again for the new ones.
    const conformance = await import("../agents/sandbox-conformance.ts");
    void conformance.refreshConformance(app).catch(e => console.warn("[omem] 改沙箱设置后重跑兼容矩阵失败：" + e.message));
    return { ...status, conformance: conformance.conformanceStatus(app) };
  });
  const requireProtectedCommandOwner = (req: FastifyRequest) => {
    if (who(req) !== OWNER || authOf(req)?.via === "local") throw new HttpError(403, "请以本人身份登录后登记受保护命令");
  };
  server.get("/api/security/protected-commands", async req => {
    requireProtectedCommandOwner(req);
    return { commands: app.config.security.protectedCommands };
  });
  server.put("/api/security/protected-commands", async req => {
    requireProtectedCommandOwner(req);
    const { commands } = q(z.object({ commands: protectedCommandsSchema }).strict(), req.body);
    const next = { ...app.config, security: { ...app.config.security, protectedCommands: commands } };
    saveConfig(next, app.home, candidate => {
      try { declaredPaths(app, candidate.security.protectedCommands); }
      catch (err) { throw new HttpError(400, (err as Error).message); }
    });
    Object.assign(app.config, next);
    commandGateDir(app);
    audit(app, who(req), "command.protected.settings", "security", { commands: commands.map(c => c.name) });
    return { commands: app.config.security.protectedCommands };
  });
  server.get("/api/security/egress", async () => (await import("../agents/egress-run.ts")).egressStatus(app));
  server.put("/api/security/egress", async req => {
    const egress = q(egressSchema.strict(), req.body);
    const next = { ...app.config, security: { ...app.config.security, egress } };
    saveConfig(next,app.home);
    Object.assign(app.config,next);
    audit(app,who(req),"egress.settings","security",{ mode:egress.mode });
    return egress;
  });
  const rulesView = () => {
    const points = enforcedBy();
    return { enforcedBy: points, rules: currentRules(app).map(r => ({ ...r, enforcedBy: points[r.match.kind] })) };
  };
  server.get("/api/security/operation-rules", async () => rulesView());
  server.put("/api/security/operation-rules", async (req) => {
    const b = q(z.object({ rules: operationRulesSchema }), req.body);
    const existing = new Map(currentRules(app).map(r => [r.id, r]));
    // Host-issued grants cannot be recreated by an old settings draft after revocation.
    const rules = b.rules.filter(r => !/^(browser-skill|browser)\//.test(r.id) || existing.has(r.id));
    // Older settings clients rebuild every rule and omit the presence setting.
    const askWhenPresent = new Set(currentRules(app).filter(r => r.whenPresent === "ask").map(r => r.id));
    const skillScopes = new Map(currentRules(app).filter(r => r.scope?.skill).map(r => [r.id, r.scope!.skill!]));
    saveOperationRules(app, rules.map(rule =>
      ({ ...rule,
        ...(rule.match.kind === "http" && rule.whenPresent === undefined && askWhenPresent.has(rule.id) ? { whenPresent: "ask" as const } : {}),
        ...(rule.scope?.skill === undefined && skillScopes.has(rule.id) ? { scope: { ...rule.scope, skill: skillScopes.get(rule.id)! } } : {}),
      })));
    commandGateDir(app);
    audit(app, who(req), "operation.rules", "security", { count: rules.length });
    return rulesView();
  });
  server.get("/api/security/operation-facts", async req => {
    if (who(req) !== OWNER) throw new HttpError(403, "操作认定只有本人能查看");
    const filters = q(z.object({ plugin: operationPluginSchema.optional(), effect: operationEffectSchema.or(z.literal("pending")).optional() }), req.query);
    return { facts: listOperationFacts(app, who(req), filters) };
  });
  server.put("/api/security/operation-facts", async req => {
    if (who(req) !== OWNER) throw new HttpError(403, "操作认定只有本人能修改");
    const { facts } = q(z.object({ facts: z.array(operationFactSchema) }).strict(), req.body);
    tx(app.db, () => {
      for (const fact of facts) {
        if (fact.effect === null) clearOperationFact(app, who(req), { plugin: fact.plugin, op: fact.op });
        else setOperationFact(app, who(req), fact);
      }
    });
    return { facts: listOperationFacts(app, who(req)) };
  });

  // The command rules: the owner's own, never an agent's (no tool writes them).
  server.get("/api/security/command-rules", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "命令规则只有本人能看和改");
    return { rules: app.config.security.commandRules, approvers: approverChoices(app), platform: process.platform };
  });
  server.put("/api/security/command-rules", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "命令规则只有本人能看和改");
    const b = q(z.object({ rules: z.array(commandRuleSchema).max(200) }), req.body);
    const incoming = migrateCommands(b.rules);
    const next = currentRules(app).flatMap(r => {
      if (!legacyCommand(r)) return [r];
      const replacement = incoming.shift();
      return replacement ? [{ ...replacement, id: r.id }] : [];
    });
    saveOperationRules(app, [...next, ...incoming.map(r => ({ ...r, id: operationId() }))]);
    commandGateDir(app);
    audit(app, who(req), "command.rules", "security", { count: b.rules.length });
    return { rules: app.config.security.commandRules };
  });

  // ------------------------------------------------------------------- events
  /**
   * What someone other than the owner hears of the live events: runs they may read, their own
   * notifications, asks and plugin sessions, changes in spaces they can read.
   */
  const eventFilter = (userId: string) => {
    const readable = (id: string) => canReadRun(app, userId, id);
    return (e: AppEvent) => {
      if (e.type === "remote-grant-ended") return e.userId === userId;
      if (e.type === "changed" && e.entity === "browser-watch") return userId === OWNER;
      if (userId === OWNER) return true;
      if (e.type === "work") return readable(e.workId);
      if (e.type === "run" || e.type === "run-event") return readable(e.runId);
      if (e.type === "notification") return can(app, userId, "notifications.view") && one<{ user_id: string }>(app.db, "select user_id from notifications where id = ?", e.id)?.user_id === userId;
      if (e.type === "ask") return one<{ user_id: string }>(app.db, "select user_id from asks where id = ?", e.id)?.user_id === userId;
      if (e.type === "plugin" || e.type === "conversation") return one<{ user_id: string }>(app.db, "select user_id from conversations where id = ?", e.conversationId)?.user_id === userId;
      if (e.type === "changed") {
        const space = e.spaceId ?? (e.entity === "space" ? e.id : null);
        return !space || (accessibleSpaces(app, userId) ?? []).includes(space);
      }
      return false;
    };
  };
  server.get("/api/events", async (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
    const write = eventStreamWriter(res, () => {
      clearInterval(ping);
      app.events.off("event", listener);
    });
    const runFilter = (req.query as { run?: string }).run;
    const shown = eventFilter(who(req));
    const listener = (e: AppEvent) => {
      // omem's own events for rules (rules/omem-events.ts) stay in the process.
      if (e.type === "omem") return;
      if (runFilter && !("runId" in e && e.runId === runFilter)) return;
      if (!shown(e)) return;
      if (e.type === "run-event" && who(req) !== OWNER) {
        const kind = one<{kind:string}>(app.db,"select kind from runs where id=?",e.runId)?.kind;
        const showReview = kind !== "code" && kind !== "review" || canAccessRun(app, who(req), e.runId, "code.review.view");
        const event = visibleRunEvent(app, who(req), e.event, showReview);
        write(`data: ${JSON.stringify({ ...e, event })}\n\n`);
        return;
      }
      write(`data: ${JSON.stringify(e)}\n\n`);
    };
    app.events.on("event", listener);
    const ping = setInterval(() => write(": ping\n\n"), 20000);
    write(": connected\n\n");
  });

  // ------------------------------------------------------------------- spaces
  const spaceView = (space: ReturnType<typeof getSpace>, req: FastifyRequest) => who(req) === OWNER ? space
    : { ...space, rootPath: undefined, settings: { larkAccess: space.settings.larkAccess, sites: space.settings.sites } };
  server.get("/api/spaces", async (req) => {
    const counts = new Map(all<{ space_id: string; n: number }>(app.db, "select space_id, count(*) n from sources where deleted_at is null group by space_id").map((r) => [r.space_id, r.n]));
    const pages = new Map(all<{ space_id: string; n: number }>(app.db, "select space_id, count(*) n from pages group by space_id").map((r) => [r.space_id, r.n]));
    const allowed = accessibleSpaces(app, who(req));
    return listSpaces(app)
      .filter((s) => allowed === null || allowed.includes(s.id))
      .map((s) => ({ ...spaceView(s, req), sources: counts.get(s.id) ?? 0, pages: pages.get(s.id) ?? 0, related: relatedSpaces(app, s.id).filter((r) => allowed === null || allowed.includes(r.space)) }));
  });
  // Related spaces: the owner adds or removes; removing one an agent added keeps it from coming back.
  server.post("/api/spaces/:id/related", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ space: z.string().min(1), note: z.string().optional() }), req.body);
    relateSpaces(app, id, b.space, { note: b.note, origin: "owner" });
    return relatedSpaces(app, id);
  });
  server.delete("/api/spaces/:id/related/:other", async (req) => {
    const { id, other } = req.params as { id: string; other: string };
    unrelateSpaces(app, id, other, "owner");
    return relatedSpaces(app, id);
  });
  server.post("/api/spaces", async (req) => {
    const b = q(z.object({ id: z.string().optional(), name: z.string().trim().min(1), kind: z.enum(["personal", "project", "repo", "learning", "topic"]).optional(), description: z.string().optional(), rootPath: z.string().trim().optional(), parent: z.string().optional(), init: z.boolean().optional() }), req.body);
    // A repository added under a business space (its settings' 添加仓库): managing that space is what it takes.
    if (b.parent && !can(app, who(req), "space.manage", b.parent)) throw new HttpError(403, `不能管理空间 ${b.parent}`);
    // Both local directories and remote clones grant filesystem access on this machine.
    if ((b.rootPath || b.init) && !can(app, who(req), "code.delegate")) throw new HttpError(403, "关联仓库或本机目录要有交办编码的权限");
    if (b.kind === "personal" && who(req) !== OWNER) throw new HttpError(403, "个人空间由 omem 建");
    if (b.init) {
      // A new empty repository: rootPath is where (absolute) or its name; by default the space's id under repos/.
      if (b.kind && b.kind !== "repo") throw new HttpError(400, "新建仓库只用于代码仓库空间");
      const id = slugify(b.id || b.name);
      if (id.startsWith("_")) throw new HttpError(400, "空间 id 不能以下划线开头（知识库保留给 Agent 档案和技能）");
      if (findSpace(app, id)) throw new HttpError(409, `空间已存在：${id}`);
      b.rootPath = initRepository(app, b.rootPath || id);
      b.kind = "repo";
    } else if (b.kind === "repo" && b.rootPath && /^(?:[a-z][a-z\d+.-]*:\/\/|[^/\\\s]+@[^/\\\s]+:|ext::)/i.test(b.rootPath)) {
      // Validate the space before doing network work; cloneRepository validates the transport.
      const id = slugify(b.id || b.name);
      if (id.startsWith("_")) throw new HttpError(400, "空间 id 不能以下划线开头（知识库保留给 Agent 档案和技能）");
      if (findSpace(app, id)) throw new HttpError(409, `空间已存在：${id}`);
      b.rootPath = await cloneRepository(app, b.rootPath);
      if (listSpaces(app).some((s) => s.rootPath === b.rootPath)) throw new HttpError(409, "这个仓库目录已关联空间，请使用已有空间");
    }
    const s = createSpace(app, { ...b, parentId: b.parent || null });
    // Whoever made it (other than the owner) manages it.
    if (who(req) !== OWNER) addMember(app, s.id, who(req), "manager");
    if (s.rootPath) scheduleSpaceSync(app, s.id);
    return spaceView(s, req);
  });
  // A repository under a business space, or taken out of one (docs/v2/coding-work.md 第 4 节).
  server.post("/api/spaces/:id/parent", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ parent: z.string().nullable() }), req.body);
    if (b.parent && !can(app, who(req), "space.manage", b.parent)) throw new HttpError(403, `不能管理空间 ${b.parent}`);
    return spaceView(setSpaceParent(app, id, b.parent || null), req);
  });
  server.get("/api/spaces/:id/repo-suggestions", async (req) => (await import("../core/space-repos.ts")).repoSuggestions(app, (req.params as { id: string }).id));
  server.get("/api/spaces/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    return { ...spaceView(getSpace(app, id), req), guide: spaceGuide(app, id), content: await spaceContent(app, id) };
  });
  // Only a space that holds nothing (core/spaces.ts deleteSpace says what is in the way).
  server.delete("/api/spaces/:id", async (req) => deleteSpace(app, (req.params as { id: string }).id));
  server.patch("/api/spaces/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ name: z.string().optional(), description: z.string().optional(), settings: z.record(z.string(), z.unknown()).optional(), guide: z.string().optional() }), req.body);
    // A mirror is set up by subscribing (core/federation.ts); a space's manager who is not the owner
    // changes only who may read its Feishu documents (src/auth/visibility.ts).
    if (b.settings && "mirror" in b.settings) throw new HttpError(400, "镜像空间由关注其他服务的空间时设置");
    const extra = Object.keys(b.settings ?? {}).filter((k) => k !== "larkAccess");
    if (who(req) !== OWNER && extra.length) throw new HttpError(403, `只有 omem 的主人能改这些设置：${extra.join("、")}`);
    if (b.guide !== undefined) writeSpaceGuide(app, id, b.guide);
    // What the last sync found is omem's to write: a page saving the settings it loaded earlier must not roll it back.
    if (b.settings) delete b.settings.codeIndexState;
    return spaceView(updateSpace(app, id, { name: b.name, description: b.description, settings: b.settings ? { ...getSpace(app, id).settings, ...b.settings } : undefined }), req);
  });
  server.post("/api/spaces/:id/sync", async (req) => scheduleSpaceSync(app, (req.params as { id: string }).id));
  server.get("/api/spaces/:id/lessons", async req => {
    const space = (req.params as { id: string }).id;
    const lessons = listLessons(app, space);
    const ids = [...new Set(lessons.flatMap(l => l.evidence.map(e => e.run)))];
    const titles = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      for (const r of all<{ id: string; title: string }>(app.db, `select id,title from runs where id in (${batch.map(() => "?").join(",")}) limit 100`, ...batch)) titles.set(r.id, r.title);
    }
    return lessons.map(l => ({ ...l, evidence: l.evidence.map(e => ({ ...e, title: titles.get(e.run) ?? e.run })) }));
  });
  server.post("/api/spaces/:id/lessons", async req => saveLesson(app, (req.params as { id: string }).id, lessonInput.parse(req.body)));
  server.put("/api/spaces/:id/lessons/:lesson", async req => {
    const p = req.params as { id: string; lesson: string };
    const body = lessonInput.extend({ state: z.enum(["proposed", "on", "off"]) }).parse(req.body);
    return saveLesson(app, p.id, { ...body, id: p.lesson });
  });
  server.delete("/api/spaces/:id/lessons/:lesson", async req => {
    const p = req.params as { id: string; lesson: string }; removeLesson(app, p.id, p.lesson); return { ok: true };
  });
  server.get("/api/spaces/:id/workspaces", async (req) => {
    const { listWorkspaces } = await import("../agents/workspaces.ts");
    return listWorkspaces(app, getSpace(app, (req.params as { id: string }).id));
  });
  // Another checkout of the same repository becomes the space's directory (delegations start and apply there).
  server.post("/api/spaces/:id/relink", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ path: z.string().trim().min(1), discard: z.boolean().optional() }), req.body);
    const { relinkRepoSpace } = await import("../agents/repo-relink.ts");
    const r = await relinkRepoSpace(app, id, b.path, { discard: b.discard });
    if (r.done) scheduleSpaceSync(app, id);
    return r;
  });

  // ------------------------------------------------------------------ sources
  server.get("/api/sources", async (req) => {
    const o = q(z.object({ space: z.string().optional(), kind: z.string().optional(), q: z.string().optional(), limit: z.coerce.number().optional(), offset: z.coerce.number().optional(), level: z.enum(LEVELS).optional() }), req.query);
    const rows = listSources(app, { userId: who(req), spaceId: o.space, kind: o.kind, q: o.q, limit: o.limit, offset: o.offset, level: o.level });
    // Restricted ones only for those who may see them (src/auth/visibility.ts); Feishu-checked ones stay listed by title.
    if (who(req) === OWNER) return rows;
    const shown = rows.sources.filter((r) => sourceVisible(app, who(req), r.id) !== false);
    return { ...rows, sources: shown, total: rows.total - (rows.sources.length - shown.length) };
  });
  // A source seen by fewer people than its space: only its viewers and the space's managers.
  server.put("/api/sources/:id/visibility", async (req) => {
    const b = q(z.object({ visibility: z.enum(["space", "restricted", "lark-access"]), viewers: z.array(z.string()).max(100).optional() }), req.body);
    const id = (req.params as { id: string }).id;
    setVisibility(app, id, b.visibility, b.visibility === "restricted" ? [who(req), ...(b.viewers ?? [])] : []);
    return { visibility: b.visibility, viewers: viewersOf(app, id) };
  });

  // ------------------------------------------------- how much a source matters (sources/attention.ts)
  const ownerOnly = (req: { headers: Record<string, unknown> }) => {
    if (who(req as never) !== OWNER) throw new HttpError(403, "只有本人能改关注程度和整理任务");
  };
  server.get("/api/sources/levels", async (req) => {
    const o = q(z.object({ space: z.string().optional() }), req.query);
    return { counts: levelCounts(app, spacesWithCapability(app, who(req), "sources.view"), o.space), labels: LEVEL_LABELS };
  });
  server.put("/api/sources/:id/attention", async (req) => {
    const b = q(z.object({ level: z.enum(LEVELS).nullable() }), req.body);
    setAttention(app, [(req.params as { id: string }).id], b.level, who(req) === OWNER ? "owner" : "member");
    return levelOf(app, (req.params as { id: string }).id);
  });
  server.post("/api/sources/attention", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ filter: sourceFilter, level: z.enum(LEVELS).nullable(), dryRun: z.boolean().optional() }), req.body);
    const rows = selectSources(app, b.filter, null);
    if (b.dryRun) return { matched: rows.length, sample: rows.slice(0, 20) };
    return { matched: rows.length, ...setAttention(app, rows.map((r) => r.id), b.level, "owner") };
  });
  server.get("/api/sources/:id/notes", async (req) => sourceNotes(app, (req.params as { id: string }).id));
  server.post("/api/sources/:id/notes", async (req) => {
    const b = q(z.object({ kind: z.enum(NOTE_KINDS), lineStart: z.number().int().nullable().optional(), lineEnd: z.number().int().nullable().optional(), note: z.string().max(500), ref: z.string().nullable().optional() }), req.body);
    return addSourceNote(app, { sourceId: (req.params as { id: string }).id, ...b, by: who(req) === OWNER ? "owner" : "member" });
  });
  // What waits for the owner: agents' notes and folder levels, by impact (sources/attention.ts reviewQueue).
  server.get("/api/sources/review", async (req) => {
    const o = q(z.object({ space: z.string() }), req.query);
    if (!(scopeFor(app, who(req), [o.space]) ?? [o.space]).includes(o.space)) throw new HttpError(403, `不能访问空间 ${o.space}`);
    const queue = reviewQueue(app, o.space);
    const hidden = hiddenSourceIds(app, who(req), o.space);
    if (!hidden?.size) return queue;
    return { ...queue, notes: queue.notes.filter(n => !hidden.has(n.sourceId)), rejected: queue.rejected.filter(n => !hidden.has(n.sourceId)), levels: queue.levels.filter(n => n.type !== "source" || !hidden.has(n.key)) };
  });
  server.post("/api/source-notes/:id/review", async (req) => {
    const b = q(z.object({ decision: z.enum(["confirm", "reject"]) }), req.body);
    reviewSourceNote(app, Number((req.params as { id: string }).id), b.decision, who(req) === OWNER ? "owner" : "member");
    return { ok: true };
  });
  server.post("/api/sources/level-audit/review", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ space: z.string(), auditId: z.string(), decision: z.enum(["accept", "keep"]) }), req.body);
    reviewLevelAudit(app, b.space, b.auditId, b.decision);
    return { ok: true };
  });
  server.post("/api/sources/node-level/review", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ space: z.string(), node: z.string().min(1), decision: z.enum(["confirm", "reject"]) }), req.body);
    reviewNodeLevel(app, b.space, b.node, b.decision);
    return { ok: true };
  });
  server.delete("/api/source-notes/:id", async (req) => {
    removeSourceNote(app, Number((req.params as { id: string }).id), who(req) === OWNER ? "owner" : "member");
    return { ok: true };
  });
  server.get("/api/attention-rules", async () => listAttentionRules(app));
  server.put("/api/attention-rules/:id", async (req) => {
    ownerOnly(req);
    const id = (req.params as { id: string }).id;
    return saveAttentionRule(app, req.body, id === "new" ? undefined : id);
  });
  server.delete("/api/attention-rules/:id", async (req) => {
    ownerOnly(req);
    deleteAttentionRule(app, (req.params as { id: string }).id);
    return { ok: true };
  });
  server.post("/api/attention-rules/apply", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ space: z.string().optional() }), req.body ?? {});
    return applyAttentionRulesToExisting(app, b.space);
  });
  server.get("/api/digest-jobs", async (req) => {
    const o = q(z.object({ all: z.coerce.boolean().optional() }), req.query);
    const d = await import("../agents/digest.ts");
    return d.listDigestJobs(app, { all: o.all }).map((j) => ({ ...j, ...d.countDigest(app, j), inflight: d.inflightCount(app, j.id), label: j.body.title ?? d.describeJob(j) }));
  });
  server.post("/api/digest-jobs", async (req) => {
    ownerOnly(req);
    return (await import("../agents/digest.ts")).createDigestJob(app, req.body);
  });
  server.post("/api/digest-jobs/:id/:action", async (req) => {
    ownerOnly(req);
    const p = req.params as { id: string; action: string };
    const status = ({ pause: "paused", resume: "active", stop: "stopped" } as const)[p.action as "pause"];
    if (!status) throw new HttpError(404, "未知操作");
    return (await import("../agents/digest.ts")).setDigestStatus(app, p.id, status);
  });
  // Pace of a job: batches at a time, sources and characters per batch.
  server.put("/api/digest-jobs/:id", async (req) => {
    ownerOnly(req);
    return (await import("../agents/digest.ts")).updateDigestJob(app, (req.params as { id: string }).id, req.body);
  });
  server.get("/api/agents/session-cleanup/failures", async () => {
    const { failedSessionCleanups } = await import("../agents/session-cleanup.ts");
    return { failures: failedSessionCleanups(app) };
  });
  server.post("/api/agents/session-cleanup/retry", async (req) => {
    const { backendKey, sessionId } = q(z.object({ backendKey: z.string().min(1), sessionId: z.string().min(1) }), req.body);
    const { retryFailedSessionCleanup } = await import("../agents/session-cleanup.ts");
    if (!retryFailedSessionCleanup(app, backendKey, sessionId)) throw new HttpError(404, "找不到这条已停止重试的清理记录");
    return { queued: true };
  });
  // Models in use now against their limits, and how each did in the last 7 days.
  // Network conditions are local owner settings; interface names and affected runs stay private.
  networkPoliciesView(app);
  server.get("/api/agents/network-policies", async (req) => {
    ownerOnly(req);
    return { policies: app.config.agents.networkPolicies, states: networkPoliciesView(app), interfaces: networkInterfacesView() };
  });
  server.put("/api/agents/network-policies", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ policies: z.array(networkPolicySchema).max(50) }), req.body);
    const next = q(configSchema, { ...app.config, agents: { ...app.config.agents, networkPolicies: b.policies } });
    saveConfig(next, app.home);
    Object.assign(app.config, next);
    await pollNetworkPolicies(app);
    audit(app, who(req), "agents.network-policies", "settings", { count: b.policies.length });
    return { policies: app.config.agents.networkPolicies, states: networkPoliciesView(app), interfaces: networkInterfacesView() };
  });
  server.post("/api/agents/network-policies/:id/check", async (req) => {
    ownerOnly(req);
    const id = (req.params as { id: string }).id;
    if (!app.config.agents.networkPolicies.some((p) => p.id === id)) throw new HttpError(404, "没有这份网络条件");
    return { states: await refreshNetworkPolicies(app, id, true) };
  });
  server.get("/api/agents/load", async (req) => {
    const c = await import("../agents/capacity.ts");
    if (who(req) !== OWNER) return { now: c.loadReport(app, who(req)), recent: c.recentStats(app) };
    const q = await import("../agents/quota.ts");
    const quota = (await q.quotaProfiles(app)).map((p) => ({ profile: p.id, name: p.name ?? p.id, ...(q.quotaView(app, p) ?? { source: c.sourceOf(p), plan: null, readAt: null, windows: [] }) }));
    // Daily caps the owner set per model, with today's count so far.
    const specs = (await import("../core/config.ts")).allProfiles(app.config);
    const daily = app.config.agents.capacity.limits.flatMap((l) => {
      const p = specs.find((x) => x.id === l.profile);
      return p && l.model && l.perDay !== undefined ? [{ profile: l.profile, model: l.model, perDay: l.perDay, used: c.usedToday(app, { ...p, model: l.model }) }] : [];
    });
    return { now: c.loadReport(app), recent: c.recentStats(app), outOfQuota: c.outOfQuotaList(app), quota, daily, queue: c.queueReport(app) };
  });
  // Read the plan limits of every account now (Codex app-server, Claude /usage).
  server.post("/api/agents/quota/refresh", async () => {
    const q = await import("../agents/quota.ts");
    await Promise.all((await q.quotaProfiles(app)).map((p) => q.refreshQuota(app, p, 0)));
    return { ok: true };
  });
  // The owner says an account has quota again (bought credits): use it before the reset time.
  server.delete("/api/agents/quota/:source", async (req) => {
    (await import("../agents/capacity.ts")).clearOutOfQuota(app, (req.params as { source: string }).source);
    return { ok: true };
  });
  // The catalog of a space, one level at a time (sources/catalog.ts): counts and levels follow the filters.
  server.get("/api/sources/tree", async (req) => {
    // `fold=1` (the web tree): ignored sources are counted apart, lone knowledge-base pages share one folder.
    const o = q(z.object({ space: z.string(), node: z.string().default(""), kind: z.string().optional(), level: z.enum(LEVELS).optional(), q: z.string().optional(), fold: z.string().optional() }), req.query);
    if (!(scopeFor(app, who(req), [o.space]) ?? [o.space]).includes(o.space)) throw new HttpError(403, `不能访问空间 ${o.space}`);
    const { treeChildren } = await import("../sources/catalog.ts");
    return treeChildren(app, o.space, o.node, { hiddenSources: hiddenSourceIds(app, who(req), o.space), kind: o.kind, level: o.level, q: o.q, fold: o.fold === "1" });
  });
  // A level for a whole folder of the catalog (and what arrives there later).
  server.put("/api/sources/node-level", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ space: z.string(), node: z.string().min(1), level: z.enum(LEVELS).nullable() }), req.body);
    return setNodeLevel(app, b.space, b.node, b.level, "owner", { reason: "本人在材料目录里设置" });
  });
  // A name for a knowledge base Feishu will not name (the owner is not a member). A name Feishu gives
  // later (after joining) replaces it.
  server.put("/api/sources/wiki-space-name", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ id: z.string().min(1).max(80), name: z.string().trim().min(1).max(80) }), req.body);
    if (!run(app.db, "update wiki_spaces set name = ? where id = ?", b.name, b.id).changes) throw new HttpError(404, "没有这个知识库");
    const { catalogChanged } = await import("../sources/catalog.ts");
    catalogChanged(app, undefined, undefined, "知识库命名");
    return { ok: true };
  });
  server.get("/api/sources/paths", async (req) => {
    const o = q(z.object({ space: z.string(), kind: z.string().optional(), q: z.string().optional() }), req.query);
    return listSourcePaths(app, { userId: who(req), spaceId: o.space, kind: o.kind, q: o.q });
  });
  server.get("/api/sources/resolve", async (req) => {
    const o = q(z.object({ uri: z.string().min(1), space: z.string().optional() }), req.query);
    const [id] = await resolveSourceUris(app, [o]);
    if (!id || !await sourceReadable(app, who(req), id)) throw new HttpError(404, `找不到材料 ${o.uri}`);
    return { id };
  });
  server.get("/api/messages/:id", async (req) => {
    const m = one<{ id: string; conversation_id: string; role: string; text: string; created_at: string }>(app.db, "select * from messages where id = ?", (req.params as { id: string }).id.replace(/^msg:/, ""));
    // A message of someone else's conversation is as missing as one that never was.
    if (!m || (who(req) !== OWNER && one<{ user_id: string }>(app.db, "select user_id from conversations where id = ?", m.conversation_id)?.user_id !== who(req))) throw new HttpError(404, "消息不存在");
    return { id: m.id, conversationId: m.conversation_id, role: m.role, text: m.text, createdAt: m.created_at };
  });
  function formatScope(req: FastifyRequest, capability: "sources.view" | "wiki.view") {
    const { space } = q(z.object({ space: z.string().min(1).optional() }), req.query);
    if (!space) return spacesWithCapability(app, who(req), capability);
    requirePerm(app, who(req), capability, space);
    return space;
  }
  server.get("/api/sources/parsers", async req => parserList(formatScope(req, "sources.view"), who(req)));
  // Marks on lists (designs, review findings, memories): per material, how many of its citations moved, changed or are gone,
  // counting only citations of spaces this person may read originals of (docs/v2/cite-anchors.md §5).
  server.get("/api/cite-anchors/summary", async (req) => {
    const o = q(z.object({ holders: z.string().max(20000) }), req.query);
    const holders = o.holders.split(",").map((h) => h.trim()).filter(Boolean).slice(0, 300);
    return { holders: anchorSummary(app, holders, spacesWithCapability(app, who(req), "sources.view")) };
  });
  // Behind a list mark: which of one material's citations moved, changed or are gone, within the same spaces as the summary.
  server.get("/api/cite-anchors", async (req) => {
    const o = q(z.object({ holder: z.string().min(1).max(500) }), req.query);
    return { holder: o.holder, cites: holderCiteList(app, o.holder, spacesWithCapability(app, who(req), "sources.view")) };
  });
  // Anchors for materials written before anchors existed (docs/v2/cite-anchors.md §13): what the last run did; run it (again).
  server.get("/api/cite-anchors/backfill", async () => (await import("../sources/cite-backfill.ts")).citeBackfillReport(app));
  server.post("/api/cite-anchors/backfill", async (req) => {
    const o = q(z.object({ fresh: z.boolean().optional() }), req.body ?? {});
    const m = await import("../sources/cite-backfill.ts");
    const { started } = m.startCiteBackfill(app, o);
    return { started, ...m.citeBackfillReport(app) };
  });
  server.get("/api/sources/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    // `window`: that many lines to start with, a chat's latest and anything else's first.
    // `holder`: the material whose citation this is (page:…, mem:…, design:<id>@<版本>, finding:…): `cite` says where its passage is now (sources/cite-anchors.ts).
    const o = q(z.object({ from: z.coerce.number().optional(), to: z.coerce.number().optional(), window: z.coerce.number().optional(), holder: z.string().max(300).optional() }), req.query);
    const anchor = o.holder ? anchorsOf(app, o.holder, id, o.from, o.to)[0] : undefined;
    const cite = anchor ? citeView(app, anchor) : undefined;
    // A source purged since (a delegation's worktree index): what was cited is all there is.
    if (anchor && !one(app.db, "select 1 from sources where id = ?", anchor.source_id)) return { gone: true, source: null, text: "", lineStart: anchor.line_start, lineEnd: anchor.line_end, cite };
    const chat = o.window && getSource(app, id).kind === "chat";
    const r = o.window ? readSource(app, id, 1, chat ? undefined : o.window, chat ? o.window : undefined) : readSource(app, id, o.from, o.to);
    // An old id of a merged duplicate opens the copy that was kept.
    const sid = r.source.id;
    // Read as one of their chats or documents (auth/routes.ts let it through): the text they see in Feishu, nothing of the space's own.
    const user = who(req);
    if (user !== OWNER && !can(app, user, "sources.view", r.source.spaceId)) {
      const access = await readerAccessNow(app, user, sid);
      if (!access) throw new HttpError(404, "要找的内容不存在");
      const visible = access.kind === "chat" ? access.lines : null;
      const text = visible ? r.text.split("\n").map((l, i) => (visible.has(r.lineStart + i) ? l : "（在你飞书里能看到的历史之前，不显示）")).join("\n") : r.text;
      return { ...r, text, outline: access.kind === "chat" ? { sections: [], symbols: [] } : sourceOutline(app, sid), citedBy: [], notes: [], asReader: true, ...(cite ? { cite } : {}) };
    }
    const citedBy = all<{ page_id: string; title: string }>(app.db, "select distinct c.page_id, p.title from page_cites c join pages p on p.id = c.page_id where c.source_id = ?", sid);
    return { ...r, outline: sourceOutline(app, sid), citedBy, notes: sourceNotes(app, sid), ...(cite ? { cite } : {}) };
  });
  // 整理结果与画像 (docs/v2/source-findings.md): each reader gets the findings and facts whose cited sources they may all see.
  /** Whether this person may mark a finding or fact wrong: they may write the space of every source it cites (as the retract endpoints check). */
  const retractableBy = (userId: string) => {
    const spaces = new Map<string, boolean>();
    return (sourceIds: string[]) => sourceIds.length > 0 && sourceIds.every((id) => {
      const space = one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", id)?.space_id;
      if (!space) return false;
      if (!spaces.has(space)) spaces.set(space, canWrite(app, userId, space));
      return spaces.get(space)!;
    });
  };
  server.get("/api/findings", async (req) => {
    const o = q(z.object({ item: z.string().optional(), source: z.string().optional(), chat: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional(), before: z.string().refine((v) => !Number.isNaN(Date.parse(v)), "before 要是 ISO 时间").optional() }), req.query);
    if (!o.item && !o.source && !o.chat) throw new HttpError(400, "给 item、source 或 chat 之一");
    const { listFindings } = await import("../sources/findings.ts");
    const user = who(req);
    const writable = retractableBy(user);
    return { findings: listFindings(app, user, { item: o.item, source: o.source, chat: o.chat, limit: o.limit ?? 50, before: o.before && new Date(o.before).toISOString() }).map((f) => ({ ...f, canRetract: writable([f.sourceId]) })) };
  });
  server.post("/api/findings/:id/retract", async (req) => {
    const b = q(z.object({ reason: z.string().trim().min(1).max(500) }), req.body);
    const { retractFindingAs } = await import("../sources/findings.ts");
    await retractFindingAs(app, (req.params as { id: string }).id, who(req), b.reason);
    return { ok: true };
  });
  server.get("/api/profiles", async (req) => {
    const o = q(z.object({ subject: z.string().min(1) }), req.query);
    const { readProfile } = await import("../sources/profiles.ts");
    const user = who(req);
    const writable = retractableBy(user);
    const p = readProfile(app, user, o.subject, { includeStale: true });
    return { ...p, facts: p.facts.map((f) => ({ ...f, canRetract: writable(f.refs.map((r) => /^src:([A-Za-z0-9_-]+)/.exec(r)?.[1] ?? "")) })) };
  });
  server.get("/api/profiles/person-of-page", async (req) => {
    const o = q(z.object({ page: z.string().min(1) }), req.query);
    const { personOfPage } = await import("../sources/profiles.ts");
    return { subject: personOfPage(app, o.page) };
  });
  server.post("/api/profile-facts/:id/retract", async (req) => {
    const b = q(z.object({ reason: z.string().trim().min(1).max(500) }), req.body);
    const { retractProfileFactAs } = await import("../sources/profiles.ts");
    retractProfileFactAs(app, (req.params as { id: string }).id, who(req), b.reason);
    return { ok: true };
  });
  // Chat sources captured from Feishu: messages with quotes, images and reactions for a chat-like view.
  server.get("/api/sources/:id/messages", async (req) => {
    const o = q(z.object({ from: z.coerce.number().optional(), to: z.coerce.number().optional() }), req.query);
    const { sourceMessages } = await import("../channels/lark-messages.ts");
    const id = (req.params as { id: string }).id;
    const user = who(req);
    // One of their chats filed elsewhere (auth/chat-readers.ts): from where their Feishu history starts, no earlier quotes.
    if (user !== OWNER && !can(app, user, "sources.view", getSource(app, id).spaceId)) {
      const access = await readerAccessNow(app, user, id);
      if (access?.kind !== "chat") throw new HttpError(404, "要找的内容不存在");
      const r = sourceMessages(app, id, o.from, o.to);
      const visible = access.lines;
      return visible ? { messages: r.messages.filter((m) => m.line != null && visible.has(m.line)), quoted: {} } : r;
    }
    return sourceMessages(app, id, o.from, o.to);
  });
  // A chat image or file that was not downloaded at capture time: fetched once, then served as a stored file.
  server.get("/api/lark/messages/:mid/resources/:key", async (req, reply) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人可以读取飞书消息资源");
    const { mid, key } = req.params as { mid: string; key: string };
    if (!/^om_[\w-]{4,80}$/.test(mid) || !/^(?:img|file)_[\w-]{4,120}$/.test(key)) throw new HttpError(400, "bad id");
    const { messageResourceFile } = await import("../channels/lark-messages.ts");
    const file = await messageResourceFile(app, mid, key);
    if (!file) throw new HttpError(404, "读不到这个资源（可能已过期或没有权限）");
    // Served here, not redirected: a redirect would drop the token the browser sent in the query.
    return sendStoredFile(req, reply, file);
  });
  server.get("/api/sources/:id/relations", async (req) => {
    const o = q(z.object({ qname: z.string() }), req.query);
    return symbolRelations(app, (req.params as { id: string }).id, o.qname);
  });
  server.delete("/api/sources/:id", async (req) => {
    deleteSource(app, (req.params as { id: string }).id);
    return { ok: true };
  });
  server.post("/api/sources/text", async (req) => {
    const b = q(z.object({ space: z.string().default("personal"), title: z.string().optional(), text: z.string().min(1), kind: z.enum(["note", "chat", "doc"]).optional(), ingest: z.boolean().default(true) }), req.body);
    const r = importText(app, b.space, { title: b.title, text: b.text, kind: b.kind });
    const ingest = b.ingest ? scheduleIngest(app, b.space, [r.id]) : null;
    return { ...r, ingestRun: ingest?.id ?? null };
  });
  server.post("/api/sources/url", async (req) => {
    const b = q(z.object({ space: z.string().default("personal"), url: z.string().url(), ingest: z.boolean().default(true) }), req.body);
    const r = await importUrl(app, b.space, b.url, { user: who(req) });
    const ids = [...(r.status !== "unchanged" ? [r.id] : []), ...(r.related ?? [])];
    const ingest = b.ingest && ids.length ? scheduleIngest(app, b.space, ids) : null;
    return { ...r, ingestRun: ingest?.id ?? null };
  });
  // A clip from the browser extension's side panel (its 「选择」 page): screenshots as image originals, asked or kept as a note (sources/clips.ts).
  server.post("/api/clips", async (req) => {
    const { clipSchema, saveClip } = await import("../sources/clips.ts");
    return saveClip(app, who(req), q(clipSchema, req.body));
  });
  server.post("/api/sources/upload", async (req) => {
    const space = (req.query as { space?: string }).space ?? "personal";
    getSpace(app, space);
    const dir = await mkdtemp(join(tmpdir(), "omem-up-"));
    const results: { name: string; id?: string; status?: string; error?: string }[] = [];
    try {
      for await (const part of req.files()) {
        const file = join(dir, part.filename.replace(/[\\/]/g, "_"));
        await writeFile(file, await part.toBuffer());
        try {
          const r = await importFile(app, space, file, part.filename, undefined, false, { mime: part.mimetype, user: who(req) });
          results.push(r ? { name: part.filename, id: r.id, status: r.status } : { name: part.filename, error: "没有能读这种格式的解析器" });
        } catch (e) {
          results.push({ name: part.filename, error: (e as Error).message });
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const ids = results.filter((r) => r.id && r.status !== "unchanged").map((r) => r.id!);
    const ingest = scheduleIngest(app, space, ids);
    return { results, ingestRun: ingest?.id ?? null };
  });
  server.get("/api/files/:name", async (req, reply) => sendStoredFile(req, reply, (req.params as { name: string }).name));
  /** A stored original (images, PDFs, videos with Range support). */
  async function sendStoredFile(req: FastifyRequest, reply: FastifyReply, name: string) {
    if (!/^[a-f0-9]{16}\.[a-z0-9]+$/.test(name)) throw new HttpError(400, "bad name");
    if (!(await storedFileReadable(app, who(req), name))) throw new HttpError(404, "not found");
    // A compressed copy (core/media.ts) answers for the original name; its type is the copy's.
    const { storedName } = await import("../core/stored-files.ts");
    const actual = storedName(app, name);
    if (!actual) throw new HttpError(404, "not found");
    const file = join(app.filesDir, actual);
    const ext = actual.split(".").pop()!;
    const types: Record<string, string> = {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      pdf: "application/pdf",
      mp4: "video/mp4",
      mov: "video/quicktime",
      webm: "video/webm",
      mp3: "audio/mpeg",
      m4a: "audio/mp4",
      avif: "image/avif",
      ogg: "audio/ogg",
      opus: "audio/ogg",
      flac: "audio/flac",
    };
    if (actual !== name) reply.header("content-disposition", `inline; filename="${name.replace(/\.[^.]+$/, "")}.${ext}"`);
    reply.type(types[ext] ?? "application/octet-stream").header("accept-ranges", "bytes").header("x-content-type-options", "nosniff");
    // Videos are seeked with Range requests.
    const size = statSync(file).size;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) return reply.code(416).header("content-range", `bytes */${size}`).send();
      reply.code(206).header("content-range", `bytes ${start}-${end}/${size}`).header("content-length", end - start + 1);
      return reply.send(createReadStream(file, { start, end }));
    }
    reply.header("content-length", size);
    return reply.send(createReadStream(file));
  }

  // ------------------------------------------------------------------- search
  server.get("/api/browser/context", async req => browserContext(app, who(req), q(browserContextSchema, req.query)));
  server.post("/api/browser/context", async req => browserContext(app, who(req), q(browserContextSchema, req.body)));
  // An id pasted into search (the run id under a Feishu answer, src:/mem:/msg:, an item…): what it names.
  server.get("/api/lookup", async (req) => {
    const o = q(z.object({ id: z.string() }), req.query);
    const { lookupId } = await import("../core/lookup.ts");
    return { hits: lookupId(app, o.id, who(req)) };
  });
  server.get("/api/search", async (req) => {
    const o = q(z.object({ q: z.string().min(1), space: z.string().optional(), types: z.string().optional(), limit: z.coerce.number().optional(), branch: z.string().optional() }), req.query);
    // A business space covers its repositories, unless a branch of one repository is asked for.
    const requested = o.space && o.space !== "*" ? (o.branch ? o.space.split(",") : [...new Set(o.space.split(",").flatMap((id) => spaceFamily(app, id)))]) : null;
    const permitted = spacesWithCapability(app, who(req), "search.use");
    let spaces = (requested ? requested.filter(id => !permitted || permitted.includes(id)) : permitted) ?? undefined;
    // A repository space on one branch: its index of the branch stands in for the files it changed.
    let branch: Awaited<ReturnType<typeof indexBranch>> | undefined;
    if (o.branch) {
      if (requested?.length !== 1 || !spaces?.length) throw new HttpError(400, "按分支检索时 space 填一个代码仓库空间");
      branch = await indexBranch(app, spaces[0], o.branch);
      spaces = [spaces[0], branch.space];
    }
    const found = visibleHits(app, who(req), await search(app, o.q, { userId: who(req), spaces, types: o.types ? (o.types.split(",") as never) : undefined, limit: o.limit ?? 30, perSource: 2, visible: hitFilter(app, who(req)) }));
    return { hits: presentHits(app, found, o.q), branch };
  });

  // ------------------------------------------------------------------- branches of a repository space
  const repoFor = (req: { params: unknown }, userId: string) => {
    const s = getSpace(app, (req.params as { id: string }).id);
    if (!(scopeFor(app, userId, [s.id]) ?? [s.id]).includes(s.id)) throw new HttpError(403, `不能访问空间 ${s.id}`);
    if (!s.rootPath || !isGitRepo(s.rootPath)) throw new HttpError(400, `空间 ${s.id} 没有关联 Git 仓库`);
    return s as typeof s & { rootPath: string };
  };
  // Which branch the repository's own directory has checked out (delegations cut their work from it).
  server.put("/api/spaces/:id/branches", async (req) => {
    const s = repoFor(req, who(req));
    const b = q(z.object({ current: z.string().trim().min(1).max(200) }), req.body);
    const r = checkoutBranch(s.rootPath, b.current);
    if (r.previous !== r.current) scheduleSpaceSync(app, s.id);
    return r;
  });
  server.get("/api/spaces/:id/branches", async (req) => {
    const s = repoFor(req, who(req));
    const o = q(z.object({ fetch: z.coerce.boolean().optional() }), req.query);
    if (o.fetch) await fetchBranchAsync(s.rootPath, "*");
    return {
      current: git(s.rootPath, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim(),
      base: defaultBaseRef(s.rootPath),
      branches: listBranches(s.rootPath),
      indexed: branchIndexes(app, s.id).map((x) => ({ space: x.id, branch: x.settings.branch, baseRef: x.settings.baseRef, commit: x.settings.commit, updatedAt: x.updatedAt })),
    };
  });
  server.post("/api/spaces/:id/branches/index", async (req) => {
    const s = repoFor(req, who(req));
    const b = q(z.object({ branch: z.string().min(1), base: z.string().optional(), fetch: z.boolean().optional() }), req.body);
    return indexBranch(app, s.id, b.branch, { base: b.base, fetch: b.fetch });
  });
  server.delete("/api/spaces/:id/branches/index", async (req) => {
    const s = repoFor(req, who(req));
    const o = q(z.object({ branch: z.string().min(1) }), req.query);
    void dropWorktreeSpace(app, branchIndexes(app, s.id).find((x) => x.settings.branch === o.branch)?.id ?? "");
    return { ok: true };
  });
  server.post("/api/review-branch", async (req) => {
    const ai = z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() });
    const b = q(z.object({ space: z.string().optional(), repos: z.array(z.string()).min(1), branch: z.string().min(1), branches: z.record(z.string(), z.string()).optional(), base: z.string().optional(), task: z.string().optional(), title: z.string().optional(), fetch: z.boolean().optional(), othersWork: z.boolean().optional(), reviewTier: z.string().optional(), readSpaces: z.array(z.string()).optional(), itemId: z.string().optional(), reviewAis: z.record(z.string(), ai).optional() }), req.body);
    const userId = who(req);
    const wanted = [...b.repos, ...(b.space ? [b.space] : []), ...(b.readSpaces ?? [])];
    const allowed = scopeFor(app, userId, wanted) ?? wanted;
    for (const id of wanted) if (!allowed.includes(id)) throw new HttpError(403, `不能访问空间 ${id}`);
    if (b.itemId && getItem(app, b.itemId).userId !== userId) throw new HttpError(403, "不能使用他人的事项");
    const { validateExecution } = await import("../agents/execution.ts");
    const reviewExecutions = b.reviewAis ? Object.fromEntries(Object.entries(b.reviewAis).map(([k, v]) => [k, validateExecution(app, { ...v, source: "user", reason: "本人发起分支评审时指定" })!])) : undefined;
    return createBranchReview(app, { ...b, reviewExecutions }, null, userId);
  });

  // --------------------------------------------------------------------- chat
  const attachmentSchema = z.object({ name: z.string(), filename: z.string().max(200), kind: z.enum(["image", "file"]), label: z.string().max(20), size: z.number().int().min(0) });
  server.post("/api/ask", async (req) => {
    const b = q(z.object({ text: z.string(), space: z.string().optional(), conversationId: z.string().optional(), itemId: z.string().min(1).optional(), evolution: z.string().min(3).max(200).optional(), attachments: z.array(attachmentSchema).optional() }), req.body);
    const userId = who(req);
    if (b.space && userId !== OWNER && !(accessibleSpaces(app, userId) ?? []).includes(b.space)) throw new HttpError(403, `不能访问空间 ${b.space}`);
    const { checkAttachments } = await import("../agents/attachments.ts");
    const attachments = checkAttachments(app, b.attachments ?? [], userId);
    const text = b.text.trim() || attachments.map((a) => `[${a.label}]`).join(" ");
    if (!text) throw new HttpError(400, "消息是空的");
    // 接着改 (进化页): the entry rides with the message, with a few lines about it for the assistant (agents/evolution.ts reviseNote).
    if (b.evolution && userId !== OWNER) throw new HttpError(403, "进化记录只有本人可以接着改");
    const evolution = b.evolution ? { id: b.evolution, ...(await import("../agents/evolution.ts")).reviseTopic(app, b.evolution) } : null;
    const meta = { ...(attachments.length ? { attachments } : {}), ...(evolution ? { evolution } : {}) };
    return ask(app, { text, ownerText: userId === OWNER && !attachments.length, itemId: b.itemId, spaceId: b.space, conversationId: b.conversationId, userId, ...(Object.keys(meta).length ? { meta } : {}) });
  });
  // Files pasted or dropped into the chat box: kept with the stored originals, sent with the next message (agents/attachments.ts).
  server.post("/api/ask/attachments", async (req) => {
    const { saveAttachment } = await import("../agents/attachments.ts");
    const saved = [];
    for await (const part of req.files()) saved.push(saveAttachment(app, await part.toBuffer(), part.filename, part.mimetype, who(req)));
    if (!saved.length) throw new HttpError(400, "没有收到文件");
    return { files: saved };
  });
  server.get("/api/conversations", async (req) => {
    const o = q(z.object({ space: z.string().optional() }), req.query);
    const where = ["user_id = ?", ...(o.space ? ["space_id = ?"] : [])];
    return all(app.db, `select * from conversations where ${where.join(" and ")} order by updated_at desc limit 100`, who(req), ...(o.space ? [o.space] : []));
  });

  // ----------------------------------------------------------- agents & skills
  const memberSpec = ({ name, description, status, group, agent, model, effort }: ReturnType<typeof readAgentSpec>) =>
    ({ name, description, status, group, agent, model, effort });
  server.get("/api/agents", async req => {
    const specs = listAgentSpecs(app, { includeDrafts: true });
    const manage = can(app, who(req), "agents.manage");
    return specs.map(spec => ({ ...(who(req) === OWNER ? spec : memberSpec(spec)), canEdit: manage,
      canDelete: manage && existsSync(join(app.libraryDir, "_agents", `${spec.name}.md`)) }));
  });
  // A spec with what it has learned (attached skills, its own memories, proposals, usage).
  server.get("/api/agents/:name", async (req) => {
    const name = (req.params as { name: string }).name;
    const spec = readAgentSpec(app, name);
    return who(req) === OWNER ? { ...spec, ...profileDetail(app, name) } : memberSpec(spec);
  });
  // Built-in roles as profiles: the source version, the owner's copy, and the same learned view.
  const checkMcpNames = (names: string[]) => {
    const unknown = names.filter((name) => !app.config.mcp.servers[name]);
    if (unknown.length) throw new HttpError(400, `没有这些 MCP 服务：${unknown.join("、")}`);
  };
  server.get("/api/mcp", async () => {
    const specs = listAgentSpecs(app, { includeDrafts: true });
    const roles = listRoleStates(app);
    return { servers: listMcpServers(app).map((server) => ({ ...server, usedBy: [
      ...specs.filter((s) => s.mcpServers.includes(server.name)).map((s) => s.name),
      ...roles.filter((r) => r.overlay.mcp?.includes(server.name)).map((r) => r.name),
    ] })) };
  });
  server.put("/api/mcp/:name", async (req) => saveMcpServer(app, (req.params as { name: string }).name,
    q(z.object({ description: z.string().optional(), command: z.string().optional(), args: z.array(z.string()).optional(), url: z.string().optional(), readOnly: z.boolean().optional(), secrets: z.record(z.string(), z.string().nullable()).optional() }), req.body)));
  server.delete("/api/mcp/:name", async (req) => {
    deleteMcpServer(app, (req.params as { name: string }).name);
    return { ok: true };
  });
  server.post("/api/mcp/:name/test", async (req) => testMcpServer(app, (req.params as { name: string }).name));
  server.put("/api/roles/:name/mcp", async (req) => setRoleMcp(app, (req.params as { name: string }).name,
    q(z.object({ servers: z.array(z.string()) }), req.body).servers));
  // The owner's pick of tools for a built-in role, in the profile syntax (group:<id>, -<name>, names); kept as an overlay.
  server.put("/api/roles/:name/tools", async (req) => setRoleTools(app, (req.params as { name: string }).name,
    q(z.object({ tools: z.array(z.string().max(120)).max(400) }), req.body).tools));
  server.get("/api/roles", async req => {
    // `group`: what the role is for (config.ts roleGroups), in the order the page lists the groups.
    const states = new Map(listRoleStates(app).map((r) => [r.name as string, r]));
    const roles = roleGroups.flatMap((g) => g.roles.flatMap((name) => { const r = states.get(name); return r ? [{ ...r, group: g.title }] : []; }));
    return who(req) === OWNER ? roles : roles.map(({ name, description, group }) => ({ name, description, group }));
  });
  // What a profile form offers: backends, omem tools (and which write), the default tool set of a spec.
  server.get("/api/profile-options", async () => {
    const profiles = listAgentProfiles(app);
    return {
      // The cached probe rides along so the form need not ask again (probe once, or "重新检测").
      backends: profiles.filter(p => p.pluginBackend?.available !== false).map((p) => ({ id: p.id, name: p.name ?? p.id, installed: p.installed, transport: p.transport, model: p.model, effort: p.effort, pluginBackend: p.pluginBackend, probe: cachedProbe(app, p.id) })),
      unavailableBackends: profiles.filter(p => p.pluginBackend?.available === false).map(({id,name,pluginBackend}) => ({id,name,pluginBackend})),
      globalDefaultBackend: app.config.agents.default || profiles.find((p) => p.installed)?.id || "",
      defaultBackend: (() => { try { return profileFor(app, "assistant").id; } catch { return ""; } })(),
      tools: toolList().map((t) => ({ name: t.name, description: t.description.split(/[。\n]/)[0], write: !!t.write, roleOnly: ROLE_TOOLS.includes(t.name) })),
      // The groups a profile's `tools` may name (`group:<id>`); a whole group never brings the roleOnly ones (tool-help.ts expandTools).
      toolGroups: TOOL_GROUPS.map((g) => ({ id: g.id, label: g.label, tools: g.tools })),
      defaultTools: DEFAULT_SPEC_TOOLS,
    };
  });
  server.get("/api/roles/:name", async (req) => {
    const name = (req.params as { name: string }).name;
    if (!isBuiltinRole(name)) throw new HttpError(404, `没有内置角色 ${name}`);
    const r = loadRole(name, app);
    const summary = { name, description: r.description, defaults: { agent: app.config.agents.roles[name] ?? "", byBackend: app.config.agents.roleModels[name] ?? {} } };
    if (who(req) !== OWNER) return summary;
    // A role a feature waits on until the owner picks its AI (replay-judge: nightly replay does not run without it).
    const notice = name === "replay-judge" ? (await import("../agents/replay.ts")).replayStatus(app).notice : null;
    return { ...summary, tools: r.tools, writes: r.writes, modes: r.modes, body: r.body, notice, toolSet: roleTools(app, name), ...profileDetail(app, name) };
  });
  server.put("/api/roles/:name/defaults", async (req) => {
    const name = (req.params as { name: string }).name;
    if (!isBuiltinRole(name)) throw new HttpError(400, "未知内置角色");
    const b = q(z.object({ agent: z.string(), profile: z.string().min(1), model: z.string(), effort: z.string() }), req.body);
    const profiles = listAgentProfiles(app);
    if (!profiles.some((p) => p.id === b.profile) || (b.agent && !profiles.some((p) => p.id === b.agent))) throw new HttpError(400, "后端不存在");
    const next = structuredClone(app.config);
    if (b.agent) next.agents.roles[name] = b.agent; else delete next.agents.roles[name];
    next.agents.roleModels[name] = { ...next.agents.roleModels[name], [b.profile]: { model: b.model.trim() || undefined, effort: b.effort.trim() || undefined } };
    saveConfig(next, app.home); Object.assign(app.config, next);
    return { ok: true };
  });
  server.put("/api/roles/:name/full-access", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "完全访问只能由本人设置");
    return setRoleFullAccess(app, (req.params as { name: string }).name, q(z.object({ on: z.boolean() }), req.body).on);
  });
  server.put("/api/roles/:name", async (req) => saveRoleOverride(app, (req.params as { name: string }).name, q(z.object({ raw: z.string().min(1) }), req.body).raw, "user"));
  server.post("/api/roles/:name/customize", async req => {
    const raw = customizeRole(app, (req.params as { name: string }).name, "user");
    return who(req) === OWNER ? { raw } : { ok: true };
  });
  server.post("/api/roles/:name/reset", async (req) => resetRole(app, (req.params as { name: string }).name, "user"));
  server.post("/api/roles/:name/follow-source", async (req) => followRoleSource(app, (req.params as { name: string }).name, "user"));
  server.post("/api/roles/:name/merge", async (req) => {
    const name = (req.params as { name: string }).name;
    const r = mergeRole(app, name);
    if (!r.conflicts) return { merged: true, state: r.state };
    const run = createRun(app, { kind: "role-merge", spaceId: "personal", title: `合并内置角色 ${name} 的源码更新`, lane: `role-merge:${name}`, input: { role: name } });
    return { merged: false, conflicts: r.conflicts, runId: run.id };
  });
  server.put("/api/profiles/:name/skills", async (req) => {
    const b = q(z.object({ add: z.array(z.string()).default([]), remove: z.array(z.string()).default([]) }), req.body);
    attachSkills(app, (req.params as { name: string }).name, b.add, b.remove, "user");
    return { ok: true };
  });
  server.post("/api/profiles/:name/review", async (req) => {
    const name = (req.params as { name: string }).name;
    if (!profileExists(app, name)) throw new HttpError(404, `没有 ${name}`);
    const { scheduleProfileReview } = await import("../agents/profile-jobs.ts");
    return scheduleProfileReview(app, name);
  });
  // 进化: everything that changed how omem works, from every source, in one list (agents/evolution.ts). The owner's.
  server.get("/api/evolution", async (req) => {
    const f = q(z.object({ days: z.coerce.number().int().min(0).max(3650).optional(), profile: z.string().max(100).optional(), skill: z.string().max(100).optional() }), req.query);
    return (await import("../agents/evolution.ts")).listEvolution(app, f);
  });
  server.get("/api/evolution/:id", async (req) => (await import("../agents/evolution.ts")).evolutionDetail(app, (req.params as { id: string }).id));
  server.post("/api/evolution/:id/:action", async (req) => {
    const p = req.params as { id: string; action: string };
    return (await import("../agents/evolution.ts")).actOnEvolution(app, p.id, z.enum(["undo", "adopt", "reject"]).parse(p.action));
  });
  // A person's skill offered to the team may be adopted with another name, text or place, and declined with a word for them.
  server.post("/api/profile-proposals/:id/apply", async (req) => applyProposal(app, (req.params as { id: string }).id, "owner", (await import("../agents/proposals.ts")).shareChange.parse(req.body ?? {})));
  server.post("/api/profile-proposals/:id/reject", async (req) => rejectProposal(app, (req.params as { id: string }).id, "owner", z.object({ reason: z.string().trim().max(500).optional() }).parse(req.body ?? {}).reason));
  server.post("/api/my/skills/:name/share", async (req) => {
    const b = q(z.object({ to: z.string().min(1), name: z.string().optional(), description: z.string().optional(), body: z.string().optional(), note: z.string().max(500).optional() }), req.body);
    return (await import("../agents/skill-share.ts")).proposeShare(app, who(req), { source: (req.params as { name: string }).name, ...b }, null);
  });
  server.put("/api/agents/:name", async (req) => {
    const name = (req.params as { name: string }).name;
    const body = q(z.record(z.string(), z.unknown()), req.body);
    if (who(req) !== OWNER) {
      if (Object.keys(body).some(key => key !== "description" && key !== "status"))
        throw new HttpError(403, "成员只能修改档案说明和状态");
      return memberSpec(saveAgentSpec(app, { ...body, name }, "user"));
    }
    if (body.mcpServers !== undefined) checkMcpNames(q(z.array(z.string()), body.mcpServers));
    return saveAgentSpec(app, { ...body, name }, "user");
  });
  server.delete("/api/agents/:name", async (req) => {
    deleteAgentSpec(app, (req.params as { name: string }).name, "user");
    return { ok: true };
  });
  for (const kind of ["agent", "skill"] as const) {
    const path = `/api/library-files/${kind}/:name`;
    server.get(path, async req => ({ raw: readRaw(app, kind, (req.params as { name: string }).name) }));
    server.put(path, async req => {
      const { name } = req.params as { name: string };
      const { raw } = q(z.object({ raw: z.string().min(1) }), req.body);
      if (kind === "agent") checkMcpNames(agentSpecSchema.parse({ ...splitFrontmatter(raw).meta, name }).mcpServers);
      return saveRaw(app, kind, name, raw);
    });
  }
  server.get("/api/skills/:name/files", async (req) => listSkillFiles(app, (req.params as { name: string }).name));
  server.get("/api/skills/:name/file", async (req) => ({ raw: readSkillFile(app, (req.params as { name: string }).name, q(z.object({ path: z.string() }), req.query).path) }));
  server.put("/api/skills/:name/file", async (req) => {
    const b = q(z.object({ path: z.string(), raw: z.string(), create: z.boolean().optional() }), req.body);
    saveSkillFile(app, (req.params as { name: string }).name, b.path, b.raw, b.create);
    return { ok: true };
  });
  server.delete("/api/skills/:name/file", async (req) => {
    deleteSkillFile(app, (req.params as { name: string }).name, q(z.object({ path: z.string() }), req.query).path);
    return { ok: true };
  });
  server.get("/api/skills", async req => {
    // Bodies stay out of the list: with the agents' skills taken over there are hundreds.
    const { loadSkillGroups, skillEnabled } = await import("../agents/skill-groups.ts");
    const groups = loadSkillGroups(app);
    const manage = can(app, who(req), "agents.manage");
    // `mark`: the assistant made or changed it and its text is still that (agents/behavior-changes.ts skillMarks). The owner's to see, as 进化 is.
    const marks = who(req) === OWNER ? (await import("../agents/behavior-changes.ts")).skillMarks(app) : null;
    // `builtin`: a skill omem ships; `files` are the ones that differ from this omem's version and stay as they are.
    const { builtinSkillState, skillsOutsideScope } = await import("../agents/specs.ts"), root = (await import("../setup.ts")).packageRoot();
    // A skill mounted on spaces is listed for those who read one of them (and for whoever manages skills).
    const outside = manage ? undefined : skillsOutsideScope(app, undefined, accessibleSpaces(app, who(req)));
    return listSkills(app, { includeDrafts: true, exclude: outside }).map(({ body: _b, files: _f, ...s }) => {
      const builtin = builtinSkillState(app, root, s.name);
      return { ...s, canEdit: manage, canDelete: manage, group: groups.skills[s.name]?.group ?? null, purpose: groups.skills[s.name]?.purpose ?? "", enabled: skillEnabled(groups, s.name), replay: skillDisplayTally(app, s.name), ...(marks?.has(s.name) ? { mark: marks.get(s.name) } : {}), ...(builtin ? { builtin } : {}) };
    });
  });
  // The skill page's “换成内置新版”: omem's version over the library copy of a built-in skill.
  server.post("/api/skills/:name/builtin-reset", async (req) => {
    if (!can(app, who(req), "agents.manage")) throw new HttpError(403, "没有管理技能的权限");
    const { resetBuiltinSkill } = await import("../agents/specs.ts");
    const { body: _b, files: _f, ...s } = resetBuiltinSkill(app, (await import("../setup.ts")).packageRoot(), (req.params as { name: string }).name);
    return s;
  });
  // The agents' own skill folders and the groups (agents/agent-skills.ts, docs/v2/agent-skills.md).
  const ownerSkills = (req: { headers: Record<string, unknown> }) => {
    if (who(req as never) !== OWNER) throw new HttpError(403, "只有本人能管理 Agent 自带的技能");
  };
  server.get("/api/skill-groups", async () => {
    const m = await import("../agents/agent-skills.ts");
    return { groups: m.listSkillGroups(app), takeOver: m.takeOverStatus(app) };
  });
  server.get("/api/skill-groups/:id", async (req) => (await import("../agents/agent-skills.ts")).readSkillGroup(app, (req.params as { id: string }).id));
  server.put("/api/skill-groups/:id", async (req) => {
    ownerSkills(req);
    const b = q(z.object({ title: z.string().max(80).optional(), description: z.string().max(2000).optional(), enabled: z.boolean().optional() }), req.body);
    return (await import("../agents/agent-skills.ts")).organizeSkills(app, { groups: [{ id: (req.params as { id: string }).id, ...b }] }, "user");
  });
  server.put("/api/skill-groups", async (req) => {
    ownerSkills(req);
    const b = q(z.object({ skills: z.array(z.object({ name: z.string(), group: z.string().nullable().optional(), purpose: z.string().max(80).nullable().optional(), enabled: z.boolean().optional() })).max(1000) }), req.body);
    return (await import("../agents/agent-skills.ts")).organizeSkills(app, { skills: b.skills }, "user");
  });
  server.put("/api/agent-skills/settings", async (req) => {
    ownerSkills(req);
    const b = q(z.object({ takeOver: z.boolean().optional(), everyMinutes: z.number().int().min(1).max(1440).optional(), extraDirs: z.array(z.string().min(1)).max(20).optional(), autoOrganize: z.boolean().optional() }), req.body);
    const next = configSchema.parse({ ...app.config, agentSkills: { ...app.config.agentSkills, ...b } });
    saveConfig(next, app.home);
    Object.assign(app.config, next);
    const m = await import("../agents/agent-skills.ts");
    // Turned on: the first sweep right away, not at the next tick.
    if (b.takeOver) await m.tickAgentSkills(app);
    return m.takeOverStatus(app);
  });
  server.post("/api/agent-skills/sweep", async (req) => {
    ownerSkills(req);
    const b = q(z.object({ dryRun: z.boolean().optional() }), req.body ?? {});
    return (await import("../agents/agent-skills.ts")).sweepNow(app, b);
  });
  // The skill organizer (roles/skill-organizer.md) now: the skills waiting for it, or one whole group again.
  server.post("/api/agent-skills/organize", async (req) => {
    ownerSkills(req);
    const b = q(z.object({ group: z.string().optional() }), req.body ?? {});
    const r = await (await import("../agents/agent-skills.ts")).queueSkillOrganize(app, b);
    return { runId: r.id };
  });
  server.post("/api/agent-skills/restore", async (req) => {
    ownerSkills(req);
    const b = q(z.object({ backup: z.string().optional() }), req.body ?? {});
    const r = (await import("../agents/agent-skills.ts")).restoreAgentSkills(app, b.backup);
    if (app.config.agentSkills.takeOver) {
      const next = configSchema.parse({ ...app.config, agentSkills: { ...app.config.agentSkills, takeOver: false } });
      saveConfig(next, app.home);
      Object.assign(app.config, next);
    }
    return r;
  });
  // Turning a skill off here is the owner's decision: the nightly replay does not try it out again (specs.ts setSkillStatus).
  server.put("/api/skills/:name/status", async (req) => setSkillStatus(app, (req.params as { name: string }).name, q(z.object({ status: z.enum(["active", "draft"]) }), req.body).status, "user"));
  server.get("/api/skills/:name", async (req) => readSkill(app, (req.params as { name: string }).name));
  server.put("/api/skills/:name", async (req) => {
    const b = q(z.object({ description: z.string(), body: z.string(), status: z.enum(["active", "draft"]).optional() }), req.body);
    return saveSkill(app, { name: (req.params as { name: string }).name, ...b }, "user");
  });
  server.delete("/api/skills/:name", async (req) => {
    deleteSkill(app, (req.params as { name: string }).name, "user");
    return { ok: true };
  });

  const personalSkillSummaries = (userId: string) => listPersonalSkills(app, userId, { includeDrafts: true })
    .map(({ name, description, status, files, shadowed }) => ({ name, description, status, files, shadowed }));
  const personalSkillEditor = (req: FastifyRequest) => {
    const userId = who(req);
    if (!mayOwnSkills(app, userId)) throw new HttpError(403, "没有编辑个人技能的权限，请联系本人开通");
    return userId;
  };
  const personalSkillStatus = z.enum(["active", "draft"]);
  server.get("/api/my/skills", async req => {
    const userId = who(req);
    return { skills: personalSkillSummaries(userId), limits: PERSONAL_SKILL_LIMITS, allowed: mayOwnSkills(app, userId) };
  });
  server.get<{ Params: { name: string } }>("/api/my/skills/:name", async req => readPersonalSkill(app, who(req), req.params.name));
  server.put<{ Params: { name: string } }>("/api/my/skills/:name", async req => {
    const userId = personalSkillEditor(req);
    const b = q(z.object({ description: z.string(), body: z.string(), status: personalSkillStatus.optional(), files: z.record(z.string(), z.string()).optional() }), req.body);
    return savePersonalSkill(app, userId, { name: req.params.name, ...b }, "user");
  });
  server.put<{ Params: { name: string } }>("/api/my/skills/:name/status", async req => {
    const userId = personalSkillEditor(req);
    const { status } = q(z.object({ status: personalSkillStatus }), req.body);
    return setPersonalSkillStatus(app, userId, req.params.name, status, "user");
  });
  server.delete<{ Params: { name: string } }>("/api/my/skills/:name", async req => {
    const userId = personalSkillEditor(req);
    // One their assistant wrote and they threw away: it is not written again by itself for a while (tools.ts save_skill scope=personal).
    const own = readPersonalSkill(app, userId, req.params.name);
    const byAgent = (await import("../agents/personal-skills.ts")).personalSkillByAgent(app, userId, req.params.name);
    deletePersonalSkill(app, userId, req.params.name, "user");
    if (byAgent) {
      const { contentVersion, recordChoice } = await import("../items/choices.ts");
      recordChoice(app, { userId, kind: "skill", target: `personal:${req.params.name}`, version: contentVersion(own.body.trim()), choice: "drop", via: "web" });
    }
    return { ok: true };
  });
  server.get<{ Params: { name: string } }>("/api/my/skills/:name/file", async req => {
    const { path } = q(z.object({ path: z.string() }), req.query);
    return { raw: readPersonalSkillFile(app, who(req), req.params.name, path) };
  });
  // 数据页: who has skills of their own and how much they are used, what is worth offering to the team now, and what was offered.
  server.get("/api/skills/personal-stats", async () => {
    const m = await import("../agents/skill-promote.ts");
    const shares = all<{ status: string; n: number }>(app.db, "select status, count(*) n from profile_proposals where kind = 'share' group by status");
    return { people: m.personalSkillStats(app).filter((p) => p.skills > 0), hints: await m.promoteHints(app), shares: Object.fromEntries(shares.map((s) => [s.status, s.n])) };
  });
  server.post<{ Params: { name: string } }>("/api/skills/:name/take-back", async req => takeBackSkill(app, req.params.name));
  server.get<{ Params: { id: string } }>("/api/members/:id/skills", async req => ({ skills: personalSkillSummaries(req.params.id) }));
  server.get<{ Params: { id: string; name: string } }>("/api/members/:id/skills/:name", async req => readPersonalSkill(app, req.params.id, req.params.name));

  server.get("/api/conversations/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const c = one<{ user_id: string }>(app.db, "select * from conversations where id = ?", id);
    if (!c || (who(req) !== OWNER && c.user_id !== who(req))) throw new HttpError(404, "对话不存在");
    const turn = workingTurn(app, id);
    const working = turn?.startedAt && canReadRun(app, who(req), turn.id) ? { runId: turn.id, startedAt: turn.startedAt } : null;
    const front = runsInLane(app, frontLane(id)).filter(r => r.kind === "front" && canReadRun(app, who(req), r.id))
      .map(r => ({ runId: r.id, startedAt: r.startedAt, status: r.status }));
    return { conversation: c, messages: conversationMessages(app, id), working, front };
  });
  server.post("/api/conversations/:id/review", async (req) => {
    const id = (req.params as { id: string }).id;
    const runId = z.string().trim().min(1).max(80).optional();
    const range = q(z.object({ runId, from: runId, to: runId }).strict(), req.body ?? {});
    const { startConversationReview } = await import("../agents/conversation-review.ts");
    return { conversationId: startConversationReview(app, who(req), id, range).id };
  });
  server.delete("/api/conversations/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const c = one<{ user_id: string }>(app.db, "select user_id from conversations where id = ?", id);
    if (!c || (who(req) !== OWNER && c.user_id !== who(req))) throw new HttpError(404, "对话不存在");
    const src = one<{ id: string }>(app.db, "select id from sources where uri = ? and deleted_at is null", `conversation:${id}`);
    if (src) deleteSource(app, src.id);
    run(app.db, "delete from conversations where id = ?", id);
    // Its people's agent sessions are no longer referenced: the sweep retires them (session-cleanup.ts).
    run(app.db, "delete from conversation_sessions where conversation_id = ?", id);
    return { ok: true };
  });

  // --------------------------------------------------------------------- wiki
  server.get("/api/wiki/kinds", async req => kindList(formatScope(req, "wiki.view"), (req.query as { templates?: string }).templates === "1"));
  server.get("/api/wiki/:space", async (req) => {
    const space = (req.params as { space: string }).space;
    syncWiki(app, space);
    // An original that only grew (a chat with new lines) is not a change for the page: left out here, counted in upkeep.appendOnly.
    const staleList = staleDetail(app, space)
      .map((p) => ({ slug: p.slug, sources: p.sources.filter((s) => s.deleted || !APPEND_ONLY.has(s.kind)) }))
      .filter((p) => p.sources.length);
    const aliases = all<{ alias: string }>(app.db, "select alias from page_aliases where space_id = ?", space).map((r) => r.alias);
    // stale: how many pages cite an original that changed; stalePages: which ones and what changed; upkeep: what checks itself.
    return {
      nav: wikiNav(app, space),
      pages: listPages(app, space),
      aliases,
      stale: staleList.length,
      stalePages: staleList,
      upkeep: upkeepStatus(app, space),
    };
  });
  server.get("/api/wiki/:space/page/*", async (req) => {
    const { space, "*": slug } = req.params as { space: string; "*": string };
    const v = (req.query as { version?: string }).version;
    if (v) return pageVersion(app, space, slug, v);
    const page = readPage(app, space, slug);
    // What the checker found when the page was last written (wiki/verify.ts), and — for those who may
    // write the Wiki — what the page leaves open (wiki/questions.ts); readers see only the page.
    const { pageChecks } = await import("../wiki/verify.ts");
    const writer = can(app, who(req), "wiki.write", space);
    const questions = writer ? (await import("../wiki/questions.ts")).listQuestions(app, { spaceId: space, page: page.slug }) : undefined;
    const audit = isOwner(app, who(req)) ? one(app.db, "select at, verdict from quality_audits where space_id = ? and target = ? order by at desc limit 1", space, page.slug) : undefined;
    return { ...page, context: pageContext(app, space, page.slug, { history: true }), checks: pageChecks(app, space, page.slug), audit, ...(questions ? { questions } : {}) };
  });
  // Open questions of a space's pages (wiki/questions.ts): the list, answering one, dropping one,
  // having an agent look into the ones nobody has, and putting existing pages through the checks again.
  server.get("/api/wiki/:space/questions", async (req) => {
    const space = (req.params as { space: string }).space;
    const { listQuestions, questionCounts } = await import("../wiki/questions.ts");
    const { migrateState } = await import("../wiki/migrate.ts");
    const titles = new Map(listPages(app, space).map((p) => [p.slug, p.title]));
    const status = q(z.object({ status: z.enum(["unsettled", "lapsed"]).default("unsettled") }), req.query ?? {}).status;
    const questions = listQuestions(app, { spaceId: space, ...(status === "lapsed" ? { status: ["lapsed" as const] } : {}) }).map((q) => ({ ...q, pageTitle: titles.get(q.page) ?? q.page }));
    const resolving = one<{ id: string }>(app.db, "select id from runs where kind = 'wiki-resolve' and space_id = ? and status in ('queued','running')", space)?.id ?? null;
    const lapsed = one<{ n: number }>(app.db, "select count(*) n from wiki_questions where space_id = ? and status = 'lapsed'", space)?.n ?? 0;
    return { questions, counts: questionCounts(app, space), lapsed, migration: migrateState(app), resolving };
  });
  server.post("/api/wiki/:space/questions/:id/answer", async (req) => {
    const { space, id } = req.params as { space: string; id: string };
    const b = q(z.object({ answer: z.string().min(1).max(4000) }), req.body);
    const qs = await import("../wiki/questions.ts");
    const item = qs.getQuestion(app, id);
    if (!item || item.spaceId !== space) throw new HttpError(404, "没有这个未决问题");
    const { writeAnswers } = await import("../wiki/verify.ts");
    return { writeRuns: await writeAnswers(app, space, [{ id, answer: b.answer }], who(req)) };
  });
  server.post("/api/wiki/:space/questions/:id/drop", async (req) => {
    const { space, id } = req.params as { space: string; id: string };
    const b = q(z.object({ note: z.string().max(1000).optional() }), req.body ?? {});
    const qs = await import("../wiki/questions.ts");
    const item = qs.getQuestion(app, id);
    if (!item || item.spaceId !== space) throw new HttpError(404, "没有这个未决问题");
    return qs.updateQuestion(app, id, { status: "dropped", note: b.note ?? "本人说不用管" });
  });
  server.post("/api/wiki/:space/questions/:id/reopen", async (req) => {
    const { space, id } = req.params as { space: string; id: string };
    const qs = await import("../wiki/questions.ts");
    const item = qs.getQuestion(app, id);
    if (!item || item.spaceId !== space || item.status !== "lapsed") throw new HttpError(404, "没有这条过期问题");
    return qs.reopenQuestion(app, id);
  });
  server.post("/api/wiki/:space/questions/resolve", async (req) => {
    const space = (req.params as { space: string }).space;
    return (await import("../wiki/verify.ts")).queueResolve(app, space, { userId: who(req) });
  });
  server.post("/api/wiki/:space/recheck", async (req) => {
    const space = (req.params as { space: string }).space;
    const b = q(z.object({ limit: z.number().int().min(1).max(50).optional() }), req.body ?? {});
    return (await import("../wiki/verify.ts")).recheckPages(app, space, { limit: b.limit, userId: who(req) });
  });
  server.get("/api/wiki/:space/coverage", async (req) => {
    const space = (req.params as { space: string }).space;
    return { ...coverage(app, space), uncovered: uncovered(app, space, 20), perSpace: app.config.wiki.coverage.perSpace };
  });
  server.post("/api/wiki/:space/coverage/run", async (req) => {
    return runCoverage(app, { spaceId: (req.params as { space: string }).space, userId: who(req) });
  });
  server.get("/api/wiki/:space/corrections", async (req) => {
    const space = (req.params as { space: string }).space;
    return (await import("../wiki/corrections.ts")).listCorrections(app, space);
  });
  server.post("/api/wiki/:space/corrections", async (req) => {
    const space = (req.params as { space: string }).space;
    const { correctionInput, createCorrection } = await import("../wiki/corrections.ts");
    return createCorrection(app, space, q(correctionInput, req.body), { userId: who(req) });
  });
  server.put("/api/wiki/:space/asks/*", async (req) => {
    const { space, "*": slug } = req.params as { space: string; "*": string };
    const b = q(z.object({ asks: z.array(z.string()) }), req.body);
    const before = readPage(app, space, slug);
    const saved = replacePageAsks(app, space, slug, b.asks);
    audit(app, who(req), "wiki.asks", saved.id, { before: (before.meta.asks ?? []).length, after: (saved.meta.asks ?? []).length });
    return { asks: saved.meta.asks ?? [] };
  });
  server.put("/api/wiki/:space/page/*", async (req) => {
    const { space, "*": slug } = req.params as { space: string; "*": string };
    const b = q(z.object({ title: z.string(), summary: z.string().optional(), kind: z.string().optional(), body: z.string(), asks: z.array(z.string()).optional(), replaceAsks: z.boolean().optional() }), req.body);
    const kind = b.kind ?? (pageExists(app, space, slug) ? readPage(app, space, slug).meta.kind : undefined);
    const issues = await checkKind(app, space, who(req), kind, { slug, title: b.title, body: b.body });
    if (issues.length) throw new HttpError(400, issues.map(i => i.text).join("\n"));
    return writePage(app, space, slug, { meta: { title: b.title, summary: b.summary, kind, asks: b.asks }, body: b.body }, { actor: "user", replaceAsks: b.replaceAsks });
  });
  server.delete("/api/wiki/:space/page/*", async (req) => {
    const { space, "*": slug } = req.params as { space: string; "*": string };
    deletePage(app, space, slug);
    return { ok: true };
  });
  server.post("/api/wiki/:space/plan", async (req) => {
    const space = (req.params as { space: string }).space;
    const b = q(z.object({ focus: z.string().optional(), autoWrite: z.boolean().default(true) }), req.body);
    return generateWiki(app, { spaceId: space, ...b, userId: who(req) });
  });
  server.post("/api/wiki/:space/write", async (req) => {
    const space = (req.params as { space: string }).space;
    const b = q(
      z.object({ slug: z.string(), title: z.string(), kind: z.string().default("guide"), question: z.string(), outline: z.string().default(""), entry_points: z.array(z.string()).default([]), instructions: z.string().optional() }),
      req.body,
    );
    const brief: PageBrief = { slug: b.slug, title: b.title, kind: b.kind, question: b.question, outline: b.outline, entry_points: b.entry_points };
    return createRun(app, { kind: "wiki-write", spaceId: space, title: `写作：${b.title}`, input: { brief, instructions: b.instructions } });
  });
  server.post("/api/wiki/:space/lint", async (req) => {
    const space = (req.params as { space: string }).space;
    const b = q(z.object({ pages: z.array(z.string()).optional() }), req.body ?? {});
    return createRun(app, { kind: "wiki-lint", spaceId: space, title: b.pages?.length ? `检查 ${b.pages.length} 页` : "检查受影响页面", input: b.pages?.length ? { pages: b.pages } : {} });
  });
  // Move or rename pages / folders (a folder: from and to end in "/"); old paths keep opening the page.
  server.post("/api/wiki/:space/move", async (req) => {
    const space = (req.params as { space: string }).space;
    if (!canWrite(app, who(req), space)) throw new HttpError(403, `不能修改空间 ${space} 的 Wiki`);
    const b = q(z.object({ moves: z.array(z.object({ from: z.string(), to: z.string() })).min(1).max(300) }), req.body);
    const r = movePages(app, space, b.moves, { actor: "user" });
    return { moved: r.moved, linksFixed: r.linksFixed };
  });
  // Sort pages into folders: a run of the wiki-organizer role.
  server.post("/api/wiki/:space/organize", async (req) => {
    const space = (req.params as { space: string }).space;
    if (!canWrite(app, who(req), space)) throw new HttpError(403, `不能修改空间 ${space} 的 Wiki`);
    if (one(app.db, "select 1 from runs where kind = 'wiki-organize' and space_id = ? and status in ('queued','running')", space)) throw new HttpError(409, "已有整理目录的运行在进行");
    return createRun(app, { kind: "wiki-organize", spaceId: space, title: "整理 Wiki 目录", userId: who(req) });
  });
  server.get("/api/graph", async (req) => {
    const o = q(z.object({ space: z.string().optional() }), req.query);
    const nodes = all<{ id: string; title: string; space_id: string; kind: string }>(app.db, `select id, title, space_id, kind from pages ${o.space ? "where space_id = ?" : ""}`, ...(o.space ? [o.space] : []));
    const ids = new Set(nodes.map((n) => n.id));
    const edges = all<{ from_id: string; to_id: string }>(app.db, "select from_id, to_id from page_links").filter((e) => ids.has(e.from_id) && ids.has(e.to_id));
    return { nodes, edges };
  });

  // ----------------------------------------------------------------- memories
  server.get("/api/memories", async (req) => {
    const o = q(
      z.object({ space: z.string().optional(), status: z.string().optional(), kind: z.string().optional(), q: z.string().optional(), tag: z.string().optional(), folder: z.string().optional(), unfiled: z.string().optional(), review: z.enum(["pending", "keep", "rewrite", "retract"]).optional() }),
      req.query,
    );
    const folder = o.unfiled ? null : normalizeFolder(o.folder) || undefined;
    const inFolder = (m: { folder: string }) => (folder === undefined ? true : folder === null ? !m.folder : m.folder === folder || m.folder.startsWith(folder + "/"));
    // No space named: everything this person can read (all of it for the owner).
    if (o.space) requirePerm(app, who(req), "memories.view", o.space);
    const readable = o.space ? undefined : (spacesWithCapability(app, who(req), "memories.view") ?? undefined);
    if (o.q) {
      const hits = await search(app, o.q, { userId: who(req), spaces: o.space ? [o.space] : readable, types: ["memory"], limit: 100, includeHistory: o.status === "all" });
      return hits.map((h) => getMemory(app, h.id)).filter((m) => (!o.tag || m.tags?.includes(o.tag)) && (!o.kind || m.kind === o.kind) && inFolder(m));
    }
    return listMemories(app, { spaceId: o.space, spaceIds: readable, status: o.status ?? "active", kind: o.kind, tag: o.tag, folder, review: o.review, limit: 5000 });
  });
  // Folders: the tree on the memory page, its upkeep by hand, and an on-demand organizing pass.
  server.get("/api/memory-folders", async (req) => {
    const space = (req.query as { space?: string }).space;
    if (space) requirePerm(app, who(req), "memories.view", space);
    const readable = spacesWithCapability(app, who(req), "memories.view");
    const spaces = space ? [space] : listSpaces(app).map((s) => s.id).filter((s) => readable === null || readable.includes(s));
    return { folders: listFolders(app, spaces), unfiled: Object.fromEntries(spaces.map((s) => [s, unfiledCount(app, s)]).filter(([, n]) => n)) };
  });
  const folderBody = z.object({ space: z.string(), path: z.string().min(1), description: z.string().optional() });
  server.post("/api/memory-folders", async (req) => {
    const b = q(folderBody, req.body);
    const path = normalizeFolder(b.path);
    if (!path) throw new HttpError(400, "目录名不能为空");
    ensureFolder(app, b.space, path, b.description ?? "", "user", true);
    app.emit({ type: "changed", entity: "memory", id: path, spaceId: b.space });
    return { path };
  });
  server.patch("/api/memory-folders", async (req) => {
    const b = q(folderBody.extend({ to: z.string().optional() }), req.body);
    const path = normalizeFolder(b.path);
    if (b.description !== undefined) ensureFolder(app, b.space, path, b.description, "user", true);
    const to = b.to === undefined ? path : normalizeFolder(b.to);
    if (to !== path) relocateFolder(app, b.space, path, to, "user");
    app.emit({ type: "changed", entity: "memory", id: to, spaceId: b.space });
    return { path: to };
  });
  server.delete("/api/memory-folders", async (req) => {
    const o = q(z.object({ space: z.string(), path: z.string().min(1) }), req.query);
    return { moved: removeFolder(app, o.space, normalizeFolder(o.path), "user") };
  });
  server.post("/api/memory-folders/move", async (req) => {
    const b = q(z.object({ space: z.string(), ids: z.array(z.string()).min(1), folder: z.string() }), req.body);
    return { moved: moveMemories(app, b.space, b.ids, normalizeFolder(b.folder), "user") };
  });
  server.post("/api/memory-folders/organize", async (req) => {
    const b = q(z.object({ space: z.string() }), req.body);
    if (listRuns(app, { kind: "memory-organize", status: "queued" }).length || listRuns(app, { kind: "memory-organize", status: "running" }).length) throw new HttpError(409, "已有整理目录的运行在进行");
    return createRun(app, { kind: "memory-organize", spaceId: b.space, title: "整理记忆目录" });
  });
  server.get("/api/memory-tags", async (req) => {
    const space = (req.query as { space?: string }).space;
    if (space) requirePerm(app, who(req), "memories.view", space);
    return memoryTags(app, space, spacesWithCapability(app, who(req), "memories.view") ?? undefined);
  });
  // Recall/effectiveness accounting for memory governance.
  server.get("/api/memory-recall-stats", async (req) => {
    const o = q(z.object({ space: z.string().optional(), includeInactive: z.coerce.boolean().optional(), sort: z.enum(["recalls", "never", "unused", "recent"]).optional() }), req.query);
    const { recallStats, memoriesWithRecall } = await import("../memory/recall-stats.ts");
    return { stats: recallStats(app, { spaceId: o.space, includeInactive: o.includeInactive }), memories: memoriesWithRecall(app, { spaceId: o.space, sort: o.sort }) };
  });
  // Shortcomings seen in daily use (answers that found nothing, corrections, failures…); owner only.
  server.get("/api/shortcomings", async (req) => {
    const days = Number((req.query as { days?: string }).days ?? 7) || 7;
    const { shortcomings } = await import("../memory/gaps.ts");
    return shortcomings(app, { since: new Date(Date.now() - days * 86400_000).toISOString(), limit: 20 });
  });
  // The nightly dream: whether it is on, when it last looked, and how many digest experiences wait to be merged.
  server.get("/api/dream/status", async () => {
    const s = listSchedules(app).find((x) => x.id === "dream") ?? null;
    const last = one<{ id: string; status: string; created_at: string; finished_at: string | null }>(app.db, "select id, status, created_at, finished_at from runs where kind = 'dream' order by created_at desc limit 1") ?? null;
    const { digestExperienceCount } = await import("../memory/digest-merge.ts");
    return {
      enabled: !!s?.enabled,
      cron: s?.cron ?? null,
      next: s ? (nextRuns(app)[s.id] ?? null) : null,
      lastDreamAt: one<{ value: string }>(app.db, "select value from kv where key = 'dream_at'")?.value ?? null,
      lastRun: last ? { id: last.id, status: last.status, at: last.finished_at ?? last.created_at } : null,
      digestExperiences: digestExperienceCount(app),
    };
  });
  // Quality per backend/model, recent write-time rejections, and side-by-side comparison runs.
  server.get("/api/memory-quality", async (req) => {
    const days = Number((req.query as { days?: string }).days ?? 30) || 30;
    const ingests = all<{ id: string; title: string; space_id: string; created_at: string; profile_id: string | null }>(
      app.db,
      "select id, title, space_id, created_at, profile_id from runs where kind = 'ingest' and id in (select parent_id from runs where kind = 'ingest-shadow') order by created_at desc limit 20",
    );
    const compare = ingests.map((r) => ({
      run: r,
      live: all<{ id: string; kind: string; content: string; status: string; review_verdict: string | null; model: string | null; agent_profile: string | null }>(
        app.db,
        "select id, kind, content, status, review_verdict, model, agent_profile from memories where run_id = ? order by created_at",
        r.id,
      ),
      shadows: all<{ id: string; title: string; status: string; profile_id: string | null }>(app.db, "select id, title, status, profile_id from runs where parent_id = ? and kind = 'ingest-shadow' order by created_at", r.id).map((s) => ({
        ...s,
        writes: all<{ id: string; tool: string; args: string; verdict: string | null; verdict_note: string | null; model: string | null }>(app.db, "select id, tool, args, verdict, verdict_note, model from shadow_writes where run_id = ? order by at", s.id).map((w) => ({
          ...w,
          args: JSON.parse(w.args),
        })),
        rejected: all<{ content: string; codes: string }>(app.db, "select content, codes from memory_rejections where run_id = ?", s.id).map((x) => ({ content: x.content, codes: JSON.parse(x.codes) })),
      })),
      rejected: all<{ content: string; codes: string }>(app.db, "select content, codes from memory_rejections where run_id = ?", r.id).map((x) => ({ content: x.content, codes: JSON.parse(x.codes) })),
    }));
    return {
      stats: memoryQualityStats(app, days),
      rejections: recentRejections(app, 40),
      pending: one<{ n: number }>(app.db, "select count(*) n from memories where status = 'active' and created_by = 'agent' and reviewed_at is null")?.n ?? 0,
      review: app.config.memory.review,
      compare: app.config.memory.compare,
      runs: compare,
    };
  });
  server.get("/api/memories/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    return { memory: getMemory(app, id), history: memoryHistory(app, id) };
  });
  server.post("/api/memories", async (req) => {
    const b = q(z.object({ space: z.string().default("personal"), kind: z.enum(["fact", "agreement", "preference", "experience", "person", "decision"]), subject: z.string().optional(), content: z.string().min(1), tags: z.array(z.string()).optional(), folder: z.string().optional(), asks: z.array(z.string()).optional() }), req.body);
    const folder = normalizeFolder(b.folder);
    const m = remember(app, { spaceId: b.space, kind: b.kind, subject: b.subject, content: b.content, tags: b.tags, asks: b.asks, folder, createdBy: "user" });
    if (folder) ensureFolder(app, b.space, folder, "", "user");
    return m;
  });
  server.post("/api/memories/:id/supersede", async (req) => {
    const b = q(z.object({ content: z.string().min(1), reason: z.string().optional(), asks: z.array(z.string()).optional() }), req.body);
    return supersede(app, (req.params as { id: string }).id, { content: b.content, reason: b.reason, asks: b.asks, createdBy: "user" });
  });
  server.put("/api/memories/:id/asks", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ asks: z.array(z.string()) }), req.body);
    const before = getMemory(app, id);
    const { replaceMemoryAsks } = await import("../memory/store.ts");
    const saved = replaceMemoryAsks(app, id, b.asks);
    audit(app, who(req), "memory.asks", saved.id, { before: (before.asks ?? []).length, after: (saved.asks ?? []).length });
    return { asks: saved.asks ?? [] };
  });
  server.patch("/api/memories/:id", async (req) => {
    const b = q(z.object({ content: z.string().optional(), subject: z.string().optional(), kind: z.enum(["fact", "agreement", "preference", "experience", "person", "decision"]).optional(), tags: z.array(z.string()).optional(), asks: z.array(z.string()).optional() }), req.body);
    return updateMemoryText(app, (req.params as { id: string }).id, b);
  });
  server.delete("/api/memories/:id", async (req) => retract(app, (req.params as { id: string }).id, ((req.query as { reason?: string }).reason ?? "本人撤回").slice(0, 200)));

  // -------------------------------------------------------------------- items
  const itemBody = z.object({
    space: z.string().optional(),
    kind: z.enum(ITEM_KINDS).optional(),
    parent: z.string().nullable().optional(),
    title: z.string().optional(),
    detail: z.string().optional(),
    status: z.enum(["open", "waiting", "snoozed", "done", "cancelled", "expired"]).optional(),
    priority: z.number().int().min(1).max(3).optional(),
    dueAt: z.string().nullable().optional(),
    remindAt: z.string().nullable().optional(),
    waitingOn: z.string().nullable().optional(),
    note: z.string().optional(),
  });
  server.get("/api/item-sync", async (req) => {
    const user = who(req);
    const spaces = accessibleSpaces(app, user);
    const providers = [...itemProviders].filter(([, entry]) => !entry.spaces.length || !spaces || entry.spaces.some(s => spaces.includes(s)))
      .map(([id, entry]) => ({ id, label: entry.def.label, statuses: entry.def.statuses, writable: !!entry.def.setStatus, targetHint: entry.def.targetHint ?? null }));
    return { providers, targets: targetsOf(app, user) };
  });
  server.put("/api/item-sync", async (req) => configureTarget(app, who(req), q(targetInput, req.body)));
  server.post("/api/item-sync/:id/pull", async (req) => syncTarget(app, who(req), (req.params as { id: string }).id));
  server.post("/api/items/:id/writeback", async (req) => {
    const b = q(z.object({ writeId: z.string(), confirm: z.boolean() }), req.body);
    return decideProviderWrite(app, who(req), (req.params as { id: string }).id, b.writeId, b.confirm);
  });
  server.get("/api/items", async (req) => {
    const o = q(z.object({ space: z.string().optional(), status: z.string().optional(), kind: z.string().optional(), q: z.string().optional() }), req.query);
    const { itemExpiry } = await import("../items/expiry.ts");
    const items = listItems(app, { spaceId: o.space, status: o.status ?? "active", kind: o.kind, q: o.q, ...itemScope(app, who(req)) });
    const flowSpaces = spacesWithCapability(app,who(req),"flows.view");
    const flows = itemFlowSummaries(app, items.filter(i => !flowSpaces || flowSpaces.includes(i.spaceId)).map(i => i.id));
    // A candidate shows why the assistant made it and who did (items/auto.ts).
    const { autoInfo, creatorLabel } = await import("../items/auto-cases.ts");
    return items.map((item) => {
      const i = { ...item, flow: flows.get(item.id) ?? null };
      const a = item.status === "candidate" ? autoInfo(app, item.id) : null;
      const e = itemExpiry(app, i);
      return { ...i, ...(e ? { expiresAt: e.at, expiryText: e.text } : {}), ...(a ? { auto: { why: a.why, by: creatorLabel(a.creator), ...(a.follow ? { follow: a.follow } : {}) } } : {}) };
    });
  });
  // Items close themselves (src/items/expiry.ts): the rules, the backlog waiting for review, and "keep".
  server.get("/api/items-expiry", async (req) => {
    const { backlogApplied, dueItems, expirySince } = await import("../items/expiry.ts");
    const scope = itemScope(app, who(req));
    const row = (d: Awaited<ReturnType<typeof dueItems>>[number]) => ({ id: d.item.id, title: d.item.title, kind: d.item.kind, spaceId: d.item.spaceId, lastActivity: d.lastActivity, expiresAt: d.expiry.at, expiryText: d.expiry.text });
    const due = dueItems(app, { ...scope, withinDays: 3 });
    return {
      settings: app.config.items,
      since: expirySince(app),
      backlogApplied: backlogApplied(app),
      backlog: due.filter((d) => d.backlog).map(row),
      soon: due.filter((d) => !d.backlog).map(row),
    };
  });
  server.post("/api/items-expiry/backlog", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能处理积压");
    const b = q(z.object({ keep: z.array(z.string()).default([]) }), req.body);
    const { applyBacklog } = await import("../items/expiry.ts");
    return { expired: applyBacklog(app, b.keep) };
  });
  server.post("/api/items-expiry/sweep", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能立即收尾");
    const { sweepItems } = await import("../agents/jobs.ts");
    const { settleCodeWorks } = await import("../agents/code-branch.ts");
    return { ...(await sweepItems(app)), code: await settleCodeWorks(app) };
  });
  server.post("/api/items/:id/keep", async (req) => {
    const id = (req.params as { id: string }).id;
    requireItem(app, id, who(req), "operate");
    const { keepItem } = await import("../items/expiry.ts");
    checkProviderEdit(app, who(req), id);
    return keepItem(app, id, "user");
  });
  // A candidate the assistant made on its own (items/auto.ts): kept (opens) or not (cancelled). The same as the daily card's buttons.
  server.post("/api/items/:id/candidate", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ keep: z.boolean() }), req.body);
    const { decideCandidate } = await import("../items/auto.ts");
    return decideCandidate(app, id, b.keep, who(req), "web");
  });
  // 需求 → 发现 → 方案 → 交付, read-only from the links already stored (items/chain.ts).
  server.get("/api/items/:id/chain", async (req) => (await import("../items/chain.ts")).itemChain(app, (req.params as { id: string }).id, who(req)));
  server.get("/api/items/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const item = requireItem(app, id, who(req), "read");
    const mine = item.userId === who(req);
    const synced = mine ? providerState(app, who(req), id) : null;
    const external = synced && externalView(synced);
    // A readable excerpt per reference, only from spaces this reader may see.
    const allowed = spacesWithCapability(app, who(req), "sources.view");
    const excerpts: Record<string, { title: string; text: string }> = {};
    // The timeline entries' own references get one too: the page names their originals under each entry.
    const events = itemEvents(app, id);
    for (const ref of new Set([...item.sourceRefs, ...events.flatMap((e) => e.sourceRefs.filter((r) => r.startsWith("src:")))])) {
      const sourceId = /^src:([\w-]+)/.exec(ref)?.[1];
      if (sourceId && !(await sourceReadable(app, who(req), sourceId))) continue;
      const ex = refExcerpt(app, ref, 120, who(req));
      if (ex && (!allowed || allowed.includes(ex.spaceId))) excerpts[ref] = { title: ex.title, text: ex.text };
    }
    const { listWorkFiles } = await import("../sources/work.ts");
    const files = listWorkFiles(app, { item: id, spaces: allowed, userId: who(req) });
    const { itemExpiry } = await import("../items/expiry.ts");
    // Where the work goes on and what runs for it now (items/places.ts): only for the item's own person.
    const { itemPlaces, itemRuns } = await import("../items/places.ts");
    const { autoInfo, creatorLabel } = await import("../items/auto-cases.ts");
    const a = autoInfo(app, id);
    // One round of a 情境 (situations/instances.ts): the page says which and links to it.
    const situation = mine ? (await import("../situations/instances.ts")).instanceOfItem(app, who(req), id) : null;
    return { can: { edit: itemAccess(app, who(req), item, "write"), operate: itemAccess(app, who(req), item, "operate") }, item, external, ...(a ? { auto: { why: a.why, by: creatorLabel(a.creator), ...(a.follow ? { follow: a.follow } : {}) } } : {}), ...(situation ? { situation } : {}), events, excerpts, files, expiry: itemExpiry(app, item), materials: (await materialViews(app, id, who(req))).map(materialForPage(app, who(req))), places: mine ? itemPlaces(app, id, who(req)) : [], runs: itemRuns(app, id, who(req), !mine) };
  });
  // Requirement trees (items/requirements.ts, docs/v2/requirements.md): read by space, written as a
  // batch of operations by the owner (confirmed at once), split from an item by the req-splitter role.
  const readableSpace = (req: { headers: unknown }, id: string) => {
    const allowed = accessibleSpaces(app, who(req as never));
    if (allowed && !allowed.includes(id)) throw new HttpError(403, `不能访问空间 ${id}`);
    return id;
  };
  server.get("/api/requirements", async (req) => {
    const o = q(z.object({ space: z.string(), removed: z.coerce.boolean().optional() }), req.query);
    const { reqTree, reqStatuses } = await import("../items/requirements.ts");
    const spaceId = readableSpace(req, getSpace(app, o.space).id);
    const nodes = reqTree(app, spaceId, { removed: o.removed });
    const states = reqStatuses(app, nodes.map((n) => n.id));
    const links = all<{ node: string; n: number }>(app.db, `select node, count(*) n from (select from_id node from req_links union all select to_id node from req_links) where node in (select id from req_nodes where space_id = ?) group by node`, spaceId);
    const linkCount = new Map(links.map((l) => [l.node, l.n]));
    const work = (await import("../items/work.ts")).reqWorkMarks(app, spaceId, who(req));
    const rt = await import("../items/req-tests.ts");
    const tests = rt.testsOf(app, nodes.map((n) => n.id), 20);
    return { nodes: nodes.map((n) => ({ ...n, state: states.get(n.id) ?? null, testState: rt.testState(tests.get(n.id) ?? []), links: linkCount.get(n.id) ?? 0, work: work.get(n.id) ?? null })) };
  });
  server.get("/api/requirements/:id", async (req) => {
    const { reqDetail } = await import("../items/requirements.ts");
    const d = reqDetail(app, (req.params as { id: string }).id);
    readableSpace(req, d.node.spaceId);
    const allowed = spacesWithCapability(app, who(req), "requirements.view");
    // The delegations and branch reviews done for the items this node belongs to (items/work.ts).
    const work = (await import("../items/work.ts")).reqWork(app, d.node.id, who(req));
    // The same entries as the run page's “编码” view (src/agents/code-works.ts), with the item each was done for.
    const works = (await import("../agents/code-works.ts")).listCodeWorks(app, { roots: work.map((w) => w.rootId), ended: true, visibleTo: runAudience(app, who(req), "code.work.view") });
    // Test results (items/req-tests.ts): the latest of each test, then earlier ones, with their kept artifacts.
    const rt = await import("../items/req-tests.ts");
    const { artifactsByIds } = await import("../agents/artifacts.ts");
    const results = rt.testsOf(app, [d.node.id], 60).get(d.node.id) ?? [];
    const shots = new Map(artifactsByIds(app, [...new Set(results.flatMap((r) => r.artifacts))]).map((a) => [a.id, a]));
    const testResults = results.map((r) => ({ ...r, artifacts: r.artifacts.flatMap((id) => shots.get(id) ?? []) }));
    // The work items this node is a material of (their chain starts here: items/chain.ts), the ones this reader may read.
    const { itemAccess } = await import("../items/access.ts");
    const items = all<{ id: string; title: string; user_id: string | null; space_id: string }>(app.db, "select i.id, i.title, i.user_id, i.space_id from item_materials m join items i on i.id = m.item_id where m.kind = 'req' and m.ref = ? and i.status not in ('cancelled') order by i.updated_at desc limit 20", d.node.id)
      .filter((i) => itemAccess(app, who(req), { userId: i.user_id ?? OWNER, spaceId: i.space_id }, "read")).map((i) => ({ id: i.id, title: i.title }));
    return { ...d, links: d.links.filter((l) => !l.other || !allowed || allowed.includes(l.other.spaceId)), work, works, items, testState: rt.testState(results), testResults };
  });
  server.post("/api/requirements", async (req) => {
    const { reqOpSchema, saveReqs } = await import("../items/requirements.ts");
    const b = q(z.object({ space: z.string(), ops: z.array(reqOpSchema).min(1).max(200) }), req.body);
    const user = who(req);
    return saveReqs(app, b.ops, { by: "user", label: "本人" }, {
      canWrite: (id) => {
        readableSpace(req, id);
        if (!canWrite(app, user, id)) throw new HttpError(403, `无权修改空间 ${id}`);
      },
      canRead: (id) => void readableSpace(req, id),
      defaultSpace: getSpace(app, b.space).id,
    });
  });
  server.post("/api/items/:id/split-requirements", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ space: z.string().optional(), note: z.string().max(4000).optional() }), req.body ?? {});
    const item = requireItem(app, id, who(req), "write");
    const target = b.space ? getSpace(app, b.space).id : item.spaceId;
    readableSpace(req, target);
    if (!canWrite(app, who(req), target)) throw new HttpError(403, `无权修改空间 ${target}`);
    const { startReqSplit } = await import("../agents/req-split.ts");
    return startReqSplit(app, { itemId: id, space: target, note: b.note, userId: who(req) });
  });
  server.get("/api/items/:id/objects", async (req) => {
    const { itemObjects } = await import("../flows/plugin-objects.ts");
    return itemObjects(app, (req.params as { id: string }).id, who(req));
  });
  server.post("/api/items/:id/objects", async (req) => {
    const { attachObject } = await import("../flows/plugin-objects.ts");
    const { url } = q(z.object({ url: z.string().trim().min(1).max(4000) }), req.body);
    return attachObject(app, (req.params as { id: string }).id, url, who(req));
  });
  server.delete("/api/items/:id/objects/:object", async (req) => {
    const { detachObject } = await import("../flows/plugin-objects.ts");
    const p = req.params as { id: string; object: string };
    return detachObject(app, p.id, p.object, who(req));
  });
  // A button on an object's card: the person started it, so it runs now as them (no approval card).
  server.post("/api/items/:id/objects/:object/actions/:action", async (req) => {
    const { runObjectAction } = await import("../flows/object-actions.ts");
    const p = req.params as { id: string; object: string; action: string };
    return runObjectAction(app, p.id, p.object, p.action, who(req));
  });
  const materialBody = z.object({ kind: z.enum(["source", "conversation", "repo", "space", "run", "req", "object"]), ref: z.string().min(1), branch: z.string().optional(), base: z.string().optional(), label: z.string().optional(), note: z.string().optional() });
  server.post("/api/items/:id/materials", async (req) => {
    const b = q(z.object({ materials: z.array(materialBody).min(1) }), req.body);
    return addMaterials(app, (req.params as { id: string }).id, b.materials, who(req), "user");
  });
  server.delete("/api/items/:id/materials/:mid", async (req) => {
    const p = req.params as { id: string; mid: string };
    return { removed: removeMaterials(app, p.id, [Number(p.mid)], who(req), "user") };
  });
  server.post("/api/items", async (req) => {
    const { parent, ...b } = q(itemBody, req.body);
    // Hung under a line from the start: items/tree.ts checks it is the same person's and the levels.
    const userId = who(req), spaceId = b.space ?? personalSpaceId(userId);
    if (!itemAccess(app, userId, { userId, spaceId }, "write")) throw new HttpError(403, "不能在这个空间创建事项");
    writableParents(app, userId, null, parent);
    const made = upsertItem(app, undefined, { ...b, spaceId, userId }, "user");
    return parent ? (await import("../items/parent.ts")).setParent(app, made.id, parent, "user") : made;
  });
  server.patch("/api/items/:id", async (req) => {
    const { parent, ...b } = q(itemBody, req.body);
    const id = (req.params as { id: string }).id;
    checkProviderEdit(app, who(req), id);
    const { checkParent } = await import("../items/tree.ts");
    const { setParent } = await import("../items/parent.ts");
    const content = Object.keys(b).some(key => !["status", "note"].includes(key)) || parent !== undefined;
    const before = requireItem(app, id, who(req), content ? "write" : "operate");
    if (content && (b.status || b.note)) requireItem(app, id, who(req), "operate");
    writableParents(app, who(req), before.parentId, parent);
    if (parent) checkParent(app, id, parent);
    const updated = upsertItem(app, id, b, "user");
    return parent !== undefined ? setParent(app, id, parent, "user") : updated;
  });

  // --------------------------------------------------------------------- runs
  server.get("/api/runs", async (req) => {
    const o = q(z.object({ id: z.string().optional(), kind: z.string().optional(), exclude: z.string().optional(), space: z.string().optional(), status: z.string().optional(), parent: z.string().optional(), all: z.coerce.boolean().optional(), q: z.string().optional(), by: z.string().max(200).optional(), via: z.string().max(40).optional(), ai: z.string().max(80).optional(), model: z.string().max(120).optional(), brief: z.coerce.boolean().optional(), limit: z.coerce.number().optional(), offset: z.coerce.number().optional() }), req.query);
    // Someone other than the owner: their own runs and the ones they may read (src/auth/permissions.ts).
    const visibleTo = runAudience(app, who(req));
    const opts = { reviewAudience: runAudience(app,who(req),"code.review.view"), id: o.id, kind: o.kind, exclude: o.exclude, spaceIds: o.space ? spaceFamily(app, o.space) : undefined, status: o.status, parentId: o.parent, includeQuiet: o.all, q: o.q, by: o.by, via: o.via, ai: o.ai, model: o.model, visibleTo };
    const runs = listRuns(app, { ...opts, limit: o.limit, offset: o.offset, brief: o.brief }).map((r) => (r.status === "queued" ? { ...r, waiting: queueReason(app, r) } : r));
    return { runs, total: countRuns(app, opts) };
  });
  // Assistants (agents/assistants.ts): the main one and the bots of lark.bots, each someone's. Members add and manage their own.
  server.get("/api/assistants", async (req) => {
    const { listAssistants } = await import("../agents/assistants.ts");
    const me = who(req);
    return { assistants: (await listAssistants(app)).map((a) => ({ ...a, appId: me === OWNER || a.userId === me ? a.appId : null, ownerOpenId: me === OWNER || a.userId === me ? a.ownerOpenId : null, mine: a.userId === me, manage: (me === OWNER || a.userId === me) && a.id !== "main" })), larkEnabled: app.config.lark.enabled };
  });
  server.post("/api/assistants", async (req) => {
    const b = q(z.object({ name: z.string().max(40).optional(), description: z.string().max(200).optional(), agent: z.string().max(80).optional(), appId: z.string().max(80), appSecret: z.string().max(200), ownerOpenId: z.string().max(80).optional() }), req.body);
    return (await import("../agents/assistants.ts")).createAssistant(app, who(req), b);
  });
  server.post("/api/assistants/scan", async (req) => {
    const b = q(z.object({ name: z.string().max(40).optional(), description: z.string().max(200).optional(), agent: z.string().max(80).optional() }), req.body ?? {});
    return (await import("../agents/assistants.ts")).scanNewAssistant(app, who(req), b);
  });
  server.patch("/api/assistants/:id", async (req) => {
    const b = q(z.object({ name: z.string().max(40).optional(), description: z.string().max(200).optional(), agent: z.string().max(80).optional(), enabled: z.boolean().optional(), dailyRuns: z.number().int().min(1).max(100000).nullable().optional(), ownerOpenId: z.string().max(80).optional() }), req.body);
    return (await import("../agents/assistants.ts")).updateAssistant(app, who(req), (req.params as { id: string }).id, b);
  });
  server.delete("/api/assistants/:id", async (req) => (await import("../agents/assistants.ts")).removeAssistant(app, who(req), (req.params as { id: string }).id));
  // Backends and models of recent runs (the run page's “后端 / 模型” filter), within the runs this person may read.
  server.get("/api/runs/ais", async (req) => ({ backends: runAis(app, { visibleTo: runAudience(app, who(req)) }) }));
  // People behind recent runs (the run page's “触发人” filter); someone other than the owner sees those of their own runs.
  server.get("/api/runs/triggerers", async (req) => {
    const { triggerers } = await import("../core/run-trigger.ts");
    return { people: triggerers(app, { visibleTo: runReadableSpaces(app, who(req)) === null ? undefined : who(req) }) };
  });
  // Coding work, one entry per delegation or branch review (src/agents/code-works.ts): the run page's “编码” view.
  server.get("/api/code-works", async (req) => {
    const o = q(z.object({ space: z.string().optional(), q: z.string().optional(), ended: z.coerce.boolean().optional(), limit: z.coerce.number().optional() }), req.query);
    const visibleTo = runAudience(app, who(req), "code.work.view");
    const { listCodeWorks } = await import("../agents/code-works.ts");
    return listCodeWorks(app, { spaces: o.space ? spaceFamily(app, o.space) : undefined, q: o.q, ended: o.ended, limit: o.limit, visibleTo });
  });
  server.get("/api/code-works/:id", async (req) => {
    const visibleTo = runAudience(app, who(req), "code.work.view");
    const work = (await import("../agents/code-works.ts")).codeWork(app, (req.params as { id: string }).id, visibleTo);
    if (!work) throw new HttpError(404, "没有这次交办");
    return work;
  });
  server.get("/api/agent-work/:id/board", async (req) => {
    const { boardForReader } = await import("../agents/progress.ts");
    return boardForReader(app, (req.params as { id: string }).id, { user: who(req) });
  });
  const progressQuery = z.object({ summary: z.enum(["true", "false"]).optional(), history: z.enum(["true", "false"]).optional() });
  server.get("/api/runs/:id/progress", async (req, reply) => {
    const { runProgress, progressPage } = await import("../agents/progress.ts");
    const { history, summary } = q(progressQuery, req.query);
    const page = progressPage(runProgress(app, (req.params as { id: string }).id, { user: who(req) }, history === "true"));
    reply.header("X-Omem-Total-Usage", JSON.stringify(page.totalUsage));
    return summary === "true" ? page : page.views;
  });
  server.get("/api/items/:id/progress", async (req, reply) => {
    const { itemProgress, progressPage } = await import("../agents/progress.ts");
    const { history, limit, summary } = q(progressQuery.extend({ limit: z.coerce.number().int().min(1).max(100).optional() }), req.query);
    const page = progressPage(itemProgress(app, (req.params as { id: string }).id, { user: who(req) }, history === "true", limit));
    reply.header("X-Omem-Total-Usage", JSON.stringify(page.totalUsage));
    return summary === "true" ? page : page.views;
  });
  // Who may read it is checked by the route (src/auth/routes.ts); its sub-runs only as far as they are readable too.
  server.get("/api/runs/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const o = q(z.object({ after: z.coerce.number().optional() }), req.query);
    const r = getRun(app, id);
    // A mention run's handling is not its sub-run (it runs as the owner's own work), but it is what came of it.
    const linked = r.kind === "mention" ? [r.output?.handleRun, r.output?.joined].filter((x): x is string => typeof x === "string") : [];
    const audience = { visibleTo:runAudience(app,who(req)), reviewAudience:runAudience(app,who(req),"code.review.view") };
    const children = [...listRuns(app, { parentId: id,...audience }), ...linked.flatMap(x => listRuns(app, { id:x, includeQuiet:true,...audience }))]
      .filter((c,i,rows) => rows.findIndex(child => child.id === c.id) === i);
    const showReview = !["code","review"].includes(r.kind) || canAccessRun(app,who(req),id,"code.review.view");
    const reviewerSpaces = spacesWithCapability(app,who(req),"code.review.view");
    const diff = r.kind === "code" && showReview ? codeDiffView(app,id) : null;
    const events = runEvents(app,id,o.after ?? 0);
    const mine = runUser(app,id) === who(req);
    const boardId = r.input.boardTaskId ? r.parentId : r.output.boardId ?? id;
    const board = typeof boardId === "string" && one(app.db, "select 1 from agent_work_tasks where work_id=? limit 1", boardId)
      && canReadRun(app, who(req), boardId) ? { workId: boardId, taskId: r.input.boardTaskId } : undefined;
    return {
      cloudArtifacts: showReview ? (await import("../agents/doubao.ts")).doubaoArtifacts(app, id) : [],
      can: { operate: canAccessRun(app, who(req), id, "runs.operate"), edit: can(app, who(req), "code.delegate") && (who(req) === OWNER || mine), prompts: who(req) === OWNER || mine }, board, run: { ...r, ...(!showReview ? {input:{},output:{},error:null} : diff ? { output: diff.output } : {}), waiting: queueReason(app, r) }, events: events.map(e => visibleRunEvent(app, who(req), e, showReview)), children, patches: diff?.patches.filter(p => !reviewerSpaces || reviewerSpaces.includes(p.space)), context: runContext(app, r, who(req)), writes: runWrites(app, r).filter(w => writeVisible(app, who(req), w)), reply: (await import("../agents/reply-outcomes.ts")).replyOutcome(app, id)
    };
  });
  // What one turn of the run sent its agent (agents/prompt-log.ts): the instructions carry the preferences
  // and experience of whoever the run worked for, so only that person and the owner read them.
  server.get("/api/runs/:id/prompts/:seq", async (req) => {
    const { id, seq } = req.params as { id: string; seq: string };
    if (who(req) !== OWNER && runUser(app, id) !== who(req)) throw new HttpError(403, "只有本人和这次运行为之工作的人能看提示词原文");
    const found = (await import("../agents/prompt-log.ts")).promptOfEvent(app, id, Number(seq));
    if (!found) throw new HttpError(404, "这次运行没有这条提示词记录");
    return found;
  });
  // The owner read the follow-up and says the label is wrong (agents/reply-outcomes.ts).
  server.post("/api/runs/:id/reply-outcome", async (req) => {
    const b = q(z.object({ label: z.string(), why: z.string().max(400).optional() }), req.body);
    return (await import("../agents/reply-outcomes.ts")).reviseReply(app, (req.params as { id: string }).id, b.label, "本人", b.why?.trim() || "本人在运行页改的");
  });
  // The sweep of answers (agents/outcome-review.ts, docs/v2/reply-sweep.md): how far it is, and the owner
  // starting it further back (a trial stretch first, `reset` to read a range again, `rejudge` to read again
  // only what another judge than the role's AI read) or stopping that.
  server.get("/api/replies/sweep", async () => (await import("../agents/outcome-review.ts")).sweepStatus(app));
  server.post("/api/replies/sweep", async (req) => {
    const b = q(z.object({ since: z.string().min(4), until: z.string().optional(), limit: z.number().int().min(1).max(1_000_000).optional(), perDay: z.number().int().min(1).max(5000).optional(), reset: z.boolean().optional(), rejudge: z.boolean().optional() }), req.body);
    return (await import("../agents/outcome-review.ts")).startSweepJob(app, b);
  });
  server.delete("/api/replies/sweep", async () => (await import("../agents/outcome-review.ts")).stopSweepJob(app));
  // What the sweep made of the answers: tasks with their answers, and the data looked up, in a period.
  server.get("/api/reply-tasks", async (req) => {
    const o = q(z.object({ from: z.string().optional(), to: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }), req.query);
    return (await import("../agents/outcome-review.ts")).listReplyTasks(app, o);
  });
  server.get("/api/data-queries", async (req) => {
    const o = q(z.object({ from: z.string().optional(), to: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }), req.query);
    return (await import("../agents/outcome-review.ts")).listDataQueries(app, o);
  });
  // Kinds of task (agents/task-types.ts): the sweep defines them as they come up; the owner keeps the list.
  server.get("/api/task-types", async (req) => {
    const o = q(z.object({ all: z.string().optional() }), req.query);
    return (await import("../agents/task-types.ts")).listTaskTypes(app, { all: o.all === "1" });
  });
  server.post("/api/task-types", async (req) => {
    const b = q(z.object({ name: z.string().min(2).max(40), parent: z.string().max(40).optional(), description: z.string().max(200).default(""), spaces: z.array(z.string()).max(50).optional() }), req.body);
    return (await import("../agents/task-types.ts")).defineTaskType(app, { ...b, by: "owner" });
  });
  server.put("/api/task-types/:id", async (req) => {
    const b = q(z.object({ name: z.string().min(2).max(40).optional(), description: z.string().max(200).optional(), parent: z.string().max(40).nullable().optional(), spaces: z.array(z.string()).max(50).optional(), status: z.enum(["active", "dropped"]).optional(), mergeInto: z.string().optional(), note: z.string().max(200).nullable().optional() }), req.body);
    return (await import("../agents/task-types.ts")).updateTaskType(app, (req.params as { id: string }).id, b);
  });
  server.get("/api/code/:id/improve", async (req) => {
    const { improvementOf } = await import("../agents/improve.ts");
    return improvementOf(app, (req.params as { id: string }).id);
  });
  // Folders to open in an editor; `local`: the page is on this machine (loopback, no token), so a
  // local link works; otherwise the viewer reaches them over SSH (`host` keys their alias for it).
  server.get("/api/runs/:id/folders", async (req) => {
    const id = (req.params as { id: string }).id;
    const local = !bearer(req) && /^(127\.|::1$|::ffff:127\.)/.test(req.ip ?? "");
    return { local, host: hostname(), platform: process.platform, folders: codeFolders(app, id) };
  });
  // Web VS Code (src/server/ide-web.ts): an ordinary link (the token as a query, like downloads)
  // starts serve-web, gives the owner's browser the session cookie that opens /ide and redirects
  // there; /ide itself is proxied raw, body unread.
  // Which VS Code CLI web VS Code would run here (the gear menu shows it next to the command field).
  server.get("/api/ide/cli", async () => {
    const found = ideCli(app);
    return { command: app.config.ide.web.command ?? null, found: found?.path ?? null };
  });
  server.get("/api/ide/open", async (req, reply) => {
    if (who(req) !== OWNER) throw new HttpError(403, "网页版 VS Code 只对本人开放");
    const { folder } = q(z.object({ folder: z.string().optional(), token: z.string().optional() }), req.query);
    // Opened in a new tab: a readable sentence, not JSON.
    // Still downloading a server build: the page under /ide shows how far it is.
    const failed = await ensureIdeWeb(app).then(() => null, (e: Error) => (e instanceof IdeNotReady ? null : e.message));
    if (failed) return reply.code(503).type("text/plain; charset=utf-8").send(failed);
    reply.header("set-cookie", newIdeSession()).header("cache-control", "no-store");
    return reply.redirect(`${IDE_BASE}/${folder ? `?folder=${encodeURIComponent(ideFolder(folder))}` : ""}`);
  });
  await server.register(async (ide) => {
    ide.removeAllContentTypeParsers();
    ide.addContentTypeParser("*", (_req, _payload, done) => done(null));
    const pass = async (req: FastifyRequest, reply: FastifyReply) => {
      reply.hijack();
      await proxyIde(app, req.raw, reply.raw);
    };
    ide.all(IDE_BASE, pass);
    ide.all(`${IDE_BASE}/*`, pass);
    // A peer's web VS Code through this node (`omem peer open` of a peer reached via this one):
    // forwarded raw like /ide itself; the auth hook above already let only the owner in.
    const relay = async (req: FastifyRequest, reply: FastifyReply) => {
      const { tunnelHttp } = await import("../core/peer-tunnel.ts");
      const hops = Number(req.headers["x-omem-hops"] ?? 0);
      if (hops > 3) throw new HttpError(508, "设备转发层数过多");
      const { id } = req.params as { id: string };
      reply.hijack();
      tunnelHttp(app, id, req.url.slice(`/api/peers/${encodeURIComponent(id)}`.length), req.raw, reply.raw, hops + 1);
    };
    ide.all("/api/peers/:id/ide", relay);
    ide.all("/api/peers/:id/ide/*", relay);
    ide.all("/api/peers/:id/remote/*", relay);
    ide.get("/api/peers/:id/api/ide/open", relay);
  });
  attachIdeUpgrade(app, server.server);
  // Remote operation (docs/v2/remote.md): a browser page or the desktop of this machine through aad.
  await registerRemoteRoutes(server, app, who);
  attachRemoteUpgrade(app, server.server);
  server.addHook("onClose", async () => closeRemote(app));
  // Previews of a delegation's workspace (docs/v2/preview.md): routes and the port tunnel.
  registerPreviewRoutes(server, app, who);
  attachPreviewUpgrade(app, server.server);
  registerArtifactRoutes(server, app, who);
  registerDesignRoutes(server, app, who);
  registerMockRoutes(server, app, who);
  registerUiDesignSpecRoutes(server, app, who);
  registerBrowserBridge(server, app);
  registerBrowserWatchRoutes(server, app, who);
  registerSiteRoutes(server, app, who);
  registerMockAssistRoute(server, app, who);
  registerTabPlanRoutes(server, app, who);
  // Each person's own AI accounts (docs/v2/agent-accounts.md).
  registerAgentAccountRoutes(server, app, who);
  registerFlowRoutes(server, app, who);
  // Work lines (items/work-http.ts): the work page, a line's page, parents, next steps, refresh.
  (await import("../items/work-http.ts")).registerWorkRoutes(server, app, who);
  // 「关注」(channels/listen-http.ts): 连接 → 飞书会话.
  (await import("../channels/listen-http.ts")).registerListenRoutes(server, app, who);
  // 预查库 and 快速通道 (rules/probes-http.ts, docs/v2/first-look.md).
  (await import("../rules/probes-http.ts")).registerProbeRoutes(server, app, who);
  // Metrics (src/data/): an item's numbers, omem's own use.
  (await import("../data/http.ts")).registerMetricRoutes(server, app, who);
  // The design assistant's briefs (uidesign/, docs/v2/ui-design.md §5).
  (await import("../uidesign/briefs-http.ts")).registerUiDesignRoutes(server, app, who);
  // Interface checks and their findings (uidesign/checks.ts, docs/v2/ui-design.md §8.5).
  (await import("../uidesign/checks-http.ts")).registerUiDesignCheckRoutes(server, app, who);
  // Prototypes in a business repository (uidesign/protos.ts, §6).
  (await import("../uidesign/protos-http.ts")).registerUiDesignProtoRoutes(server, app, who);
  // Comments on a prototype, and the overlay on its preview page (uidesign/comments.ts, §7).
  (await import("../uidesign/comments-http.ts")).registerUiDesignCommentRoutes(server, app, who);
  // Node pairs of comparison checks, and the comparison after a prototype is migrated (uidesign/compare-check.ts, §8.4).
  (await import("../uidesign/compare-http.ts")).registerUiDesignCompareRoutes(server, app, who);
  // The style-only delegation (uidesign/fix.ts, §7).
  (await import("../uidesign/fix-http.ts")).registerUiDesignFixRoutes(server, app, who);
  // “走查这一页” from the extension's side panel (uidesign/walk.ts, §8.6).
  (await import("../uidesign/walk-http.ts")).registerUiDesignWalkRoutes(server, app, who);
  // The data page's numbers of the design work (uidesign/stats.ts, §15).
  (await import("../uidesign/stats-http.ts")).registerUiDesignStatsRoutes(server, app, who);
  // omem's Figma plugin: pairing on the account page, and the plugin's own task channel (§9.3).
  registerFigmaPluginRoutes(server, app, who);
  registerLongTaskRoutes(server, app, who);
  registerStudyRoutes(server, app, who);
  attachPluginStreams(app, server.server);
  // Devices that dial in so this one can call them back, and the streams they open for it (core/peer-back.ts).
  const peerBack = await import("../core/peer-back.ts");
  peerBack.attachPeerBack(app, server.server);
  // Before the server waits for its connections: the ones this keeps open would hold it.
  server.addHook("preClose", async () => peerBack.stopPeerBack(app));
  // Its WebSocket: upgrades skip the hooks, so the owner's token is checked here.
  server.server.on("upgrade", async (req, socket, head) => {
    // Another device runs one of this device's agents (core/peer-acp.ts): the owner's token.
    if (ACP_PATH.test(req.url ?? "")) {
      const h = req.headers.authorization;
      const user = h?.startsWith("Bearer ") ? userForToken(app, h.slice(7)) : null;
      const owner = h?.startsWith("Bearer ") ? user === OWNER : !app.config.token && trustedLocal(req, req.socket.remoteAddress ?? "", { refuseProxied: app.config.auth.enabled });
      if (!owner) {
        // Another person's server borrowing a backend it was lent (core/mesh.ts): within the grant's uses a day.
        const lend = user ? (await import("../core/mesh.ts")).lendAllowed(app, user, new URL(req.url ?? "/", "http://x").searchParams.get("agent") ?? "") : { ok: false as const, reason: undefined };
        if (!lend.ok) return void socket.end(lend.reason ? `HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain; charset=utf-8\r\nconnection: close\r\n\r\n${lend.reason}` : "HTTP/1.1 401 Unauthorized\r\n\r\n");
      }
      return void serveAcp(app, req, socket, head, user ?? OWNER);
    }
    const m = /^\/api\/peers\/([^/?]+)(\/.*)$/.exec(req.url ?? "");
    if (!m) return;
    // A middle node passes on any upgrade of its owner, whatever the path: the device at the end
    // checks the token and the path itself, so a new tunnel there (a preview's port, …) needs no
    // newer omem on the nodes in between.
    const { tunnelUpgrade } = await import("../core/peer-tunnel.ts");
    const h = req.headers.authorization;
    const hops = Number(req.headers["x-omem-hops"] ?? 0);
    if (!h?.startsWith("Bearer ") || userForToken(app, h.slice(7)) !== OWNER) return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    if (hops > 3) return void socket.end("HTTP/1.1 508 Loop Detected\r\n\r\n");
    tunnelUpgrade(app, decodeURIComponent(m[1]), m[2], req, socket, head, hops + 1);
  });
  // serve-web outlives omem (ide-process.ts): windows open on it reconnect after a restart. `omem service stop` stops it.
  server.addHook("onClose", async () => detachIdeWeb());
  server.addHook("onClose", async () => closeAcpServing());
  // The delegations an editor opened on `folder` belongs to (the VS Code extension, docs/v2/ide.md).
  server.get("/api/code-runs/at", async (req) => {
    const { folder } = q(z.object({ folder: z.string().min(1) }), req.query);
    return { runs: codeRunsAt(app, folder, who(req) === OWNER ? null : who(req)) };
  });
  // Reading a run is not running it: stopping or retrying is for its user, the owner, or whoever may read all runs.
  // A read-only link to a review's conclusion for someone outside omem (core/shares.ts shareReview).
  server.post("/api/runs/:id/share-review", async (req) => {
    const id = (req.params as { id: string }).id;
    if (who(req) !== OWNER && !canReadRun(app, who(req), id)) throw new HttpError(403, "看不了这次运行");
    if (who(req) !== OWNER) requirePerm(app, who(req), "share.external");
    const { shareReview } = await import("../core/shares.ts");
    const s = await shareReview(app, id, who(req));
    audit(app, who(req), "share.review", id, { share: s.id });
    return s;
  });
  server.post("/api/runs/:id/cancel", async (req) => {
    const id = (req.params as { id: string }).id;
    // Stopping a coding round from the page is the owner's stop: no automatic round after it.
    const r = getRun(app, id);
    if (r.kind === "code" && ["queued", "running"].includes(r.status)) {
      const { stopCodeWork } = await import("../agents/code-steer.ts");
      stopCodeWork(app, id, "本人在网页上停下");
      return getRun(app, id);
    }
    return cancelRun(app, id);
  });
  server.post("/api/runs/:id/retry", async (req) => {
    const id = (req.params as { id: string }).id;
    return (await import("../agents/retry.ts")).retryRun(app, id);
  });
  // A round waiting for an outside Agent to code, done by this machine's Agents instead (review-fix.ts codeHere).
  server.post("/api/runs/:id/code-here", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    return (await import("../agents/review-fix.ts")).codeHere(app, id, who(req));
  });
  server.get("/api/runs/:id/apply-targets",async (req) => codeApplyTargets(app, (req.params as { id: string }).id));
  server.post("/api/runs/:id/apply", async (req) => {
    // `spaces`: push only these repositories of a delegation on work branches; the others are left as they are.
    const b = q(z.object({ squash: z.string().trim().max(10000).optional(), force: z.boolean().optional(), spaces: z.array(z.string().min(1)).max(50).optional() }), req.body ?? {});
    return applyCodeRun(app, (req.params as { id: string }).id, { squash: b.squash || undefined, force: b.force, spaces: b.spaces });
  });
  // A delegation's work branch (src/agents/code-branch.ts): its state, and what the owner does with it before confirming.
  server.get("/api/runs/:id/branch", async (req) => {
    const id = (req.params as { id: string }).id;
    const owner = one<{ user_id: string | null }>(app.db, "select user_id from runs where id = ?", id)?.user_id;
    if (who(req) !== OWNER && owner !== who(req)) throw new HttpError(404, "运行不存在");
    return (await import("../agents/code-branch.ts")).branchStatus(app, id);
  });
  server.post("/api/runs/:id/branch", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ space: z.string().min(1), action: z.enum(["rename", "checkout", "squash"]), name: z.string().trim().max(200).optional(), message: z.string().trim().max(10000).optional() }), req.body);
    if (who(req) !== OWNER) throw new HttpError(403, "分支操作只对本人开放");
    const m = await import("../agents/code-branch.ts");
    if (b.action === "rename") return m.renameWorkBranch(app, id, b.space, b.name ?? "");
    if (b.action === "checkout") return m.checkoutInMain(app, id, b.space);
    return m.squashWorkBranch(app, id, b.space, b.message ?? "");
  });
  // Merge or rebase the work branch onto another branch: a round of Git work, conflicts to the coding Agent.
  server.post("/api/runs/:id/sync", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ onto: z.string().trim().min(1).max(200), mode: z.enum(["merge", "rebase"]).optional() }), req.body);
    if (who(req) !== OWNER) throw new HttpError(403, "分支操作只对本人开放");
    return (await import("../agents/code.ts")).queueSyncRound(app, id, { onto: b.onto, mode: b.mode ?? "merge" }, who(req));
  });
  server.get("/api/runs/:id/git", async (req) => {
    const { space } = q(z.object({ space: z.string().min(1) }), req.query);
    if (!(scopeFor(app, who(req), [space]) ?? [space]).includes(space)) throw new HttpError(403, "不能访问该仓库");
    return readCodeGit(app, (req.params as { id: string }).id, space);
  });
  server.post("/api/runs/:id/git", async (req) => {
    const body = q(codeGitActionSchema, req.body);
    if (!(scopeFor(app, who(req), [body.space]) ?? [body.space]).includes(body.space)) throw new HttpError(403, "不能访问该仓库");
    return actCodeGit(app, (req.params as { id: string }).id, body, who(req));
  });
  // The target branch moved since the work began: redo the work on its latest commit (code-sync.ts).
  server.post("/api/runs/:id/move-to-target", async (req) => {
    const body = q(z.object({ mode: z.enum(["merge", "rebase"]).default("merge") }), req.body ?? {});
    const id = (req.params as { id: string }).id;
    const owner = one<{ user_id: string | null }>(app.db, "select user_id from runs where id = ?", id)?.user_id;
    if (who(req) !== OWNER && owner !== who(req)) throw new HttpError(404, "运行不存在");
    return (await import("../agents/code.ts")).queueMoveToTarget(app, id, who(req), body.mode);
  });
  // CI of what the delegation pushed (agents/code-ci.ts): its watches, and look again / stop / fix once more.
  server.get("/api/runs/:id/ci", async (req) => {
    const m = await import("../agents/code-ci.ts");
    const user = who(req);
    return { watches: m.ciWatchesFor(app, user, { runId: (req.params as { id: string }).id }, scopeFor(app, user, null)) };
  });
  server.post("/api/runs/:id/ci", async (req) => {
    const b = q(z.object({ action: z.enum(["recheck", "stop", "fix"]), watch: z.string().optional() }), req.body);
    const m = await import("../agents/code-ci.ts");
    const user = who(req);
    return m.ciAction(app, user, { runId: (req.params as { id: string }).id }, b.action, scopeFor(app, user, null), b.watch);
  });
  server.post("/api/runs/:id/discard", async (req) => {
    discardCodeRun(app, (req.params as { id: string }).id);
    return { ok: true };
  });
  // ---- delegations driven by tasks (docs/v2/coding-loop.md; agents/code-tasks.ts, code-loop.ts)
  server.get("/api/runs/:id/tasks", async (req) => {
    const id = (req.params as { id: string }).id;
    const t = await import("../agents/code-tasks.ts");
    if (!t.isTaskWork(app, id)) return { taskMode: false };
    const rootId = t.workRootOf(app, id);
    if (!canAccessRun(app, who(req), rootId, "code.work.view")) throw new HttpError(404, "交办不存在");
    const last = t.lastRound(app, rootId);
    const w = t.workState(app, rootId);
    return {
      taskMode: true, rootId, tasks: t.listTasks(app, rootId), checkpoints: t.listCheckpoints(app, rootId), artifacts: (await import("../agents/artifacts.ts")).artifactCounts(app, rootId),
      work: { budget: w.budget, budgetBy: w.budgetBy ?? null, until: w.until, round: Number(last.input.round ?? 1), lastRunId: last.id, paused: w.paused ?? null, viewed: w.viewed?.[who(req)] ?? 0, status: last.status, verdict: last.output.verdict ?? null, stage: last.output.reviewStage ?? null, reverts: (w.reverts ?? []).flatMap((r) => (r.seq !== undefined ? [r.seq] : [])), pending: (w.reverts ?? []).map(t.revertLabel), max: app.config.agents.autoAdvance.codeRoundsMax, look: w.look ? { checks: w.look.checks.map((c) => c.name), ai: Object.fromEntries(w.look.checks.map((c) => [c.name, w.lookAI?.[c.name] ?? null])) } : null },
    };
  });
  // The owner adds a task: it is coded in the next round (now, when nothing is running).
  server.post("/api/runs/:id/tasks", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    const b = q(z.object({ title: z.string().trim().min(1).max(200), detail: z.string().max(8000).optional() }), req.body);
    const t = await import("../agents/code-tasks.ts");
    if (!t.isTaskWork(app, id)) throw new HttpError(400, "这次交办不是按修改项推进的");
    const rootId = t.workRootOf(app, id);
    const task = t.addTask(app, rootId, { title: b.title, doneWhen: b.detail?.trim() ?? "", kind: "owner", origin: { note: b.detail?.trim() || b.title } }, who(req));
    const next = await (await import("../agents/code-loop.ts")).advanceWork(app, rootId, { owner: true });
    return { task, next: next?.id ?? null };
  });
  // Another stage review of a task-driven delegation, from a checkpoint (code-loop.ts reviewAgain).
  server.post("/api/runs/:id/review-again", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    const b = q(z.object({ from: z.number().int().min(0).optional() }), req.body ?? {});
    const t = await import("../agents/code-tasks.ts");
    if (!t.isTaskWork(app, id)) throw new HttpError(400, "这次交办不是按修改项推进的");
    const next = (await import("../agents/code-loop.ts")).reviewAgain(app, t.workRootOf(app, id), { from: b.from });
    return { next: next.id };
  });
  server.post("/api/runs/:id/tasks/:seq", async (req) => {
    const { id, seq: raw } = req.params as { id: string; seq: string };
    ownRun(req, id);
    const b = q(z.object({ action: z.enum(["answer", "skip", "reopen", "wontdo", "revert"]), choice: z.string().max(200).nullable().optional(), text: z.string().max(8000).optional(), redo: z.boolean().optional() }), req.body);
    const t = await import("../agents/code-tasks.ts");
    const loop = await import("../agents/code-loop.ts");
    if (!t.isTaskWork(app, id)) throw new HttpError(400, "这次交办不是按修改项推进的");
    const rootId = t.workRootOf(app, id);
    const seq = t.parseTaskRef(raw);
    const task = t.getTask(app, rootId, seq);
    const by = who(req);
    let next: { id: string } | null = null;
    if (b.action === "answer" || b.action === "skip") next = await loop.answerTask(app, rootId, seq, { choice: b.choice ?? null, text: b.text ?? null, skip: b.action === "skip" }, by);
    else if (b.action === "wontdo") {
      if (!b.text?.trim()) throw new HttpError(400, "不做要写一句理由");
      if (["done", "wontdo", "reverted"].includes(task.state)) throw new HttpError(409, `${t.taskLabel(seq)} 已经是「${t.TASK_STATE_LABEL[task.state]}」`);
      t.updateTask(app, rootId, seq, { state: "wontdo", answer: b.text.trim() }, { by, kind: "owner", text: `本人决定不做：${b.text.trim()}` });
      loop.closeTaskAsk(app, rootId, seq);
      next = await loop.advanceWork(app, rootId, { owner: true });
    } else if (b.action === "reopen") {
      if (!["done", "wontdo", "reverted"].includes(task.state)) throw new HttpError(409, `${t.taskLabel(seq)} 还没结束，不用重开`);
      t.updateTask(app, rootId, seq, { state: "todo", attempts: 0 }, { by, kind: "owner", text: `本人要求重做${b.text?.trim() ? `：${b.text.trim()}` : ""}` });
      next = await loop.advanceWork(app, rootId, { owner: true });
    } else {
      t.scheduleRevert(app, rootId, seq, b.text?.trim() || "本人要求回退", by, { redo: b.redo ?? false });
      next = await loop.advanceWork(app, rootId, { owner: true });
    }
    return { task: t.getTask(app, rootId, seq), next: next?.id ?? null };
  });
  // Take back a stretch (to a checkpoint), a file (as it was at a revision) or one hunk; the next round does it first.
  server.post("/api/runs/:id/revert", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    const b = q(z.object({
      checkpoint: z.number().int().min(0).optional(),
      file: z.object({ space: z.string().min(1), path: z.string().min(1).max(1000), rev: z.string().min(7).max(64) }).optional(),
      patch: z.object({ space: z.string().min(1), text: z.string().min(1).max(200_000) }).optional(),
      reason: z.string().max(4000).optional(),
    }), req.body);
    const t = await import("../agents/code-tasks.ts");
    if (!t.isTaskWork(app, id)) throw new HttpError(400, "这次交办不是按修改项推进的");
    const rootId = t.workRootOf(app, id);
    const { worktreesOf } = await import("../agents/code.ts");
    const op = b.checkpoint !== undefined ? { checkpoint: b.checkpoint } : b.file ? { file: b.file } : b.patch ? { patch: b.patch } : null;
    if (!op) throw new HttpError(400, "要回退什么：检查点、文件或一段改动");
    t.scheduleWorkRevert(app, rootId, worktreesOf(app, rootId), { ...op, reason: b.reason } as never, who(req));
    const next = await (await import("../agents/code-loop.ts")).advanceWork(app, rootId, { owner: true });
    return { reverts: (t.workState(app, rootId).reverts ?? []).map(t.revertLabel), next: next?.id ?? null };
  });
  server.post("/api/runs/:id/work", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    const b = q(z.object({ paused: z.boolean().optional(), viewed: z.number().int().min(0).optional() }), req.body);
    const t = await import("../agents/code-tasks.ts");
    if (!t.isTaskWork(app, id)) throw new HttpError(400, "这次交办不是按修改项推进的");
    const rootId = t.workRootOf(app, id);
    let next: { id: string } | null = null;
    if (b.viewed !== undefined) t.setWorkState(app, rootId, { viewed: { ...(t.workState(app, rootId).viewed ?? {}), [who(req)]: b.viewed } });
    if (b.paused === true) t.setWorkState(app, rootId, { paused: "owner" });
    if (b.paused === false) {
      t.setWorkState(app, rootId, { paused: null });
      next = await (await import("../agents/code-loop.ts")).advanceWork(app, rootId, { owner: true });
    }
    return { work: t.workState(app, rootId), next: next?.id ?? null };
  });
  // A file at a commit of the work's repositories (VS Code's two sides of a task's change).
  server.get("/api/runs/:id/file-at", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    const o = q(z.object({ space: z.string().min(1), path: z.string().min(1).max(1000), rev: z.string().min(7).max(64) }), req.query);
    const t = await import("../agents/code-tasks.ts");
    const { worktreesOf } = await import("../agents/code.ts");
    const bytes = t.fileAt(app, worktreesOf(app, t.workRootOf(app, id)), o.space, o.path, o.rev);
    if (!bytes) return { missing: true, text: "" };
    if (bytes.subarray(0, 8000).includes(0)) return { binary: true, text: "" };
    return { text: bytes.toString("utf8") };
  });
  // One task's change, a stretch between checkpoints, everything since the viewer last looked, or the branch against another.
  server.get("/api/runs/:id/task-diff", async (req) => {
    const id = (req.params as { id: string }).id;
    const o = q(z.object({ tasks: z.string().regex(/^[\dTt, ]+$/).optional(), from: z.coerce.number().int().min(0).optional(), to: z.coerce.number().int().min(0).optional(), since: z.enum(["viewed"]).optional(), base: z.string().max(200).regex(/^(?!-)[\w./-]+$/, "分支名不对").optional(), work: z.enum(["1"]).optional() }), req.query);
    const t = await import("../agents/code-tasks.ts");
    // Tasks and checkpoints only exist on a task-driven work; the whole change (`work`) and the branch
    // against another (`base`) are there for every delegation and branch review, also one an outside
    // Agent codes and has not handed in yet.
    const byTask = o.tasks !== undefined || o.from !== undefined || o.to !== undefined || o.since !== undefined;
    const taskWork = t.isTaskWork(app, id);
    if (!taskWork && byTask) throw new HttpError(400, "这次交办不是按修改项推进的：只能看全部改动（work=1）或和某个分支比较（base=）");
    const rootId = t.workRootOf(app, id);
    if (!canAccessRun(app, who(req), rootId, "code.review.view")) throw new HttpError(404, "交办不存在");
    const tasks = o.tasks ? o.tasks.split(/[,\s]+/).filter(Boolean).map((x) => t.parseTaskRef(x)) : undefined;
    const { worktreesOf } = await import("../agents/code.ts");
    const work = !o.base && (!!o.work || (!taskWork && !byTask));
    const allowed = spacesWithCapability(app,who(req),"code.review.view");
    const trees = worktreesOf(app,rootId).filter(w => !allowed || allowed.includes(w.space));
    return { patches: await t.workPatches(app,rootId,trees,{tasks,from:o.from,to:o.to,since:o.since,base:o.base,work,userId:who(req)}) };
  });
  server.post("/api/delegate", async (req) => {
    // `space` is where the task belongs (a repository or a project); `repos` the repositories it changes.
    const sync = z.object({ pull: z.boolean().optional(), onto: z.string().optional(), mode: z.enum(["merge", "rebase"]).optional(), fetch: z.boolean().optional() });
    const b = q(z.object({ space: z.string(), repos: z.array(z.string()).optional(), task: z.string().min(1), checkCommand: z.string().optional(), reviewTier: z.string().optional(), maxRounds: z.number().int().min(1).max(50).optional(), fromBranch: z.string().optional(), branch: z.string().trim().max(200).optional(), itemId: z.string().optional(), sync: sync.optional(), syncOnly: z.boolean().optional(), parallel: z.boolean().optional() }), req.body);
    if (b.sync && !b.sync.pull && !b.sync.onto) throw new HttpError(400, "同步要选拉取或合并 / 变基到哪个分支");
    const userId = who(req);
    const s = getSpace(app, b.space);
    const repos = codeRepos(app, s.id, b.repos).map((r) => r.id);
    const fromBranches = b.fromBranch ? Object.fromEntries(repos.map((id) => [id, b.fromBranch!])) : undefined;
    const branchNames = b.branch ? Object.fromEntries(repos.map((id) => [id, b.branch!])) : undefined;
    // A new delegation gets a new branch; only one that works on an existing branch can meet another.
    const onBranch = b.fromBranch ?? b.branch;
    if (!b.parallel && onBranch) {
      const { openDelegationOn } = await import("../agents/review-fix.ts");
      const open = openDelegationOn(app, repos, onBranch, userId);
      if (open) throw new HttpError(409, `分支 ${onBranch} 上已有没确认的交办「${open.title}」（${open.id}），在它上面接着改，或者先确认 / 丢弃它`);
    }
    if (b.itemId && getItem(app, b.itemId).userId !== userId) throw new HttpError(403, "不能使用他人的事项");
    // Another repository than the item's code: the item is background only.
    const scoped = workItem(app, b.itemId, repos);
    const r = queueCodeWork(app, { spaceId: businessOf(app, s.id), title: b.task.split("\n")[0].slice(0, 80), input: { task: b.task, checkCommand: b.checkCommand, repos, reviewTier: b.reviewTier || undefined, fromBranches, branchNames, ...scoped, ...(b.sync ? { sync: b.sync, syncOnly: !!b.syncOnly } : {}), ...(b.maxRounds && !b.syncOnly && app.config.agents.autoAdvance.taskLoop ? { maxRounds: b.maxRounds } : {}) }, userId });
    return r;
  });

  // ------------------------------------------------------------------- code review (docs/v2/review.md)
  server.get("/api/review-tiers", async () => {
    const { reviewTiers } = await import("../agents/review.ts");
    return { tiers: reviewTiers(app).map(({ id, name, checks }) => ({ id, name, checkCount: checks.length })) };
  });
  server.get("/api/review-settings", async () => {
    const { reviewChecks, reviewTiers } = await import("../agents/review.ts");
    const checks = reviewChecks(app).map((c) => {
      let ai: { profile: string; model?: string; effort?: string } | null = null;
      try {
        const spec = c.builtin ? null : readAgentSpec(app, c.name);
        const p = resolveRunProfile(app, { actor: spec ? { spec } : { role: c.name as RoleName }, profileId: c.builtin ? app.config.agents.roles[c.name] : undefined });
        ai = { profile: p.id, model: p.model, effort: p.effort };
      } catch { /* missing profile or backend: shown as such */ }
      return { ...c, ai };
    });
    // How recent delegations fell into the tiers, to judge the thresholds.
    const recent = all<{ tier: string | null; n: number }>(app.db, "select json_extract(output, '$.reviewPlan.tier') tier, count(*) n from (select output from runs where kind = 'code' and json_extract(input, '$.round') is null order by created_at desc limit 30) group by tier");
    const specs = listAgentSpecs(app).filter((s) => !checks.some((c) => c.name === s.name)).map((s) => ({ name: s.name, description: s.description }));
    return { tiers: reviewTiers(app), rereviewAllEvery: app.config.review.rereviewAllEvery, rotation: app.config.review.rotation ?? [], excludedModels: app.config.review.excludedModels ?? [], crossFamily: app.config.review.crossFamily ?? "prefer", checks, specs, recent: Object.fromEntries(recent.filter((r) => r.tier).map((r) => [r.tier, r.n])) };
  });
  server.put("/api/review-settings", async (req) => {
    const { validateReviewSettings } = await import("../agents/review.ts");
    const settings = validateReviewSettings(app, req.body);
    const next = structuredClone(app.config);
    next.review = { ...settings, excludedModels: settings.excludedModels ?? app.config.review.excludedModels, lessons: app.config.review.lessons };
    saveConfig(next, app.home);
    Object.assign(app.config, next);
    audit(app, who(req), "settings.update", "settings", { changes: { assistant: ["review"] } });
    return { ok: true };
  });
  server.get("/api/review-options", async () => {
    const { REVIEW_FIELDS, REVIEW_FIELD_HELP, REVIEW_OPS } = await import("../agents/review.ts");
    return { fields: REVIEW_FIELDS, descriptions: REVIEW_FIELD_HELP, ops: REVIEW_OPS };
  });
  // Every round of the delegation a coding run belongs to, with each check's findings.
  server.get("/api/runs/:id/reviews", async (req) => {
    const r = getRun(app, (req.params as { id: string }).id);
    if (r.kind !== "code") throw new HttpError(400, "只有编码交办有评审");
    const { checkLabel, lookName, reviewChecks, reviewsOf } = await import("../agents/review.ts");
    const chain = (r.output as { codeChain?: { rounds: string[] } }).codeChain;
    const { rounds, children } = reviewRounds(app, chain?.rounds ?? [r.id], requestReviewAudience(app, req, who(req)));
    const checks = reviewChecks(app);
    const infos = new Map(checks.map((c) => [c.name, c]));
    // A second look by another model is the check under its look name (code-overlap.ts).
    const labels = Object.fromEntries(checks.flatMap((c) => [[c.name, c.label], [lookName(c.name), checkLabel(infos, lookName(c.name))]]));
    const { getAsk } = await import("../agents/asks.ts");
    // The owner's open decision on a round (plan to confirm, stopped review), answered from the run page.
    const askOf = (id: unknown) => { try { const a = typeof id === "string" ? getAsk(app, id) : null; return a ? { id: a.id, status: a.status, question: a.question, options: a.options, answer: a.answer, handler: one<{ h: string | null }>(app.db, "select json_extract(context, '$.handler') h from asks where id = ?", a.id)?.h ?? null } : null; } catch { return null; } };
    // A stage review under way: per check, when it started and the AI it runs on (the host's status lines
    // tagged with the check; mid-round verifications carry `verify` and are left out). Only for running rounds.
    const liveChecks = (roundId: string, reviewRuns: { id: string }[]) => {
      const out: Record<string, { startedAt?: string; ai?: string }> = {};
      const ids = [roundId, ...reviewRuns.map((c) => c.id)];
      for (const e of all<{ c: string; t: string; at: string }>(app.db, `select json_extract(data, '$.check') c, json_extract(data, '$.text') t, at from run_events
          where run_id in (select value from json_each(?)) and type = 'status' and json_extract(data, '$.phase') = 'reviewer' and json_extract(data, '$.verify') is null order by at`, JSON.stringify(ids))) {
        if (!e.c) continue;
        const o = (out[e.c] ??= {});
        o.startedAt ??= e.at;
        const m = /^使用 AI：([^（(]+)/.exec(e.t ?? "");
        if (m) o.ai = m[1].trim();
      }
      return out;
    };
    // A review that waited for the owner (a confirmed plan, a retry, a later split) ran in runs of its own.
    return {
      estimate: rounds[0]?.output.reviewEstimate ?? null,
      rounds: rounds.map((x) => ({
        runId: x.id, round: (x.input as { round?: number }).round ?? 1, status: x.status,
        plan: x.output.reviewPlan ?? null, verdict: x.output.verdict ?? null, stage: x.output.reviewStage ?? null,
        lead: x.output.reviewLead ?? null, stop: x.output.reviewStop ?? null, changePoints: (x.output.changePoints as { points?: unknown[] } | undefined)?.points ?? null, ask: askOf(x.output.reviewAskId), acceptedByOwner: !!x.output.acceptedByOwner,
        reviewRuns: children.get(x.id) ?? [],
        ...(["plan", "checks", "lead"].includes(String(x.output.reviewStage ?? "")) ? { live: liveChecks(x.id, children.get(x.id) ?? []) } : {}),
      })),
      reviews: reviewsOf(app, rounds.map((x) => x.id)),
      labels,
    };
  });
  // Later work on the branch a review's findings were handed to (review-fix.ts fixed_by), and the newest
  // work on the branch after this one: an older review shows its findings' latest state and points
  // questions and fixes at that code.
  server.get("/api/runs/:id/latest-state", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    const { fixedByInfo, newerWork, workRuns } = await import("../agents/review-fix.ts");
    const runs = workRuns(app, id);
    const marks = runs.map(() => "?").join(",");
    const by = all<{ b: string }>(app.db, `select distinct f.fixed_by b from review_findings f join reviews r on r.id = f.review_id where r.code_run_id in (${marks}) and f.fixed_by is not null`, ...runs).map((x) => x.b);
    return { fixedBy: fixedByInfo(app, by), newer: newerWork(app, id, who(req)) };
  });
  // A file of a delegation as it is now: the worktree while it exists, else the repository (after apply).
  // The owner's call on a finding, and starting the fix (src/agents/review-fix.ts).
  const ownRun = (req: FastifyRequest, id: string) => {
    const owner = one<{ user_id: string | null }>(app.db, "select user_id from runs where id = ?", id)?.user_id;
    if (who(req) !== OWNER && owner !== who(req)) throw new HttpError(404, "运行不存在");
  };
  const tierExists = async (tier: string) => {
    const { reviewTiers } = await import("../agents/review.ts");
    if (!reviewTiers(app).some((t) => t.id === tier || t.name === tier)) throw new HttpError(400, `没有评审档位 ${tier}`);
  };
  server.put("/api/runs/:id/findings/:fid", async (req) => {
    const p = req.params as { id: string; fid: string };
    ownRun(req, p.id);
    const b = q(z.object({ decision: z.enum(["fix", "later", "wontfix"]).nullable(), note: z.string().max(2000).optional() }), req.body);
    const { setFindingDecision } = await import("../agents/review-fix.ts");
    return setFindingDecision(app, p.id, Number(p.fid), b.decision, b.note);
  });
  // The owner's rewrite of a finding's suggestion (empty: back to the reviewer's).
  server.put("/api/runs/:id/findings/:fid/suggestion", async (req) => {
    const p = req.params as { id: string; fid: string };
    ownRun(req, p.id);
    const b = q(z.object({ text: z.string().max(8000) }), req.body);
    const { setFindingSuggestion } = await import("../agents/review-fix.ts");
    return setFindingSuggestion(app, p.id, Number(p.fid), b.text);
  });
  // A round without a requirement split of its own borrows the latest one on its work or branch (review-fix.ts inheritedSplit).
  server.get("/api/runs/:id/inherited-split", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    return { split: (await import("../agents/review-fix.ts")).inheritedSplit(app, id, who(req)) };
  });
  // The owner marks findings as taken on by later work on the branch (`by`: one of its rounds), or open again (null).
  server.put("/api/runs/:id/findings-fixed", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    const b = q(z.object({ ids: z.array(z.number().int()).min(1).max(200), by: z.string().max(40).nullable() }), req.body);
    const { markFindingsFixed } = await import("../agents/review-fix.ts");
    return markFindingsFixed(app, id, b.ids, b.by, who(req));
  });
  // Split the requirement into change points for a review that has none (an earlier review), or
  // rework the split it has by the owner's note.
  server.post("/api/runs/:id/change-points", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    const b = q(z.object({ note: z.string().max(20000).optional(), revise: z.boolean().optional() }), req.body ?? {});
    const { requestSplit } = await import("../agents/review-chain.ts");
    return requestSplit(app, id, { ...b, userId: who(req) });
  });
  // Other unfinished delegations and branch reviews on the same branch, whose findings can be fixed together.
  server.get("/api/runs/:id/same-branch", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    return (await import("../agents/review-fix.ts")).sameBranchWork(app, id, who(req));
  });
  // Re-review a branch review (agents/rereview.ts): the branch moved, the author answered, the owner has more to say.
  server.post("/api/runs/:id/rereview", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    const b = q(z.object({ note: z.string().max(8000).optional(), inputs: z.string().max(30000).optional() }), req.body ?? {});
    const { startRereview } = await import("../agents/rereview.ts");
    const r = await startRereview(app, id, { note: b.note, inputs: b.inputs }, who(req));
    return { runId: r.id };
  });
  // What a re-review found of the earlier reviews' findings (agents/rereview.ts).
  server.get("/api/runs/:id/prior", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    const { earlierReviews, judgedIn } = await import("../agents/rereview.ts");
    return { of: earlierReviews(app, id)[0] ?? null, findings: judgedIn(app, id) };
  });
  server.get("/api/runs/:id/review-sync", async req => {
    const { id } = req.params as { id: string };
    ownRun(req, id);
    return (await import("../agents/review-sync.ts")).reviewSyncView(app, id, who(req));
  });
  server.post("/api/runs/:id/review-sync/publish", async req => {
    const { id } = req.params as { id: string };
    ownRun(req, id);
    if (who(req) !== OWNER) throw new HttpError(403, "须由本人发起发布");
    const b = q(z.object({ object: z.string().min(1).max(500), findings: z.array(z.number().int().positive()).min(1).max(500) }), req.body);
    return (await import("../agents/review-sync.ts")).offerReviewPublish(app, id, b);
  });
  server.post("/api/runs/:id/review-sync/resolve", async req => {
    const { id } = req.params as { id: string };
    ownRun(req, id);
    if (who(req) !== OWNER) throw new HttpError(403, "须由本人发起结束讨论");
    const b = q(z.object({ findings: z.array(z.number().int().positive()).min(1).max(500) }), req.body);
    return (await import("../agents/review-sync.ts")).offerReviewResolve(app, id, b.findings);
  });
  server.post("/api/runs/:id/review-sync/refresh", async req => {
    const { id } = req.params as { id: string };
    ownRun(req, id);
    return (await import("../agents/review-sync.ts")).refreshThreads(app, { runId: id, viewer: who(req) });
  });
  // The comment a finding was posted as on the platform the change is reviewed on, and its state.
  server.put("/api/runs/:id/findings/:fid/external", async (req) => {
    const { id, fid } = req.params as { id: string; fid: string };
    ownRun(req, id);
    const b = q(z.object({ url: z.string().url().max(1000), ref: z.string().max(200).optional(), object: z.string().max(200).optional(), state: z.enum(["open", "resolved", "replied", "outdated"]).default("open") }), req.body);
    const { earlierReviews, setFindingExternal } = await import("../agents/rereview.ts");
    const runs = new Set([id, ...earlierReviews(app, id)]);
    return setFindingExternal(app, Number(fid), b, (codeRunId) => runs.has(codeRunId));
  });
  server.post("/api/runs/:id/fix", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    const b = q(z.object({
      findingIds: z.array(z.number().int()).max(200),
      text: z.string().max(20000).optional(),
      // The next rounds' review (code-steer.ts RoundReview) and the functional reviewer's AI for them.
      review: z.object({ tier: z.string().optional(), checks: z.array(z.string()).optional(), split: z.boolean().optional(), rotate: z.boolean().optional() }).optional(),
      reviewAi: z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() }).optional(),
      applyFirst: z.boolean().optional(),
      // Findings of other reviews of the same branch are among findingIds (review-fix.ts sameBranchWork).
      withSameBranch: z.boolean().optional(),
    }), req.body);
    if (b.review?.tier) await tierExists(b.review.tier);
    const { validateExecution } = await import("../agents/execution.ts");
    const reviewExecution = b.reviewAi ? validateExecution(app, { ...b.reviewAi, source: "user", reason: "本人在网页上按评审修改时指定" }) : undefined;
    const { startFix } = await import("../agents/review-fix.ts");
    // The owner picked the findings on the review's page: their own hand, also on a branch someone else wrote.
    return startFix(app, id, { findingIds: b.findingIds, text: b.text, review: b.review, reviewExecution, applyFirst: b.applyFirst, withSameBranch: b.withSameBranch, ownHand: true }, who(req));
  });
  // The owner's words for a delegation while it runs, and the review its rounds get from now on (code-steer.ts).
  server.post("/api/runs/:id/notes", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    const b = q(z.object({ text: z.string().min(1).max(20000) }), req.body);
    const { isTaskWork } = await import("../agents/code-tasks.ts");
    if (isTaskWork(app, id)) {
      const made = (await import("../agents/code-loop.ts")).ownerNote(app, id, b.text, who(req));
      if (made) return { runId: made.next?.id ?? id, stage: "task", task: made.task };
    }
    const { addCodeNote } = await import("../agents/code-steer.ts");
    return addCodeNote(app, id, b.text, who(req));
  });
  server.put("/api/runs/:id/round-review", async (req) => {
    const id = (req.params as { id: string }).id;
    ownRun(req, id);
    const b = q(z.object({ tier: z.string().optional(), checks: z.array(z.string()).optional(), split: z.boolean().optional(), rotate: z.boolean().optional() }), req.body);
    if (b.tier) await tierExists(b.tier);
    const { setRoundReview } = await import("../agents/code-steer.ts");
    return setRoundReview(app, id, b);
  });

  async function runFile(req: FastifyRequest): Promise<RunFile> {
    const o = q(z.object({ space: z.string().optional(), path: z.string().min(1).max(1000) }), req.query);
    return readRunFile(app, (req.params as { id: string }).id, o, who(req));
  }
  const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon", svg: "image/svg+xml" };
  const imageType = (path: string) => IMAGE_TYPES[path.split(".").pop()!.toLowerCase()];
  server.get("/api/runs/:id/file", async (req) => {
    const f = await runFile(req);
    const meta = { from: f.from, space: f.space, path: f.path, size: f.size, ...(f.sourceId ? { sourceId: f.sourceId } : {}) };
    // Images are shown, other binaries offered as a download (…/file/raw); text comes as lines.
    if (imageType(f.path)) return { ...meta, binary: "image" };
    if (f.size > 2 * 1024 * 1024) return { ...meta, binary: "large" };
    const bytes = f.bytes();
    if (bytes.subarray(0, 8000).includes(0)) return { ...meta, binary: "other" };
    return { ...meta, lines: bytes.toString("utf8").split(/\r?\n/) };
  });
  server.get("/api/runs/:id/file/raw", async (req, reply) => {
    const f = await runFile(req);
    const type = imageType(f.path);
    const name = f.path.split("/").pop()!.replace(/["\\r\n]/g, "_");
    // Shown in an <img> or saved; never run as a page of this site (an SVG can carry script).
    reply.header("x-content-type-options", "nosniff").header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    reply.header("content-disposition", `${type ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`);
    return reply.type(type ?? "application/octet-stream").send(f.bytes());
  });
  // One side of a binary in a run's diff, by the blob id the diff names (a deleted image, the old
  // version of a changed one): read from the repository the run works in, nothing else.
  server.get("/api/runs/:id/blob", async (req, reply) => {
    const o = q(z.object({ space: z.string().min(1), oid: z.string().regex(/^[0-9a-f]{7,64}$/), path: z.string().min(1).max(1000) }), req.query);
    const r = getRun(app, (req.params as { id: string }).id);
    if (r.kind !== "code") throw new HttpError(400, "只有编码交办有文件");
    const allowed = accessibleSpaces(app, who(req));
    if (allowed && !allowed.includes(o.space)) throw new HttpError(404, `找不到文件 ${o.path}`);
    const { worktreesOf } = await import("../agents/code.ts");
    const root = String(r.input.continueFrom ?? r.id);
    const wt = worktreesOf(app, root).find((w) => w.space === o.space);
    if (!wt && !((getRun(app, root).input as { repos?: string[] }).repos ?? []).includes(o.space)) throw new HttpError(404, `这次交办没有改 ${o.space}`);
    const dir = wt && existsSync(wt.path) ? wt.path : findSpace(app, o.space)?.rootPath;
    if (!dir) throw new HttpError(404, `找不到 ${o.space} 的仓库`);
    const kind = spawnSync("git", ["cat-file", "-t", o.oid], { cwd: dir, encoding: "utf8", windowsHide: true });
    if (kind.status !== 0 || kind.stdout.trim() !== "blob") throw new HttpError(404, `仓库里没有这个版本的 ${o.path}`);
    const shown = spawnSync("git", ["cat-file", "blob", o.oid], { cwd: dir, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    if (shown.status !== 0) throw new HttpError(404, `读不到这个版本的 ${o.path}`);
    const type = imageType(o.path);
    const name = o.path.split("/").pop()!.replace(/["\\\r\n]/g, "_");
    reply.header("x-content-type-options", "nosniff").header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    reply.header("content-disposition", `${type ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`);
    return reply.type(type ?? "application/octet-stream").send(shown.stdout);
  });

  // ------------------------------------------------------------------ learning
  server.get("/api/cards", async (req) => {
    const o = q(z.object({ space: z.string().optional(), due: z.string().optional() }), req.query);
    return { cards: o.due ? dueCards(app, o.space) : listCards(app, o.space), stats: studyStats(app, o.space) };
  });
  server.post("/api/cards", async (req) => {
    const b = q(z.object({ space: z.string().default("personal"), front: z.string().min(1), back: z.string().default("") }), req.body);
    return createCard(app, { spaceId: b.space, front: b.front, back: b.back }).card;
  });
  server.post("/api/cards/:id/review", async (req) => {
    const b = q(z.object({ rating: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]) }), req.body);
    return reviewCard(app, (req.params as { id: string }).id, b.rating);
  });
  server.patch("/api/cards/:id", async (req) => {
    const b = q(z.object({ front: z.string().optional(), back: z.string().optional(), suspended: z.boolean().optional() }), req.body);
    return updateCard(app, (req.params as { id: string }).id, b);
  });
  // Anki-compatible plain text: one card per line, front<TAB>back (HTML allowed by Anki).
  server.get("/api/cards/export.txt", async (req, reply) => {
    const o = q(z.object({ space: z.string().optional() }), req.query);
    const clean = (s: string) => s.replace(/\t/g, " ").replace(/\r?\n/g, "<br>");
    reply.header("content-disposition", `attachment; filename="omem-cards${o.space ? "-" + o.space : ""}.txt"`).type("text/plain; charset=utf-8");
    return "#separator:tab\n#html:true\n" + listCards(app, o.space).map((c) => `${clean(c.front)}\t${clean(c.back)}`).join("\n") + "\n";
  });
  server.post("/api/cards/import", async (req) => {
    const b = q(z.object({ space: z.string().default("personal"), text: z.string().min(1) }), req.body);
    let created = 0;
    let skipped = 0;
    const sep = /\t/.test(b.text) ? "\t" : ";";
    for (const line of b.text.split(/\r?\n/)) {
      if (!line.trim() || line.startsWith("#")) continue;
      const [front, ...rest] = line.split(sep);
      const r = createCard(app, { spaceId: b.space, front: front.replace(/<br\s*\/?>/g, "\n"), back: rest.join(sep).replace(/<br\s*\/?>/g, "\n") });
      r.created ? created++ : skipped++;
    }
    return { created, skipped };
  });
  server.get("/api/learn/goals", async () => listGoals(app, { userId: OWNER, status: "all" }).map((g) => goalSummary(app, g)));
  server.post("/api/learn/goals", async (req) => {
    const b = q(z.object({ id: z.string().optional(), title: z.string().optional(), detail: z.string().optional(), spaceId: z.string().optional(), dailyNew: z.number().int().optional(), remindAt: z.string().optional(), status: z.enum(["active", "paused", "done"]).optional() }), req.body);
    const { id, ...rest } = b;
    return upsertGoal(app, id, { ...rest, userId: id ? undefined : OWNER });
  });
  server.post("/api/learn/generate", async (req) => {
    const b = q(z.object({ space: z.string(), sourceIds: z.array(z.string()).min(1), focus: z.string().optional() }), req.body);
    return createRun(app, { kind: "tutor", spaceId: b.space, title: "生成复习卡片", input: { sourceIds: b.sourceIds, focus: b.focus } });
  });

  // -------------------------------------------------------------------- asks
  // Questions, suggested next steps and approvals from agents (agents/asks.ts).
  server.get("/api/asks", async (req) => {
    const { listAsks } = await import("../agents/asks.ts");
    const qs = req.query as { conversation?: string; status?: "pending" | "answered" | "cancelled" };
    // A question someone's assistant asked for them says who.
    return listAsks(app, { conversationId: qs.conversation, status: qs.status, userId: who(req), limit: 100 }).map((a) => (a.askedBy ? { ...a, askedByName: userName(app, a.askedBy) } : a));
  });
  server.get("/api/asks/:id", async (req) => {
    const { getAsk } = await import("../agents/asks.ts");
    const a = getAsk(app, (req.params as { id: string }).id);
    if (a.userId !== who(req)) throw new HttpError(404, "没有这个提问");
    return a;
  });
  server.post("/api/asks/:id/answer", async (req) => {
    const { answerAsk, getAsk } = await import("../agents/asks.ts");
    const id = (req.params as { id: string }).id;
    if (getAsk(app, id).userId !== who(req)) throw new HttpError(404, "没有这个提问");
    const b = q(z.object({ choice: z.number().int().min(0).nullable().optional(), text: z.string().optional(), value: z.record(z.string(), z.unknown()).optional(), approved: z.boolean().optional() }), req.body);
    return answerAsk(app, id, { ...b, by: who(req) });
  });
  // Views an agent showed under its replies (`show`, docs/v2/interactive-ui.md).
  server.get("/api/ui/views", async (req) => {
    const conversation = (req.query as { conversation?: string }).conversation;
    if (!conversation) throw new HttpError(400, "要给出 conversation");
    return all<{ id: string; run_id: string | null; title: string; components: string; created_at: string }>(app.db, "select id, run_id, title, components, created_at from ui_views where conversation_id = ? and user_id = ? order by created_at", conversation, who(req)).map((v) => ({
      id: v.id, runId: v.run_id, title: v.title, components: JSON.parse(v.components), createdAt: v.created_at,
    }));
  });
  // An interactive page (`ui_page`): the document a sandboxed frame shows, with the host's policy and bridge.
  server.get("/api/ui/pages/:id", async (req) => {
    const { getPage, pageDocument } = await import("../agents/ui-pages.ts");
    const version = Number((req.query as { version?: string }).version) || undefined;
    const p = getPage(app, (req.params as { id: string }).id, who(req), version);
    return { id: p.id, version: p.version, versions: p.versions, title: p.title, createdAt: p.createdAt, document: pageDocument(p.html) };
  });
  // The owner does not need this question any more: it closes like a lapsed one (its Feishu card keeps
  // the record, without buttons). The host's decision cards (a flow's gate, a delegation's review) are
  // answered where they are: dropping one would only leave its work waiting.
  server.post("/api/asks/:id/dismiss", async (req) => {
    const { getAsk, lapseAsk } = await import("../agents/asks.ts");
    const id = (req.params as { id: string }).id;
    const a = getAsk(app, id);
    if (a.userId !== who(req)) throw new HttpError(404, "没有这个提问");
    if (a.status !== "pending") throw new HttpError(409, "这个提问已经结束了");
    // A sync conflict card may simply lapse: the worktree stays as it is (the owner or the assistant already dealt with it).
    const handler = one<{ h: string | null }>(app.db, "select json_extract(context, '$.handler') h from asks where id = ?", id)?.h;
    if (handler && handler !== "code-sync") throw new HttpError(409, "这是流程或交办等着的决定，在它的卡片或页面上回答");
    lapseAsk(app, id, "本人说不用了");
    return getAsk(app, id);
  });
  // The owner (or the assistant on their word) restates a waiting question in sections: the card is
  // redrawn in place. A coding task's card keeps its record: the restated part is the task's question.
  server.post("/api/asks/:id/question", async (req) => {
    const { getAsk, reviseAsk } = await import("../agents/asks.ts");
    const { checkBrief } = await import("../agents/brief.ts");
    const id = (req.params as { id: string }).id;
    const a = getAsk(app, id);
    if (a.userId !== who(req)) throw new HttpError(404, "没有这个提问");
    const question = q(z.object({ question: z.string().trim().min(1).max(6000) }), req.body).question;
    checkBrief(question, "问题");
    const c = one<{ handler: string | null; workId: string | null; seq: number | null }>(app.db, "select json_extract(context, '$.handler') handler, json_extract(context, '$.workId') workId, json_extract(context, '$.seq') seq from asks where id = ?", id);
    if (c?.handler === "code-task" && c.workId && c.seq) {
      const t = await import("../agents/code-tasks.ts");
      const task = t.updateTask(app, c.workId, c.seq, { question });
      return reviseAsk(app, id, t.ownerQuestionText(app, task));
    }
    return reviseAsk(app, id, question);
  });
  server.post("/api/asks/:id/draft", async (req) => {
    const { saveDraft } = await import("../agents/asks.ts");
    saveDraft(app, (req.params as { id: string }).id, who(req), (req.body as { draft?: unknown } | null)?.draft);
    return { ok: true };
  });
  // One question or view on its own page (`#/ui/<id>`): what a Feishu card or a text chat links to.
  server.get("/api/ui/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const v = one<{ id: string; run_id: string | null; conversation_id: string | null; user_id: string; title: string; components: string; created_at: string }>(app.db, "select * from ui_views where id = ?", id);
    if (v) {
      // A view only shows: whoever may read the run it came from sees it too (the owner, a member who
      // asked in the group the card went to); an ask stays theirs to answer.
      const me = who(req);
      if (v.user_id !== me && me !== OWNER && !(v.run_id && canReadRun(app, me, v.run_id)))
        throw new HttpError(404, "看不了这组内容：它属于别人的对话，你没有查看那次对话的权限。需要的话请发起对话的人转给你。");
      return { type: "view", view: { id: v.id, runId: v.run_id, conversationId: v.conversation_id, title: v.title, components: JSON.parse(v.components), createdAt: v.created_at } };
    }
    const { getAsk, draftOf } = await import("../agents/asks.ts");
    const a = getAsk(app, id);
    if (a.userId !== who(req)) throw new HttpError(404, "没有这个内容");
    // A change the assistant made to how it works: the full before/after, already decoded and with keys left out.
    const change = a.handler === "behavior-change" ? (await import("../agents/behavior-changes.ts")).behaviorChangeView(app, id) : null;
    return { type: "ask", ask: { ...a, draft: draftOf(app, id), ...(a.askedBy ? { askedByName: userName(app, a.askedBy) } : {}) }, ...(change ? { change } : {}) };
  });

  server.get("/api/approvals/ladder", async () => [...new Set([...app.config.approvals.tools, ...(app.config.approvals.report ?? [])])].map((tool) => ({ tool, rung: toolAlwaysApproves(tool) ? "ask" : rungOf(app, tool), streak: approvalStreak(app, tool) })));
  server.get("/api/notify/outlets", async req => {
    const { listOutlets } = await import("../plugins/notifier.ts");
    const { user } = q(z.object({ user: z.string().min(1).optional() }), req.query);
    return { outlets: await listOutlets(app, who(req), user) };
  });
  server.put("/api/notify/outlets", async req => {
    const b = q(z.object({ userId: z.string().optional(), outlets: outletSettings }).strict(), req.body);
    const { setOutlets } = await import("../plugins/notifier.ts");
    return setOutlets(app, who(req), b);
  });
  server.post("/api/notify/outlets/:id/test", async req => {
    const { testOutlet } = await import("../plugins/notifier.ts");
    return testOutlet(app, (req.params as {id:string}).id, who(req));
  });
  server.get("/api/notifications/outcomes", async (req) => {
    const { days } = q(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), req.query);
    return outcomeBreakdown(app, days);
  });
  server.post("/api/notifications/outcomes/ignore", async (req) => {
    const { sourceId } = q(z.object({ sourceId: z.string().min(1) }), req.body);
    const s = one<{ title: string }>(app.db, "select title from sources where id = ? and kind = 'chat' and deleted_at is null", sourceId);
    if (!s) throw new HttpError(404, "没有这个会话材料");
    const rule = addIgnoreRule(app, `${s.title} 里的消息不用提醒我，点名我或限时的事除外`, s.title);
    return { rule };
  });
  // ----------------------------------------------------- notifications/status
  server.get("/api/notifications", async (req) => {
    const list = listNotifications(app, 50, who(req));
    // Unread on the web: only what reached the person nowhere else (core/notify.ts countsAsUnread).
    // A change the assistant made to its own ways that can still be taken back: which option of its ask does that.
    const undoOf = (askId: string) => {
      const a = one<{ options: string }>(app.db, "select options from asks where id=? and user_id=? and status='pending' and json_extract(context,'$.handler')='behavior-change'", askId, who(req));
      const undo = a ? (JSON.parse(a.options) as { label: string }[]).findIndex((o) => o.label === "撤回") : -1;
      return undo < 0 ? {} : { behaviorChange: { askId, undo } };
    };
    // The states a notification replaced are folded under it (notificationHistory).
    const notifications = list.map((n) => ({ ...n, ...(n.replaces ? notificationHistory(app, n.id, who(req)) : {}), ...(n.askId ? undoOf(n.askId) : {}), ...(n.bundle?.length ? { bundleItems: n.bundle.flatMap((id) => {
      const item = one<{ id: string; title: string; link: string | null }>(app.db, "select id, title, link from notifications where id = ? and user_id = ?", id, who(req));
      return item ? [item] : [];
    }) } : {}) }));
    return { notifications, unread: list.filter((n) => n.unread).length };
  });
  server.post("/api/notifications/read", async (req) => {
    markRead(app, (req.body as { id?: string } | null)?.id, who(req));
    return { ok: true };
  });
  // Archive settings are owner-only, like task rules; members cannot reach these routes.
  server.get("/api/archive-rules", async () => (await import("../sources/archive.ts")).listArchiveRules(app));
  server.get("/api/archive-options", async () => {
    const { ARCHIVE_FIELDS, ARCHIVE_FIELD_HELP, ARCHIVE_KINDS, ARCHIVE_CHANNELS } = await import("../sources/archive.ts");
    return { fields: ARCHIVE_FIELDS, descriptions: ARCHIVE_FIELD_HELP, valueOptions: Object.fromEntries(Object.entries({ kind: ARCHIVE_KINDS, channel: ARCHIVE_CHANNELS }).map(([field, values]) => [field, Object.entries(values).map(([value, label]) => ({ value, label }))])), ops: ["equals", "contains", "startsWith", "endsWith", "in"] };
  });
  server.post("/api/archive-rules", async req => (await import("../sources/archive.ts")).saveArchiveRule(app, req.body));
  server.put("/api/archive-rules/order", async req => (await import("../sources/archive.ts")).orderArchiveRules(app, q(z.object({ ids: z.array(z.string()).max(500) }), req.body).ids));
  server.put("/api/archive-rules/:id", async req => (await import("../sources/archive.ts")).saveArchiveRule(app, req.body, (req.params as { id: string }).id));
  server.delete("/api/archive-rules/:id", async req => {
    run(app.db, "delete from archive_rules where id=?", (req.params as { id: string }).id);
    return { ok: true };
  });
  server.post("/api/archive-rules/draft", async req => {
    const b = q(z.object({ space: z.string(), description: z.string().min(1).max(2000), current: z.record(z.string(), z.unknown()).optional() }), req.body);
    getSpace(app, b.space);
    return createRun(app, { kind: "archive-rule-draft", spaceId: b.space, title: "编写归档规则", input: b, userId: who(req) });
  });
  server.get("/api/archive/folders", async () => (await import("../channels/lark-docs.ts")).refreshProgress(app));
  server.post("/api/archive/folders", async req => {
    const b = q(z.object({ space: z.string() }), req.body);
    getSpace(app, b.space);
    return (await import("../channels/lark-docs.ts")).refreshInBackground(app, { space: b.space, metadataOnly: true });
  });
  server.post("/api/archive/preview", async req => {
    const b = q(z.object({ space: z.string(), limit: z.number().int().min(1).max(200).default(100), offset: z.number().int().min(0).default(0) }), req.body);
    return (await import("../sources/archive.ts")).previewArchive(app, b.space, b.limit, b.offset);
  });
  server.post("/api/archive/apply", async req => {
    const b = q(z.object({ space: z.string(), entries: z.array(z.object({ id: z.string(), hash: z.string(), ruleId: z.string(), ruleVersion: z.string(), target: z.string() })).max(200) }), req.body);
    return (await import("../sources/archive.ts")).applyArchivePreview(app, b.space, b.entries);
  });
  server.post("/api/archive/classify", async req => {
    const b = q(z.object({ space: z.string(), ids: z.array(z.string()).min(1).max(100) }), req.body);
    const { sourceRoute, queueArchive, RECHECK } = await import("../sources/archive.ts");
    // Explicit historical review: scope and validate the whole batch before queueing it.
    for (const id of b.ids) {
      const s = getSource(app, id);
      if (s.spaceId !== b.space || s.deletedAt || ["code", "conversation", "activity", "work"].includes(s.kind)) throw new HttpError(400, "请选择当前空间的可归档材料");
      if (["manual", "binding"].includes(sourceRoute(app, id)?.mode ?? "")) throw new HttpError(409, "已指定归属的材料不能由 AI 改动");
    }
    for (const id of b.ids) {
      run(app.db, "insert into source_routes(source_id,origin_space,mode,reason,pending) values(?,?,'fallback',?,1) on conflict(source_id) do update set pending=1,decision_hash=null,mode='fallback',reason=excluded.reason", id, b.space, RECHECK);
      queueArchive(app, id, { soon: true });
    }
    return { queued: b.ids.length };
  });
  // Material leaving the owner's personal space (sources/homing.ts) and citations readers cannot open (sources/reach.ts).
  server.get("/api/archive/homing", async () => (await import("../sources/homing.ts")).homingOverview(app));
  server.post("/api/archive/homing/return", async req => {
    const b = q(z.object({ id: z.string() }), req.body);
    return (await import("../sources/homing.ts")).returnSource(app, b.id);
  });
  server.post("/api/archive/homing/assign", async req => {
    const b = q(z.object({ ids: z.array(z.string()).min(1).max(300), space: z.string() }), req.body);
    for (const id of b.ids) requirePerm(app, who(req), "source.write", getSource(app, id).spaceId);
    requirePerm(app, who(req), "source.write", b.space);
    return (await import("../sources/homing.ts")).assignSources(app, b.ids, b.space);
  });
  server.post("/api/archive/homing/sweep", async req => {
    const b = q(z.object({ budget: z.number().int().min(0).max(500).optional() }), req.body ?? {});
    // In the background: a check on a large library takes minutes; progress is in GET /api/archive/homing.
    return (await import("../sources/homing.ts")).startSweep(app, b);
  });
  server.get("/api/spaces/:id/citation-reach", async req => (await import("../sources/reach.ts")).citationReach(app, (req.params as { id: string }).id, who(req)));
  server.post("/api/spaces/:id/citation-reach/recheck", async req => (await import("../sources/reach.ts")).queueUnreachable(app, (req.params as { id: string }).id));
  server.get("/api/sources/:id/archive", async req => {
    const id = (req.params as { id: string }).id;
    getSource(app, id);
    const { sourceRoute, archiveHistory } = await import("../sources/archive.ts");
    return { route: sourceRoute(app, id), history: archiveHistory(app, id) };
  });
  server.post("/api/sources/:id/move", async req => {
    const b = q(z.object({ space: z.string(), hash: z.string(), reason: z.string().min(1).max(500), path: z.string().min(1).max(200).optional() }), req.body);
    const id = (req.params as { id: string }).id;
    // A working file is not archived by rules; the owner may still file it under another space or path.
    if (getSource(app, id).kind === "work") {
      if (getSource(app, id).hash !== b.hash) throw new HttpError(409, "材料已更新，请重新预览");
      return (await import("../sources/work.ts")).moveWorkFile(app, id, b.space, b.reason, "manual", b.path);
    }
    return (await import("../sources/archive.ts")).moveSource(app, id, b.space, b.reason, "manual", undefined, b.hash);
  });

  // ------------------------------------------------------------------- rules
  const ruleView = (req: FastifyRequest) => {
    type Rule = import("../rules/types.ts").Rule;
    const spaces = accessibleSpaces(app, who(req));
    const allowed = spaces && new Set(spaces);
    return {
      spaces, edit: can(app, who(req), "rules.edit"),
      visible: (rule: Rule) => ruleVisible(rule, allowed),
      summary: ruleSummary,
    };
  };
  server.get("/api/rules", async (req) => {
    const o = q(z.object({ space: z.string().optional() }), req.query);
    const { listRules } = await import("../rules/store.ts");
    const { describe } = await import("../rules/conditions.ts");
    // Temporary wake-up rules are listed with the timed wakes (/api/wakes).
    const view = ruleView(req);
    const rules = listRules(app,{spaces:view.spaces}).filter((r) => !r.temporary && (!o.space || !r.spaceId || r.spaceId === o.space)).filter(view.visible);
    const stats = await (await import("../rules/quiet-stats.ts")).ruleQuietStats(app, rules.map((r) => r.id));
    // A 持续跟进 rule lists the follow-up's space and the first line of what it is for (its settings are a 关注 row).
    const { getContext } = await import("../channels/listen.ts");
    const follow = (r: (typeof rules)[number]) => {
      const c = r.origin && "kind" in r.origin ? getContext(app, r.origin.contextId) : null;
      return c ? { follow: { spaceId: c.spaceId ?? "personal", note: c.note ?? "", spec: c.spec, status: c.status } } : {};
    };
    return rules.map((r) => {
      const { days7, days30 } = stats.get(r.id)!;
      return { ...(view.edit ? { ...r, conditionText: describe(r.conditions), ...follow(r) } : view.summary(r)), quietStats: { days7, days30 } };
    });
  });
  // 有人找你, listed last on the rules page: the default for messages looking for the owner that no rule took.
  server.get("/api/mentions", async (req) => {
    const { mentionUsage } = await import("../mentions/mentions.ts");
    const c = app.config.mentions;
    // What became of the drafted replies lately, and what the owner did themselves (mentions/reply-learn.ts).
    // With the kinds of chat whose drafts rest for now, the owner having answered those themselves (mentions/reply-ladder.ts).
    const replies = who(req) === OWNER ? { ...(await import("../mentions/reply-learn.ts")).replyStats(app), rests: (await import("../mentions/reply-ladder.ts")).replyRests(app) } : null;
    return { enabled: c.enabled, p2p: c.p2p, delayMinutes: c.delayMinutes, perDay: c.perDay, today: mentionUsage(app), replies };
  });
  // 还是继续拟 from the settings page: drafts again for a kind of chat whose drafts rest (mentions/reply-ladder.ts). Owner only (auth/routes.ts).
  server.post("/api/mentions/reply-rest/end", async (req) => {
    const kind = (req.body as { kind?: string } | undefined)?.kind;
    if (kind !== "group" && kind !== "p2p") throw new HttpError(400, "kind 只能是 group 或 p2p");
    return { ended: (await import("../mentions/reply-ladder.ts")).endReplyRest(app, "lark", kind) };
  });
  // Wake-ups agents set for themselves: timed (queued runs) and on a message (temporary rules).
  server.get("/api/wakes", async () => (await import("../agents/wakes.ts")).pendingWakes(app));
  // Groups being watched (set_chat_watch): listed with the wake-ups, can be stopped.
  server.get("/api/watches", async (req) => (who(req) === OWNER ? (await import("../channels/lark-watch.ts")).listWatches(app) : []));
  server.delete("/api/watches/:chatId", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人可以取消关注");
    await (await import("../channels/lark-watch.ts")).unwatchChat(app, (req.params as { chatId: string }).chatId);
    return { ok: true };
  });
  server.delete("/api/wakes/:id", async (req) => {
    (await import("../agents/wakes.ts")).cancelWake(app, (req.params as { id: string }).id);
    return { ok: true };
  });
  server.get("/api/rules/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const { getRule, listFirings } = await import("../rules/store.ts");
    const { describe } = await import("../rules/conditions.ts");
    const r = getRule(app, id);
    const view = ruleView(req);
    if (!view.visible(r)) throw new HttpError(404, "规则不存在");
    if (!view.edit) return view.summary(r);
    return { ...r, conditionText: describe(r.conditions), firings: listFirings(app, id) };
  });
  // What a rule needs from Feishu (meetings: lark-cli and bot permissions), with links to fix the gaps.
  server.get("/api/rules/:id/permissions", async (req) => {
    const { getRule } = await import("../rules/store.ts");
    return (await import("../rules/permissions.ts")).rulePermissions(app, getRule(app, (req.params as { id: string }).id));
  });
  // Whose identity a rule may use (rules/run-as.ts): each listed person's answer, asking again, who can be listed.
  server.get("/api/rules/:id/run-as", async (req) => {
    const { getRule } = await import("../rules/store.ts");
    return (await import("../rules/run-as.ts")).runAsOf(app, getRule(app, (req.params as { id: string }).id));
  });
  server.post("/api/rules/:id/run-as/:userId/ask", async (req) => {
    const p = req.params as { id: string; userId: string };
    const { getRule } = await import("../rules/store.ts");
    return (await import("../rules/run-as.ts")).reaskRunAs(app, getRule(app, p.id), p.userId);
  });
  server.get("/api/rule-run-as-candidates", async () => {
    const { runAsBlocker } = await import("../rules/run-as.ts");
    const { listUsers } = await import("../core/users.ts");
    return listUsers(app).filter((u) => u.id !== OWNER && !u.disabledAt).map((u) => ({ id: u.id, name: u.name, blocker: runAsBlocker(app, u.id) }));
  });
  server.get("/api/me/run-as", async (req) => (await import("../rules/run-as.ts")).myRunAs(app, who(req)));
  server.post("/api/me/run-as/:ruleId", async (req) => {
    const b = q(z.object({ grant: z.boolean() }), req.body);
    const { decideRunAs, myRunAs } = await import("../rules/run-as.ts");
    decideRunAs(app, (req.params as { ruleId: string }).ruleId, who(req), b.grant, who(req));
    return myRunAs(app, who(req));
  });
  const saveWebRule = async (req: FastifyRequest<{ Body: import("../rules/store.ts").RuleSaveInput; Params: { id?: string } }>) => {
    // A 持续跟进 rule (situations/settings.ts): its name, on / off, sentence and start rule; owner only.
    if (req.params.id?.startsWith("situation:")) return (await import("../situations/settings.ts")).saveSituationAsRule(app, who(req), req.params.id.slice(10), (req.body ?? {}) as Record<string, unknown>);
    const { saveRuleWithConfirmation } = await import("../rules/confirmation.ts");
    const input = req.params.id ? { ...req.body, id: req.params.id } : req.body;
    // A member (rules.edit is granted per person, not per space) changes rules only where they can open the
    // space: neither a rule they cannot see, nor into a space they are not in (as save_rule checks).
    const view = ruleView(req);
    if (view.spaces) {
      const { findRule } = await import("../rules/store.ts");
      const prev = req.params.id ? findRule(app, req.params.id) : undefined;
      if (prev && !view.visible(prev)) throw new HttpError(404, "没有这条规则");
      if (input?.spaceId && !view.spaces.includes(input.spaceId)) throw new HttpError(403, `不能把规则放进空间 ${input.spaceId}：你不在这个空间里`);
    }
    return saveRuleWithConfirmation(app, input, who(req)).rule;
  };
  server.post("/api/rules", saveWebRule);
  server.put("/api/rules/:id", saveWebRule);
  server.delete("/api/rules/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    if (id.startsWith("situation:")) {
      await (await import("../situations/settings.ts")).deleteSituation(app, who(req), id.slice(10));
      return { ok: true };
    }
    (await import("../rules/store.ts")).deleteRule(app, id);
    return { ok: true };
  });
  // The model writes a rule from the owner's words (nothing is saved); the page shows it to edit.
  server.post("/api/rules/draft", async (req) => {
    // `follow`: the rule is a 持续跟进 one (its id, or "new"): only what starts it is drafted, the action stays.
    const b = q(z.object({ description: z.string().min(1), current: z.record(z.string(), z.unknown()).optional(), follow: z.string().max(80).optional() }), req.body);
    return (await import("../rules/compile.ts")).draftRule(app, b.description, b.current as never, b.follow);
  });
  // Try a rule on recent captured messages without firing anything.
  server.post("/api/rules/test", async (req) => {
    const b = q(z.object({ rule: z.record(z.string(), z.unknown()), chatId: z.string().optional(), days: z.number().optional(), ai: z.boolean().optional() }), req.body);
    return (await import("../rules/engine.ts")).testRule(app, b.rule as never, { chatId: b.chatId, days: b.days, ai: b.ai });
  });
  // A profile whose backend is gone still lists (with no default shown).
  const defaultBackendOf = (f: () => string) => {
    try {
      return f();
    } catch {
      return "";
    }
  };
  server.get("/api/rule-options", async () => {
    const { FIELDS, OPS, EVENT_FIELDS, OMEM_TYPE_LABEL: OMEM_TYPE_LABELS } = await import("../rules/types.ts");
    const { larkBotInfo } = await import("../channels/lark-send.ts");
    const { ruleGroups } = await import("../rules/destinations.ts");
    return {
      fields: FIELDS,
      ops: OPS,
      eventFields: EVENT_FIELDS,
      // The plugin object kinds enabled now: what an “对象状态变化” rule can be about, with their states.
      objectKinds: (await import("../plugins/objects.ts")).pluginObjectKinds().map((k) => ({ kind: k.kind, label: k.label, statuses: k.statuses, final: k.final })),
      // omem's own events an “omem 里发生的事” rule can be about (rules/omem-events.ts).
      omemTypes: (await import("../rules/types.ts")).OMEM_TYPES.map((t) => ({ type: t, label: OMEM_TYPE_LABELS[t] })),
      // omem's bots a meeting rule can bring in ("main" and lark.bots).
      bots: [
        ...(app.config.lark.appId ? [{ id: "main", name: one<{ value: string }>(app.db, "select value from kv where key = 'lark_bot_name'")?.value ?? larkBotInfo("main")?.name ?? "主机器人" }] : []),
        ...app.config.lark.bots.filter((b) => b.enabled).map((b) => ({ id: b.id, name: larkBotInfo(b.id)?.name ?? b.id })),
      ],
      // `agent`: the backend each one runs on when a rule does not pick one (shown as the default).
      specs: [
        { name: "assistant", description: "主助手：未指定专用档案的日常任务", agent: defaultBackendOf(() => resolveRunProfile(app, { actor: { role: "assistant" } }).id) },
        ...listAgentSpecs(app).map((s) => ({ name: s.name, description: s.description, agent: defaultBackendOf(() => resolveRunProfile(app, { actor: { spec: s } }).id) })),
      ],
      // The AI a rule's agent action may be pinned to (AiDefaults on the rules page).
      backends: listAgentProfiles(app).map((p) => ({ id: p.id, name: p.name ?? p.id, installed: p.installed, transport: p.transport, model: p.model, effort: p.effort, pluginBackend: p.pluginBackend, probe: cachedProbe(app, p.id) })),
      chats: all<{ chat_id: string; name: string; chat_mode: string | null }>(app.db, "select chat_id, name, chat_mode from lark_cursors where chat_id like 'oc_%' and name != '' order by updated_at desc limit 300"),
      conversations: all(app.db, "select id,title,channel,space_id,external_id from conversations where user_id = ? order by updated_at desc limit 300", OWNER),
      botReady: !!app.config.lark.appId,
      groups: ruleGroups(app),
      // 「关注」 a rule can hand its events to (交给关注, action `context`): places and matters, paused ones too.
      contexts: (await import("../channels/listen.ts")).listContexts(app, { userId: OWNER }).filter((c) => c.kind !== "default")
        .map((c) => ({ id: c.id, name: c.name, kind: c.kind, chats: c.chats.length, status: c.status, itemId: c.itemId })),
      // Whether a rule's “决策模型” choice has one to use (settings → AI → 决策).
      decision: (({ ready, detail }) => ({ ready, detail }))(categoryStatus(app.config, "decision", app.home)),
    };
  });
  server.post("/api/rule-conversations", async (req) => {
    const { chatId } = q(z.object({ chatId: z.string().min(1) }), req.body);
    return (await import("../rules/destinations.ts")).ruleGroupConversation(app, chatId);
  });
  server.get("/api/notify-ignore-rules", async () => ({ rules: listIgnoreRules(app) }));
  server.post("/api/notify-ignore-rules/delete", async (req) => {
    const id = (req.body as { id?: string } | null)?.id;
    if (id) deleteIgnoreRule(app, id);
    return { ok: true };
  });
  server.get("/api/home", async () => {
    const items = listItems(app, { status: "active" });
    return {
      decisions: items.filter((i) => i.kind === "decision"),
      dueSoon: items.filter((i) => (i.dueAt || i.remindAt) && new Date(i.dueAt ?? i.remindAt!).getTime() < Date.now() + 3 * 86400_000),
      waiting: items.filter((i) => i.kind === "waiting" || i.status === "waiting"),
      runs: listRuns(app, { limit: 8 }),
      study: studyStats(app),
      notifications: listNotifications(app, 8),
      recentSources: all(app.db, "select id, space_id spaceId, kind, uri, title, updated_at updatedAt from sources where deleted_at is null and kind not in ('code', 'conversation') order by updated_at desc limit 8"),
    };
  });
  server.get("/api/schedules", async req => {
    const visible = accessibleSpaces(app, who(req));
    const stored = listSchedules(app);
    if (!stored.some(s => s.id === "asks-backfill")) stored.push({ ...defaultSchedule("asks-backfill")!, config: asksBackfillConfig.parse({}) });
    const schedules = stored.filter(s => !s.spaceId || !visible || visible.includes(s.spaceId));
    const next = nextRuns(app);
    return { schedules: schedules.map(s => who(req) === OWNER ? s : { ...s, config: undefined }),
      next: Object.fromEntries(schedules.map(s => [s.id, next[s.id] ?? null])), labels: scheduleLabels, pending: pendingAsks(app, visible) };
  });
  server.put("/api/schedules/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const existing = listSchedules(app).find((s) => s.id === id) ?? (id === "asks-backfill" ? { ...defaultSchedule(id)!, config: asksBackfillConfig.parse({}) } : undefined);
    if (!existing) throw new HttpError(404, "定时任务不存在");
    const b = q(z.object({ cron: z.string().optional(), enabled: z.boolean().optional(), config: z.record(z.string(), z.unknown()).optional() }), req.body);
    if (who(req) !== OWNER) {
      if (existing.spaceId && !can(app, who(req), "space.read", existing.spaceId)) throw new HttpError(404, "定时任务不存在");
      if (b.config) throw new HttpError(403, "只有本人能修改定时任务的运行参数");
    }
    const saved = upsertSchedule(app, { ...existing, ...b });
    return who(req) === OWNER ? saved : { ...saved, config: undefined };
  });
  server.post("/api/schedules/:id/run", async (req) => ({ ok: triggerSchedule(app, (req.params as { id: string }).id) }));

  // Feishu message action (docs/v2/lark-message-action.md): the /lark/ page signs its JSSDK calls here, then hands the picked messages over.
  server.post("/api/lark/jsapi-sign", async (req) => {
    const b = q(z.object({ url: z.string().min(1).max(4000) }), req.body);
    return (await import("../channels/lark-message-action.ts")).jsapiSignature(app, b.url);
  });
  // Whether the picked messages are in a group, and whether “当前群聊” can be offered there.
  server.post("/api/lark/message-action/source", async (req) => {
    const b = q(z.object({ chatId: z.string().min(1).max(200) }), req.body);
    return (await import("../channels/lark-message-action.ts")).chatSource(app, who(req), b.chatId);
  });
  server.post("/api/lark/message-action", async (req) => {
    const message = z.object({
      messageType: z.string().max(40),
      sender: z.object({ name: z.string().max(200).optional(), open_id: z.string().max(200).optional() }).optional(),
      createTime: z.number().optional(),
      support: z.boolean().optional(),
      content: z.string().max(200_000).optional(),
      status: z.boolean().optional(),
      openChatId: z.string().max(200).optional(),
      openMessageId: z.string().max(200).optional(),
    });
    const b = q(z.object({ messages: z.array(message).min(1).max(20), instruction: z.string().trim().min(1).max(4000), deliver: z.enum(["dm", "group", "here"]), groupName: z.string().max(60).optional(), inviteSenders: z.boolean().optional() }), req.body);
    return (await import("../channels/lark-message-action.ts")).handleMessageAction(app, who(req), b);
  });

  // ------------------------------------------------------------ lark personal
  server.get("/api/lark/chats", async () => {
    const { listLarkChats, capturePolicyFor } = await import("../channels/lark-personal.ts");
    return { chats: (await listLarkChats(app)).map((c) => ({ ...c, policy: capturePolicyFor(app, c) })) };
  });
  // Chats capture has read, with kind, mute state and what is done with them.
  server.get("/api/lark/captured", async req => {
    const { capturedChats } = await import("../channels/lark-personal.ts");
    const user = who(req);
    const policies = app.config.lark.capture.policies;
    if (user === OWNER) return { chats: capturedChats(app), policies };
    const scope = spacesWithCapability(app, user, "sources.view");
    const filter = restrictedSourceFilter(app, user);
    const chats = all(app.db, `select c.chat_id chatId, sources.title name, sources.space_id spaceId, c.kind,
        case when c.last_time>0 then strftime('%Y-%m-%dT%H:%M:%fZ',c.last_time/1000.0,'unixepoch') end lastMessageAt
      from sources join lark_cursors c on c.chat_id=substr(sources.uri,6)
      where sources.space_id in (select value from json_each(?)) and sources.kind='chat'
        and sources.deleted_at is null and sources.uri like 'lark:%' and ${filter.sql}
      order by c.last_time desc,c.chat_id limit 500`, JSON.stringify(scope), ...filter.params);
    return { chats, policies };
  });
  // History before the first read, a few pages per poll into monthly archive sources.
  server.post("/api/lark/chats/:id/backfill", async (req) => {
    const { requestBackfill } = await import("../channels/lark-personal.ts");
    const b = q(z.object({ days: z.number().int().min(0).max(3650), ingest: z.boolean().default(false) }), req.body);
    return requestBackfill(app, (req.params as { id: string }).id, b.days, b.ingest);
  });
  // Images and files of saved messages that were never downloaded.
  server.post("/api/lark/fill-files", async (req) => {
    const { fillResourcesInBackground } = await import("../channels/lark-messages.ts");
    const b = q(z.object({ chatIds: z.array(z.string()).max(500).optional() }), req.body ?? {});
    return fillResourcesInBackground(app, b.chatIds);
  });
  server.get("/api/lark/fill-files", async () => (await import("../channels/lark-messages.ts")).fillResourcesStatus());
  server.put("/api/lark/chats/:id/policy", async (req) => {
    const { setCapturePolicy, capturedChats } = await import("../channels/lark-personal.ts");
    const b = q(z.object({ policy: z.enum(["ingest", "involved", "store", "skip"]).nullable() }), req.body);
    const id = (req.params as { id: string }).id;
    setCapturePolicy(app, id, b.policy);
    return { chat: capturedChats(app).find((c) => c.chatId === id) ?? null };
  });
  // Always read this chat and organize it (into `spaceId`, or where it goes now), or stop.
  server.put("/api/lark/chats/:id/subscription", async (req) => {
    const { setSubscribed, capturedChats } = await import("../channels/lark-personal.ts");
    const b = q(z.object({ subscribed: z.boolean(), name: z.string().max(500), spaceId: z.string().optional() }), req.body);
    if (b.spaceId && !findSpace(app, b.spaceId)) throw new HttpError(400, "没有这个空间");
    const id = (req.params as { id: string }).id;
    setSubscribed(app, { chatId: id, name: b.name }, b.subscribed, b.spaceId);
    return { chat: capturedChats(app).find((c) => c.chatId === id) ?? null };
  });
  // Which space this chat's capture goes to from now on.
  server.put("/api/lark/chats/:id/space", async (req) => {
    const { setChatSpace, capturedChats } = await import("../channels/lark-personal.ts");
    const b = q(z.object({ spaceId: z.string() }), req.body);
    if (!findSpace(app, b.spaceId)) throw new HttpError(400, "没有这个空间");
    const id = (req.params as { id: string }).id;
    setChatSpace(app, id, b.spaceId);
    return { chat: capturedChats(app).find((c) => c.chatId === id) ?? null };
  });
  server.post("/api/lark/poll", async () => {
    const { pollLark } = await import("../channels/lark-personal.ts");
    return pollLark(app);
  });
  // What the owner's lark-cli login lacks for reading knowledge bases and writing docs; POST starts a login for it.
  server.get("/api/lark/user-permissions", async () => {
    const { missingUserScopes, cliUser } = await import("../channels/lark-auth.ts");
    return { user: await cliUser(), ...(await missingUserScopes(["wiki-read", "doc-write"])) };
  });
  server.post("/api/lark/user-permissions", async (req) => {
    const { missingUserScopes, requestUserScopes } = await import("../channels/lark-auth.ts");
    const b = q(z.object({ scopes: z.array(z.string().regex(/^[a-z:._]+$/)).max(30).optional() }), req.body ?? {});
    const scopes = b.scopes ?? (await missingUserScopes(["wiki-read", "doc-write"])).missing.map((m) => m.anyOf[0]);
    if (!scopes.length) return { url: null };
    return requestUserScopes(app, scopes, "在设置页补齐授权：");
  });
  // The bot apps' permissions and event subscriptions (lark-bot-check.ts), and fixing them by scan.
  server.get("/api/lark/bot-check", async req => {
    const bots = await (await import("../channels/lark-bot-check.ts")).checkLarkBots(app);
    return { bots: who(req) === OWNER ? bots : bots.map(({ ref, name, scopes, events }) => ({
      ref, name, scopes: { missing: scopes.missing, unknown: scopes.unknown }, events: { missing: events.missing },
    })) };
  });
  server.post("/api/lark/bot-check/:ref/scan", async (req) => {
    const ref = q(z.object({ ref: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/) }), req.params).ref;
    return (await import("../channels/lark-bot-check.ts")).updateLarkBotByScan(app, ref);
  });
  // Sending one-to-one messages as the owner through Doubao (doubao-send.ts): whether it can, and the owner's test message to themselves.
  server.get("/api/lark/doubao-send", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能看豆包发送的状态");
    return (await import("../channels/doubao-send.ts")).doubaoSendStatus(app);
  });
  server.post("/api/lark/doubao-send/test", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能试发");
    return (await import("../channels/doubao-send.ts")).doubaoSelfTest(app);
  });
  // Reactions on what the bots sent, by profile and model (lark-feedback.ts).
  server.get("/api/feedback/stats", async (req) => {
    const days = q(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), req.query ?? {}).days;
    return (await import("../channels/lark-feedback.ts")).feedbackStats(app, days);
  });
  // Nightly replay (agents/replay.ts): status, recent replays and their verdicts, run one by hand, adopt / ignore a suggestion.
  server.get("/api/replays", async (req) => {
    const o = q(z.object({ limit: z.coerce.number().int().min(1).max(200).default(30) }), req.query ?? {});
    const m = await import("../agents/replay.ts");
    const status = m.replayStatus(app);
    if (who(req) !== OWNER) {
      const { enabled, cron, lastRunAt, days28, max, pendingEffects } = status;
      return { status: { enabled, cron, lastRunAt, days28, max, pendingEffects }, replays: [] };
    }
    return { status, replays: m.listReplays(app, { limit: o.limit }) };
  });
  server.post("/api/replays/run", async (req) => {
    const { REPLAY_AXES } = await import("../core/config.ts");
    const b = q(z.object({ runId: z.string().regex(/^r[0-9a-z]{6,40}$/).optional(), axis: z.enum(REPLAY_AXES).optional() }), req.body ?? {});
    return (await import("../agents/replay.ts")).scheduleReplays(app, b);
  });
  server.post("/api/replay-effects/:id/:action", async (req) => {
    const p = q(z.object({ id: z.string().regex(/^re[0-9a-z]{6,40}$/), action: z.enum(["adopt", "ignore"]) }), req.params);
    return (await import("../agents/replay.ts")).resolveEffect(app, p.id, p.action);
  });
  // The evaluation set (src/evals, docs/v2/evals.md): the owner's cases, evaluations of them under
  // one or more configurations, and the retrieval measure on their evidence. All the owner's.
  const { evalPairingSchema } = await import("../evals/pairing.ts");
  const evalConfigSchema = z.object({
    label: z.string().max(80).default(""),
    pairing: evalPairingSchema.optional(),
    ai: z.object({ profile: z.string().min(1).max(80), model: z.string().max(120).optional(), effort: z.string().max(20).optional() }).optional(),
    role: z.object({ rev: z.string().regex(/^[0-9a-f]{7,40}$/).optional(), source: z.boolean().optional(), text: z.string().max(200_000).optional() }).optional(),
    skills: z.array(z.object({ name: z.string().min(1).max(80), mode: z.enum(["add", "off"]), rev: z.string().regex(/^[0-9a-f]{7,40}$/).optional() })).max(12).optional(),
    note: z.string().max(4000).optional(),
  });
  const evalCaseId = z.string().regex(/^ec[0-9a-z]{6,40}$/);
  const evalRunId = z.string().regex(/^ev[0-9a-z]{6,40}$/);
  const evalSourceRunId = z.string().regex(/^r[0-9a-z]{6,40}$/);
  const evalRange = { scope: z.enum(["session", "turn"]).optional(), from: evalSourceRunId.optional(), to: evalSourceRunId.optional() };
  server.get("/api/evals/status", async () => {
    const [{ evalStatus }, { collectStatus }] = await Promise.all([import("../evals/run.ts"), import("../evals/cases.ts")]);
    return { ...evalStatus(app), lastCollect: collectStatus(app) };
  });
  server.get("/api/evals/options", async () => {
    const [{ resolveRunProfile }, { roleHistory }, { listSkills }] = await Promise.all([import("../agents/runner.ts"), import("../agents/builtin-roles.ts"), import("../agents/specs.ts")]);
    const { backendAvailable } = await import("../agents/availability.ts");
    let assistant: { profile: string; model?: string; effort?: string } | null = null;
    try { const p = resolveRunProfile(app, { actor: { role: "assistant" } }); assistant = { profile: p.id, model: p.model, effort: p.effort }; } catch {}
    return {
      assistant,
      profiles: allProfiles(app.config).filter((p) => backendAvailable(p, app.home)).map((p) => ({ id: p.id, model: p.model ?? null, effort: p.effort ?? null })),
      roleVersions: roleHistory(app, "assistant").slice(0, 20),
      skills: listSkills(app, { includeDrafts: true }).map((x) => ({ name: x.name, status: x.status })),
    };
  });
  server.get("/api/evals/cases", async (req) => {
    const o = q(z.object({ status: z.enum(["active", "stale", "retired", "all"]).default("all"), tag: z.string().max(40).optional(), q: z.string().max(200).optional(), addedBy: z.enum(["owner", "assistant"]).optional(), run: z.string().regex(/^r[0-9a-z]{6,40}$/).optional() }), req.query ?? {});
    const { listCases } = await import("../evals/cases.ts");
    const cases = listCases(app, { userId: who(req), status: o.status, tag: o.tag, q: o.q, addedBy: o.addedBy, runId: o.run });
    return { cases: cases.map(({ context: _c, original, turns, ...c }) => ({ ...c, turnCount: turns.length || 1, original: { ai: original.ai ?? null, said: original.said ?? null, emoji: original.emoji ?? [], resolvedAt: original.resolvedAt } })) };
  });
  server.get("/api/evals/cases/preview", async (req) => {
    const { runId, ...range } = q(z.object({ runId: evalSourceRunId, ...evalRange }), req.query ?? {});
    return (await import("../evals/turns.ts")).previewCase(app, runId, range, who(req));
  });
  server.post("/api/evals/cases", async (req, reply) => {
    const b = q(z.object({ runId: evalSourceRunId, ...evalRange, reference: z.string().max(20_000).optional(), rubric: z.array(z.string().max(600)).max(20).optional(), tags: z.array(z.string().max(30)).max(12).optional(), replayId: z.string().regex(/^rp[0-9a-z]{6,40}$/).optional(), evolutionId: z.string().max(80).optional() }), req.body ?? {});
    const { collectCase, CaseAlreadyCollected } = await import("../evals/cases.ts");
    const { runId, ...input } = b;
    try { return await collectCase(app, runId, { ...input, by: "owner", userId: who(req) }); }
    catch (e) {
      if (!(e instanceof CaseAlreadyCollected)) throw e;
      return reply.status(409).send({ error: e.message, caseId: e.caseId });
    }
  });
  server.get("/api/evals/cases/:id", async (req) => (await import("../evals/cases.ts")).caseMaterials(app, q(z.object({ id: evalCaseId }), req.params).id, who(req)));
  server.get("/api/evals/cases/:id/frozen", async (req) => {
    const o = q(z.object({ kind: z.enum(["source", "page", "call"]), ref: z.string().min(1).max(300) }), req.query ?? {});
    return (await import("../evals/cases.ts")).frozenPiece(app, q(z.object({ id: evalCaseId }), req.params).id, o.kind, o.ref, who(req));
  });
  server.patch("/api/evals/cases/:id", async (req) => {
    const b = q(z.object({ reference: z.string().max(20_000).optional(), rubric: z.array(z.string().max(600)).max(20).optional(), tags: z.array(z.string().max(30)).max(12).optional(), pinned: z.boolean().optional(), status: z.literal("active").optional() }), req.body ?? {});
    return (await import("../evals/cases.ts")).updateCase(app, q(z.object({ id: evalCaseId }), req.params).id, b, who(req));
  });
  server.delete("/api/evals/cases/:id", async (req) => {
    (await import("../evals/cases.ts")).deleteCase(app, q(z.object({ id: evalCaseId }), req.params).id, who(req));
    return { ok: true };
  });
  server.get("/api/evals/runs", async (req) => ({ runs: (await import("../evals/run.ts")).listEvals(app, { userId: who(req) }) }));
  server.post("/api/evals/runs", async (req) => {
    const b = q(z.object({ set: z.string().max(200).optional(), caseIds: z.array(evalCaseId).max(200).optional(), configs: z.array(evalConfigSchema).min(1).max(4), title: z.string().max(120).optional() }), req.body ?? {});
    return (await import("../evals/run.ts")).startEval(app, { ...b, userId: who(req) });
  });
  server.get("/api/evals/runs/:id", async (req) => (await import("../evals/run.ts")).getEval(app, q(z.object({ id: evalRunId }), req.params).id, who(req)));
  server.get("/api/evals/runs/:id/compare", async (req) => {
    const o = q(z.object({ a: z.string().regex(/^[A-D]$/), b: z.string().regex(/^[A-D]$/) }), req.query ?? {});
    return (await import("../evals/run.ts")).compareConfigs(app, q(z.object({ id: evalRunId }), req.params).id, o.a, o.b, who(req));
  });
  server.post("/api/evals/retrieval", async (req) => {
    const b = q(z.object({ set: z.string().max(200).optional(), caseIds: z.array(evalCaseId).max(500).optional(), rerank: z.boolean().optional() }), req.body ?? {});
    return (await import("../evals/retrieval.ts")).evalRetrieval(app, { ...b, userId: who(req) });
  });
  // Knowledge-base crawls (lark-wiki.ts): progress, continue, stop.
  server.get("/api/lark/wiki-crawls", async req => {
    const crawls = (await import("../channels/lark-wiki.ts")).listCrawls(app);
    const spaces = accessibleSpaces(app, who(req));
    return { crawls: who(req) === OWNER ? crawls : crawls.filter(c => !spaces || spaces.includes(c.spaceId))
      .map(({ id, spaceId, status, read, failed, queued, docs }) => ({ id, spaceId, status, read, failed, queued, docs })) };
  });
  server.post("/api/lark/wiki-crawls/:id/:op", async (req) => {
    const w = await import("../channels/lark-wiki.ts");
    const { id, op } = req.params as { id: string; op: string };
    if (op === "stop") return w.stopCrawl(app, id);
    if (op === "continue") return w.continueCrawl(app, id);
    throw new HttpError(400, "未知操作");
  });
  // Knowledge bases the owner can see (lark-knowledge.ts): list with proposals and progress, discover, read, decide, settings.
  server.get("/api/lark/kb", async (req) => {
    const o = q(z.object({ status: z.enum(["new", "proposed", "later", "mapped", "ignored", "gone", "all"]).optional() }), req.query ?? {});
    const k = await import("../channels/lark-knowledge.ts");
    const strays = await (await import("../sources/kb-home.ts")).kbStrayCounts(app);
    return { ...k.knowledgeOverview(app), kbs: k.listKnowledgeBases(app, { status: o.status ?? "all" }).map((kb) => ({ ...kb, strays: strays.get(kb.id) ?? null })), origin: k.knowledgeOrigin(app) };
  });
  server.post("/api/lark/kb/discover", async (req) => {
    ownerOnly(req);
    return (await import("../channels/lark-knowledge.ts")).startDiscovery(app);
  });
  server.post("/api/lark/kb/read", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ limit: z.number().int().min(1).max(500).optional() }), req.body ?? {});
    return (await import("../channels/lark-knowledge.ts")).startReading(app, b);
  });
  server.put("/api/lark/kb/settings", async (req) => {
    ownerOnly(req);
    const b = q(z.object({
      direction: z.string().max(4000).optional(), autoApply: z.enum(["off", "safe", "all"]).optional(), dailyDocs: z.number().int().min(0).max(2000).optional(),
      readMode: z.enum(["nightly", "steady"]).optional(),
      steady: z.object({ minutes: z.number().int().min(1).max(1440), docs: z.number().int().min(1).max(200) }).optional(),
      // null: follow what a night reads.
      digestDocs: z.number().int().min(0).max(5000).nullable().optional(),
    }), req.body ?? {});
    const changed = b.direction !== undefined && b.direction.trim() !== (app.config.lark.knowledge?.direction ?? "").trim();
    const next = structuredClone(app.config);
    next.lark.knowledge = { ...next.lark.knowledge, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined && v !== null)) };
    if (b.digestDocs === null) delete next.lark.knowledge.digestDocs;
    saveConfig(next, app.home);
    Object.assign(app.config, next);
    // A changed direction brings the knowledge bases put aside back to the scout.
    if (changed) (await import("../channels/lark-knowledge.ts")).directionChanged(app);
    return { settings: app.config.lark.knowledge };
  });
  // What was read and waits goes to understanding now (all of it, or `limit`; one knowledge base with `kb`).
  server.post("/api/lark/kb/digest", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ limit: z.number().int().min(1).max(5000).optional(), kb: z.string().max(80).optional() }), req.body ?? {});
    return (await import("../channels/lark-knowledge.ts")).digestPending(app, b);
  });
  // Pages that could not be read: one knowledge base's, with the reasons; and queueing them again (every mapped one, or `kb`).
  server.get("/api/lark/kb/:id/failures", async (req) => {
    ownerOnly(req);
    const o = q(z.object({ limit: z.coerce.number().int().min(1).max(1000).optional() }), req.query ?? {});
    return (await import("../channels/lark-knowledge.ts")).listFailures(app, (req.params as { id: string }).id, o);
  });
  server.post("/api/lark/kb/retry", async (req) => {
    ownerOnly(req);
    const k = await import("../channels/lark-knowledge.ts");
    const { FAILURE_KINDS } = await import("../channels/lark-wiki.ts");
    const b = q(z.object({ kb: z.string().max(80).optional(), kinds: z.array(z.enum(FAILURE_KINDS)).max(FAILURE_KINDS.length).optional() }), req.body ?? {});
    return k.retryFailures(app, b);
  });
  // Documents of filed knowledge bases that sit in another space (sources/kb-home.ts): list, bring home, and directories filed elsewhere.
  server.get("/api/lark/kb-home", async (req) => {
    ownerOnly(req);
    const o = q(z.object({ kb: z.string().max(80).optional() }), req.query ?? {});
    const h = await import("../sources/kb-home.ts");
    return { ...(await h.rehomeKb(app, { kb: o.kb, dryRun: true })), dirs: h.listDirHomes(app) };
  });
  server.post("/api/lark/kb-home", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ kb: z.string().max(80).optional(), dryRun: z.boolean().default(false) }), req.body ?? {});
    return (await import("../sources/kb-home.ts")).rehomeKb(app, b);
  });
  server.put("/api/lark/kb-home/dir", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ token: z.string().min(1).max(80), space: z.string().max(80).nullable() }), req.body ?? {});
    const h = await import("../sources/kb-home.ts");
    const dirs = h.setDirHome(app, b.token, b.space);
    // What is already read follows at once (the knowledge base's other strays with it).
    const kb = one<{ wiki_space_id: string | null }>(app.db, "select wiki_space_id from wiki_nodes where token = ?", b.token)?.wiki_space_id;
    const moved = kb ? await h.rehomeKb(app, { kb, dryRun: false }) : null;
    return { dirs, moved };
  });
  server.post("/api/lark/kb/:id", async (req) => {
    ownerOnly(req);
    return (await import("../channels/lark-knowledge.ts")).kbAction(app, (req.params as { id: string }).id, req.body);
  });

  server.post("/api/agents/:id/probe", async (req) => {
    const userId = who(req), body = q(z.object({ refresh: z.boolean().optional() }), req.body ?? {});
    if (userId !== OWNER && !can(app, userId, "settings.ai.view") && !can(app, userId, "settings.knowledge.view"))
      throw new HttpError(403, "没有查看后端的权限");
    if (userId !== OWNER && body.refresh) throw new HttpError(403, "重新检测后端只给本人");
    const { allProfiles } = await import("../core/config.ts");
    const { probeProfile, saveProbe } = await import("../agents/probe.ts");
    const id = (req.params as { id: string }).id;
    const p = allProfiles(app.config).find((x) => x.id === id);
    if (!p) throw new HttpError(404, "没有这个 Agent 配置");
    if (p.transport === "doubao") {
      const probe = await probeProfile(p, app, userId);
      if (!probe.error) saveProbe(app, id, probe, userId === OWNER ? undefined : userId);
      return probe;
    }
    if (userId !== OWNER) return { agent: id, ...(cachedProbeViews(app, [id], userId).get(id) ?? { models: [], efforts: [] }), cached: true, readOnly: true };
    const cached = p.keyModels ? null : cachedProbe(app, id);
    if (cached && !body?.refresh) return { ...cached, cached: true };
    const probe = await probeProfile(p, app);
    if (!probe.error) saveProbe(app, id, probe);
    return probe;
  });

  // The npm adapter behind an ACP backend (src/agents/adapter.ts), or the version a backend added from the
  // ACP registry was added at (agents/registry-update.ts): installed and newest version, and the install or
  // upgrade job running in the background (`?quick=1` skips asking for the newest version).
  server.get("/api/agents/:id/adapter", async (req) => {
    const { adapterStatus, hasAdapter, adapterJob, canInstall } = await import("../agents/adapter.ts");
    const id = (req.params as { id: string }).id;
    const owner = who(req) === OWNER;
    const job = owner ? adapterJob(id) : null;
    if ((req.query as { quick?: string }).quick) return { id, job, canInstall: owner && canInstall(app, id) };
    const reg = await import("../agents/registry-update.ts");
    const npmAdapter = hasAdapter(app, id), fromRegistry = !npmAdapter && reg.isRegistryBackend(app, id);
    if (!npmAdapter && !fromRegistry) return { id, package: null, job, canInstall: owner && canInstall(app, id) };
    const status = fromRegistry ? await reg.registryStatus(app, id, !!(req.query as { fresh?: string }).fresh) : await adapterStatus(app, id);
    if (owner) return status;
    const { package: pkg, version, latest, upgradable } = status;
    return { id, package: pkg, version, latest, upgradable };
  });
  server.post("/api/agents/:id/adapter/upgrade", async (req) => {
    const { upgradeBackend } = await import("../agents/registry-update.ts");
    const b = q(z.object({ version: z.string().max(40).optional() }), req.body ?? {});
    return { job: await upgradeBackend(app, (req.params as { id: string }).id, b.version) };
  });
  // This machine's own login to a backend (agents/machine-login.ts): state, start, the pasted code, cancel.
  // `:id` is the account backend (an ACP agent and its CLI fallback share it). Owner only (route rules).
  server.get("/api/agents/:id/machine-login", async (req) => {
    const m = await import("../agents/machine-login.ts");
    const id = (req.params as { id: string }).id;
    return (req.query as { check?: string }).check ? m.checkMachineLogin(app, id) : m.machineLogin(app, id);
  });
  server.post("/api/agents/:id/machine-login", async (req) => (await import("../agents/machine-login.ts")).startMachineLogin(app, (req.params as { id: string }).id));
  server.post("/api/agents/:id/machine-login/input", async (req) => {
    const b = q(z.object({ text: z.string().min(1).max(4000) }), req.body ?? {});
    return (await import("../agents/machine-login.ts")).sendMachineLoginInput(app, (req.params as { id: string }).id, b.text);
  });
  server.delete("/api/agents/:id/machine-login", async (req) => (await import("../agents/machine-login.ts")).cancelMachineLogin(app, (req.params as { id: string }).id));
  // Another login of the owner's for a backend (agents/login-slots.ts): `:id` is the backend's source; removing takes `<source>#<n>`.
  server.post("/api/agents/:id/logins", async (req) => (await import("../agents/login-slots.ts")).addLogin(app, (req.params as { id: string }).id, who(req)));
  server.delete("/api/agents/:id/logins", async (req) => (await import("../agents/login-slots.ts")).removeLogin(app, (req.params as { id: string }).id, who(req)));
  server.post("/api/agents/:id/install", async (req) => {
    const { installAdapter } = await import("../agents/adapter.ts");
    return { job: await installAdapter(app, (req.params as { id: string }).id) };
  });

  // Per-role model/effort defaults: agents.roleModels[role][profileId] = { model, effort }.
  server.put("/api/agent-role-model", async (req) => {
    const { saveConfig } = await import("../core/config.ts");
    const b = q(
      z.object({ role: z.string().min(1), profile: z.string().min(1), model: z.string().optional().nullable(), effort: z.string().optional().nullable() }),
      req.body,
    );
    const next = structuredClone(app.config);
    const byRole = new Map(Object.entries(next.agents.roleModels ?? {}));
    const byProfile = new Map(Object.entries(byRole.get(b.role) ?? {}));
    if (b.model === null && b.effort === null) byProfile.delete(b.profile);
    else
      byProfile.set(b.profile, {
        ...(byProfile.get(b.profile) ?? {}),
        ...(b.model === undefined ? {} : { model: b.model || undefined }),
        ...(b.effort === undefined ? {} : { effort: b.effort || undefined }),
      });
    byRole.set(b.role, Object.fromEntries(byProfile));
    next.agents.roleModels = Object.fromEntries(byRole);
    saveConfig(next, app.home);
    Object.assign(app.config, next);
    audit(app, who(req), "settings.update", "settings", { changes: { ai: ["agents.roleModels"] } });
    return can(app, who(req), "settings.ai.view") ? { roleModels: next.agents.roleModels } : { ok: true };
  });

  // Official ACP registry: agents beyond the built-in catalog, runnable via npx / uvx / a downloaded binary.
  server.get("/api/agent-registry", async () => {
    const { fetchRegistry, registryOptions } = await import("../agents/catalog.ts");
    const { registryAlias } = await import("../setup.ts");
    const have = new Set(listAgentProfiles(app).filter((p) => p.installed).map((p) => p.id));
    return (await fetchRegistry()).map((a) => ({
      id: a.id,
      name: a.name,
      version: a.version,
      description: a.description,
      website: a.website ?? a.repository,
      // The registry's id for a built-in backend differs at times (claude-acp is claude).
      added: have.has(a.id) || have.has(registryAlias(a.id) ?? ""),
      ways: registryOptions(a).filter((o) => o.available).map((o) => o.kind),
    }));
  });
  server.post("/api/agent-registry/:id", async (req) => {
    const { fetchRegistry } = await import("../agents/catalog.ts");
    const { addRegistryAgent } = await import("../setup.ts");
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ via: z.enum(["npx", "uvx", "binary"]).optional() }), req.body ?? {});
    const agent = (await fetchRegistry()).find((a) => a.id === id);
    if (!agent) throw new HttpError(404, `ACP 注册表里没有 ${id}`);
    const next = structuredClone(app.config);
    const profile = await addRegistryAgent(agent, next, app.home, b.via);
    saveConfig(next, app.home);
    Object.assign(app.config, next);
    return { profile, agents: listAgentProfiles(app) };
  });

  // ----------------------------------------------------------------- settings
  // ------------------------------------------------------------------- peers
  // Diagnostics and a fixed set of commands for other devices (owner only), a consistent
  // snapshot for `omem peer pull`, and forwarding to peers this instance can reach.
  server.get("/api/diag", async () => (await import("../core/peer-exec.ts")).diag(app));
  // The service's own health (core/health.ts): the owner's, like diag; the data page's 服务状态.
  server.get("/api/incidents", async (req) => {
    const { incidentQuery, listIncidents } = await import("../core/incidents.ts");
    return listIncidents(app, q(incidentQuery, req.query));
  });
  server.get("/api/health", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能看服务状态");
    return (await import("../core/health.ts")).healthReport(app);
  });
  // Desktop and browser control (ai-auto-desktop's `aad`): is it installed, which version; install or update it through osdk.
  server.get("/api/desktop", async () => {
    const { desktopControl } = await import("../core/tools.ts");
    return { ...desktopControl.status(), spec: desktopControl.spec() };
  });
  server.post("/api/desktop/install", async () => {
    const { desktopControl, installTool } = await import("../core/tools.ts");
    if (!installTool("aad")) throw new HttpError(500, `安装失败：在终端运行 omem setup desktop 看详细输出（或 osdk install ${desktopControl.spec()}）`);
    return { ...desktopControl.status(), spec: desktopControl.spec() };
  });
  // Disk usage of the data directory (settings → 占用); the scan runs in a child process.
  const storageView = async (req: FastifyRequest, scan = false) => {
    const m = await import("../core/storage.ts");
    if (scan) void m.startStorageScan(app);
    const state = m.storageStatus(app);
    if (who(req) === OWNER) return state;
    const r = state.report;
    return { running: state.running, report: r && { scannedAt: r.scannedAt, ms: r.ms, db: r.db,
      files: { total: r.files.total, groups: r.files.groups } } };
  };
  server.get("/api/storage", async req => storageView(req));
  server.post("/api/storage/scan", async req => storageView(req, true));
  // Compressing stored media with ffmpeg (settings → 占用): install and detect ffmpeg, start or stop a job.
  const mediaState = async () => {
    const m = await import("../core/media.ts");
    return { ffmpeg: m.ffmpegStatus(), overview: m.mediaOverview(app), compressed: m.compressedSummary(app), job: m.mediaJobState(app), settings: app.config.media, cpus: (await import("node:os")).cpus().length };
  };
  const mediaOwner = (req: FastifyRequest) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能压缩附件");
  };
  server.get("/api/media", async req => {
    if (who(req) === OWNER) return mediaState();
    const { ffmpegStatus } = await import("../core/media.ts");
    const { ffmpeg, ffprobe, encoders } = ffmpegStatus();
    return { ffmpeg: { ffmpeg, ffprobe, encoders }, settings: app.config.media };
  });
  server.post("/api/media/ffmpeg/install", async (req) => {
    mediaOwner(req);
    const { commandExists } = await import("../agents/spawn.ts");
    if (!commandExists("osdk")) throw new HttpError(400, "这台机器没有 osdk：先装 osdk，或自己装 ffmpeg 放进 PATH");
    void (await import("../core/media.ts")).startFfmpegInstall();
    return mediaState();
  });
  server.post("/api/media/compress", async (req) => {
    mediaOwner(req);
    const o = q(z.object({
      types: z.array(z.enum(["image", "video", "audio"])).min(1),
      mode: z.enum(["lossless", "lossy"]),
      quality: z.enum(["high", "medium", "low"]).default("medium"),
      maxSide: z.number().int().min(0).max(16384).default(0),
      minBytes: z.number().int().min(0).default(0),
      deleteOriginals: z.boolean().default(true),
      limit: z.number().int().min(0).default(0),
      retryFailed: z.boolean().default(false),
    }), req.body);
    try {
      (await import("../core/media.ts")).startMediaJob(app, o);
    } catch (e) {
      throw new HttpError(409, (e as Error).message);
    }
    return mediaState();
  });
  server.post("/api/media/stop", async (req) => {
    mediaOwner(req);
    (await import("../core/media.ts")).stopMediaJob();
    return mediaState();
  });
  server.post("/api/media/resume", async (req) => {
    mediaOwner(req);
    if (!(await import("../core/media.ts")).resumeMediaJob(app, { stopped: true })) throw new HttpError(409, "没有可以继续的压缩，或者还没有 ffmpeg");
    return mediaState();
  });
  server.post("/api/media/delete-originals", async (req) => {
    mediaOwner(req);
    try {
      return { ...(await import("../core/media.ts")).deleteCompressedOriginals(app), ...(await mediaState()) };
    } catch (e) {
      throw new HttpError(409, (e as Error).message);
    }
  });
  server.get("/api/peer/commands", async () => {
    const { peerCommands } = await import("../core/peer-exec.ts");
    return Object.fromEntries(Object.entries(peerCommands).map(([k, c]) => [k, c.description]));
  });
  server.post("/api/peer/exec", async (req) => {
    const b = q(z.object({ command: z.string(), args: z.unknown().optional() }), req.body);
    const { runPeerCommand } = await import("../core/peer-exec.ts");
    return { node: (await import("../core/peers.ts")).nodeId(app), result: await runPeerCommand(app, b.command, b.args, { user: who(req), token: bearer(req) ?? "" }) };
  });
  // One omem tool call from another device's Agent, as the owner with the tool set `omem mcp`
  // gives minus everything that acts outward (agents/peer-agent.ts); recorded in a run per session.
  const peerScope = z.object({
    caller: z.string().max(80).optional(),
    space: z.string().max(200).optional(),
    spaces: z.array(z.string().max(200)).max(100).optional(),
    readOnly: z.boolean().optional(),
    agent: z.string().max(80).optional(),
    model: z.string().max(120).optional(),
    effort: z.string().max(40).optional(),
  });
  server.get("/api/peer/tools", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能使用设备的工具接口");
    const o = q(peerScope.extend({ spaces: z.string().optional(), readOnly: z.string().optional() }), req.query);
    const { peerTools } = await import("../agents/peer-agent.ts");
    return { node: (await import("../core/peers.ts")).nodeId(app), tools: peerTools(app, { ...o, spaces: o.spaces?.split(",").filter(Boolean), readOnly: o.readOnly === "1" || o.readOnly === "true" }) };
  });
  server.post("/api/peer/tool", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能使用设备的工具接口");
    const b = q(peerScope.extend({ session: z.string().min(1).max(80), name: z.string().max(80), args: z.unknown().optional() }), req.body);
    const { peerToolCall } = await import("../agents/peer-agent.ts");
    const { name, args, ...scope } = b;
    return { node: (await import("../core/peers.ts")).nodeId(app), ...(await peerToolCall(app, scope, name, args)) };
  });
  // `omem peer pull` (core/pull-transfer.ts): the snapshot with the parts asked for; a newer puller
  // fetches attachments separately (files=separate), only the ones it lacks.
  // None of these archives goes through the response compression (`compress: false`): it takes a stream
  // whose first two bytes read as a zlib header for one compressed already and passes it on under a
  // header that says gzip (core/pull-transfer.ts `readsAsZlib`), and a tar starts with a file name.
  server.get("/api/peer/snapshot", { compress: false }, async (req, reply) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能拉取设备快照");
    const { snapshotStream, parseParts } = await import("../core/pull.ts");
    const q = req.query as { parts?: string; strip?: string; files?: string; since?: string };
    let parts;
    try { parts = parseParts(q.parts); } catch (e) { throw new HttpError(400, (e as Error).message); }
    reply.type("application/x-tar");
    // The whole database is copied before the first byte goes out (minutes for a large one): a caller
    // that hangs up meanwhile stops the copy instead of leaving it to run for nobody.
    const gone = new AbortController();
    reply.raw.once("close", () => { if (!reply.raw.writableFinished) gone.abort(); });
    return reply.send(await snapshotStream(app, q.parts === undefined && q.strip === undefined && q.files === undefined ? undefined : { parts, strip: q.strip === "1", ...(q.since && !Number.isNaN(Date.parse(q.since)) ? { since: q.since } : {}), separateFiles: q.files === "separate" }, gone.signal));
  });
  // The same snapshot kept on disk for a while (core/pull-held.ts): asked for, waited for, taken in
  // pieces with `Range` (a piece that breaks is asked again from where it stopped), then dropped.
  server.post("/api/peer/snapshot", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能拉取设备快照");
    const { parseParts } = await import("../core/pull.ts");
    const b = q(z.object({ parts: z.string().max(200).optional(), strip: z.boolean().optional(), since: z.string().max(40).optional(), files: z.enum(["separate"]).optional() }), req.body);
    let parts;
    try { parts = parseParts(b.parts); } catch (e) { throw new HttpError(400, (e as Error).message); }
    const { holdSnapshot } = await import("../core/pull-held.ts");
    return holdSnapshot(app, { parts, strip: !!b.strip, ...(b.since && !Number.isNaN(Date.parse(b.since)) ? { since: b.since } : {}), separateFiles: b.files === "separate" });
  });
  server.get("/api/peer/snapshot/:id", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能拉取设备快照");
    const { heldSnapshot } = await import("../core/pull-held.ts");
    const h = heldSnapshot((req.params as { id: string }).id);
    if (!h) throw new HttpError(404, "没有这份快照（放了半小时没人取，或服务重启过）：重新要一份");
    return { id: h.id, state: h.state, size: h.size, error: h.error };
  });
  server.get("/api/peer/snapshot/:id/data", { compress: false }, async (req, reply) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能拉取设备快照");
    const { heldSnapshot, byteRange } = await import("../core/pull-held.ts");
    const h = heldSnapshot((req.params as { id: string }).id);
    if (!h) throw new HttpError(404, "没有这份快照（放了半小时没人取，或服务重启过）：重新要一份");
    if (h.state !== "ready" || h.size === undefined) throw new HttpError(409, h.state === "failed" ? `快照没有生成出来：${h.error ?? ""}` : "快照还在生成");
    const range = byteRange(typeof req.headers.range === "string" ? req.headers.range : undefined, h.size);
    if (!range) return reply.status(416).header("content-range", `bytes */${h.size}`).send("");
    reply.type("application/x-tar").header("accept-ranges", "bytes").header("content-length", range.end - range.start + 1);
    if (range.partial) reply.status(206).header("content-range", `bytes ${range.start}-${range.end}/${h.size}`);
    return reply.send(createReadStream(h.file, { start: range.start, end: range.end }));
  });
  server.delete("/api/peer/snapshot/:id", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能拉取设备快照");
    return (await import("../core/pull-held.ts")).dropHeldSnapshot((req.params as { id: string }).id);
  });
  server.get("/api/peer/files", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能拉取设备快照");
    const { FILE_NAME } = await import("../core/pull-transfer.ts");
    return { names: existsSync(app.filesDir) ? readdirSync(app.filesDir).filter((n) => FILE_NAME.test(n)) : [] };
  });
  server.post("/api/peer/files", { compress: false }, async (req, reply) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能拉取设备快照");
    const names = (req.body as { names?: unknown })?.names;
    if (!Array.isArray(names) || names.length > 1000 || names.some((n) => typeof n !== "string")) throw new HttpError(400, "names 是最多 1000 个文件名");
    const { filesStream } = await import("../core/pull-transfer.ts");
    reply.type("application/x-tar");
    return reply.send(filesStream(app, names as string[]));
  });
  // Settings → 设备: the devices this one can reach (tokens never leave), the ones holding a
  // pairing token of this one, pairing both ways, and which of a device's agents to use here.
  const peerView = async () => {
    const { listPeers, localUrls, nodeId } = await import("../core/peers.ts");
    const { pairedTokens } = await import("../core/users.ts");
    const { backState } = await import("../core/peer-back.ts");
    const agents = app.config.agents.profiles.filter((p) => p.peer).map((p) => ({ id: p.id, name: p.name ?? p.id, peer: p.peer!.id, agent: p.peer!.agent }));
    return {
      node: nodeId(app),
      urls: localUrls(app),
      peers: listPeers(app).map((p) => ({ id: p.id, url: p.url, urls: p.urls ?? (p.url ? [p.url] : []), via: p.via ?? null, addedAt: p.addedAt, name: p.back?.name ?? null, ...backState(app, p.id) })),
      paired: pairedTokens(app),
      agents,
    };
  };
  server.get("/api/peers", async () => peerView());
  server.post("/api/peer/invite", async (req) => {
    const b = q(z.object({ label: z.string().trim().regex(/^[\w.-]{1,40}$/, "名字只用字母、数字、点、短横线").default("device"), url: z.string().url().optional() }), req.body);
    const { invite } = await import("../core/peers.ts");
    return invite(app, b);
  });
  server.post("/api/peer/add", async (req) => {
    const b = q(z.object({ code: z.string().trim().min(8), via: z.string().optional(), url: z.string().url().optional() }), req.body);
    const { addPeer, peerJson } = await import("../core/peers.ts");
    let p;
    try {
      p = await addPeer(app, b.code, { via: b.via || undefined, url: b.url });
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    const error = await peerJson<{ node: string }>(app, p.id, "/api/diag", undefined, 20_000).then(() => null, (e: Error) => e.message);
    return { id: p.id, online: !error, error, ...(await peerView()) };
  });
  server.patch("/api/peers/:id", async (req) => {
    const b = q(z.object({ url: z.string().url() }), req.body);
    const { setPeerUrl } = await import("../core/peers.ts");
    try {
      setPeerUrl(app, (req.params as { id: string }).id, b.url);
    } catch (e) {
      throw new HttpError(404, (e as Error).message);
    }
    return peerView();
  });
  // Calling back (core/peer-back.ts): this machine keeps a connection open to the device so it can reach this one.
  server.post("/api/peers/:id/back", async (req) => {
    const b = q(z.object({ on: z.boolean() }), req.body);
    const { setServeBack } = await import("../core/peer-back.ts");
    try {
      setServeBack(app, (req.params as { id: string }).id, b.on);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    return peerView();
  });
  server.delete("/api/peers/:id", async (req) => {
    const { removePeer } = await import("../core/peers.ts");
    const r = await removePeer(app, (req.params as { id: string }).id);
    return { ...r, ...(await peerView()) };
  });
  // Is it there, which version, which ACP agents it could lend (its own, installed).
  server.get("/api/peers/:id/status", async (req) => {
    const id = (req.params as { id: string }).id;
    const { peerJson } = await import("../core/peers.ts");
    const started = Date.now();
    try {
      const d = await peerJson<{ node?: string; version?: string | null }>(app, id, "/api/diag", undefined, 15_000);
      const s = await peerJson<{ agents?: { id: string; name?: string; transport: string; installed?: boolean; peer?: unknown }[] }>(app, id, "/api/settings", undefined, 15_000).catch(() => ({ agents: [] }));
      let agents = (s.agents ?? []).filter((a) => a.transport === "acp" && a.installed && !a.peer).map((a) => ({ id: a.id, name: a.name ?? a.id }));
      // Another person's server does not show its settings: what it lends is on its card (core/mesh.ts).
      if (!agents.length) agents = ((await peerJson<{ ai?: { id: string; model: string | null }[] }>(app, id, "/api/fed/card", undefined, 15_000).catch(() => ({ ai: [] }))).ai ?? []).map((a) => ({ id: a.id, name: a.model ? `${a.id} · ${a.model}` : a.id }));
      return { online: true, ms: Date.now() - started, version: d.version ?? null, agents };
    } catch (e) {
      return { online: false, error: (e as Error).message, agents: [] };
    }
  });
  server.post("/api/peer/agents", async (req) => {
    const b = q(z.object({ peer: z.string().min(1), agent: z.string().min(1), name: z.string().optional(), use: z.boolean() }), req.body);
    const { dropPeerAgents, findPeer } = await import("../core/peers.ts");
    if (!findPeer(app, b.peer)) throw new HttpError(404, `没有名为 ${b.peer} 的设备`);
    if (!b.use) {
      await dropPeerAgents(app, (p) => p.id === b.peer && p.agent === b.agent);
      return peerView();
    }
    const id = `${b.peer}-${b.agent}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    if (allProfiles(app.config).some((p) => p.id === id && !(p.peer?.id === b.peer && p.peer.agent === b.agent))) throw new HttpError(409, `已经有名为 ${id} 的 Agent 配置`);
    const rest = app.config.agents.profiles.filter((p) => !(p.peer?.id === b.peer && p.peer.agent === b.agent));
    const name = `${(b.name ?? b.agent).replace(/\s*\(ACP\)$/, "")}（${b.peer}）`;
    app.config.agents.profiles = [...rest, { id, name, transport: "acp", command: "omem", args: [], env: {}, idleTimeoutMs: 600_000, peer: { id: b.peer, agent: b.agent } }];
    saveConfig(app.config, app.home);
    return peerView();
  });
  // A device paired with us asks to forget it: the token it holds stops working.
  server.post("/api/peer/unpair", async (req) => {
    const { revokeTokenValue } = await import("../core/users.ts");
    const token = bearer(req);
    return { revoked: !!token && /^om_/.test(token) && revokeTokenValue(app, token) };
  });
  server.delete("/api/peer/paired/:id", async (req) => {
    const { revokePairedToken } = await import("../core/users.ts");
    if (!revokePairedToken(app, (req.params as { id: string }).id)) throw new HttpError(404, "没有这个配对令牌");
    return peerView();
  });
  // Forwarding to a device reached through this one. JSON bodies are parsed and sent on as JSON, as
  // they always were; anything else (an upload's multipart form, raw bytes) is read whole here and
  // passed on as it came, under its own content type (the multipart boundary is in it). The default
  // multipart parser leaves the stream for the route to read, so it is replaced in this scope only.
  const relayBodyLimit = MAX_ATTACHMENT_BYTES + 1024 * 1024; // one attachment at the limit, plus the form around it
  await server.register(async (peers) => {
    for (const type of ["multipart/form-data", "application/x-omem-stdin"]) if (peers.hasContentTypeParser(type)) peers.removeContentTypeParser(type);
    peers.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: relayBodyLimit }, (_req, body, done) => done(null, body));
    peers.addHook("onRequest", async (req) => {
      if (Number(req.headers["content-length"] ?? 0) > relayBodyLimit) throw new HttpError(413, `经另一台设备转发的请求不能超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB`);
    });
    peers.all("/api/peers/:id/*", relayToPeer);
  });
  async function relayToPeer(req: FastifyRequest, reply: FastifyReply) {
    const { peerFetch } = await import("../core/peers.ts");
    const hops = Number(req.headers["x-omem-hops"] ?? 0);
    if (hops > 3) throw new HttpError(508, "设备转发层数过多");
    const { id } = req.params as { id: string };
    const rest = req.url.slice(`/api/peers/${encodeURIComponent(id)}`.length) || "/";
    // The web UI's own files (GET) are forwarded too, so `omem peer open` can show a peer's
    // UI through a middle node; anything that changes state must be an API call.
    if (!rest.startsWith("/api/") && req.method !== "GET" && req.method !== "HEAD") throw new HttpError(400, "只能转发 /api/ 下的请求和网页文件");
    const read = req.method === "GET" || req.method === "HEAD";
    const raw = !read && Buffer.isBuffer(req.body) ? (req.body as Buffer<ArrayBuffer>) : undefined;
    const body = read ? undefined : raw ?? (typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {}));
    const sent = req.headers["content-type"];
    const headers: Record<string, string> = raw ? (sent ? { "content-type": sent } : {}) : body ? { "content-type": "application/json" } : {};
    for (const h of ["accept", "if-none-match", "if-modified-since", "range"]) {
      const v = req.headers[h];
      if (typeof v === "string") headers[h] = v;
    }
    const res = await peerFetch(app, id, rest, { method: req.method, body, headers, timeoutMs: 15 * 60_000 }, hops + 1);
    reply.status(res.status);
    const type = res.headers.get("content-type");
    if (type) reply.type(type);
    // Keep the peer's caching headers so the browser behind `omem peer open` can cache its UI,
    // and its CORS header: plugin pages run in a sandboxed iframe and load their modules in CORS mode.
    // Files (stored originals, run artifacts): seeking a video, and a page's sandbox, which must not be lost on the way.
    for (const h of ["cache-control", "etag", "last-modified", "access-control-allow-origin", "content-range", "accept-ranges", "content-disposition", "content-security-policy", "x-content-type-options", "referrer-policy"]) {
      const v = res.headers.get(h);
      if (v) reply.header(h, v);
    }
    // Archives, images and other files are passed on as they come: the response compression would
    // take one whose first bytes read as a zlib header for compressed already (see /api/peer/snapshot).
    if (type && !/^text\/|json|javascript|xml/.test(type)) req.headers["x-no-compression"] = "1";
    return reply.send(res.body ? (await import("node:stream")).Readable.fromWeb(res.body as never) : "");
  }

  server.get("/api/insights", async (req) => {
    const { insights, insightFilters } = await import("../insights/insights.ts");
    return insights(app, who(req), q(insightFilters, req.query));
  });
  server.get("/api/pairing/display", async () => {
    const { PAIR_LABELS, PAIR_COMMAND_ALIASES } = await import("../agents/pair-labels.ts");
    return { labels: PAIR_LABELS, commands: PAIR_COMMAND_ALIASES };
  });
  server.get("/api/insights/pairing", async (req) => {
    const { normalizeFilters, insightFilters } = await import("../insights/insights.ts");
    const { pairingInsights } = await import("../insights/pairing.ts");
    const f = normalizeFilters(app, q(insightFilters.pick({ from: true, to: true }), req.query));
    return pairingInsights(app, f.start, f.end);
  });
  server.get("/api/insights/search-funnel", async (req) => {
    const { normalizeFilters, insightFilters } = await import("../insights/insights.ts");
    const { searchFunnel } = await import("../insights/search-funnel.ts");
    const f = normalizeFilters(app, q(insightFilters.pick({ from: true, to: true, space: true }), req.query));
    const scope = accessibleSpaces(app, who(req));
    if (f.space && scope && !scope.includes(f.space)) throw new HttpError(403, "没有这个空间的阅读权限");
    return searchFunnel(app, { from: f.start, to: f.end, spaces: f.space ? [f.space] : scope, ...(who(req) === OWNER ? {} : { userId: who(req) }) });
  });
  server.get("/api/insights/search-misses", async (req) => {
    const { normalizeFilters, insightFilters } = await import("../insights/insights.ts");
    const { searchMisses } = await import("../insights/search-funnel.ts");
    const o = q(insightFilters.pick({ from: true, to: true }).extend({ limit: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
    const f = normalizeFilters(app, o);
    return searchMisses(app, { from: f.start, to: f.end, limit: o.limit });
  });
  server.get("/api/insights/knowledge-gaps", async (req) => {
    const { normalizeFilters, insightFilters } = await import("../insights/insights.ts");
    const { knowledgeGaps } = await import("../wiki/miss-leads.ts");
    const f = normalizeFilters(app, q(insightFilters.pick({ from: true, to: true, space: true }), req.query));
    return knowledgeGaps(app, { from: f.start, to: f.end, spaceId: f.space });
  });
  server.get("/api/insights/records", async (req) => {
    const { insightRecords, insightFilters } = await import("../insights/insights.ts");
    const o = q(insightFilters.extend({ metric: z.string().max(800), offset: z.coerce.number().int().min(0).default(0) }), req.query);
    return insightRecords(app, who(req), o, o.metric, o.offset);
  });
  // One number taken apart for the data page's drawer: by day, by scene / agent / space / model / who / where, and its records.
  server.get("/api/insights/breakdown", async (req) => {
    const { insightBreakdown, insightFilters } = await import("../insights/insights.ts");
    const o = q(insightFilters.extend({
      metric: z.string().max(800), offset: z.coerce.number().int().min(0).default(0), q: z.string().max(200).optional(),
      pick: z.union([z.string().max(400), z.array(z.string().max(400)).max(7)]).optional(),
    }), req.query);
    return insightBreakdown(app, who(req), o, o.metric, { picks: o.pick === undefined ? [] : [o.pick].flat(), q: o.q, offset: o.offset });
  });
  server.get("/api/insights/export", async (req, reply) => {
    const { exportInsights, insightFilters } = await import("../insights/insights.ts");
    const o = q(insightFilters.extend({ format: z.enum(["md", "csv"]).default("md") }), req.query);
    return reply.header("content-disposition", `attachment; filename="insights.${o.format}"`).type(o.format === "csv" ? "text/csv; charset=utf-8" : "text/markdown; charset=utf-8").send(exportInsights(app, who(req), o, o.format));
  });
  server.get("/api/quality", async () => {
    const { qualityOverview } = await import("../quality/audit.ts");
    const overview = qualityOverview(app);
    const { catalog } = await import("../sources/catalog.ts");
    return { ...overview, recent: overview.recent.map((a) => ({ ...a, title: a.category === "level" ? (a.target.startsWith("level-source:") ? one<{ title: string }>(app.db, "select title from sources where id = ?", a.target.slice(13))?.title : catalog(app, a.spaceId).nodes.get(a.target.slice(11))?.title) : one<{ title: string }>(app.db, "select title from pages where space_id = ? and slug = ?", a.spaceId, a.target)?.title })) };
  });
  server.post("/api/quality/audit", async () => {
    const { scheduleAudit } = await import("../quality/audit.ts");
    const active = one(app.db, "select 1 from runs where kind = 'quality-audit' and status in ('queued','running') limit 1");
    const queued = scheduleAudit(app);
    return queued ? { runId: queued.id } : { runId: null, reason: !app.config.quality.audit.enabled ? "disabled" : active ? "already under way" : "nothing to audit" };
  });
  server.get("/api/search/providers", async req => {
    const status = searchProviderStatus(app);
    if (who(req) === OWNER) return status;
    const describe = ({ id, label, plugin, lastMs }: typeof status.retrievers[number]) => ({ id, label, plugin, lastMs });
    return {
      embedders: status.embedders.map(({ id, name, plugin }) => ({ id, name, plugin })),
      retrievers: status.retrievers.map(describe), rerankers: status.rerankers.map(describe),
    };
  });
  server.post("/api/search/embeddings/test", async req => {
    const cfg = q(configSchema.shape.embeddings, settingsPatch(app.config, { embeddings: req.body ?? {} }).embeddings);
    const at = Date.now();
    try { return { ok: true, dimensions: await testEmbedding(app, cfg), elapsedMs: Date.now() - at, error: null }; }
    catch (e) { return { ok: false, dimensions: null, elapsedMs: Date.now() - at, error: (e as Error).message.slice(0, 500) }; }
  });
  server.post("/api/search/rerank/test", async req => {
    const body = q(z.object({ api: z.record(z.string(), z.unknown()).nullable().optional() }).passthrough(), req.body ?? {});
    // An explicit API is the entire draft. Null clears a field before schema defaults apply.
    const api = body.api === null ? undefined : body.api === undefined ? app.config.rerank.api
      : Object.fromEntries(Object.entries(body.api).filter(([, value]) => value !== null));
    const cfg = q(configSchema.shape.rerank, { ...app.config.rerank, ...body, api });
    const at = Date.now();
    try {
      const results = await testReranker(app, cfg);
      return { ok: true, results, elapsedMs: Date.now() - at, error: null };
    } catch (e) { return { ok: false, results: [], elapsedMs: Date.now() - at, error: (e as Error).message.slice(0, 500) }; }
  });
  const settingsAccess = (req: FastifyRequest) => {
    const access = capabilityAccess(app, who(req), null);
    return {
      owner: who(req) === OWNER && access.active,
      memberCredentials: access.memberCredentials,
      view: (section: Section) => !!access.source(`settings.${section}.view`),
      edit: (section: Section) => !!access.source(`settings.${section}.edit`),
    };
  };
  server.get("/api/settings/sections", async req => {
    const access = settingsAccess(req);
    return { keys: sectionByPath, ownerOnly: ownerSettings, sections: Object.fromEntries(sections.map(s => [s, { view: access.view(s), edit: access.edit(s) }])) };
  });
  server.get("/api/settings", async req => {
    const { section } = req.query as { section?: Section };
    if (section !== undefined && !sections.includes(section)) throw new HttpError(400, "不认识的设置区域");
    const access = settingsAccess(req);
    const visible = (s: Section) => (!section || s === section) && access.view(s);
    const credentialPolicy = (!section || section === "security") && (access.memberCredentials || access.view("security"));
    if (!credentialPolicy && !sections.some(visible)) throw new HttpError(403, "没有查看设置的权限");
    const profiles = visible("ai") || visible("assistant") || visible("knowledge") ? listAgentProfiles(app) : [];
    const readOnlyProbes = visible("ai") && access.owner ? null : cachedProbeViews(app, profiles.map(p => p.id), who(req));
    return {
      ...((visible("ai") || visible("assistant") || visible("knowledge")) && { unavailableBackends: profiles.filter(p => p.pluginBackend?.available === false).map(({id,name,pluginBackend}) => ({id,name,pluginBackend})) }),
      config: settingsView(app.config, visible, access.owner, credentialPolicy),
      ...(visible("ai") && access.owner ? { agents: profiles } : (visible("ai") || visible("assistant") || visible("knowledge")) && {
        agents: profiles.map(({ id, name, installed, transport, model, effort, pluginBackend }) => {
          const probe = readOnlyProbes?.get(id) ?? null;
          return { id, name, installed, transport, model, effort, pluginBackend, canProbe: access.owner, probe: probe && {
            at: probe.at, models: probe.models, efforts: probe.efforts, effortsByModel: probe.effortsByModel,
          } };
        }),
      }),
      ...(visible("system") && access.owner && { home: app.home }),
      ...(visible("knowledge") && access.owner && { rerank: rerankStatus(app), embeddingSource: app.config.embeddings.provider === "local" ? modelSource(app.config.embeddings.model) : null }),
      ...(visible("security") && { approvalTools: toolList().map(t => ({ name: t.name, description: t.description, always: toolAlwaysApproves(t.name) })) }),
    };
  });
  const { validateCommandNames } = await import("../agents/ai-spec.ts");
  const { commandNames } = await import("../agents/commands.ts");
  server.put("/api/settings", async (req, reply) => {
    const zone = (req.body as { timezone?: unknown } | null)?.timezone;
    if (zone !== undefined && !validZone(zone)) throw new HttpError(400, `不认识的时区：${String(zone)}（填 IANA 名称，如 Asia/Shanghai、UTC）`);
    const parseNext = () => {
      // The global HTTP credential is managed in local configuration: one sent here is left out, not refused.
      const parsed = configSchema.safeParse({ ...settingsPatch(app.config, req.body), token: app.config.token });
      if (!parsed.success) throw new HttpError(400, parsed.error.message);
      return parsed.data;
    };
    let next = parseNext();
    let access = settingsAccess(req);
    const proposed = changedSettings(app.config, next, access.edit, access.owner);
    if (proposed.assistant?.includes("studies.envs")) {
      await (await import("../studies/envs.ts")).checkEnvPeers(app, next.studies.envs);
      next = parseNext();
      access = settingsAccess(req);
      changedSettings(app.config, next, access.edit, access.owner);
    }
    if (proposed.security?.includes("approvals")) next.approvals.report = (next.approvals.report ?? []).filter((t) => !next.approvals.tools.includes(t) && !toolAlwaysApproves(t));
    // Outlet preferences and delegated approval grants change through the per-member outlet route.
    // Telemetry content grants require confirmation through the dedicated plugin route.
    next.plugins.telemetry = app.config.plugins.telemetry;
    next.notify.outlets = app.config.notify.outlets;
    next.notify.outletAskGrants = app.config.notify.outletAskGrants;
    // Command rules change only through their own owner-only route (agents/command-gate.ts).
    next.security = app.config.security;
    // Sandbox, backend access and network policies have their own owner-only editors.
    next.agents.ownSandbox = app.config.agents.ownSandbox;
    next.agents.fullAccess = app.config.agents.fullAccess;
    next.agents.networkPolicies = app.config.agents.networkPolicies;
    const save = prepareConfigSave(next, app.home);
    const candidate = save.candidate;
    if (proposed.ai?.some(path => ["agents.groups", "agents.profiles", "ai.providers", "ai", "commands"].includes(path))) validateCommandNames(candidate, app.home, commandNames);
    if (proposed.ai?.some(path => path === "agents.groups" || path === "agents.policy")) validatePolicy({ config: candidate }, candidate.agents.policy);
    // Which cloud backends may call tools over HTTP is the owner's, signed in as themselves (not a request trusted only for coming from this machine).
    if (JSON.stringify(candidate.agents.cloudTools) !== JSON.stringify(app.config.agents.cloudTools) && (who(req) !== OWNER || authOf(req)?.via === "local"))
      throw new HttpError(403, "只有本人可以修改云端工具设置");
    // Everything else is read on use; these are only read when the service starts.
    const atStartup: [string, (c: typeof next) => unknown][] = [
      ["监听地址和端口", (c) => [c.host, c.port]],
      ["飞书机器人的开关和应用", (c) => [c.lark.enabled, c.lark.appId, c.lark.appSecretEnv, c.lark.bots.map((b) => [b.id, b.appId, b.enabled])]],
      ["Telegram", (c) => c.telegram],
      ["QQ / 微信（OneBot）", (c) => c.onebot],
      // Schedules and the run queue follow it at once (core/node-mode.ts); channels and background loops only from a start.
      ["这台的用途（渠道和后台循环）", (c) => c.node.mode ?? "full"],
      ["预览端口和直通端口", (c) => [c.preview?.port, c.preview?.ports, c.preview?.url]],
    ];
    const restart = atStartup.filter(([, pick]) => JSON.stringify(pick(app.config)) !== JSON.stringify(pick(candidate))).map(([label]) => label);
    const changes = changedSettings(app.config, candidate, access.edit, access.owner);
    const checkModel = access.owner && (Object.hasOwn(req.body as object, "embeddings") || embeddingId(app.config) !== embeddingId(candidate));
    const change = checkModel ? modelChange(app, candidate) : null;
    const preview = change ?? (access.owner ? retainedIndexPreview(app, next, candidate) : null);
    if (preview && (req.query as { confirmEmbedding?: string }).confirmEmbedding !== preview.token)
      return reply.code(409).send({ confirmation: "embedding-model", ...preview });
    const guidance = (req.body as { agents?: { routing?: { guidance?: unknown } } }).agents?.routing?.guidance;
    const guidanceHint = access.edit("ai") && typeof guidance === "string" && /禁止|不要用|别用|只用|必须用/.test(guidance)
      ? { guidanceWarning: "写在这里只当倾向，要一定做到请转成规则" } : {};
    const hasChanges = Object.keys(changes).length > 0;
    if (hasChanges || change) save.write();
    if (change) replaceIndex(app, change.to);
    if (checkModel) resumeEmbedding(app);
    if (!hasChanges) return { config: settingsView(app.config, access.view, access.owner), restart, ...guidanceHint };
    audit(app, who(req), "settings.update", "settings", { changes });
    // A provider taken out takes its key with it.
    for (const id of Object.keys(readKeys(app.home))) if (!id.startsWith("mcp:") && !next.ai.providers.some((p) => p.id === id)) setKey(app.home, id, null);
    const zoneChanged = next.timezone !== app.config.timezone;
    Object.assign(app.config, next);
    await pollNetworkPolicies(app);
    if (zoneChanged) {
      useProcessZone(app.config.timezone);
      // The timers were made in the old zone.
      rezoneScheduler(app);
    }
    return { config: settingsView(app.config, settingsAccess(req).view, access.owner), restart, ...guidanceHint };
  });

  // ----------------------------------------------- AI providers and model categories (core/ai-keys.ts)
  const MODEL_FIELDS: ModelField[] = ["image", "voice.live", "voice.realtime", "voice.transcribe", "voice.delegate", "decision"];
  /** Provider model lists older than a day (or missing) are fetched again, waiting at most a few seconds. */
  const freshModels = async (only?: string) => {
    const cache = readModelCache(app.home);
    const keys = readKeys(app.home);
    const stale = app.config.ai.providers.filter((p) => (only ? p.id === only : true) && keys[p.id] && (only || !cache[p.id] || Date.now() - cache[p.id].at > MODEL_CACHE_MS));
    if (stale.length) await Promise.race([Promise.allSettled(stale.map((p) => refreshModels(app.home, p))), new Promise((r) => setTimeout(r, 8_000))]);
  };
  const aiView = () => {
    const keys = readKeys(app.home);
    const cache = readModelCache(app.home);
    return {
      providers: app.config.ai.providers.map((p) => ({
        ...p, keyHint: keyHint(keys[p.id] ?? ""), hasKey: !!keys[p.id], offers: keyBackendsOf(p),
        relay: relayStats(app, p.id), rateLimit: aiRateLimitStats(app, p), paused: keyPaused(app, p.id),
        listed: cache[p.id] ? { at: cache[p.id].at, count: cache[p.id].models.length, models: cache[p.id].models, info: cache[p.id].info ?? {}, error: cache[p.id].error, endpointOnly: cache[p.id].endpointOnly, endpoints: cache[p.id].endpoints ?? {} } : null,
      })),
      decisionModels: decisionStatuses(app.config, app.home),
      status: Object.fromEntries((["voice", "decision", "image"] as const).map((c) => [c, categoryStatus(app.config, c, app.home)])),
      /** Per provider and field: the listed models that fit, and the model an empty field uses. */
      choices: Object.fromEntries(app.config.ai.providers.map((p) => [p.id, Object.fromEntries(MODEL_FIELDS.map((f) => [f, modelChoices(app.home, p, f)]))])),
      kinds: CATEGORY_KINDS,
      inherited: inheritedKeyVars(),
    };
  };
  server.get("/api/ai", async (req) => {
    if (who(req) !== OWNER) {
      const keys = readKeys(app.home);
      return {
        providers: app.config.ai.providers.map(({ id, name, kind }) => ({ id, name, kind, hasKey: !!keys[id], keyHint: keyHint(keys[id] ?? "") })),
        kinds: CATEGORY_KINDS,
        choices: Object.fromEntries(app.config.ai.providers.map(p => [p.id, Object.fromEntries(MODEL_FIELDS.map(f => [f, modelChoices(app.home, p, f)]))])),
      };
    }
    await freshModels();
    return aiView();
  });
  // Endpoint IDs (`ep-…`) → the model each answered as when checked: for showing a model anywhere.
  server.get("/api/ai/model-names", async () => ({
    names: Object.assign({}, ...Object.values(readModelCache(app.home)).map((e) => e.endpoints ?? {})) as Record<string, string>,
  }));
  server.get("/api/ai/policy", async req => ({
    classes: Object.fromEntries(classIds.map(id => [id, { ...runClasses[id], order: app.config.agents.policy.classes[id]?.order ?? (id === "coding" || id === "review" ? "fixed" : "choose") }])), groups: app.config.agents.groups, policy: app.config.agents.policy, usage: policyUsage(app), backends: policyBackends(app, who(req)),
  }));
  // 设置 → 系统 → 命令: every slash command in one list. Changes go through PUT /api/settings (aliases
  // on agents.profiles, shortcuts on commands), which checks the names against each other.
  server.get("/api/commands", async (req) => {
    const { builtinCommands } = await import("../agents/commands.ts");
    const { commandConflicts } = await import("../agents/ai-spec.ts");
    const configured = new Set(app.config.agents.profiles.map(p => p.id));
    const aliases = new Map(allProfiles(app.config).map(p => [p.id, p.aliases ?? []]));
    const owner = who(req) === OWNER;
    return {
      builtin: builtinCommands(),
      backends: policyBackends(app, who(req)).map(b => ({ ...b, aliases: aliases.get(b.id) ?? [], configured: configured.has(b.id) })),
      groups: app.config.agents.groups.map(g => ({ id: g.id, name: g.name, size: g.items.length })),
      shortcuts: app.config.commands.shortcuts,
      match: app.config.commands.match,
      prefer: app.config.commands.prefer,
      conflicts: commandConflicts(app),
      ...(owner ? { privateChat: { enabled: app.config.lark.commands.enabled, ai: app.config.lark.commands.ai, group: app.config.lark.commands.group } } : {}),
    };
  });
  const putAiSettings = (field: "groups" | "policy", req: FastifyRequest) => {
    const next = structuredClone(app.config);
    if (field === "policy") next.agents.policy = q(policySchema, req.body);
    else {
      next.agents.groups = q(groupsSchema, req.body);
      next.agents.tiers = {};
      next.agents.routing.candidates = [];
    }
    const save = prepareConfigSave(next, app.home);
    validatePolicy({ config: save.candidate }, save.candidate.agents.policy);
    if (field === "groups") validateCommandNames(save.candidate, app.home, commandNames);
    save.write();
    Object.assign(app.config, save.candidate);
    audit(app, who(req), "settings.update", "settings", { changes: { ai: ["agents." + field] } });
    return { ok: true };
  };
  server.put("/api/ai/groups", async req => putAiSettings("groups", req));
  server.put("/api/ai/policy", async req => putAiSettings("policy", req));
  server.put("/api/ai/keys/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    if (!app.config.ai.providers.some((p) => p.id === id)) throw new HttpError(404, "没有这个提供方");
    const b = q(z.object({ key: z.string().trim().max(500).nullable() }), req.body);
    setKey(app.home, id, b.key || null);
    if (b.key) await freshModels(id);
    return aiView();
  });
  // ----------------------------------------------------------------- voice (core/voice.ts)
  // The question page's conversations; a plugin page has its own routes (plugins/http.ts).
  server.get("/api/voice", async () => (await import("../core/voice.ts")).voiceStatus(app));
  server.post("/api/voice/realtime/secret", async () => (await import("../core/voice.ts")).realtimeSecret(app, { kind: "chat" }));
  server.post("/api/voice/live/sdp", async (req) => {
    const b = q(z.object({ sdp: z.string().min(10).max(100_000) }), req.body);
    return (await import("../core/voice.ts")).liveConnect(app, { kind: "chat" }, b.sdp);
  });
  server.post("/api/voice/transcribe", async (req) => {
    const b = q(z.object({ audio: z.string().min(1).max(30_000_000), mime: z.string().max(100).default("audio/webm") }), req.body);
    return { text: await (await import("../core/voice.ts")).transcribe(app, Buffer.from(b.audio, "base64"), b.mime) };
  });
  server.post("/api/voice/tool", async (req) => {
    const b = q(z.object({ name: z.string(), args: z.unknown().optional(), space: z.string().default("personal") }), req.body);
    return (await import("../core/voice.ts")).voiceTool(app, who(req), b.space, b.name, b.args ?? {});
  });
  server.get("/api/voice/sessions", async (req) => ({ sessions: (await import("../core/voice.ts")).listVoiceSessions(app, who(req)) }));
  server.post("/api/voice/sessions", async (req) => {
    const b = q(z.object({
      api: z.string().max(20),
      model: z.string().max(100),
      startedAt: z.string(),
      transcript: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().max(20_000) })).max(2000),
    }), req.body);
    return (await import("../core/voice.ts")).saveVoiceSession(app, who(req), b);
  });

  server.get("/api/ai/decision/report", async (req) => {
    const b = q(z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }), req.query);
    return (await import("../core/decision-log.ts")).decisionReport(app, b);
  });

  server.post("/api/ai/policy/propose", async req => {
    const { startPolicyDraft, policyText } = await import("../agents/ai-policy-proposal.ts");
    const { text } = q(z.object({ text: policyText }).strict(), req.body);
    return { runId: startPolicyDraft(app, text).id };
  });

  // Settings → AI → 决策: try a question on the configured decision model.
  server.post("/api/ai/decision/test", async (req) => {
    const b = q(z.object({ provider: z.string().min(1).optional(), model: z.string().default(""), material: z.string().trim().min(1).max(20_000), question: z.string().trim().min(1).max(2000), options: z.array(z.string().trim().min(1).max(200)).max(20).default([]) }), req.body);
    const { decide } = await import("../core/decision.ts");
    const started = Date.now();
    const question = b.options.length >= 2
      ? { type: "choice" as const, instructions: b.question, options: Object.fromEntries(b.options.map((o) => [o, o])) }
      : { type: "yesno" as const, instructions: b.question };
    try {
      // One of the listed models tried on its own, or whichever the settings would ask.
      const only = b.provider ? { provider: b.provider, model: b.model } : undefined;
      const r = await decide(app, b.material, question, { only });
      if (!r) throw new HttpError(400, (only ? decisionStatus(app.config, only, app.home) : categoryStatus(app.config, "decision", app.home)).detail);
      return { ...r, ms: Date.now() - started };
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(502, (e as Error).message);
    }
  });
  // Backends on a third party's key reach it through here (core/ai-relay.ts): the body as it came, the answer streamed back.
  await server.register(async (relay) => {
    relay.removeAllContentTypeParsers();
    relay.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 64 * 1024 * 1024 }, (_req, body, done) => done(null, body));
    relay.route({ method: ["GET", "POST"], url: "/api/ai/relay/:provider/:backend/:format/*", handler: (req, reply) => relayRequest(app, req, reply) });
  });
  server.post("/api/ai/providers/:id/test", async (req) => {
    const p = app.config.ai.providers.find((x) => x.id === (req.params as { id: string }).id);
    if (!p) throw new HttpError(404, "没有这个提供方");
    const key = keyOf(p.id, app.home);
    // `models`: check only these (one just added on the page, maybe not saved yet), not the key and all its named models.
    const only = q(z.object({ models: z.array(z.string().min(1).max(200)).max(20).optional() }), req.body ?? {}).models;
    const r: { ok: boolean; detail: string; anthropicUrl?: string } = await testProvider(p, key);
    if (!r.ok) return r;
    // Checked and fine: its backends are used again (a spent quota or a refused key the relay noted is over).
    const { clearOutOfQuota } = await import("../agents/capacity.ts");
    clearOutOfQuota(app, `key:${p.id}`);
    forgetRelayErrors(app, p.id);
    (await import("../core/decision.ts")).clearDecisionPause(p.id);
    await freshModels(p.id);
    if (p.kind !== "openai-compatible" && p.kind !== "ark") return r;
    // A third party: find its Anthropic-shaped address (Claude Code needs one; Ark's is known) and call the backends' model once.
    if (p.kind === "openai-compatible" && !p.anthropicUrl && p.baseUrl) {
      const found = await findAnthropicUrl(p.baseUrl, key);
      if (found) r.anthropicUrl = found;
    }
    // The models the backends run on: those named (the first three), else the default the listing gave them.
    // One listed model name is tried as well while the named ones are all something else (endpoint IDs):
    // whether the key takes model names at all decides what the page offers (a refusal costs nothing).
    const named = providerModels(p);
    const cache = readModelCache(app.home)[p.id];
    const listedName = cache?.models.find((m) => (cache.info?.[m]?.type ?? "LLM").match(/LLM|VLM/) && cache.info?.[m]?.tools !== false);
    // Every named model is tried (a model past the first few was never checked, so its endpoint never showed what is behind it).
    const models = only?.length ? only : named.length ? named.slice(0, 20) : [keyedProfiles(app.config).find((k) => k.keyRef === p.id && k.model)?.model].filter((m): m is string => !!m);
    const probeName = !only?.length && listedName && !models.some((m) => cache?.models.includes(m)) ? listedName : undefined;
    if (!models.length && !probeName) return r;
    const at = providerFormats(p);
    const call = (model: string) => tryBackendModel({ model, baseUrl: at.openai?.url, anthropicUrl: at.anthropic?.url ?? r.anthropicUrl }, key, fetch, p.kind, { app, provider: p });
    const [tried, nameCheck] = await Promise.all([Promise.all(models.map(call)), probeName ? call(probeName) : Promise.resolve(null)]);
    const names = [...models, ...(probeName ? [probeName] : [])];
    const all = [...tried, ...(nameCheck ? [nameCheck] : [])];
    // Refused names: endpoint IDs only. A listed name that answered: names work. Neither: unknown.
    const endpointOnly = all.some((m) => m.endpointOnly) ? true : names.some((m, i) => all[i].ok && cache?.models.includes(m)) ? false : undefined;
    noteModelAccess(app.home, p.id, { endpointOnly, served: tried.flatMap((m, i) => (m.ok && m.served ? [[models[i], m.served] as [string, string]] : [])) });
    const notes = endpointOnly && !tried.some((m) => m.ok) ? ["这个 key 只能通过接入点调用：到提供方控制台（方舟是“在线推理”）建接入点，把 ep-… 填到“后端用的接入点”"] : [];
    const perModel = tried.map((m, i) => ({ model: models[i], ok: m.ok, detail: m.detail, ...(m.served ? { served: m.served } : {}) }));
    return { ...r, ok: tried.every((m) => m.ok) && (tried.length > 0 || !endpointOnly), detail: [r.detail, ...tried.map((m) => m.detail), ...notes].join("；"), endpointOnly, models: perModel };
  });

  // ---------------------------------------------------------------- plugins
  registerPluginRoutes(server, app, who);

  // -------------------------------------------------------------------- web
  const dist = webDist();
  if (dist) {
    // Built assets carry a content hash in their name and never change; index.html must be
    // revalidated so a new build is picked up. Matters most through `omem peer open`, where
    // every revalidation crosses the network.
    await server.register(fastifyStatic, {
      root: dist,
      prefix: "/",
      cacheControl: false,
      setHeaders: (res, path) => res.setHeader("cache-control", /[\\/]assets[\\/]/.test(path) ? "public, max-age=31536000, immutable" : "no-cache"),
    });
    server.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.status(404).send({ error: "not found" });
      return reply.sendFile("index.html");
    });
  }

  for (const m of enabledModules()) await m.routes?.register(server, app, who);

  const configured = opts.host ?? app.config.host;
  // "localhost" can resolve to ::1 only; listen on 127.0.0.1 so local clients always reach it.
  const host = configured === "localhost" ? "127.0.0.1" : configured;
  const address = await server.listen({ port: opts.port ?? app.config.port, host });
  const url = new URL(address);
  app.baseUrl = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${url.port}`;
  useRelayBase(app.baseUrl);
  if (!opts.quiet) console.log(`omem 已启动：${app.baseUrl}${dist ? "" : "（未找到网页构建产物，仅 API）"}`);
  if (app.config.preview?.port && app.config.preview.port === Number(url.port)) console.error("[omem] preview.port 和 omem 自己的端口相同，预览端口没有启动");
  else if (app.config.preview?.port) previewPort = await startPreviewPort(app, host, opts.quiet);
  if (app.config.preview?.ports) {
    const own = [Number(url.port), app.config.preview.port].filter((p): p is number => !!p);
    directPorts = await (await import("./preview-direct.ts")).startPreviewDirect(app, host, own, opts.quiet);
  }
  // The forwarding layer's mocks (uidesign/preview-mock.ts): on whichever way previews open to others.
  if (previewPort || directPorts) stopPreviewMock = (await import("../uidesign/preview-mock.ts")).registerPreviewMock(app);
  // HTTPS (HTTP/2) for browsers beside the plain port (src/server/secure.ts). Not starting it does
  // not stop omem: the plain port is still there.
  const https = app.config.https;
  if (https && (https.selfSigned || (https.cert && https.key)) && opts.secure !== false) {
    try {
      secure = await listenSecure(app, server, host, https, opts.quiet);
      app.secureUrl = `https://${host === "0.0.0.0" ? "127.0.0.1" : host}:${secure.port}`;
    } catch (e) {
      console.error(`[omem] HTTPS 没有启动：${(e as Error).message}`);
    }
  }
  return server;
}

/** A material as the item page lists it; runs carry their kind, status and review verdict. */
function materialForPage(app: App, userId: string) {
  return (m: MaterialView) => {
    if (m.kind !== "run" || !m.readable || m.missing) return m;
    const r = one<{ kind: string; status: string; output: string; input: string; created_at: string }>(app.db, "select kind, status, output, input, created_at from runs where id = ?", m.ref);
    if (!r) return m;
    // A delegation that went several rounds reads as its latest round.
    const first = JSON.parse(r.output) as { codeChain?: { rounds: string[] } };
    const lastId = first.codeChain?.rounds.at(-1);
    const last = lastId && lastId !== m.ref && canReadRun(app, userId, lastId) ? one<{ id: string; kind: string; status: string; output: string }>(app.db, "select id, kind, status, output from runs where id = ?", lastId) : null;
    const { verdict, summary } = itemRunSummary(app, userId, last?.id ?? m.ref, last?.kind ?? r.kind, last ? JSON.parse(last.output) : first);
    return { ...m, run: { kind: r.kind, status: last?.status ?? r.status, verdict, summary, branchReview: !!(JSON.parse(r.input) as { branches?: unknown }).branches, createdAt: r.created_at } };
  };
}

/** How many turns of a long conversation a run's page lists, and how many of them come before the run's own. */
const TURNS_SHOWN = 9;
const TURNS_BEFORE = 5;

/**
 * Where a run sits: the conversation it answers in (and whether that is a Feishu topic or a work
 * session of a multi-agent task), the run that started it, and the rounds of the work it is part of.
 */
function runContext(app: App, r: ReturnType<typeof getRun>, userId: string) {
  const input = r.input as { conversationId?: string; threadId?: string; agentWorkId?: string; sourceRunId?: string };
  const convId = input.conversationId ?? input.threadId ?? null;
  const conv = convId
    ? one<{ id: string; title: string; channel: string; external_id: string | null; parent_id: string | null; status: string }>(app.db, "select id, title, channel, external_id, parent_id, status from conversations where id = ? and (? = 'owner' or user_id=?)", convId, userId, userId)
    : undefined;
  const brief = (id: string | null | undefined) =>
    id && canReadRun(app, userId, id) ? one<{ id: string; kind: string; title: string; status: string; created_at: string }>(app.db, "select id, kind, title, status, created_at from runs where id = ?", id) : undefined;
  const parent = brief(r.parentId);
  const workId = input.agentWorkId ?? ((r.output as { agentWork?: { askRunId?: string } }).agentWork?.askRunId === r.id ? r.id : undefined);
  const work = workId && userId === OWNER ? (getRun(app, workId).output as { agentWork?: { title: string; workConversationId: string; rootConversationId: string; rounds: { runId: string; agent: string }[] } }).agentWork : undefined;
  // Other turns in the same conversation: one line of work in Feishu is one conversation here. Only
  // for a run that is itself one of them: a run that merely reports there (someone looking for the
  // owner, a meeting's summary going to the owner's chat with the bot) has nothing to do with what
  // else was said in it. A long conversation shows the turns around this one.
  const turns = conv && r.kind === "ask"
    ? all<{ id: string; title: string; status: string; created_at: string }>(
        app.db,
        "select id, title, status, created_at from runs where kind = 'ask' and json_extract(input,'$.conversationId') = ? order by created_at",
        conv.id,
      ).map((x) => ({ id: x.id, title: x.title, status: x.status, createdAt: x.created_at }))
    : [];
  const at = turns.findIndex((t) => t.id === r.id);
  const from = Math.max(0, Math.min(at - TURNS_BEFORE, turns.length - TURNS_SHOWN));
  const conversation = conv
    ? {
        id: conv.id,
        title: conv.title,
        channel: conv.channel,
        topic: !!conv.external_id?.includes("#"),
        work: !!work && work.workConversationId === conv.id,
        parentId: conv.parent_id,
        parentTitle: conv.parent_id ? one<{ title: string }>(app.db, "select title from conversations where id = ?", conv.parent_id)?.title ?? null : null,
        /** Whether this run is a turn of the conversation, not only reporting into it. */
        own: at >= 0,
        turns: at < 0 ? [] : turns.slice(from, from + TURNS_SHOWN),
        turnCount: at < 0 ? 0 : turns.length,
      }
    : null;
  // The items this work was done for: later rounds and re-reviews belong to the first round's items.
  const root = (r.input as { continueFrom?: string; codeRunId?: string }).continueFrom ?? (r.input as { codeRunId?: string }).codeRunId ?? r.id;
  const own = (r.input as { itemId?: string }).itemId;
  const itemIds = [...new Set([...(own ? [own] : []), ...itemsOfRun(app, root).map((i) => i.id), ...itemsOfRun(app, r.id).map((i) => i.id)])];
  // An ask turn's title is the start of its messages: the page shows them whole.
  const messageIds = conv && (r.kind === "ask" || r.kind === "front") ? ((r.input as { messageIds?: unknown }).messageIds as string[] | undefined) ?? [] : [];
  const question = messageIds.length
    ? all<{ text: string }>(app.db, `select text from messages where conversation_id = ? and role = 'user' and id in (${messageIds.map(() => "?").join(",")}) order by created_at`, conv!.id, ...messageIds).map((m) => m.text).join("\n\n")
    : "";
  return {
    conversation,
    ...(question ? { question } : {}),
    items: itemIds.filter(id => can(app, userId, "items.view", { kind: "item", id })).flatMap((id) => one<{ id: string; title: string; status: string }>(app.db, "select id, title, status from items where id = ?", id) ?? []),
    parent: parent ? { id: parent.id, kind: parent.kind, title: parent.title, status: parent.status } : null,
    source: input.sourceRunId ? brief(input.sourceRunId) ?? null : null,
    work: work
      ? {
          id: workId,
          title: work.title,
          rounds: work.rounds.map((x) => {
            const b = brief(x.runId);
            return { runId: x.runId, agent: x.agent, kind: b?.kind ?? "agent", status: b?.status ?? "queued", title: b?.title ?? "" };
          }),
        }
      : null,
  };
}
