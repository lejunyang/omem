import { mergedPage } from "../../core/spaces.ts";
import { modules, onModuleSync } from "../modules/sync.ts";
import { ownerControls } from "./settings-sections.ts";
import { requireMemberAction } from "./member-management.ts";
import { capabilityAccess, spacesWithCapability, globalCapability } from "./capabilities.ts";
import type { FastifyRequest } from "fastify";
import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import { personalSpaceId } from "../../core/users.ts";
import { aliasTarget } from "../../context/sources/links/duplicates.ts";
import { can, canAccessRun, runAudience, canReadRun, isOwner, mayDelegateSomewhere, requireDelegateRun, requirePerm, resourceSpace } from "./permissions.ts";
import { requireReadable, sourceReadable } from "./visibility.ts";
import { isHiddenPrivate, type PrivateKind } from "./visibility/private.ts";
import { readerAccessNow } from "./chat-readers.ts";
import { holdsStage } from "../../loops/flows/people.ts";
import { type RouteRule, g, s, cap, RUN, AGENTS, SETTINGS, CODE_HOST, CODE_RUN, USERS } from "./routes/rule.ts";
import { knowledgeRoutes } from "./routes/knowledge.ts";
import { remoteRoutes } from "./routes/remote.ts";
import { workRoutes } from "./routes/work.ts";

export type { RouteRule } from "./routes/rule.ts";

export const ROUTE_RULES: Record<string, RouteRule> = {
  // The proposal service checks the caller's visibility and the saved decision recipients.
  "GET /api/proposal-kinds": "self",
  "GET /api/proposals": "self",
  // Only whether the library is set and the shared space's name: no records, nothing in the space.
  "GET /api/proposals/library": "self",
  "GET /api/proposals/:kind/:id": "self",
  "POST /api/proposals": "self",
  "POST /api/proposals/:kind/:id/decide": "self",
  "POST /api/proposals/:kind/:id/submit": "self",
  "POST /api/proposals/:kind/:id/withdraw": "self",
  "POST /api/proposals/:kind/:id/undo": "self",
  // An old share card's proposal: the handler checks the card's saved list and the current decision.
  "GET /api/skills/share-asks/:askId/proposal": "self",
  "GET /api/modules": "self",
  "GET /api/modules/context": "self",
  "HEAD /api/modules/context": "self",
  "GET /api/context": cap("settings.system.view"),
  "HEAD /api/context": cap("settings.system.view"),
  "PUT /api/context": cap("settings.system.edit"),
  "GET /api/presets": "owner",
  "HEAD /api/presets": "owner",
  "POST /api/presets/:id/preview": "owner",
  "POST /api/presets/:id/apply": "owner",
  "GET /api/runs/:id/git/*": "public",
  "POST /api/runs/:id/git/*": "public",
  "GET /api/situations/:contextId/marks": "self",
  "GET /api/tools/turn/:key": "public",
  "GET /api/tools/turn/:key/:name": "public",
  "POST /api/cloud-tools/challenge/:nonce": "public",
  "POST /api/auth/whoami": "public",
  "GET /api/me/cloud-tools": "self",
  "POST /api/me/cloud-tools/probe": "self",
  "POST /api/me/cloud-tools/probe/confirm": "self",
  "GET /api/cloud-tools/challenge/:nonce": "public",
  "GET /api/agents/session-cleanup/failures": "owner",
  "POST /api/agents/session-cleanup/retry": "owner",
  "GET /api/ai/policy": cap("settings.ai.view"),
  "GET /api/commands": "self",
  "GET /api/ai/member-sources": "self",
  "PUT /api/ai/member-sources/:id": "owner",
  "GET /api/ai/member-sources/:id/models": "self",
  "PUT /api/ai/member-sources/:id/defaults": "self",
  "POST /api/ai/member-relay/v1/:format": "public",
  "GET /api/ai/model-names": "self",
  "PUT /api/ai/policy": cap("settings.ai.edit"),
  "PUT /api/ai/groups": cap("settings.ai.edit"),
  "POST /api/ai/policy/propose": cap("settings.ai.edit"),
  "GET /api/ai/decision/report": "owner",
  "GET /api/ai/decision/records": "owner",
  "GET /api/ai/decision/records/:id": "owner",
  "GET /api/ai/decision/plans": "self",
  "GET /api/ai/decision/plans/tasks": "self",
  "PUT /api/ai/decision/plans": "self",
  "POST /api/ai/decision/plans/replay": "self",
  "POST /api/ai/decision/plans/revert": "self",
  "GET /api/search/plan": "self",
  "PUT /api/search/plan": "self",
  "POST /api/search/plan/revert": "self",
  "POST /api/search/plan/try": "self",
  "GET /api/search/plan/try/:id": "self",
  "GET /api/ai/decision/thresholds/mine": "self",
  "PUT /api/ai/decision/thresholds/mine": "self",
  "GET /api/code/:id/improve": RUN,
  "DELETE /api/security/sandbox/layers/:identity": "owner",
  "GET /api/security/operation-facts": "owner",
  "PUT /api/security/operation-facts": "owner",
  "POST /api/security/sandbox/conformance": "owner",
  "GET /api/security/sandbox/grants": "owner",
  "DELETE /api/security/sandbox/grants/:id": "owner",
  "GET /api/quality": "owner",
  "GET /api/pairing/display": cap("conversations.view", "global"),
  "POST /api/quality/audit": "owner",
  "GET /api/plugins/pack": "owner",
  "POST /api/plugins/pack": "owner",
  "PUT /api/roles/:name/tools": "owner", "POST /api/roles/:name/merge": "owner",
  "GET /api/share/:token": "public",
  "GET /api/shares": "self",
  "DELETE /api/shares/:id": "self",
  "GET /api/capabilities": { member: "read" },
  "GET /api/members/:id/capabilities": { member: "read", target: true },
  "PUT /api/members/:id/capabilities": { member: "manage", target: true },
  "GET /api/credentials": "self",
  "POST /api/credentials/:kind/login": "self",
  "POST /api/credentials/:kind/login/input": "self",
  "PUT /api/credentials/:kind/sharing": "self",
  "PUT /api/credentials/:kind/browser": "self",
  "DELETE /api/credentials/:kind": "self",
  "GET /api/me": "self",
  "GET /api/me/sessions/settings": "self",
  "PUT /api/me/sessions/settings": "self",
  // Each person's own AI accounts (docs/v2/kernel/agent-accounts.md): the handlers act on the caller's own only.
  "GET /api/me/team-documents": "self",
  "POST /api/me/team-documents/return": "self",
  "GET /api/me/team-documents/settings": "self",
  "PUT /api/me/team-documents/settings": "self",
  "POST /api/me/team-documents/decide": "self",
  // Edit rights where the material is (and, but for what goes back to its person, where it came from): the handler checks both.
  "POST /api/archive/homing/return": "self",
  "GET /api/me/agent-accounts": "self",
  "PUT /api/me/agent-accounts/settings": "self",
  "POST /api/me/agent-accounts/:backend/login": "self",
  "POST /api/me/agent-accounts/:backend/login/input": "self",
  "POST /api/me/agent-accounts/:backend/token": "self",
  "POST /api/me/agent-accounts/:backend/check": "self",
  "POST /api/me/agent-accounts/:backend/quota": "self",
  "DELETE /api/me/agent-accounts/:backend": "self",
  // Everyone's logins (no tokens), the per-backend rule, removing a member's login: the owner's.
  "GET /api/web/settings": "owner",
  "PUT /api/web/settings": "owner",
  "PUT /api/web/providers/:id/key": "owner",
  "POST /api/web/providers/:id/test": "owner",
  "GET /api/web/research": "self",
  "GET /api/web/research/:id": "self",
  "GET /api/tools": "public",
  "POST /api/tools/:name": "public",
  // Checks a run's token and that the request comes from this machine itself (agents/command-gate.ts).
  "GET /api/downloads/:source/:ticket/*": "public",
  "POST /api/command-gate": "public",
  "POST /api/command-gate/stream/:permit": "public",
  "POST /api/command-gate/tape": "public",
  "POST /api/command-gate/failed": "public",
  "POST /api/credentials/outcome": "public",
  "GET /api/command-troubles/learned": "owner",
  "DELETE /api/command-troubles/learned/:id": "owner",
  "POST /api/remote/agent-browser": "public", // Local agent run token in the handler.
  "GET /api/operation-gate/http": "public",
  "POST /api/operation-gate/http": "public",
  "GET /api/events": "self",

  // spaces
  "GET /api/spaces/:id/lessons": "owner",

  "GET /api/spaces": "self",
  "POST /api/spaces": g("spaces.create"),
  "GET /api/spaces/:id": s("space.read", "p.id"),
  "PATCH /api/spaces/:id": s("space.manage", "p.id"),
  // Deleting an empty space: the owner's (core/spaces.ts deleteSpace).
  "DELETE /api/spaces/:id": "owner",
  "POST /api/spaces/:id/merge": "owner",
  "GET /api/spaces/:id/merge": "owner",
  "POST /api/spaces/:id/parent": s("space.manage", "p.id"),
  "GET /api/spaces/:id/repo-suggestions": s("space.manage", "p.id"),
  "POST /api/spaces/:id/related": s("space.manage", "p.id"),
  "DELETE /api/spaces/:id/related/:other": s("space.manage", "p.id"),
  "GET /api/spaces/:id/members": s("space.manage", "p.id"),
  "PUT /api/spaces/:id/members/:user": s("space.manage", "p.id"),
  "POST /api/spaces/:id/sync": cap("sources.edit", "p.id"),
  "GET /api/spaces/:id/citation-reach": s("space.read", "p.id"),
  "POST /api/spaces/:id/citation-reach/recheck": cap("sources.edit", "p.id"),

  "GET /api/spaces/:id/branches": s("space.read", "p.id"),

  // code indexes (sources/code-index-http.ts): baseline and followed branches; the notification checks its own hook token
  "GET /api/spaces/:id/code-index": s("space.read", "p.id"),
  "PUT /api/spaces/:id/code-index": s("space.manage", "p.id"),
  "POST /api/spaces/:id/code-index/refresh": cap("sources.edit", "p.id"),
  "GET /api/code-index/hook": "owner",
  "POST /api/code-index/hook": "owner",
  "DELETE /api/code-index/hook": "owner",
  "POST /api/code-index/notify": "public",
  // The API-key relay: a backend's own token in the handler (core/ai-relay.ts).
  "GET /api/ai/relay/:provider/:backend/:format/*": "public",
  "POST /api/ai/relay/:provider/:backend/:format/*": "public",
  // Plugin callbacks authenticate with their own secret (src/kernel/modules/plugins/hooks/hook-http.ts).
  "POST /api/hooks/:plugin/:name": "public",
  "POST /api/hooks/:plugin/:name/:secret": "public",
  "GET /api/plugins/:id/hooks/:name/deliveries": "owner",
  "GET /api/plugins/:id/hooks/:name/refused": "owner",

  "POST /api/browser/tabs/plan": cap("browser.overview"),
  "GET /api/browser/tabs/plan/:runId": cap("browser.overview"),
  "GET /api/browser/bridge/watch": cap("browser.view"),
  "POST /api/browser/bridge/judge": cap("browser.view"),
  "GET /api/browser/bridge/pending": cap("browser.view"),
  "POST /api/browser/bridge/hello": cap("browser.view"),
  "GET /api/browser/bridge/poll": cap("browser.view"),
  "POST /api/browser/bridge/ack": cap("browser.view"),
  "GET /api/browser/bridge/files/:token": cap("browser.view"),
  "POST /api/browser/bridge/presence": cap("browser.view"),
  "POST /api/browser/bridge/result": cap("browser.view"),

  ...knowledgeRoutes,
  ...workRoutes,

  // runs
  "GET /api/runs": cap("runs.view", "own-list"),
  "GET /api/runs/triggerers": "self",
  "GET /api/runs/ais": "self",
  "GET /api/runs/sends": "self",
  // Assistants (agents/assistants.ts): everyone sees who is here; each manages their own, the owner all.
  "GET /api/assistants": "self",
  "POST /api/assistants": "self",
  "POST /api/assistants/scan": "self",
  "PATCH /api/assistants/:id": "self",
  "DELETE /api/assistants/:id": "self",
  "GET /api/runs/:id/progress": cap("runs.view", "run:p.id"),
  "GET /api/items/:id/progress": cap("items.view", "item:p.id"),
  "GET /api/runs/:id": cap("runs.view", "run:p.id"),
  "GET /api/runs/:id/prompts/:seq": cap("runs.view", "run:p.id"),
  "GET /api/runs/:id/output-checks": cap("runs.view", "run:p.id"),
  "GET /api/agent-work/:id/board": RUN,

  "POST /api/runs/:id/cancel": cap("runs.operate", "run:p.id"),
  "POST /api/runs/:id/retry": cap("runs.operate", "run:p.id"),
  "POST /api/runs/:id/reply-outcome": "owner",
  "GET /api/replies/sweep": "owner",
  "POST /api/replies/sweep": "owner",
  "DELETE /api/replies/sweep": "owner",
  "GET /api/reply-tasks": "owner",
  "GET /api/data-queries": "owner",
  "GET /api/task-types": "self",
  "POST /api/task-types": "owner",
  "PUT /api/task-types/:id": "owner",

  "GET /api/code-works": cap("code.work.view", "list"),
  "GET /api/code-works/:id": cap("code.work.view", "run:p.id"),

  "GET /api/ide/cli": CODE_HOST,
  "GET /api/ide/open": CODE_HOST,
  // Previews of a delegation's workspace (docs/v2/loops/coding/preview.md): the owner's commands and servers.
  "GET /api/runs/:id/previews": "owner",
  "GET /api/runs/:id/artifacts": RUN,
  "DELETE /api/runs/:id/artifacts/:artifact": cap("runs.operate", "run:p.id"),
  // The key in the path is the capability (agents/artifacts.ts): a report's own files load without a cookie.
  "GET /api/artifacts/:token/*": "public",
  "GET /api/previews": "owner",
  "POST /api/previews": "owner",
  "GET /api/previews/:id": "handler", // server/preview-http.ts: the owner, or someone who may read the preview's space (no command, folder, log)
  "DELETE /api/previews/:id": "owner",
  // Opening a preview on the preview port (agents/preview-access.ts): whoever may read its space.
  "POST /api/previews/:id/ticket": "handler",
  "GET /api/previews/:id/keys": "handler",
  "POST /api/previews/:id/keys": "handler",
  "DELETE /api/previews/:id/keys/:key": "handler", // its maker or the owner

  // Nothing to forward here: `omem peer open` answers this path itself on the owner's machine.
  "GET /api/local/forwards": "self",
  // 编码模块关闭也能查看旧交办、修改项和评审，沿用原有的成员能力与空间。
  "GET /api/runs/:id/review-sync": CODE_RUN,
  "GET /api/runs/:id/tasks": cap("code.work.view", "run:p.id"),
  "GET /api/runs/:id/file-at": CODE_RUN,
  "GET /api/runs/:id/task-diff": cap("code.review.view", "run:p.id"),
  "GET /api/runs/:id/reviews": cap("code.review.view", "run:p.id"),
  "GET /api/runs/:id/tour": cap("code.review.view", "run:p.id"),
  "GET /api/runs/:id/tour/notes": cap("code.review.view", "run:p.id"),
  "GET /api/runs/:id/latest-state": CODE_RUN,
  "GET /api/runs/:id/prior": CODE_RUN,
  "GET /api/runs/:id/inherited-split": CODE_RUN,
  "GET /api/runs/:id/same-branch": CODE_RUN,
  "GET /api/runs/:id/file": CODE_RUN,
  "GET /api/runs/:id/file/raw": CODE_RUN,
  "GET /api/runs/:id/blob": CODE_RUN,
  "GET /api/runs/:id/ci": cap("code.work.view", "run:p.id"),

  // the owner's own learning, and the start page that gathers everything
  "GET /api/home": "owner",
  // 预查库 (rules/probes.ts, docs/v2/loops/first-look.md): names and what each finds for whoever reads rules; the code, changes and trial runs are the owner's.
  "GET /api/probes": cap("rules.view"), "GET /api/probes/:name": "owner", "PUT /api/probes/:name": "owner", "DELETE /api/probes/:name": "owner",
  "POST /api/probes/try": "owner", "POST /api/probes/:name/try": "owner", "GET /api/first-look/options": cap("rules.view"),
  // 进化 (agents/evolution.ts): what changed how the assistant works, with the owner's 撤回 / 采纳 / 不要.
  "GET /api/evolution": "owner", "GET /api/evolution/:id": "owner",
  // The action handler admits only the named reviewers of a shared skill, or the holder of the private feed.
  "POST /api/evolution/:id/:action": "self",
  // The agents' own skill folders (context/skills/agent-skills.ts): the owner's machine. The rest of the skill routes are the skills module's.
  "PUT /api/agent-skills/settings": "owner", "POST /api/agent-skills/restore": "owner",
  "POST /api/skills/:name/take-back": "owner",

  // agents, skills, rules and schedules: shared by everyone, managed by a few
  ...Object.fromEntries(
    [
      "GET /api/agents/:name", "PUT /api/agents/:name", "DELETE /api/agents/:name", "DELETE /api/agents/quota/:source", "POST /api/agents/quota/refresh",
      "GET /api/roles", "GET /api/roles/:name", "PUT /api/roles/:name", "PUT /api/roles/:name/defaults", "PUT /api/roles/:name/full-access", "POST /api/roles/:name/customize", "POST /api/roles/:name/follow-source", "POST /api/roles/:name/reset",
      "GET /api/profile-options", "PUT /api/profiles/:name/skills", "POST /api/profile-proposals/:id/apply", "POST /api/profile-proposals/:id/reject",
      "GET /api/library-files/skill/:name", "PUT /api/library-files/skill/:name",
      "GET /api/archive-rules", "GET /api/archive-options", "POST /api/archive-rules", "PUT /api/archive-rules/order", "PUT /api/archive-rules/:id", "DELETE /api/archive-rules/:id", "POST /api/archive-rules/draft",
      "POST /api/archive/preview", "POST /api/archive/apply", "POST /api/archive/classify",
      "GET /api/archive/homing", "POST /api/archive/homing/assign", "POST /api/archive/homing/sweep",
      "GET /api/attention-rules", "PUT /api/attention-rules/:id", "DELETE /api/attention-rules/:id", "POST /api/attention-rules/apply",
    ].map((r) => [r, AGENTS]),
  ),

  // Self operations and separately delegated instance/space operations. Handlers check
  // the current owner and actual scope of every id, not a workspace named by the caller.
  "GET /api/wakes": "self", "DELETE /api/wakes/:id": "self",
  "GET /api/digest-jobs": cap("sources.digest", "list"),
  "POST /api/digest-jobs": cap("sources.digest", "b.space"),
  "POST /api/digest-jobs/preview": cap("sources.digest", "b.space"),
  "GET /api/digest-jobs/options": cap("sources.digest", "q.space"),
  "PUT /api/digest-jobs/:id": "self", "POST /api/digest-jobs/:id/:action": "self",
  "POST /api/schedules/:id/run": cap("schedules.run"),
  "GET /api/situation-instances": "self",
  "GET /api/situation-instances/:id": "self",
  "POST /api/situation-instances/:id/end": "self",
  ...Object.fromEntries(Object.values(ownerControls).flat().filter(route => !/^(GET|POST) \/api\/lark\//.test(route)).map(route => [route, "owner" as const])),
  "GET /api/ai": cap("settings.ai.view"),
  "POST /api/agents/:id/probe": "handler",
  "GET /api/agents/:id/adapter": cap("settings.ai.view"),
  "GET /api/agents/:id/machine-login": "owner",
  "POST /api/agents/:id/machine-login": "owner",
  "POST /api/agents/:id/machine-login/input": "owner",
  "DELETE /api/agents/:id/machine-login": "owner",
  "POST /api/agents/:id/logins": "owner",
  "DELETE /api/agents/:id/logins": "owner",
  "GET /api/agent-registry": cap("settings.ai.view"),
  "GET /api/agents/load": cap("settings.ai.view"),
  // Values are kept per person (plugins/settings.ts): anyone saves their own, as a tool can with ctx.saveSettings.
  // Offering one's own skill to the team (agents/skill-share.ts): the handler keeps each person to their own.
  "POST /api/my/skills/:name/share": "self",
  "PUT /api/plugins/:id/settings": "self",
  "PUT /api/plugins/:id/telemetry": "owner",
  "PUT /api/materials/filters/:key": "owner",
  "PUT /api/materials/order": "owner",
  "GET /api/guard": "owner",
  "POST /api/guard/try": "owner",
  "POST /api/plugins/telemetry/reload": "owner",
  "PUT /api/plugins/:id/icon": cap("settings.ai.edit"),
  "GET /api/agents": cap("agents.view"),
  "GET /api/schedules": cap("settings.assistant.view"),
  "PUT /api/schedules/:id": cap("settings.assistant.edit"),
  "GET /api/search/providers": cap("settings.knowledge.view"),
  "GET /api/storage": cap("settings.knowledge.view"),
  "GET /api/media": cap("settings.knowledge.view"),
  "POST /api/storage/scan": cap("settings.knowledge.edit"),
  "PUT /api/sources/wiki-space-name": "owner",
  "PUT /api/agent-role-model": cap("settings.ai.edit"),
  "GET /api/work-hours": cap("settings.assistant.view"),
  "PUT /api/work-hours": "owner",
  "POST /api/work-hours/refresh": "owner",
  "POST /api/work-hours/preview": cap("settings.assistant.view"),
  "GET /api/work-hours/days": cap("settings.assistant.view"),
  "GET /api/settings": "handler",
  "GET /api/settings/sections": "handler",
  "PUT /api/settings": "handler",

  // channels, AI backends and this machine
  ...Object.fromEntries(
    [
      "POST /api/ai/decision/test",
      "POST /api/media/ffmpeg/install", "POST /api/media/compress", "POST /api/media/stop", "POST /api/media/resume",
      "POST /api/media/delete-originals", "GET /api/plugins/:id/services",

    ].map((r) => [r, SETTINGS]),
  ),
  ...remoteRoutes,
  // Demonstrations (remote/demos.ts): the owner shows how a piece of work goes, one at a time.
  "GET /api/browser/watches": "owner",
  "POST /api/browser/watches": "owner",
  "PATCH /api/browser/watches/:id": "owner",
  "DELETE /api/browser/watches/:id": "owner",
  "POST /api/browser/watches/:id/checked": "owner",
  "POST /api/browser/watches/:id/changed": "owner",
  "GET /api/demos": "owner",
  "POST /api/demos": "owner",
  "GET /api/demos/:id": "owner",
  "POST /api/demos/:id/stop": "owner",

  // plugins: each person's own sessions and records
  "GET /api/plugins": "self",
  "GET /api/plugins/:id": "self",
  "GET /api/plugins/:id/sessions": "self",
  "POST /api/plugins/:id/sessions": "self",
  "GET /api/plugins/:id/sessions/:cid": "self",
  "POST /api/plugins/:id/sessions/:cid/messages": "self",
  "POST /api/plugins/:id/blocks/:bid/submit": "self",
  "GET /api/plugins/:id/settings": "self",
  "GET /api/plugins/:id/data/:collection": "self",
  // Plugin blocks on omem's own pages: the handler checks the item is readable and reads as this person.
  "GET /api/slots": "self",
  "GET /api/slots/:plugin/:block": "self",
  "POST /api/plugins/:id/call/:tool": "self",
  // A plugin page's voice conversation (the shell asks for it): like /api/voice, anyone who may use the plugin.
  "GET /api/plugins/:id/voice": "self",
  "POST /api/plugins/:id/voice/realtime/secret": "self",
  "POST /api/plugins/:id/voice/live/sdp": "self",

  // devices
  // Another server reading what is shared with it: the handlers keep to the caller's grants.
  "GET /api/fed/info": "self",
  "GET /api/fed/card": "self",
  "POST /api/fed/ask": "self",
  "GET /api/fed/ask/:id": "self",
  "POST /api/fed/search": "self",
  "POST /api/fed/cite": "self",
  "GET /api/peer-citations/:id": "self",
  "GET /api/fed/source/:id": "self",
  "GET /api/fed/changes": "self",

  // logging in, one's account, and managing people
  "GET /api/auth/session": "public",
  "GET /api/auth/:provider/start": "public",
  "GET /api/auth/:provider/callback": "public",
  "GET /api/auth/:provider/grant/:ticket": "public",
  "GET /api/auth/link/:code": "public",
  "POST /api/auth/link/:code": "public",
  "POST /api/auth/:provider/app": "public",
  "POST /api/auth/logout": "public",
  "POST /api/auth/cli/start": "public",
  "POST /api/auth/cli/poll": "public",
  "GET /api/auth/cli/info": "self",
  "POST /api/auth/cli/approve": "self",
  "POST /api/auth/cli/deny": "self",
  "POST /api/auth/open": "self",
  "GET /api/auth/tokens": "self",
  "DELETE /api/auth/tokens/:id": "self",
  "GET /api/auth/account": "self",
  "GET /api/auth/connections": "self",
  "DELETE /api/auth/connections/:provider": "self",
  "PUT /api/auth/connections/:provider/features/:feature": "self",
  "PUT /api/auth/connections/:provider/sharing": "self",
  // Rules that asked to use one's identity (rules/run-as.ts): each person sees and decides their own.
  "GET /api/me/run-as": "self",
  "POST /api/me/run-as/:ruleId": "self",
  "PUT /api/auth/connections/lark/capture": "self",
  "POST /api/auth/connections/:provider/credentials": "self",
  "GET /api/auth/watches": "self",
  "DELETE /api/auth/watches/:id": "self",
  "POST /api/auth/watches/:id/sync": "self",
  "DELETE /api/auth/sessions/:id": "self",
  "DELETE /api/auth/identities": "self",
  "GET /api/auth/providers": cap("settings.members.view"),
  "GET /api/users": { member: "read" },
  "POST /api/users": { member: "manage" },
  "PATCH /api/users/:id": { member: "manage", target: true },
  "DELETE /api/users/:id/sessions": { member: "identity", target: true },
  "DELETE /api/users/:id/identities": { member: "identity", target: true },
  "PUT /api/users/:id/spaces": { member: "manage", target: true },
  "GET /api/invites": { member: "read" },
  "POST /api/invites": { member: "manage" },
  "DELETE /api/invites/:id": { member: "revokeInvite", target: true },
  "GET /api/access/roles": "self",
  "POST /api/access/roles": USERS,
  "PUT /api/access/roles/:id": USERS,
  "DELETE /api/access/roles/:id": USERS,
  "GET /api/access/audit": USERS,
  "GET /api/security/audit": USERS,
};

/** Only enabled modules' public routes bypass the login hook; core routes keep their own checks. */
export const modulePublicRoutes = new Set<string>();
const moduleRules = new Set<string>();
const moduleLookups = new Map<string, (app: App, through: string, value: string) => Promise<string | null>>();
onModuleSync((enabled) => {
  const seen = new Set(Object.keys(ROUTE_RULES).filter(k => !moduleRules.has(k)));
  for (const m of modules()) for (const [key, rule] of Object.entries(m.routes?.rules ?? {})) {
    if (seen.has(key)) throw new Error(`模块 ${m.id} 的接口规则重复：${key}`);
    seen.add(key);
    if (rule !== "public" && m.routes?.legacy?.includes(key) && /^(GET|POST|PUT|PATCH|DELETE) \/api\/[^*\s]+$/.test(key)) continue;
    if (!/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|\*) \S+$/.test(key) || !key.split(" ")[1].startsWith(`/api/${m.id}/`))
      throw new Error(`模块 ${m.id} 的接口规则必须在 /api/${m.id}/ 下：${key}`);
  }
  for (const key of moduleRules) delete ROUTE_RULES[key];
  moduleRules.clear();
  moduleLookups.clear();
  modulePublicRoutes.clear();
  for (const m of enabled) for (const [key, rule] of Object.entries(m.routes?.rules ?? {})) {
    ROUTE_RULES[key] = rule;
    moduleRules.add(key);
    if (m.routes?.spaceOf) moduleLookups.set(key, m.routes.spaceOf);
    if (rule === "public") {
      modulePublicRoutes.add(key);
      if (key.startsWith("GET ")) modulePublicRoutes.add(key.replace(/^GET /, "HEAD "));
    }
  }
});

/** What a rule's `at` names in this request: a space, or (`through`) an object by its id. */
function named(req: FastifyRequest, at: string) {
  const [through, where] = at.includes(":") ? at.split(":") : [null, at];
  const [from, key] = where.split(".");
  const bag = (from === "p" ? req.params : from === "q" ? req.query : req.body) as Record<string, unknown> | null;
  const value = bag?.[key];
  return { through, value: typeof value === "string" && value ? value : null };
}

/** The space a rule's `at` points to for this request. */
async function locate(app: App, req: FastifyRequest, at: string): Promise<string | null> {
  const { through, value } = named(req, at);
  if (!value) return null;
  if (!through) return value;
  if (through === "src") return await resourceSpace(app, "source", await aliasTarget(app, value) ?? value) ?? null;
  if (through === "mem") return await resourceSpace(app, "memory", value) ?? null;
  const lookup = moduleLookups.get(routeKey(req));
  if (lookup) return lookup(app, through, value);
  if (through === "metric") return (await one<{space_id:string}>(app.db,"select space_id from metrics where id=? or name=? order by created_at limit 1",value,value))?.space_id ?? null;
  if (through === "item" || through === "design" || through === "req")
    return await resourceSpace(app, through === "req" ? "requirement" : through, value) ?? null;
  if (through === "note") return (await one<{ space_id: string }>(app.db, "select s.space_id from source_notes n join sources s on s.id = n.source_id where n.id = ?", Number(value)))?.space_id ?? null;
  return null;
}

const reviewAudiences = new WeakMap<FastifyRequest, Awaited<ReturnType<typeof runAudience>>>();
export async function requestReviewAudience(app: App, req: FastifyRequest, userId: string) {
  if (!reviewAudiences.has(req)) reviewAudiences.set(req, await runAudience(app, userId, "code.review.view"));
  return reviewAudiences.get(req);
}

export const routeKey = (req: FastifyRequest) => `${req.method} ${req.routeOptions.url ?? req.url.split("?")[0]}`;

/**
 * Throws when this user may not use this route. A source a route names
 * must also be one this person may read (restricted ones, Feishu access: src/kernel/identity/visibility.ts).
 */
export async function requireAskAccess(app: App, userId: string, id: string) {
  if ((await one<{role:string}>(app.db, "select role from users where id=?", userId))?.role !== "observer") return;
  await requirePerm(app, userId, "ask.send");
  const ordinary = await one(app.db, `select 1 from asks a join conversations c on c.id=a.conversation_id
    join runs r on r.id=a.run_id and r.kind='ask' and coalesce(json_extract(r.input,'$.conversationId'),json_extract(r.input,'$.threadId'))=c.id
    where a.id=? and a.kind='question' and a.tool is null and a.args is null
    and json_extract(a.context,'$.handler') is null
    and json_extract(a.context,'$.askedBy') is null
    and json_extract(a.context,'$.operationApproval') is null
    and a.user_id=? and c.user_id=a.user_id and r.user_id=a.user_id`, id, userId);
  if (ordinary) return;
  throw new HttpError(403, "观察者不能回答这项提问");
}

const NAMED: Record<string, PrivateKind> = { src: "source", mem: "memory", item: "item" };
/** What someone keeps 仅私下 is as missing as an unknown id, for the owner too: whatever the route does with it. */
async function requireNotPrivate(app: App, req: FastifyRequest, userId: string, at: string) {
  const { through, value } = named(req, at);
  const kind = through && NAMED[through];
  if (kind && value && await isHiddenPrivate(app, userId, kind, kind === "source" ? await aliasTarget(app, value) ?? value : value)) throw new HttpError(404, "要找的内容不存在");
}

export async function checkRoute(app: App, req: FastifyRequest, userId: string) {
  if (routeKey(req) === "GET /api/wiki/:space/page/*") {
    const params = req.params as { space: string; "*": string };
    const moved = await mergedPage(app, params.space, params["*"]);
    if (moved) Object.assign(params, { space: moved.space, "*": moved.slug });
  }
  const owner = await isOwner(app, userId);
  const rule = ROUTE_RULES[routeKey(req)] ?? ROUTE_RULES[`* ${req.routeOptions.url}`];
  if (rule && typeof rule === "object" && "at" in rule) await requireNotPrivate(app, req, userId, rule.at);
  if (owner && app.config.members.ownerSeesPersonal) return;
  if (owner) {
    // Global administration still works. Even owner-only routes can name one space or run.
    const url = req.routeOptions.url ?? "";
    const { id } = (req.params ?? {}) as { id?: string };
    if (id && /^\/api\/runs\/:id(?:\/|$)/.test(url) && !await canReadRun(app, userId, id)) throw new HttpError(404, "运行不存在");
    if (id && /^\/api\/spaces\/:id(?:\/|$)/.test(url) && !await can(app, userId, "space.read", id)) throw new HttpError(404, "空间不存在");
    if (!rule || typeof rule === "string" || "member" in rule || "g" in rule || "code" in rule) {
      // Global routes such as archive preview and bulk edits can still target a space.
      for (const bag of [req.params, req.query, req.body] as ({ space?: unknown; spaceId?: unknown } | null)[]) {
        for (const value of [bag?.space, bag?.spaceId])
          if (typeof value === "string" && value && !await can(app, userId, "space.read", value)) throw new HttpError(403, "没有这个空间的权限");
      }
      return;
    }
  }
  if (!rule) throw new HttpError(403, "这个接口只对 omem 的主人开放");
  if (rule === "handler") return; // The handler checks individual settings keys or the live session grant.
  if (rule === "self" && !["GET", "HEAD", "OPTIONS"].includes(req.method) && (await one<{ role: string }>(app.db, "select role from users where id=?", userId))?.role === "observer") {
    const path = routeKey(req);
    if (path === "POST /api/asks/:id/answer" || path === "POST /api/asks/:id/dismiss") {
      return requireAskAccess(app, userId, (req.params as {id:string}).id);
    }
    throw new HttpError(403, "观察者不能执行这项操作");
  }
  if (rule === "public" || rule === "self") return;
  if (rule === "owner") throw new HttpError(403, "这个接口只对 omem 的主人开放");
  if ("member" in rule) return requireMemberAction(app, userId, rule.member, rule.target ? (req.params as { id: string }).id : undefined);
  if ("g" in rule) return requirePerm(app, userId, rule.g);
  if ("code" in rule) {
    if (!await mayDelegateSomewhere(app, userId)) throw new HttpError(403, "没有能交办编码的空间：要在有仓库的空间里是“编辑”或“管理”，或有带“交办编码”的角色");
    if (rule.code === "run") await requireDelegateRun(app, userId, (req.params as { id: string }).id);
    return;
  }
  if ("run" in rule) {
    if (!await canReadRun(app, userId, String((req.params as { id?: string }).id ?? ""))) throw new HttpError(404, "运行不存在");
    return;
  }
  if ("cap" in rule && globalCapability(rule.cap)) return requirePerm(app, userId, rule.cap);
  if ("cap" in rule && rule.at === "own-list") {
    if ((await capabilityAccess(app,userId)).range(rule.cap,true)?.length === 0) throw new HttpError(403,"没有可查看的空间");
    return;
  }
  if ("cap" in rule && rule.at === "list") {
    if ((await spacesWithCapability(app, userId, rule.cap))?.length === 0) throw new HttpError(403, "没有可查看的空间");
    return;
  }
  if ("cap" in rule && rule.at === "run:p.id") {
    const id = (req.params as { id: string }).id;
    const audience = rule.cap === "code.review.view" ? await requestReviewAudience(app, req, userId) : await runAudience(app, userId, rule.cap);
    if (!await canAccessRun(app, userId, id, rule.cap, audience)) throw new HttpError(rule.cap === "runs.operate" ? 403 : 404, "没有这次运行的权限");
    return;
  }
  if ("cap" in rule && rule.at === "item-new") return requirePerm(app, userId, "items.edit", (req.body as { space?: string })?.space ?? personalSpaceId(userId));
  // The handler checks every requested change and the item's ownership together.
  if ("cap" in rule && rule.at === "item-update") return;
  if ("cap" in rule && rule.at === "item:p.id" && rule.cap.startsWith("items.")) {
    if (!await can(app, userId, rule.cap, { kind: "item", id: String((req.params as { id: string }).id) })) throw new HttpError(req.method === "GET" ? 404 : 403, "事项不可访问");
    return;
  }
  // The person a flow stage is handed to: theirs to answer without operating the item's flow; the engine
  // decides which of done / confirm / hold / 补录 is theirs (loops/flows/engine.ts stageCaller).
  if (!owner && "cap" in rule && rule.assignee) {
    const { id, stage } = req.params as { id?: string; stage?: string };
    if (id && stage && await holdsStage(app, id, stage, userId, routeKey(req).endsWith("/record"))) return;
  }
  const space = await locate(app, req, rule.at);
  // Some owner views accept an omitted space. Their handlers filter the entire list.
  if (owner && !space && !rule.at.includes(":")) return;
  // Metadata writes hide inaccessible targets just like their detail reads.
  if ("s" in rule && rule.visible && (!space || !await can(app, userId, rule.visible, space))) throw new HttpError(404, "要找的内容不存在");
  if ("cap" in rule && rule.cap === "flows.view" && rule.at === "item:p.id") {
    if (!space || !await can(app, userId, rule.cap, space)) throw new HttpError(404, "事项不存在");
    return;
  }
  // A detail lookup must give the same response for an unknown ID and a hidden one.
  if (req.method === "GET" && "cap" in rule && rule.at.includes(":")) {
    // A source of one of their groups filed in a space they cannot read (auth/chat-readers.ts): its text only, cut by the handler.
    if ((routeKey(req) === "GET /api/sources/:id" || routeKey(req) === "GET /api/sources/:id/messages") && space && !await can(app, userId, rule.cap, space)) {
      const id = (req.params as { id: string }).id;
      if (await readerAccessNow(app, userId, await aliasTarget(app, id) ?? id)) return;
    }
    if (!space || !await can(app, userId, rule.cap, space)) throw new HttpError(404, "要找的内容不存在");
    if (rule.at.startsWith("src:")) {
      const id = (req.params as { id: string }).id;
      if (!await sourceReadable(app, userId, await aliasTarget(app, id) ?? id)) throw new HttpError(404, "要找的内容不存在");
    }
    return;
  }
  if (!space) throw new HttpError(rule.at.includes(":") ? 404 : 400, rule.at.includes(":") ? "要找的内容不存在" : "要指定空间");
  await requirePerm(app, userId, "cap" in rule ? rule.cap : rule.s, space);
  if (rule.at === "note:p.id") {
    const note = await one<{ source_id: string }>(app.db, "select source_id from source_notes where id=?", (req.params as { id: string }).id);
    if (!note) throw new HttpError(404, "标注不存在");
    await requireReadable(app, userId, note.source_id);
  }
  if (rule.at.startsWith("src:")) {
    const id = String((req.params as { id?: string }).id ?? "");
    await requireReadable(app, userId, await aliasTarget(app, id) ?? id);
  }
}
