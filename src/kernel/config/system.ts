import { z } from "zod";
import { telemetryGrant } from "../modules/plugins/telemetry/telemetry-schema.ts";
import { modulesSchema } from "../modules/switch.ts";
import { contextSchema } from "../modules/context-state.ts";
import { systemZone, validZone } from "../../core/util.ts";
import { databaseSchema } from "../db/sql-driver/config.ts";

export const workDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s => {
  const ms = Date.parse(s + "T00:00:00Z");
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}, "日期须为有效的 YYYY-MM-DD");
const workTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/, "时间须为 HH:mm，24:00 只能作结束时间");
const workRange = z.object({ from: workTime, to: workTime }).strict().refine(r => r.from < r.to, "开始时间须早于结束时间");
const workBreak = z.object({ from: workTime, to: workTime, name: z.string().trim().min(1).max(80).optional() }).strict().refine(r => r.from < r.to, "开始时间须早于结束时间");
const holidayUrl = z.string().max(2048).refine(s => {
  try { const u = new URL(s.replaceAll("{year}", "2026")); return /^https?:$/.test(u.protocol) && !u.username && !u.password; } catch { return false; }
}, "来源须为不带账号密码的 HTTP(S) 地址");
export const holidaySourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("json"), url: holidayUrl, format: z.enum(["holiday-cn", "list"]) }).strict().refine(s => s.format !== "holiday-cn" || s.url.includes("{year}"), "holiday-cn 地址须包含 {year}"),
  z.object({ kind: z.literal("ics"), url: holidayUrl }).strict(),
  z.object({ kind: z.literal("nager"), country: z.string().regex(/^[A-Z]{2}$/) }).strict(),
]);
export type HolidaySource = z.infer<typeof holidaySourceSchema>;
export const workCalendarSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), name: z.string().trim().min(1).max(80),
  timeZone: z.string().max(100).refine(validZone, "时区须为有效的 IANA 名称").optional(),
  days: z.array(z.number().int().min(1).max(7)).max(7).refine(ds => new Set(ds).size === ds.length, "星期不能重复"),
  hours: z.array(workRange).max(24), breaks: z.array(workBreak).max(24),
  holidays: z.object({ sources: z.array(holidaySourceSchema).max(10), add: z.array(workDateSchema).max(1000), remove: z.array(workDateSchema).max(1000) }).strict(),
}).strict();
export type WorkCalendar = z.infer<typeof workCalendarSchema>;
/** `preview.ports` read: `"4400-4419"` or one port; null when it is not a usable range (below 1024, reversed, over 1000 ports). */
export function parsePortRange(raw: string | undefined | null): { from: number; to: number } | null {
  const m = /^\s*(\d{1,5})(?:\s*-\s*(\d{1,5}))?\s*$/.exec(raw ?? "");
  if (!m) return null;
  const from = Number(m[1]), to = Number(m[2] ?? m[1]);
  if (from < 1024 || to > 65535 || to < from || to - from >= 1000) return null;
  return { from, to };
}

export function defaultWorkHours() {
  return { default: "duty", calendars: [
    { id: "duty", name: "值班时间", days: [1, 2, 3, 4, 5], hours: [{ from: "10:00", to: "21:00" }], breaks: [{ from: "12:00", to: "14:00", name: "午休" }, { from: "18:00", to: "19:00", name: "晚饭" }], holidays: { sources: [{ kind: "json" as const, url: "https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/{year}.json", format: "holiday-cn" as const }], add: [], remove: [] } },
    { id: "natural", name: "自然时间", days: [1, 2, 3, 4, 5, 6, 7], hours: [{ from: "00:00", to: "24:00" }], breaks: [], holidays: { sources: [], add: [], remove: [] } },
  ] };
}
export const workHoursSchema = z.object({ default: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), calendars: z.array(workCalendarSchema).min(1).max(10) }).strict().superRefine((w, ctx) => {
  if (new Set(w.calendars.map(c => c.id)).size !== w.calendars.length) ctx.addIssue({ code: "custom", path: ["calendars"], message: "口径 id 不能重复" });
  if (!w.calendars.some(c => c.id === w.default)) ctx.addIssue({ code: "custom", path: ["default"], message: "默认口径不存在" });
});

export const webSearchSchema = z.object({
  providers: z.array(z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), enabled: z.boolean().default(false),
    dailyCap: z.number().int().nonnegative().optional(), monthlyCap: z.number().int().nonnegative().optional() }).strict()).max(50)
    .refine(xs => new Set(xs.map(x => x.id)).size === xs.length, "提供方重复").default([]),
  order: z.object({ general: z.array(z.string()).max(50).default([]), code: z.array(z.string()).max(50).default([]),
    academic: z.array(z.string()).max(50).default([]), news: z.array(z.string()).max(50).default([]) }).default(() => ({ general: [], code: [], academic: [], news: [] })),
  blockTerms: z.array(z.string().trim().min(1).max(200)).max(200).default([]),
  members: z.enum(["off", "search", "all"]).default("search"),
  research: z.object({ perTaskUsd: z.number().nonnegative().default(1), monthlyUsd: z.number().nonnegative().default(10),
    geminiKeyRef: z.string().max(32).default(""),
    pollSeconds: z.number().int().min(5).max(300).default(15), timeoutMinutes: z.number().int().min(1).max(120).default(30) })
    .default(() => ({ perTaskUsd: 1, monthlyUsd: 10, geminiKeyRef: "", pollSeconds: 15, timeoutMinutes: 30 })),
}).strict();

export const systemFields = {
  database: databaseSchema,
  web: z.object({ search: webSearchSchema.default(() => webSearchSchema.parse({})) }).default(() => ({ search: webSearchSchema.parse({}) })),
  browserBridge: z.object({ timeoutSeconds: z.number().int().min(1).max(600).default(120) }).default({ timeoutSeconds: 120 }),
  /**
   * Listen address. All interfaces by default, so other devices can pair with this one;
   * requests from other machines need a token (see http.ts), requests from this machine
   * do not. "localhost" keeps it to this machine only.
   */
  host: z.string().default("0.0.0.0"),
  port: z.number().int().default(4317),
  /** Optional bearer token for the HTTP API; when set, even this machine needs it. */
  token: z.string().optional(),
  /**
   * Where the owner opens the web pages from elsewhere (another device, a Feishu card), e.g.
   * http://192.0.2.10:4317 or a reverse proxy. Links to pages (#/...) become absolute with it.
   */
  webUrl: z.string().optional(),
  /**
   * An HTTPS listener beside `port`, for browsers (src/kernel/http/secure.ts): they speak HTTP/2 over it,
   * one connection for all tabs instead of six per address. `cert` / `key`: paths (relative to the
   * data directory, or `~/…`); or `selfSigned` makes one with openssl in `<data>/tls/` for this
   * machine's names and addresses, `webUrl`'s host and `hosts` (browsers warn until it is trusted).
   * The plain port keeps serving everything else (agents, the CLI, paired devices).
   */
  https: z
    .object({
      port: z.number().int().min(0).max(65535).default(4443),
      cert: z.string().optional(),
      key: z.string().optional(),
      selfSigned: z.boolean().default(false),
      hosts: z.array(z.string()).default([]),
    })
    .optional(),
  /**
   * Read-only share links that messages sent outside omem (Feishu) use for what they cite
   * (core/shares.ts); they need `webUrl`. expiryDays 0: links do not expire (revoke them in settings).
   */
  /** Per-plugin choices of the owner that are not the plugin's own settings: the nav icon. */
  /** Plugins: the nav icon the owner chose, and the ones turned off (their code does not load). */
  plugins: z.object({ telemetry: z.record(z.string(), telemetryGrant).default({}), eventSpaces: z.record(z.string(), z.array(z.string())).default({}), icons: z.record(z.string(), z.string()).default({}), disabled: z.array(z.string()).default([]) }).default({ telemetry: {}, eventSpaces: {}, icons: {}, disabled: [] }),
  remoteGrants: z.object({ defaultHours: z.number().positive().max(8760).default(2), maxHours: z.number().positive().max(8760).default(24) }).default({ defaultHours: 2, maxHours: 24 }),
  shares: z.object({ expiryDays: z.number().int().min(0).max(3650).default(0) }).default({ expiryDays: 0 }),
  /**
   * Other people logging in (src/auth, docs/v2/kernel/multi-user.md). Off: the page asks for a token as
   * before. On: a browser on another machine gets the login page; this machine and paired devices
   * stay the owner without logging in, but a request that came through a reverse proxy is not this
   * machine. Every provider in `providers` can log in and create accounts (pending until approved,
   * per `signup`); once `primary` is set only it logs in, the others are for binding.
   */
  auth: z
    .object({
      enabled: z.boolean().default(false),
      providers: z.array(z.string()).default(["lark"]),
      primary: z.string().nullable().default(null),
      signup: z.record(z.string(), z.enum(["approve", "closed", "open"])).default({}),
      sessionDays: z.number().int().min(1).max(365).default(30),
      /** Platforms offered on the account page for connecting (plugin connectors); Feishu and the login providers always are. */
      connectors: z.array(z.string()).default([]),
    })
    .default({ enabled: false, providers: ["lark"], primary: null, signup: {}, sessionDays: 30, connectors: [] }),
  /**
   * The owner's time zone (IANA name): schedules, quiet hours, daily counts and every time shown in
   * the web pages and messages. Starts as the machine's own zone; a name this runtime does not know
   * falls back to it.
   */
  timezone: z.string().default(systemZone).transform((z) => (validZone(z) ? z : systemZone())),
  workHours: workHoursSchema.default(defaultWorkHours),
  /**
   * The owner's own slash commands (设置 → 系统 → 命令; agents/commands.ts `expandShortcut`): `/name rest`
   * becomes `text rest` before anything else reads it. The text may be another command (`/agy gemini-4-neon`)
   * or words for the assistant. Names are checked against the built-in commands, backends and groups when saved.
   */
  commands: z.object({
    shortcuts: z.array(z.object({
      name: z.string().trim().min(1).max(40).regex(/^[^/\s]+$/, "快捷命令名须是一个不带斜杠的词"),
      text: z.string().trim().min(1).max(4000),
      description: z.string().trim().max(200).optional(),
    })).max(200).default([]),
    /**
     * How loosely a command word is read (agents/ai-spec.ts). `bareModel`: what `/模型名` alone may be —
     * off; `exact` the whole id or name (/gemini-4-neon); `words` also its words in any order, letters and
     * digits apart (/neon4), each word of letters at least 3 long; `prefix` also a name a model's word
     * begins with (/opus, /deepseek). `typo`: a backend name one letter off is read as that backend.
     */
    match: z.object({
      bareModel: z.enum(["off", "exact", "words", "prefix"]).default("prefix"),
      typo: z.boolean().default(true),
    }).default({ bareModel: "prefix", typo: true }),
    /** A word several backends answer to (gemini, codex…): the backend it means, before the automatic order. */
    prefer: z.record(z.string(), z.string()).default({}),
  }).default({ shortcuts: [], match: { bareModel: "prefix", typo: true }, prefer: {} }),
  language: z.string().default("zh-CN"),
  /**
   * 后台任务（含唤醒、持续跟进、有人找你、规则与会议）同时最多: runs nobody waits on (ingest, wiki, dream…,
   * and conversation turns no person started). Each model's own limit is agents.capacity.
   */
  concurrency: z.number().int().min(1).max(32).default(2),
  /** 每人的对话（有人在等的回答）同时最多: turns a person waits on, per person (runs.ts isAnswer). */
  interactiveConcurrency: z.number().int().min(1).max(16).default(4),
  /** Web VS Code under /ide: the official `code serve-web` behind omem's own auth (src/adapters/remote/ide/ide-web.ts). */
  ide: z
    .object({
      web: z
        .object({
          command: z.string().optional(),
          /** Install the repo's own VS Code extension (vscode/) into it, kept at the repo's version (on unless false). */
          omemExtension: z.boolean().optional(),
          /** Seed its machine settings from Remote-SSH's (or the desktop VS Code's) on this machine when it has none (on unless false). */
          reuseSettings: z.boolean().optional(),
          /** Copy the extensions Remote-SSH (or the desktop VS Code) installed here that fit this platform and server, each once (off unless true). */
          reuseExtensions: z.boolean().optional(),
          /** Open a coding delegation's own folder (worktree or applied target) trusted, without VS Code's trust prompt (on unless false). */
          trustCodeFolders: z.boolean().optional(),
          /** Where omem fetches VS Code server builds itself (with progress, newer ones in the background); "off" leaves it to serve-web. */
          updateUrl: z.string().optional(),
        })
        .default({}),
    })
    .default({ web: {} }),
  /**
   * Previews of a delegation's workspace (docs/v2/loops/coding/preview.md): stopped after this long with no connection.
   * `port`: a separate listener that opens previews by path (`/pv/<id>/`) for members and key links; it
   * has no omem API, so a previewed page cannot use its viewer's omem login. Unset: that way is off.
   * `host`: the host name in the links (else the one the omem page was reached by); `url`: the whole
   * address in front of `/pv/` when a reverse proxy serves the port (https, no port number). Read at start.
   * `ports`: a range (`"4400-4419"`) from which each preview whose command does not set a base path gets a
   * port of its own that forwards from `/` (server/preview-direct.ts), for projects that do not take a base
   * path. Unset: off. Read at start.
   */
  preview: z.object({
    idleMinutes: z.number().int().min(1).max(24 * 60).default(30),
    port: z.number().int().min(1).max(65535).optional(),
    host: z.string().regex(/^[A-Za-z0-9.-]+$|^\[[0-9a-fA-F:]+\]$/, "只填主机名").optional(),
    url: z.string().url().optional(),
    ports: z.string().trim().regex(/^\d{1,5}(\s*-\s*\d{1,5})?$/, "填一段端口，如 4400-4419")
      .refine((v) => parsePortRange(v) !== null, "端口要在 1024–65535 之间，前小后大，最多 1000 个").optional(),
  }).default({ idleMinutes: 30 }),
  /** Built-in modules turned off on this instance (kernel/modules/switch.ts). */
  modules: modulesSchema,
  /**
   * Context kinds turned off on this instance while their modules stay on (kernel/modules/context-state.ts): read with
   * `modules.disabled` when the data directory is opened, into the same snapshot; a change takes a restart.
   */
  context: contextSchema,
  /** This instance among its peers (`omem peer`): defaults to the host name. */
  node: z.object({
    id: z.string().optional(),
    /**
     * `backup`: this instance only keeps copies of other devices and lends its agents to them (core/node-mode.ts):
     * no schedule but the backup, no background runs, no channels or background loops. Unset is `full`.
     * `relay`: paired-device forwarding only, with no worker or scheduler.
     */
    mode: z.enum(["full", "backup", "relay"]).optional(),
    acceptWork: z.enum(["off", "read", "write"]).optional(),
    acceptWorkFrom: z.record(z.string().regex(/^[0-9a-f]{16}$/), z.enum(["off", "read", "write"])).optional(),
  }).default({}),
  /**
   * Copies of other devices' data kept here by themselves (src/kernel/peers/peer-backup.ts): the device, the
   * data directory its data is pulled into (not this instance's own), how many hours apart, and what
   * besides the database. Looked at every twenty minutes; a device that is away is tried again then.
   */
  backups: z.array(z.object({ peer: z.string().min(1), to: z.string().min(1), everyHours: z.number().int().min(1).max(720).default(12), /** Once a day from this time on (HH:mm, the configured timezone) instead of every `everyHours`. */ at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(), parts: z.array(z.enum(["library", "files", "repos", "runs"])).default(["library", "files", "repos"]) })).default([]),
  /**
   * Compressing stored media (src/kernel/base/media/media.ts): how many ffmpeg run at once, and whether media
   * downloaded from now on is compressed by itself (with these settings) while ffmpeg is there.
   */
  media: z
    .object({
      concurrency: z.number().int().min(1).max(64).default(2),
      auto: z
        .object({
          enabled: z.boolean().default(false),
          types: z.array(z.enum(["image", "video", "audio"])).min(1).default(["image", "video", "audio"]),
          mode: z.enum(["lossless", "lossy"]).default("lossy"),
          quality: z.enum(["high", "medium", "low"]).default("medium"),
          maxSide: z.number().int().min(0).max(16384).default(0),
          minBytes: z.number().int().min(0).default(100 * 1024),
          deleteOriginals: z.boolean().default(true),
        })
        .default({ enabled: false, types: ["image", "video", "audio"], mode: "lossy", quality: "medium", maxSide: 0, minBytes: 100 * 1024, deleteOriginals: true }),
    })
    .default({ concurrency: 2, auto: { enabled: false, types: ["image", "video", "audio"], mode: "lossy", quality: "medium", maxSide: 0, minBytes: 100 * 1024, deleteOriginals: true } }),
  /**
   * Diagnostics of omem itself. `heapSampling`: the service samples where the V8 heap's live objects
   * were allocated, in process (node:inspector, no port), and saves the samples under
   * `<home>/cache/heap-sampling` (src/kernel/base/diagnostics/heap-sampling.ts). Read on every check, so turning it off
   * applies without a restart.
   */
  diag: z
    .object({ heapSampling: z.boolean().default(false) })
    .default({ heapSampling: false }),
};
