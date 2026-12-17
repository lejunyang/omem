import { z } from "zod";

/** Feishu emoji_type names by what they say about an answer (checked against real events; `feedback.emoji`). */
export const DEFAULT_FEEDBACK_EMOJI = {
  positive: ["THUMBSUP", "APPLAUSE", "PRAISE", "AWESOMEN", "FINGERHEART", "HEART", "MUSCLE", "Fire", "HUNDRED", "100", "LGTM"],
  negative: ["ThumbsDown", "CrossMark", "FACEPALM", "SPEECHLESS", "WHAT", "DIZZY", "ERROR"],
  ack: ["OK", "DONE", "Get", "CheckMark", "JIAYI", "OnIt", "Yes"],
};

/**
 * What a message sent as the owner ends with (`lark.commands.signature`): the default of the field, of `commands`
 * and of the whole `lark` section. Defined here only while the Feishu schema is in the core; it moves into the
 * module with the schema (docs/v2/restructure/channels-config.md 2.4). Feishu code takes it from its module/config.ts.
 */
export const DEFAULT_SIGNATURE = "（此消息由 AI 代发）";

export const capturePolicy = z.enum(["ingest", "involved", "store", "skip"]);
export type CapturePolicy = z.infer<typeof capturePolicy>;

const outletSetting = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/),
  minUrgency: z.enum(["later", "normal", "urgent"]).default("later"),
  askKinds: z.array(z.string().min(1).max(100)).max(64).default(["question"]),
}).strict();
export const outletSettings = z.array(outletSetting).max(64).refine(xs => new Set(xs.map(x => x.id)).size === xs.length, "出口重复");

export const channelsFields = {
  lark: z
    .object({
      enabled: z.boolean().default(false),
      appId: z.string().optional(),
      appSecretEnv: z.string().default("OMEM_LARK_APP_SECRET"),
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
        .default({ enabled: false, p2p: false, spaces: [], perHour: 20, ownerPresent: "guest", fullAccess: false }),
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
      appSecretEnv: "OMEM_LARK_APP_SECRET",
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
      guests: { enabled: false, p2p: false, spaces: [], perHour: 20, ownerPresent: "guest", fullAccess: false },
      commands: { enabled: false, ai: "/ai", group: "/ai拉群", signature: DEFAULT_SIGNATURE, context: 30, signedVia: "lark-cli" },
      invite: { botApproval: false },
      knowledge: { direction: "", autoApply: "safe", dailyDocs: 30, readMode: "nightly", steady: { minutes: 5, docs: 1 } },
    }),
  telegram: z
    .object({
      enabled: z.boolean().default(false),
      tokenEnv: z.string().default("OMEM_TELEGRAM_TOKEN"),
      ownerChatId: z.string().optional(),
      defaultSpace: z.string().default("personal"),
    })
    .default({ enabled: false, tokenEnv: "OMEM_TELEGRAM_TOKEN", defaultSpace: "personal" }),
  /**
   * 有人找你 (src/loops/mentions/mentions.ts, docs/v2/loops/mentions.md): someone @-ing the owner in a group, or
   * writing to them one-to-one (`p2p`), on any chat channel — for what no rule took. Free checks first
   * (after `delayMinutes`: read, reacted, answered, or a watch already on it); then one small judgement
   * (the mention-triage role, on the decision model; `noDecision` without one): ignore, a short
   * reminder, or handle — the main assistant (or an Agent 档案) reads up and tells the owner, the short
   * reminder going out when it fails or runs past `timeoutMinutes`. `guidance`: the owner's words for
   * the triage. `perDay`: triages and handlings a day, past which the short reminder goes out.
   * `firstLook` (帮你回复, docs/v2/loops/first-look.md): before a handling, the fast first look (role first-look,
   * the cheap tier) tries to answer within its budget. An answer reaches the owner as the reminder with the
   * reply drafted under it, a question for the owner as a reminder, nothing to say as nothing; only what it
   * cannot answer goes on to the handling, with what it found. It counts as the handling it may replace.
   * `reply.<channel>`: whether the handler may answer the asker there — off, a draft the owner sends
   * with one click, or auto (only when the triage also found it can move on alone). On Feishu a private
   * chat is answered in a group of the owner, them and the bot (`p2pVia: group`) or as the owner, signed
   * (`signedVia`: lark-cli, or Doubao where the tenant keeps lark-cli from sending private messages).
   */
  mentions: z
    .object({
      enabled: z.boolean().default(true),
      p2p: z.boolean().default(true),
      delayMinutes: z.number().int().min(0).max(240).default(3),
      /** Which of the owner's own signals mean they have it already: read, an emoji reaction, a reply after it. */
      skipWhen: z.object({ read: z.boolean().default(true), reacted: z.boolean().default(true), replied: z.boolean().default(true) }).default({ read: true, reacted: true, replied: true }),
      timeoutMinutes: z.number().int().min(1).max(60).default(10),
      guidance: z.string().max(4000).default(""),
      noDecision: z.enum(["general", "notify", "handle"]).default("general"),
      perDay: z.object({ triage: z.number().int().min(0).max(1000).default(80), handle: z.number().int().min(0).max(10000).default(1000) }).default({ triage: 80, handle: 1000 }),
      firstLook: z.boolean().default(false),
      /** Where the reminder of a group mention goes: that group, as a card only the owner sees (falls back to the private chat when it cannot be sent there), or the private chat with the bot. */
      to: z.enum(["ephemeral", "dm"]).default("ephemeral"),
      reply: z
        .object({
          lark: z
            .object({
              group: z.enum(["off", "draft", "auto"]).default("off"),
              p2p: z.enum(["off", "draft", "auto"]).default("off"),
              p2pVia: z.enum(["group", "signed"]).default("group"),
              /** `signed` goes out as the owner through lark-cli, or through a one-off Doubao session where lark-cli may not send (channels/doubao-send.ts). */
              signedVia: z.enum(["lark-cli", "doubao"]).default("lark-cli"),
            })
            .default({ group: "off", p2p: "off", p2pVia: "group", signedVia: "lark-cli" }),
          /**
           * After this many drafts in a row sent exactly as drafted (per kind of chat), the owner is asked
           * once whether such replies may go out by themselves (mentions/reply-ladder.ts); 0: never asked.
           * Absent = 10.
           */
          promoteAfter: z.number().int().min(0).max(100).optional(),
        })
        .default({ lark: { group: "off", p2p: "off", p2pVia: "group", signedVia: "lark-cli" } }),
    })
    .default({ enabled: true, p2p: true, delayMinutes: 3, skipWhen: { read: true, reacted: true, replied: true }, timeoutMinutes: 10, guidance: "", noDecision: "general", perDay: { triage: 80, handle: 1000 }, firstLook: false, to: "ephemeral", reply: { lark: { group: "off", p2p: "off", p2pVia: "group", signedVia: "lark-cli" } } }),
  /**
   * When omem may push to chat channels. Defaults:
   * - quiet hours: nothing outside urgent/overdue 22:00–09:00 local;
   * - onlyUnread: when the triggering Feishu message is known to be read by the owner, skip it;
   * - firstNudgeDelayMinutes: grace period for a normal, non-overdue item's first
   *   nudge — give the owner time to handle it in their own rhythm; urgent/overdue/scheduled bypass.
   */
  notify: z
    .object({
      outlets: z.record(z.string(), outletSettings).default({}),
      outletAskGrants: z.record(z.string(), z.record(z.string(), z.array(z.string()))).default({}),
      onlyUnread: z.boolean().default(true),
      learnFromReactions: z.boolean().default(true),
      firstNudgeDelayMinutes: z.number().int().min(0).default(30),
      quietStart: z.number().int().min(0).max(23).default(22),
      quietEnd: z.number().int().min(0).max(23).default(9),
      /** When what was sent as `later` (nothing to do now: finished background work, reports) goes out together, HH:mm on the server's clock; empty = at once, like normal ones. */
      laterTimes: z.array(z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/)).max(12).default(["09:30", "13:30", "18:30"]),
      /**
       * One card in the morning (items/today.ts): the lines' next steps, what waits on the owner, what the
       * night's work proposed. Off: the next-step card, the item digest and the nightly line proposals go out
       * on their own, at their own times. `at` is HH:mm in `timezone`.
       */
      today: z.object({ enabled: z.boolean().default(true), at: z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/).default("09:30") }).default({ enabled: true, at: "09:30" }),
      /**
       * Item notices the assistant starts by itself (整理, the patrol, an item's follow-up and wrap-up,
       * flows, the item digest; core/item-push.ts): whether they reach the owner's own Feishu. Off: kept on
       * the web list only. The members' switch is `members.assist` (`push`); a file from before keeps its
       * `members` / `people` there (moveOldSettings). Owner only.
       */
      itemPush: z.object({ owner: z.boolean().default(true) }).default(() => ({ owner: true })),
    })
    .default(() => ({ outlets: {}, outletAskGrants: {}, onlyUnread: true, learnFromReactions: true, firstNudgeDelayMinutes: 30, quietStart: 22, quietEnd: 9, laterTimes: ["09:30", "13:30", "18:30"], today: { enabled: true, at: "09:30" }, itemPush: { owner: true } })),
  /**
   * The fast path (docs/v2/loops/first-look.md): where a first look's message goes when a rule action or a
   * 关注 does not say — the triggering chat, the owning user's private chat with the bot, or a card in
   * the group only that user sees (falls back to the private chat when it cannot be sent).
   */
  firstLook: z
    .object({ to: z.enum(["chat", "dm", "ephemeral"]).default("dm") })
    .default({ to: "dm" }),
  /**
   * Reactions on what the bots sent (src/adapters/channels/lark/cards/lark-feedback.ts). Feishu emoji_type names, matched
   * without case; anything not listed is neutral. Acknowledgements (OK, DONE, +1…) say "received", not
   * "good": they are kept apart and do not count as quality.
   */
  feedback: z
    .object({
      emoji: z
        .object({
          positive: z.array(z.string()).default(DEFAULT_FEEDBACK_EMOJI.positive),
          negative: z.array(z.string()).default(DEFAULT_FEEDBACK_EMOJI.negative),
          ack: z.array(z.string()).default(DEFAULT_FEEDBACK_EMOJI.ack),
        })
        .default(DEFAULT_FEEDBACK_EMOJI),
    })
    .default({ emoji: DEFAULT_FEEDBACK_EMOJI }),
  /** OneBot v11 forward WebSocket: QQ (NapCat / LLOneBot / Lagrange) and compatible WeChat bridges. */
  onebot: z
    .object({
      enabled: z.boolean().default(false),
      name: z.string().default("QQ"),
      url: z.string().optional(),
      tokenEnv: z.string().optional(),
      ownerUserId: z.string().optional(),
      defaultSpace: z.string().default("personal"),
      groupSpaces: z.record(z.string(), z.string()).default({}),
    })
    .default({ enabled: false, name: "QQ", defaultSpace: "personal", groupSpaces: {} }),
};
