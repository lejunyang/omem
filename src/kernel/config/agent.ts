import { isIP } from "node:net";
import { z } from "zod";
import { builtinClassSchema, emptyGroups, groupsSchema, policySchema } from "../agent/ai/ai-policy-schema.ts";
import { keyLimitsSchema } from "./key-limits.ts";

/**
 * What a cloud backend may be allowed to call over HTTP: a few read tools, and the tools a study stage
 * hands its result in with (they only reach a run whose own tool list already has them: a study stage).
 */
export const cloudToolNames = ["search", "read_source", "read_page", "read_item", "read_ledger", "propose_directions", "trial_report", "record_finding", "close_direction", "stage_report"] as const;
export const cloudToolsSchema = z.object({
  enabled: z.boolean().default(false),
  git: z.boolean().default(false),
  gitMaxInputMB: z.number().int().min(1).max(1024).default(50),
  /**
 * The address may be on the internal network over plain http (`webUrl` such as http://host.example:4317):
   * for a cloud that runs inside the same network. The probe still has to succeed and be confirmed.
   */
  privateAddress: z.boolean().default(false),
  tools: z.array(z.enum(cloudToolNames)).max(cloudToolNames.length).default(["search", "read_source"]),
  ttlMinutes: z.number().int().min(1).max(30).default(15).describe("云端工具凭据的续期窗口（分钟）。运行仍在执行时可续期，运行结束即作废"),
  maxCalls: z.number().int().min(1).max(100).default(32),
  backends: z.array(z.string().min(1)).max(100).default([]),
  credentialIn: z.enum(["channel", "message"]).default("channel"),
});
const networkUrl = z.string().url().refine((s) => {
  try { const u = new URL(s); return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password; } catch { return false; }
}, "地址须为 HTTP(S)，不能带账号和密码");
export const networkPolicySchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  name: z.string().trim().min(1).max(80),
  backends: z.array(z.string().min(1)).min(1).max(100),
  connection: z.discriminatedUnion("type", [z.object({ type: z.literal("system") }), z.object({ type: z.literal("proxy"), url: networkUrl })]).default({ type: "system" }),
  watch: z.object({ interface: z.string().trim().min(1).max(100).optional() }).default({}),
  probe: z.object({
    url: networkUrl,
    format: z.enum(["cloudflare-trace", "json"]).default("cloudflare-trace"),
    ipField: z.string().min(1).max(100).default("ip"),
    countryField: z.string().min(1).max(100).default("country_code"),
    timeoutMs: z.number().int().min(200).max(30000).default(3000),
    maxAgeSeconds: z.number().int().min(60).max(86400).default(3600),
  }),
  require: z.object({ countries: z.array(z.string().regex(/^[A-Z]{2}$/)).max(250).default([]), ips: z.array(z.string().refine((s) => !!isIP(s), "请输入有效的 IP 地址")).max(100).default([]) }).prefault({}),
  ipv6: z.object({
    enabled: z.boolean().default(false),
    doh: z.array(networkUrl.refine((s) => new URL(s).protocol === "https:", "DoH 须使用 HTTPS")).max(5).default(["https://dns.google/resolve", "https://cloudflare-dns.com/dns-query"]),
  }).prefault({}),
  dns: z.object({
    enabled: z.boolean().default(false),
    expectedServers: z.array(z.string().refine((s) => !!isIP(s), "请输入 DNS 服务器的 IP 地址")).max(20).default([]),
    mihomoConfig: z.string().trim().min(1).max(4096).optional(),
  }).prefault({}),
  onFailure: z.enum(["stop-and-fallback", "restrict-new"]).default("stop-and-fallback"),
});
export type NetworkPolicy = z.infer<typeof networkPolicySchema>;
const networkPoliciesSchema = z.array(networkPolicySchema).max(50).default([]).superRefine((list, ctx) => {
  const ids = new Set<string>(), backends = new Set<string>();
  for (const [i, p] of list.entries()) {
    if (ids.has(p.id)) ctx.addIssue({ code: "custom", path: [i, "id"], message: "网络条件的编号重复" });
    ids.add(p.id);
    for (const id of p.backends) {
      if (backends.has(id)) ctx.addIssue({ code: "custom", path: [i, "backends"], message: `后端 ${id} 只能绑定一份网络条件` });
      backends.add(id);
    }
  }
});

/** A folder under the account folder: relative, no `..`, no placeholder. */
const accountRel = z.string().min(1).max(200).refine((s) => !/^([\\/]|~|[A-Za-z]:)/.test(s) && !s.split(/[\\/]/).includes("..") && !s.includes("{home}") && !s.includes("$"), "写账号目录下的相对路径（不能以 / 或 ~ 开头，不能有 .. 和 {home}）");
const accountPattern = z.string().min(1).max(500).refine((s) => {
  try { new RegExp(s); return true; } catch { return false; }
}, "不是有效的正则表达式");
/** No `{home}` outside the values of `env`. */
const noHome = z.string().refine((s) => !s.includes("{home}"), "{home} 只能写在 env 的值里");
/**
 * An env value of a user's account: under `{home}` (the account folder), or a plain value. An absolute
 * path, `~` or a variable would point outside the account folder, into the service's own HOME.
 */
const accountEnvValue = z.string().max(500).refine((v) => {
  if (v.startsWith("{home}")) return !v.slice(6).split(/[\\/]/).includes("..") && !v.slice(6).includes("{home}") && (v.length === 6 || /^[\\/]/.test(v.slice(6)));
  return !v.includes("{home}") && !/^([\\/]|~|[A-Za-z]:[\\/])/.test(v) && !v.includes("$");
}, "env 的值要么在 {home} 下（{home}/…），要么是普通值：不能写绝对路径、~ 或 ${…}（本机的安装放 mounts）");
/**
 * Each omem user's own account of a backend (docs/v2/kernel/agent-accounts.md §2), the same fields as the
 * catalog's `account` (agents/catalog.ts AccountSpec). Unknown keys are refused.
 */
export const accountSpecSchema = z
  .object({
    cli: noHome.pipe(z.string().min(1).max(500)).optional(),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "变量名只能用字母、数字和下划线"), accountEnvValue).default({}),
    dirs: z.array(accountRel).max(20).optional(),
    mounts: z.array(noHome.pipe(z.string().min(1).max(500))).max(20).optional(),
    owns: z.array(accountRel).min(1, "owns 至少写一个：退出时删掉这个后端在账号目录里的哪些东西").max(20),
    login: z.object({ args: z.array(noHome).max(20), url: accountPattern, code: accountPattern.optional(), input: accountPattern.optional(), qrArgs: z.array(noHome).min(1).max(20).optional(), timeoutMs: z.number().int().min(30_000).max(3_600_000).optional() }).strict().optional(),
    status: z.object({ args: z.array(noHome).max(20), user: accountPattern.optional() }).strict().optional(),
    logout: z.object({ args: z.array(noHome).max(20) }).strict().optional(),
    tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/).optional(),
  })
  .strict();

export const agentProfileSchema = z.object({
  id: z.string().min(1),
  aliases: z.array(z.string().trim().min(1).max(120).regex(/^[^/\s]+$/, "命令别名须是一个不带斜杠的词")).max(100).optional(),
  name: z.string().optional(),
  /**
   * acp: Agent Client Protocol over stdio. claude-cli / codex-cli: one-shot fallbacks. doubao: Doubao OpenAPI (cloud, no omem tools).
   * doubao-cli: the Doubao CLI on this machine (omem tools through `omem tool` in its shell; agents/doubao-cli.ts).
   */
  transport: z.enum(["acp", "claude-cli", "codex-cli", "doubao", "doubao-cli"]),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  /** Same executable, followed by these arguments and the session id; fallback when ACP has no session/delete. */
  archiveArgs: z.array(z.string()).optional(),
  /** Local history format used to discover disposable helper sessions absent from ACP updates. */
  sessionHistory: z.object({ format: z.literal("codex-rollout"), root: z.string().min(1), env: z.string().optional() }).optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  allowClasses: z.array(builtinClassSchema).optional(),
  /** Include the probed cloud commands for read-only work; their execution bypasses the host gate. */
  cloudCommands: z.boolean().optional(),
  env: z.record(z.string(), z.string()).default({}),
  /** Abort when the agent produces no event for this long. */
  idleTimeoutMs: z.number().int().positive().default(600_000),
  /** While the agent runs a command (an `execute` tool call) whose processes keep working, silence is allowed up to this long; default 2 hours. */
  commandIdleTimeoutMs: z.number().int().positive().optional(),
  /** Cloud turn total limit, including reconnects and polling; default two hours. */
  runTimeoutMs: z.number().int().positive().optional(),
  /**
   * The account behind it: profiles with the same source (an ACP agent and its CLI fallback) share
   * one quota, so they share capacity and are never offered as two separate choices.
   */
  source: z.string().optional(),
  /** Catalog entry describing local state, independent of billing. */
  stateLayout: z.string().optional(),
  plugin: z.string().optional(),
  /** An ACP agent of another device (core/peer-acp.ts): runs there, tools stay here. command/args are filled in. */
  peer: z.object({ id: z.string().min(1), agent: z.string().min(1) }).optional(),
  /** Runs with the API key of this AI provider (`ai.providers`, key in secrets/ai-keys.json; core/ai-keys.ts). */
  keyRef: z.string().optional(),
  /** The environment variables that key goes in at launch (set by `keyedProfiles`). */
  keyVars: z.array(z.string()).optional(),
  /** Reaches the provider through omem's relay (core/ai-relay.ts): those variables get the relay's token, not the key. */
  keyRelay: z.boolean().optional(),
  /**
   * A third party's key: the models this backend may run on, from the key (`keyedProfiles`). The
   * model goes in at launch (`keyedModelEnv`, catalog.ts launchConfig, the CLI's --model), not
   * through the agent's own model list, which knows only its vendor's models.
   */
  keyModels: z.array(z.string()).optional(),
  /** The key's minute caps, for what depends on them at launch (kernel/agent/ai/key-budget.ts). */
  keyLimits: keyLimitsSchema.optional(),
  /** Another login of the owner's (agents/login-slots.ts): the folder its `env` points the backend's login at. */
  loginDir: z.string().optional(),
  /**
   * Each omem user can run it with an account of their own (docs/v2/kernel/agent-accounts.md §2), like the
   * catalog's backends: keyed by its source (`source`, else its id). Not for a device's agent or an API key.
   */
  account: accountSpecSchema.optional(),
});
export type AgentProfile = z.infer<typeof agentProfileSchema>;

export const sandboxPaths = z.array(z.string().trim().min(1).max(1024)).max(32);
const sandboxRunKinds = z.array(z.string().trim().min(1).max(100)).max(256);
export const ownSandboxSchema = z.object({
  mode: z.enum(["off", "prefer", "require"]).default("off"),
  writable: sandboxPaths.default([]),
  hidden: sandboxPaths.default([]),
  loginPaths: sandboxPaths.optional(),
  includeKinds: sandboxRunKinds.optional(),
  excludeKinds: sandboxRunKinds.optional(),
}).strict();
export const fullAccessMode = z.enum(["per-role", "sandboxed", "all"]);
const laneLimit = z.object({ perDay: z.number().int().nonnegative() }).optional();

export const agentFields = {
  agents: z
    .object({
      default: z.string().optional(),
      doubao: z.object({ project: z.string().max(60).default("omem") }).default({ project: "omem" }),
      cloudTools: cloudToolsSchema.default(() => cloudToolsSchema.parse({})),
      groups: groupsSchema.default(emptyGroups),
      policy: policySchema.default(() => policySchema.parse({})),
      tiers: z.object({
        strong: z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() }).optional(),
        standard: z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() }).optional(),
        cheap: z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() }).optional(),
      }).default({}),
      roles: z.record(z.string(), z.string()).default({}),
      /**
       * Per-role model/effort overrides, resolved after the backend profile:
       * role -> profile id -> { model, effort }. The backend stays one profile
       * (its command/session), the model/effort vary per task.
       */
      roleModels: z
        .record(z.string(), z.record(z.string(), z.object({ model: z.string().optional(), effort: z.string().optional() })))
        .default({}),
      /**
       * Ordered fallbacks tried once when the primary backend fails because of a
       * provider queue / rate limit / queue-timeout. Each step is another profile
       * id, optionally with a different model/effort: { profile, model, effort }.
       * Role picks apply per step the same way they do for the primary profile.
       */
      fallback: z
        .array(z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() }))
        .default([]),
      /** Max minutes to wait in the provider queue (traex queue_begin…) before giving up and trying a fallback. */
      queueTimeoutMinutes: z.number().min(1).max(240).default(30),
      /**
       * With more requests than this ahead in the provider queue, stop waiting at once and try a
       * fallback: that many do not clear within the wait above. Only providers that report a
       * position are affected; a `queue` rule's `maxPosition` overrides it for a backend or a model.
       */
      queueMaxPosition: z.number().int().min(1).max(1_000_000).default(800),
      queue: z.array(z.object({
        profile: z.string().min(1), model: z.string().min(1).optional(),
        maxWaitSeconds: z.number().positive().optional(),
        maxPosition: z.number().int().nonnegative().optional(),
        dailyAfter: z.number().int().positive().optional(),
      })).default([]),
      /**
       * How far work goes on without the owner: `turns` is how many times the main assistant may hand
       * a multi-agent work on after the owner last spoke; `codeRounds` how many rounds a coding
       * delegation runs before the reviewer's requests wait for the owner. A delegation driven by
       * tasks (docs/v2/loops/coding/coding-loop.md) gets its own budget (given when delegating, else the coder's
       * estimate), never more than `codeRoundsMax`, so a loop that does not converge still stops.
       * `taskLoop: false` starts new delegations the older way (rounds of code and review, no task list).
       * `parallelCoders`: how many helpers the coder of a round may hand groups of tasks to (0: none).
       * `preCheck`: a new delegation's first round is checked before coding (agents/pre-check.ts).
       * `codeOnQuota`: a coding round whose AI ran out of quota with no backend of its tier left to move to
       * (agents/code-stops.ts): `stop` fails the round and waits for the owner; `wait` puts the round back
       * in the queue until the quota resets and goes on by itself; `switch` first moves to the other usable
       * models, weaker ones included (strongest first), and waits like `wait` when there is none. `switch`
       * does the same when the queues of the coder's tier are full (a full queue has no reset to wait for).
       */
      workBoard: z.object({ concurrency: z.number().int().min(1).max(6).default(3), deadlineMinutes: z.number().int().positive().default(30) }).default({ concurrency: 3, deadlineMinutes: 30 }),
      autoAdvance: z.object({ turns: z.number().int().min(0).max(50).default(6), codeRounds: z.number().int().min(1).max(20).default(3), codeRoundsMax: z.number().int().min(1).max(50).default(12), taskLoop: z.boolean().default(true), parallelCoders: z.number().int().min(0).max(8).default(3), preCheck: z.boolean().default(true), codeOnQuota: z.enum(["stop", "wait", "switch"]).default("switch") }).default({ turns: 6, codeRounds: 3, codeRoundsMax: 12, taskLoop: true, parallelCoders: 3, preCheck: true, codeOnQuota: "switch" }),
      /**
       * After a delegation's branch is pushed (agents/code-ci.ts): watch the commit's CI through a
       * plugin's CI provider. A failure goes back to the same work as a task (or a follow-on delegation on
       * the same branch once it was confirmed), at most `maxFixRounds` times on one line of pushes; then,
       * or when it does not look like the code, the owner is asked. `redeliver`: `ask` leaves the fixed
       * work to the owner's confirm as usual; `auto` pushes a CI fix again by itself, only on a branch the
       * owner already had pushed. `timeoutMinutes`: give up waiting; `noneAfterMinutes`: no checks this long, no CI.
       */
      codeCi: z.object({
        enabled: z.boolean().default(true),
        maxFixRounds: z.number().int().min(0).max(10).default(3),
        redeliver: z.enum(["ask", "auto"]).default("ask"),
        timeoutMinutes: z.number().int().min(5).max(1440).default(180),
        noneAfterMinutes: z.number().int().min(1).max(120).default(10),
      }).default({ enabled: true, maxFixRounds: 3, redeliver: "ask", timeoutMinutes: 180, noneAfterMinutes: 10 }),
      /**
       * How many runs one model of one source takes at a time (`perModel`, or a `limits` entry for a
       * source / model; 0 = do not use it). A role run whose model is full takes the first free one of
       * its other configured backends (roleModels) and the fallbacks, else waits.
       * Plan usage limits (agents/quota.ts): an account with a window used past `quotaAvoidAbove`
       * percent (100: never), or a window of a day or longer whose remaining percent per day until
       * its reset is under `quotaPerDayBelow` (0: not looked at), goes after the others in a role
       * run's choices and is marked `avoid` for the assistant's own choice. `quotaBySource` sets
       * either threshold for one account (its source: the ACP agent and its CLI fallback are one).
       * `codePerMember`: how many delegations of one member are coded or reviewed at a time, the rest of
       * theirs wait in the queue (runs.ts); the owner has no such limit.
       */
      capacity: z.object({
        perModel: z.number().int().min(1).max(32).default(3),
        codePerMember: z.number().int().min(1).max(16).default(2),
        /** `perDay`: runs a day on this model at most (omem's own count, the owner's time zone), for providers that cap some models per day without reporting what is left. */
        limits: z.array(z.object({ profile: z.string().min(1), model: z.string().optional(), max: z.number().int().min(0).max(32), perDay: z.number().int().min(0).max(100000).optional() })).max(100).default([]),
        lanes: z.strictObject({ P1: laneLimit, P2: laneLimit, P3: laneLimit }).optional(),
        quotaAvoidAbove: z.number().min(50).max(100).default(90),
        quotaPerDayBelow: z.number().min(0).max(100).default(0),
        loadMaxAgeMinutes: z.number().positive().max(60).optional(),
        softQuotaLoadBelow: z.number().nonnegative().max(1000).optional(),
        loadAvoidAbove: z.number().positive().max(1000).optional(),
        quotaBySource: z.record(z.string(), z.object({
          avoidAbove: z.number().min(50).max(100).optional(), perDayBelow: z.number().min(0).max(100).optional(),
          loadMaxAgeMinutes: z.number().positive().max(60).optional(), softQuotaLoadBelow: z.number().nonnegative().max(1000).optional(), loadAvoidAbove: z.number().positive().max(1000).optional(),
        })).default({}),
      }).default(() => ({ perModel: 3, codePerMember: 2, limits: [], quotaAvoidAbove: 90, quotaPerDayBelow: 0, quotaBySource: {} })),
      routing: z.object({
        automatic: z.boolean().default(true),
        guidance: z.string().max(8000).default(""),
        candidates: z.array(z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional(), when: z.string().min(1).max(2000) })).max(50).default([]),
        /**
         * Choosing among the candidates before a run starts (agents/choose-ai.ts), per kind of run:
         * `off` uses the profile's AI; `decision` asks the decision model when one is configured
         * (otherwise the profile's AI); `always` asks the general model when there is no decision
         * model. A conversation chooses when it starts a new agent session, and never asks the
         * general model (a turn would wait for it). A rule that names its AI, a run the assistant gave
         * an execution, and an owner's /model pick are never re-chosen.
         */
        choose: z.object({
          conversation: z.enum(["off", "decision"]).default("decision"),
          rules: z.enum(["off", "decision", "always"]).default("decision"),
          tasks: z.enum(["off", "decision", "always"]).default("off"),
        }).default(() => ({ conversation: "decision" as const, rules: "decision" as const, tasks: "off" as const })),
        /**
         * A run whose AI was named (by the owner, a rule, or the assistant's execution) when that AI
         * cannot take it: `unavailable` moves it to the fallbacks and candidates when the named backend
         * is busy (queue, rate limit, quota) or breaks down, saying so in the run; `never` lets it fail.
         */
        pinnedFallback: z.enum(["unavailable", "never"]).default("unavailable"),
      }).default(() => ({ automatic: true, guidance: "", candidates: [], choose: { conversation: "decision" as const, rules: "decision" as const, tasks: "off" as const }, pinnedFallback: "unavailable" as const })),
      /**
       * Designs (docs/v2/loops/coding/coding-plan.md §3): `mode` whether a delegation first writes a design (`auto`:
       * when the check before coding says so; `always`; `never`); `confirm` who confirms an own design
       * — the owner, or the assistant that delegated when no question in it waits on the owner.
       */
      design: z.object({ mode: z.enum(["auto", "always", "never"]).default("auto"), confirm: z.enum(["owner", "assistant"]).default("owner") }).default({ mode: "auto", confirm: "owner" }),
      /**
       * Code tours (docs/v2/loops/coding/code-tour.md): `manual` the coder records its reasons as it goes and a tour
       * is written when asked for; `auto` also by itself once reviews and fixes are over, for a change of more than
       * `minLines` changed lines or `minFiles` files; `off` neither. A repository's space and a single delegation can say otherwise.
       */
      tour: z.object({ mode: z.enum(["off", "manual", "auto"]).default("manual"), minLines: z.number().int().min(0).max(100_000).default(300), minFiles: z.number().int().min(0).max(10_000).default(10) }).default({ mode: "manual", minLines: 300, minFiles: 10 }),
      /**
       * What reaches the chat while agents work (channels/lark-work-progress.ts, lark-agent-cot.ts):
       * `messages` — `milestones`: a multi-agent work keeps one progress card in its topic, updated in
       * place, and posts only when it is done, needs the owner, or answers the owner's words there
       * (a coordination turn that only handed out the next round stays in the work conversation);
       * `all`: every coordination reply is posted. `thinking` — native thinking bubbles: `all` for
       * every run, `own` only for the turn answering the owner's own message, `off` never.
       */
      progress: z.object({ messages: z.enum(["milestones", "all"]).default("milestones"), thinking: z.enum(["all", "own", "off"]).default("own") }).default({ messages: "milestones", thinking: "own" }),
      profiles: z.array(agentProfileSchema).default([]),
      networkPolicies: networkPoliciesSchema,
      ownSandbox: ownSandboxSchema.prefault({}),
      fullAccess: fullAccessMode.default("per-role"),
      /** Only the backend's ACP permission mode, for writable owner/member runs. */
      backendFullAccess: z.array(z.string().min(1)).default([]),
      accountIsolation: z.enum(["prefer", "require"]).default("prefer"),
      /**
       * A turn of a run lives on through a restart of omem (docs/v2/kernel/restart-hold.md): its agent process
       * runs under a small host process, and the omem that comes back takes the turn up where it is.
       * `minutes`: how long a host holds the turn for omem to come back before it stops the agent.
       */
      restartHold: z.object({ enabled: z.boolean().default(true), minutes: z.number().min(0.5).max(60).default(5) }).default({ enabled: true, minutes: 5 }),
      /**
       * The run page shows what each turn sent its agent (agents/prompt-log.ts): the instructions and the
       * message are kept on this machine for `days` after their last use.
       */
      promptLog: z.object({ enabled: z.boolean().default(true), days: z.number().int().min(1).max(365).default(90) }).default({ enabled: true, days: 90 }),
      /**
       * Skills close to a turn or a task are put in front of the agent with their descriptions, and the
       * standing instructions list the others by name only (agents/skill-suggest.ts). Needs a vector
       * model; without one, or while off, every run gets the whole directory. `threshold`: the cosine a
       * skill's description must reach (0.55 on bge-small-zh keeps about nine in ten related ones).
       * `standout`: with thirty skills or more, how many standard deviations above the mean score of all
       * of them it must also be (some description is always the least far; 3.5 lets a chance one through
       * for about one text in ten among a few hundred skills).
       */
      skillSuggest: z.object({ enabled: z.boolean().default(true), limit: z.number().int().min(1).max(10).default(4), threshold: z.number().min(0).max(1).default(0.55), standout: z.number().min(0).max(8).default(3.5) }).default({ enabled: true, limit: 4, threshold: 0.55, standout: 3.5 }),
      /** Notify about frequently read or similar personal skills (agents/skill-promote.ts). */
      skillPromote: z.object({ enabled: z.boolean().default(true), usedRuns: z.number().int().min(1).max(100).default(5), usedDays: z.number().int().min(1).max(60).default(14), alike: z.number().min(0.5).max(0.99).default(0.86) }).default({ enabled: true, usedRuns: 5, usedDays: 14, alike: 0.86 }),
      /**
       * Members' runs on a backend that can use their own account (docs/v2/kernel/agent-accounts.md), when
       * they have not logged in to it: `owner` borrows the owner's login (as before), `own` fails the
       * run and tells them to log in, `own-or-other` moves the run to another backend they are logged
       * in to or may borrow (the run's fallback order). Keyed by the account backend (catalog id:
       * codex, claude, traex, doubao-cli). Only on machines that can start the sandbox (agents/sandbox.ts).
       */
      accountsDefault: z.enum(["owner", "own", "own-or-other"]).default("owner"),
      accounts: z.record(z.string(), z.enum(["owner", "own", "own-or-other"])).default({}),
      /**
       * Per account backend (same keys as `accounts`): false stops omem from telling a member to log in to
       * it — the authorization card, the 请登录 / 用你自己的账号 notices. His runs still pass it over or
       * borrow by `accounts`; only the telling stops. Unlisted backends remind.
       */
      accountReminders: z.record(z.string(), z.boolean()).default({}),
      members: z.object({
        order: z.array(z.object({
          profile: z.string().trim().min(1).max(200),
          model: z.string().max(200).optional(),
          effort: z.string().max(80).optional(),
          use: z.enum(["own", "owner", "shared"]),
          note: z.string().max(2000).optional(),
        }).strict()).max(100).default([]),
        login: z.enum(["meanwhile", "wait"]).default("meanwhile"),
        /** Member background jobs try the role's shared backend before personal logins. */
        backgroundShared: z.boolean().default(true),
        /**
         * Background work in a member's personal space (agents/space-payer.ts): `own` runs it on that member's
         * own AI account first; the owner's account then only when the run's AI was named or the owner's
         * quota on that backend is used below `ownerBelow` percent.
         */
        spaceWork: z.object({ own: z.boolean().default(true), ownerBelow: z.number().int().min(0).max(100).default(70) }).strict()
          .default(() => ({ own: true, ownerBelow: 70 })),
      }).strict().default(() => ({ order: [], login: "meanwhile" as const, backgroundShared: true, spaceWork: { own: true, ownerBelow: 70 } })),
      /**
       * Backends the owner turned off (agents/capacity.ts `disabledReason`), keyed by the account behind
       * them (`source`: codex covers its ACP agent and CLI fallback; `key:<id>` an API key's backends;
       * `peer:<device>:<agent>` a device's). Left out of every choice, a pinned one included, until
       * `until` (none: until turned on again). A member's own login of the same backend is not affected.
       */
      /**
       * A built-in role that runs on an AI group (agents/ai-policy.ts `roleGroupProfiles`) instead of one
       * backend: the group's first usable item now, the others next, then the role's usual fallbacks.
       * Keyed by role, the value a group id. A run's own named AI still wins.
       */
      roleGroups: z.record(z.string().min(1), z.string().min(1)).default({}),
      disabled: z.record(z.string().min(1).max(200), z.object({
        until: z.string().datetime({ offset: true }).optional(),
        note: z.string().max(200).optional(),
        at: z.string().optional(),
      })).default({}),
    })
    .default(() => ({ roleGroups: {}, disabled: {}, doubao: { project: "omem" }, cloudTools: cloudToolsSchema.parse({}), ownSandbox: { mode: "off" as const, writable: [], hidden: [] }, fullAccess: "per-role" as const, backendFullAccess: [], accountIsolation: "prefer" as const, restartHold: { enabled: true, minutes: 5 }, promptLog: { enabled: true, days: 90 }, skillSuggest: { enabled: true, limit: 4, threshold: 0.55, standout: 3.5 }, skillPromote: { enabled: true, usedRuns: 5, usedDays: 14, alike: 0.86 }, accountsDefault: "owner" as const, accounts: {}, accountReminders: {}, members: { order: [], login: "meanwhile" as const, backgroundShared: true, spaceWork: { own: true, ownerBelow: 70 } }, groups: emptyGroups(), policy: policySchema.parse({}), tiers: {}, roles: {}, roleModels: {}, fallback: [], networkPolicies: [], queueTimeoutMinutes: 30, queueMaxPosition: 800, queue: [], workBoard: { concurrency: 3, deadlineMinutes: 30 }, autoAdvance: { turns: 6, codeRounds: 3, codeRoundsMax: 12, taskLoop: true, parallelCoders: 3, preCheck: true, codeOnQuota: "switch" as const }, codeCi: { enabled: true, maxFixRounds: 3, redeliver: "ask" as const, timeoutMinutes: 180, noneAfterMinutes: 10 }, design: { mode: "auto" as const, confirm: "owner" as const }, tour: { mode: "manual" as const, minLines: 300, minFiles: 10 }, progress: { messages: "milestones" as const, thinking: "own" as const }, capacity: { perModel: 3, codePerMember: 2, limits: [], quotaAvoidAbove: 90, quotaPerDayBelow: 0, quotaBySource: {} }, routing: { automatic: true, guidance: "", candidates: [], choose: { conversation: "decision" as const, rules: "decision" as const, tasks: "off" as const }, pinnedFallback: "unavailable" as const }, profiles: [] })),
  /**
   * MCP servers the owner set up for agents (Agent 页 → MCP, agents/mcp-servers.ts): a command to
   * start (stdio) or a URL (HTTP). An Agent 档案 names the ones it uses (`mcpServers`), a built-in
   * role in its overlay; only the owner's own runs are given them. `env` / `headers` list the names
   * only: their values are keys and live in the secrets file, never here or in the library's Git.
   * `readOnly`: it only looks things up — the only kind a nightly replay arm is given.
   */
  mcp: z
    .object({
      servers: z
        .record(
          z.string(),
          z.object({
            description: z.string().default(""),
            command: z.string().optional(),
            args: z.array(z.string()).default([]),
            env: z.array(z.string()).default([]),
            url: z.string().optional(),
            headers: z.array(z.string()).default([]),
            readOnly: z.boolean().default(false),
          }),
        )
        .default({}),
    })
    .default(() => ({ servers: {} })),
  /**
   * The agents' own skill folders (src/context/skills/agent-skills.ts, docs/v2/context/agent-skills.md). `takeOver`
   * (off by default): every `everyMinutes` the skills other tools installed there move into the
   * library, grouped, and the folders keep only the omem guide and one hub per group that is on.
   * `extraDirs`: folders to take over besides the known agents' (taken from, never written to).
   * `autoOrganize` (on by default): skills that arrive, whose description changes, or the owner's
   * ungrouped skills once there are many, are handed to the skill-organizer role to group and file.
   */
  agentSkills: z
    .object({
      takeOver: z.boolean().default(false),
      everyMinutes: z.number().int().min(1).max(1440).default(10),
      extraDirs: z.array(z.string().min(1)).max(20).default([]),
      autoOrganize: z.boolean().default(true),
    })
    .prefault({}),
};
