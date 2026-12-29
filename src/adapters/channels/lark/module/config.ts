// The Feishu module's instance settings (docs/v2/restructure/channels-config.md §2.4).
import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { capturePolicy } from "../../../../kernel/config/channels.ts";
import type { ModuleConfig } from "../../../../kernel/modules/manifest.ts";

export const DEFAULT_SIGNATURE = "（此消息由 AI 代发）";

const guestApprovalDefaults = { requireApproval: false, approvalMinutes: 30, approvalUses: 5 };
const defaultSecretEnv = "OMEM_LARK_APP_SECRET";

export const larkSectionSchema = z
  .object({
    enabled: z.boolean().default(false),
    replyClaim: z.enum(["legacy", "single"]).default("single"),
    appId: z.string().optional(),
    appSecretEnv: z.string().default(defaultSecretEnv),
    /**
     * The main bot's app has the web app ability (网页应用) with `<webUrl>/lark/` as its home page:
     * links to forms and pages in Feishu then open in its sidebar, signed in without a login page
     * (docs/v2/kernel/interactive-ui.md, “飞书网页应用入口”).
     */
    webApp: z.boolean().default(false),
    /** open_id of the owner; only the owner may command the bot. */
    ownerOpenId: z.string().optional(),
    defaultSpace: z.string().default("personal"),
    /**
     * More bots beside the main one (src/adapters/channels/lark/bot/lark-bots.ts), each answering as its own Agent
     * profile (`agent`; "assistant" = the main assistant role) in conversations of its own. They
     * answer the owner and users who @ them or talk to them one-to-one; captures, notifications,
     * cards and rules stay with the main bot. `ownerOpenId` is the owner in this app's id space
     * (open_ids differ per app). The secret lives in secrets/lark.json under its App ID.
     */
    bots: z
      .array(
        z.object({
          id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "id 用小写字母、数字和连字符"),
          appId: z.string().regex(/^cli_[A-Za-z0-9]+$/),
          agent: z.string().min(1).default("assistant"),
          enabled: z.boolean().default(true),
          ownerOpenId: z.string().optional(),
          /** Whose assistant this bot is (src/loops/chat/assistants.ts): a member's runs as that member; left out, the owner's. `ownerOpenId` is then that person's id in this app. */
          userId: z.string().max(64).optional(),
          /** What the assistant is called and what it is for (shown to the other bots and on the node's card). */
          name: z.string().max(40).optional(),
          description: z.string().max(200).optional(),
          /** Turns a day in this bot's conversations; past it the sender is told to come back tomorrow. */
          dailyRuns: z.number().int().min(1).max(100000).optional(),
        }),
      )
      .default([])
      .refine((bots) => new Set(bots.map((b) => b.id)).size === bots.length, "机器人 id 不能重复"),
    /** Bots @-ing one another in a chat: at most this many hand-offs in a row before a person speaks again. */
    botRelay: z.number().int().min(0).max(20).default(4),
    /** Watched groups: the decision model screens each batch before the handler runs (channels/lark-watch.ts prefilterBatch); a watch may say otherwise. */
    watchPrefilter: z.boolean().default(true),
    /** Reading the owner's own Feishu (lark-cli, user identity, read-only). */
    capture: z
      .object({
        /** all: every chat with new messages (minus excluded); subscribed: only chosen chats; off. */
        mode: z.enum(["all", "subscribed", "off"]).default("subscribed"),
        exclude: z.array(z.string()).default([]),
        /** Space for captured chats without their own mapping. */
        space: z.string().default("personal"),
        /** First read of a chat goes back this far. */
        lookbackHours: z.number().default(72),
        /** Stop scanning after this many chats in a row without anything new (chats come most-recent first). */
        quietStop: z.number().int().default(8),
        maxChats: z.number().int().default(300),
        /** Download images/files in messages and import them; import Feishu docs linked in messages. */
        attachments: z.boolean().default(true),
        docs: z.boolean().default(true),
        /** Docs (docx, old docs, wiki) the owner opened in the last `recentDocsDays`, read before the chats; each once, updates by the docs check. */
        recentDocs: z.boolean().default(true),
        recentDocsDays: z.number().int().min(1).max(90).default(7),
        /** Feishu docs: videos/attachments up to this size are downloaded (images and whiteboards always). */
        docMediaMaxMB: z.number().min(0).default(100),
        /** Feishu docs: levels of linked docs imported along with a doc (0 = none), at most docMaxLinked per doc. */
        docLinkDepth: z.number().int().min(0).max(5).default(2),
        docMaxLinked: z.number().int().min(0).default(30),
        /**
         * Wiki pages: their child nodes in the knowledge base count as links of the same level (at most
         * docWikiChildren per page). One import reads at most docMaxPerImport docs in all (links, children,
         * their links); bigger trees go through a wiki crawl (lark-wiki-crawl.ts), batch by batch.
         */
        docWikiChildren: z.number().int().min(0).default(50),
        docMaxPerImport: z.number().int().min(1).default(100),
        /** A wiki crawl reads at most this many docs unless told otherwise. */
        wikiCrawlMaxDocs: z.number().int().min(1).default(2000),
        /** Linked docs that could not be read: retried every docRetryHours, at most docRetryMax times, then given up quietly. */
        docRetryHours: z.number().min(1).default(6),
        docRetryMax: z.number().int().min(0).default(3),
        /** Update checks: a doc is checked once at each of these many days after its last edit; never after the last one. */
        docRecheckDays: z.array(z.number().positive()).default([7, 30, 90, 180, 365]),
        calendar: z.boolean().default(true),
        minutes: z.boolean().default(true),
        /**
         * What happens to new messages by kind of chat (a chat's own setting wins):
         * ingest = keep and let the ingest role turn them into memories/items;
         * involved = keep, and ingest only batches where the owner speaks, is @-mentioned or
         *   replies in the topic; store = keep searchable, never ingest; skip = do not read.
         * p2p = one-to-one with a person, bot = one-to-one with a bot/app (notifications),
         * group = regular group, topic = topic group, muted = any chat set to do-not-disturb.
         * omem's own bot chat is never captured.
         */
        policies: z
          .object({
            p2p: capturePolicy.default("ingest"),
            bot: capturePolicy.default("store"),
            group: capturePolicy.default("involved"),
            topic: capturePolicy.default("involved"),
            muted: capturePolicy.default("skip"),
          })
          .default({ p2p: "ingest", bot: "store", group: "involved", topic: "involved", muted: "skip" }),
        /**
         * History before the first read: chats captured for the first time whose policy is in
         * `policies` get `days` of history (0 = none), a few pages per poll, into monthly archive
         * sources. Any chat can be backfilled on request (web, set_lark_backfill).
         */
        backfill: z
          .object({
            days: z.number().int().min(0).default(30),
            policies: z.array(capturePolicy).default(["ingest"]),
            /** History pages fetched per minute, all chats together (one page is 50 messages). */
            pagesPerMinute: z.number().int().min(1).max(300).default(20),
            /** Chats read at the same time. */
            concurrency: z.number().int().min(1).max(8).default(2),
          })
          .default({ days: 30, policies: ["ingest"], pagesPerMinute: 20, concurrency: 2 }),
      })
      .default({
        mode: "subscribed",
        exclude: [],
        space: "personal",
        lookbackHours: 72,
        quietStop: 8,
        maxChats: 300,
        attachments: true,
        docs: true,
        recentDocs: true,
        recentDocsDays: 7,
        docMediaMaxMB: 100,
        docLinkDepth: 2,
        docMaxLinked: 30,
        docWikiChildren: 50,
        docMaxPerImport: 100,
        wikiCrawlMaxDocs: 2000,
        docRetryHours: 6,
        docRetryMax: 3,
        docRecheckDays: [7, 30, 90, 180, 365],
        calendar: true,
        minutes: true,
        policies: { p2p: "ingest", bot: "store", group: "involved", topic: "involved", muted: "skip" },
        backfill: { days: 30, policies: ["ingest"], pagesPerMinute: 20, concurrency: 2 },
      }),
    /**
     * People who are not users @-ing the bot in a group (or writing to it one-to-one when `p2p`),
     * and other bots @-ing it: the gatekeeper role decides whether to answer, refuse or ignore,
     * and the guest role answers with read tools only, in the group's space (never a personal
     * one) and `spaces`. Off: they get nothing, as before.
     */
    guests: z
      .object({
        enabled: z.boolean().default(false),
        p2p: z.boolean().default(false),
        requireApproval: z.boolean().default(guestApprovalDefaults.requireApproval),
        approvalMinutes: z.number().int().positive().default(guestApprovalDefaults.approvalMinutes),
        approvalUses: z.number().int().positive().default(guestApprovalDefaults.approvalUses),
        spaces: z.array(z.string()).default([]),
        perHour: z.number().int().min(1).max(200).default(20),
        /**
         * In a group the owner is in: guest = as anywhere else (gatekeeper, then the guest role);
         * gated = the gatekeeper checks, then the assistant answers as in the owner's own chats;
         * free = the assistant answers right away.
         */
        ownerPresent: z.enum(["guest", "gated", "free"]).default("guest"),
        /**
         * 完全访问 for runs answering guests (the guest role, and the assistant's turns that answer
         * a guest when ownerPresent is gated / free): commands outside the backend's sandbox, no approvals.
         */
        fullAccess: z.boolean().default(false),
      })
      .default({ enabled: false, p2p: false, ...guestApprovalDefaults, spaces: [], perHour: 20, ownerPresent: "guest", fullAccess: false }),
    /**
     * Commands the owner types in a one-to-one chat with someone (read with lark-cli once a
     * minute): `ai` has the assistant handle it and answer there as the owner, signed; `group`
     * makes a group of the owner, that person and the bot, where the bot carries on.
     */
    commands: z
      .object({
        enabled: z.boolean().default(false),
        ai: z.string().min(1).default("/ai"),
        group: z.string().min(1).default("/ai拉群"),
        signature: z.string().default(DEFAULT_SIGNATURE),
        context: z.number().int().min(1).max(100).default(30),
        /** How `/ai` sends as the owner: lark-cli's user identity, or a one-off Doubao session (channels/doubao-send.ts). */
        signedVia: z.enum(["lark-cli", "doubao"]).default("lark-cli"),
      })
      .default({ enabled: false, ai: "/ai", group: "/ai拉群", signature: DEFAULT_SIGNATURE, context: 30, signedVia: "lark-cli" }),
    /**
     * Adding members to the owner's groups as the owner (`lark_invite`, src/adapters/channels/lark/identity/lark-invite.ts):
     * people always wait for the owner's OK; bots omem knows by name join directly unless `botApproval`.
     */
    invite: z
      .object({
        botApproval: z.boolean().default(false),
      })
      .default({ botApproval: false }),
    /**
     * Knowledge bases the owner can see (src/adapters/channels/lark/docs/lark-knowledge.ts, read-only): discovered weekly,
     * sorted into spaces by the kb-scout role along `direction` (the owner's words), and read a little
     * every night: `dailyDocs` docs in all, shared by the mapped ones by priority. `autoApply`: the
     * scout's map/ignore proposals take effect in safe mode, creates too in all; off waits for the owner.
     * `origin`: host of the doc links (e.g. https://tenant.larkoffice.com); by default the one most
     * captured docs use.
     *
     * Reading and digesting keep their own pace. `readMode` nightly reads `dailyDocs` with the
     * nightly task; steady reads `steady.docs` every `steady.minutes` all day and the nightly task
     * reads nothing. What was read waits (searchable, not digested) until the nightly task hands
     * `digestDocs` of it to understanding (unset: as many as `dailyDocs`; 0: only when the owner asks).
     */
    knowledge: z
      .object({
        direction: z.string().max(4000).default(""),
        autoApply: z.preprocess((v) => v === true ? "all" : v === false ? "off" : v, z.enum(["off", "safe", "all"]).default("safe")),
        dailyDocs: z.number().int().min(0).max(2000).default(30),
        readMode: z.enum(["nightly", "steady"]).default("nightly"),
        steady: z.object({ minutes: z.number().int().min(1).max(1440).default(5), docs: z.number().int().min(1).max(200).default(1) }).default({ minutes: 5, docs: 1 }),
        digestDocs: z.number().int().min(0).max(5000).optional(),
        origin: z.string().url().optional(),
      })
      .default({ direction: "", autoApply: "safe", dailyDocs: 30, readMode: "nightly", steady: { minutes: 5, docs: 1 } }),
  })
  .default({
    enabled: false,
    replyClaim: "single",
    appSecretEnv: defaultSecretEnv,
    webApp: false,
    defaultSpace: "personal",
    bots: [],
    botRelay: 4,
    watchPrefilter: true,
    capture: {
      mode: "subscribed",
      exclude: [],
      space: "personal",
      lookbackHours: 72,
      quietStop: 8,
      maxChats: 300,
      attachments: true,
      docs: true,
      recentDocs: true,
      recentDocsDays: 7,
      docMediaMaxMB: 100,
      docLinkDepth: 2,
      docMaxLinked: 30,
      docWikiChildren: 50,
      docMaxPerImport: 100,
      wikiCrawlMaxDocs: 2000,
      docRetryHours: 6,
      docRetryMax: 3,
      docRecheckDays: [7, 30, 90, 180, 365],
      calendar: true,
      minutes: true,
      policies: { p2p: "ingest", bot: "store", group: "involved", topic: "involved", muted: "skip" },
      backfill: { days: 30, policies: ["ingest"], pagesPerMinute: 20, concurrency: 2 },
    },
    guests: { enabled: false, p2p: false, ...guestApprovalDefaults, spaces: [], perHour: 20, ownerPresent: "guest", fullAccess: false },
    commands: { enabled: false, ai: "/ai", group: "/ai拉群", signature: DEFAULT_SIGNATURE, context: 30, signedVia: "lark-cli" },
    invite: { botApproval: false },
    knowledge: { direction: "", autoApply: "safe", dailyDocs: 30, readMode: "nightly", steady: { minutes: 5, docs: 1 } },
  });

export const larkConfigSchema = larkSectionSchema.unwrap();
export type LarkConfig = z.infer<typeof larkConfigSchema>;
const configs = new WeakSet<LarkConfig>();

/**
 * The `lark` section as Feishu code reads it: parsed once per stored section (defaults filled in), then that same
 * object stays in the settings, writable in place and not checked again (a binding being set up may hold
 * duplicate bot ids the schema refuses). Readable with the module off: a member's Feishu connection is still
 * read then.
 */
export function larkConfig(app: Pick<App, "config">): LarkConfig {
  const config = app.config as Record<string, unknown>;
  const raw = config.lark as LarkConfig | undefined;
  if (raw && configs.has(raw)) return raw;
  const parsed = larkSectionSchema.parse(raw);
  configs.add(parsed);
  config.lark = parsed;
  return parsed;
}

export const larkModuleConfig = {
  schema: larkConfigSchema,
  section: "channels",
  fields: {
    appId: { owner: true },
    appSecretEnv: { owner: true },
    ownerOpenId: { owner: true },
    replyClaim: { owner: true },
    bots: { owner: true },
    capture: { section: "knowledge", owner: true },
    knowledge: { section: "knowledge", owner: true },
    commands: { section: "assistant", owner: true, public: true },
    guests: { section: "assistant", owner: true, public: true },
    invite: { section: "assistant", owner: true, public: true },
    defaultSpace: { owner: true, public: true },
  },
  secretEnvKeys: [{ key: "appSecretEnv", defaultName: defaultSecretEnv }],
  secretEnvLiterals: ["LARKSUITE_CLI_APP_SECRET"],
} satisfies ModuleConfig<typeof larkConfigSchema>;
