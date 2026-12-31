import type { z } from "zod";
import type { App } from "../../../core/app.ts";
import type { PluginStore } from "./store.ts";
export type { CloudIdentity } from "../../../../packages/plugin-sdk/cloud-identity.ts";
import type { PluginArtifact, PluginArtifactInput } from "../../../../packages/plugin-sdk/objects.ts";
export type { PluginArtifact, PluginArtifactInput };

export type { PluginStore };

/**
 * What a plugin's server.ts sees (docs/v2/plugins.md). It default-exports `register(api)`;
 * imports from the host are type-only, everything it uses comes through `api` and `ctx`.
 */
/** open: waiting for the owner; submitted: handed in; shown: display only (a chart), nothing to hand in. */
export type BlockStatus = "open" | "submitted" | "shown";
export type PluginBlockState = { id: string; kind: string; data: any; status: BlockStatus; answers: Record<string, unknown> | null; result: any; conversationId: string; createdAt: string };

/** The owner's settings for a plugin, as the manifest declares them (strings, numbers, booleans). */
export type PluginSettings = Record<string, string | number | boolean | string[]>;
/** Messages from a plugin's platform enter the same inbox as built-in chat channels. */
export type PluginChannelMessage = { chatId: string; topicId?: string; isGroup: boolean; senderId: string; text: string; messageId?: string; addressed?: boolean };
export type PluginChannel = {
  id: string;
  label: string;
  send(to: { chatId: string; topicId?: string }, text: string): Promise<void>;
  maxLength: number;
  owner?: (settings: PluginSettings) => string | number | boolean | undefined;
  /** Called once when the host stops the channel (plugin turned off, trust withdrawn, reloaded): close the listener, timers and sockets the plugin opened itself. */
  close?: () => void | Promise<void>;
};

export type PluginSaved = { id: string; created: boolean; changed: boolean; space: string };
export type PluginContext = {
  app: App;
  plugin: string;
  userId: string;
  spaceId: string;
  runId: string | null;
  /** The plugin session the call belongs to, if any. */
  conversationId: string | null;
  actor: "agent" | "user";
  /** Record a namespaced flow signal; no event is triggered. */
  emit(signal: PluginSignal): Promise<void>;
  /** This plugin's records for this user. */
  store: PluginStore;
  /** The owner's settings for this plugin, defaults filled in. */
  settings(): PluginSettings;
  /**
   * Save some of this user's values of this plugin's settings (the ones `settings()` reads), checked
   * against the manifest's fields like 设置 → 插件; null clears a value back to its default. Returns the
   * values after the change. For a tool that edits its own lists when the person asks in a conversation.
   */
  saveSettings(patch: Record<string, unknown>): Promise<PluginSettings>;
  /**
   * In an owner's rule run that may act as members (rules/run-as.ts): the rule, whether any member may
   * be used (`anyone`), who the run acts as now, and each person listed or asked so far with their state
   * as act_as judges it (`usable`) and their Feishu open_id of omem's bot. Null in any other call.
   * When the action works for the member (`forMember`), after act_as the call's `userId` is that member.
   */
  runAs(): Promise<import("../../../loops/rules/run-as.ts").RunAsView | null>;
  /** Resolve source metadata in the material spaces this user granted to this call. */
  materialSources(ids: string[]): Map<string, { title: string; lines: number }> | Promise<Map<string, { title: string; lines: number }>>;
  /** One of this plugin's blocks for this user (null when missing or someone else's). */
  block(id: string): PluginBlockState | null | Promise<PluginBlockState | null>;
  /** Replace a block's result (after grading the open questions, say); the page refreshes. */
  setBlockResult(id: string, result: unknown): unknown;
  /** Put a block in one of this user's sessions of this plugin without an agent turn (drawn from a question bank, say). */
  present(kind: string, data: unknown, conversationId: string): string | Promise<string>;
  /**
   * This user's connection to a platform (docs/v2/kernel/multi-user.md, “插件扩展”), or null when they have not
   * connected it. `fetch` goes to the provider's `apiBase` only, with their token; the plugin never sees it.
   */
  connection(provider: string): Promise<PluginConnection | null>;
  /**
   * Keep something as a source (a page, a message thread, a ticket from a connected platform), in a
   * space this call may write (the run's own by default). Tool calls only; the same uri updates it.
   * Await it: a plugin may have to look at it first (`api.materialFilter`), and may say not to keep it, which throws.
   */
  saveSource?(input: PluginSourceInput): PluginSaved | Promise<PluginSaved>;
  /**
   * Keep an image or other bytes (a rendered frame, an export), at most 20 MB: on this call's run as
   * one of its artifacts (src/kernel/agent/run/artifacts.ts), or, with no run, as a stored file of this person
   * (src/kernel/agent/run/attachments.ts). Tool calls only.
   */
  saveArtifact?(input: PluginArtifactInput): Promise<PluginArtifact>;
  /**
   * Keep a page probe (packages/plugin-sdk/probe.ts `Probe`, such as a Figma frame read as a page tree)
   * for the interface checks (the design module's probe or baseline), in this call's space and run.
   * Returns its handle. Tool calls only; at most 5 MB as JSON. Not given while no module keeps probes.
   */
  saveProbe?(probe: import("../../../../packages/plugin-sdk/probe.ts").Probe): Promise<{ id: string; space: string }>;
  /** This person's watches: things on a connected platform kept in sync as sources (src/kernel/modules/plugins/catalog/platforms.ts). Tool calls only. */
  watches?: {
    add(input: { provider: string; kind: string; target: string; title?: string; space?: string }): PlatformWatch | Promise<PlatformWatch>;
    remove(id: string): boolean | Promise<boolean>;
    list(provider?: string): PlatformWatch[] | Promise<PlatformWatch[]>;
  };
  /**
   * The call needs more access than this person's connection gives (a scope, an organization's
   * approval): tell them (a notice with a link that fixes it) and get the words for the agent — who
   * was told, the link, that the conversation goes on by itself once they authorize. Tool calls in
   * omem's process only (an isolated plugin has none).
   */
  needAccess?(need: AccessNeed): string | Promise<string>;
  /**
   * A credential plugin's tool (`permissions.credential`): the caller's login of one of this plugin's own
   * credentials (`id` as registered with api.credential), as its callbacks see it with a read-only secret,
   * for a tool that acts with that login (an access request, say) or an object being read. Null when they have
   * no usable login of it; the caller then says so instead of acting. In omem's process only.
   */
  credential?(id: string): import("../../../../packages/plugin-sdk/credential.ts").CredentialContext | null;
};

/** What a reader makes of one thing on a platform: its text as a source. */
/** `id`: the thing's own id when it was asked for by a link or another form, so a source is kept once. */
export type PlatformDoc = { title: string; text: string; url?: string; updatedAt?: string; kind?: "doc" | "chat"; id?: string };
/**
 * One kind of thing on a platform (a Figma file, a Notion page, a GitHub repository's issues). `read`
 * turns one into a source; a container has `changes`: what in it changed since `cursor` (oldest
 * first, as things `read` by their own kind, each with the cursor just past it when it has one), and the
 * cursor to continue from next time. `gone`: things it no longer holds (a Figma file kept whole before
 * its pages were kept one by one), whose sources in the watch's space are removed (with a tombstone)
 * once the items were kept. An item that is itself a container (a file in a watched project) is
 * kept by what it holds.
 */
export type PlatformReader = {
  kind: string;
  label: string;
  /** What the id is and where to find it, for the agent and the person. */
  id: string;
  read?(c: PluginConnection, id: string): Promise<PlatformDoc | null>;
  changes?(c: PluginConnection, id: string, cursor: string | null): Promise<{ items: { kind: string; id: string; cursor?: string }[]; cursor: string | null; gone?: { kind: string; id: string }[] }>;
};
/**
 * A platform pack (docs/v2/adapters/connectors.md): what a connected platform can do beyond its authorization.
 * `provider` is the connector it builds on (`connect-figma`); `features` replace the connector's, each
 * asking for its own scopes; readers turn the platform's things into sources and keep watches in sync.
 */
export type PluginPlatform = {
  provider: string;
  features?: import("../../identity/features.ts").Feature[];
  readers: PlatformReader[];
  /** How often a watch is brought up to date (minutes, default 60). */
  syncMinutes?: number;
  /** A few lines for the agent: how to find ids, what each reader gives. */
  guide?: string;
  /**
   * People may share their connection with members (src/kernel/identity/connections/connection-sharing.ts): a member who has
   * not connected the platform uses it through `ctx.connection()`, which then says so (`shared`).
   */
  shareable?: boolean;
};
export type PlatformWatch = { id: string; provider: string; kind: string; target: string; title: string; spaceId: string; lastRunAt: string | null; lastError: string | null };

/** `uri`: the platform's own stable address of the thing (`notion:page/<id>`), so a later capture updates it instead of adding another. */
export type PluginSourceInput = { space?: string; kind?: "doc" | "chat" | "web" | "note"; uri: string; title: string; text: string; meta?: Record<string, unknown> };

/**
 * `features`: what the connection's owner granted and has not turned off in omem.
 * `base`: where its calls go (the provider's apiBase), null when the owner has not set it up.
 * `shared`: the caller has not connected the platform and this is someone else's connection shared with
 * them; the platform sees its owner, so what is written for the caller should say who asked for it.
 */
export type PluginConnection = { account: string; scopes: string[]; features?: string[]; base: string | null; fetch(path: string, init?: RequestInit): Promise<Response>; shared?: PluginSharedConnection };
export type { PluginSharedConnection } from "../../../../packages/plugin-sdk/objects.ts";
import type { PluginSharedConnection } from "../../../../packages/plugin-sdk/objects.ts";

export type PluginSignal = { kind: string; keys: Record<string, unknown>; payload?: unknown };
/**
 * `revision`: the plugin's own mark of “something changed” that is not a status (head commit plus
 * comment count, say); when it moves while the status stays, omem records `object.<kind>.updated`.
 * `note`: what changed this time, in a line (shown on the item's timeline).
 */
export type PluginObjectState = import("../../../../packages/plugin-sdk/objects.ts").PluginObjectState;
export type { PluginAssessFacts, PluginObjectFacts, PluginObjectRead, PluginObjectSignal, PluginPerson, PluginWorkflow } from "../../../../packages/plugin-sdk/objects.ts";
export type * from "../../../../packages/plugin-sdk/hook.ts";
/** What the host does next: read these objects again (kind without the plugin prefix is its own), record these signals. */
export type PluginHookResult = { refresh?: { kind: string; key: string }[]; emit?: PluginSignal[] };
/**
 * A callback another system calls when something changed (docs/v2/plugins.md, “回调”), at
 * `POST /api/hooks/<plugin id>/<name>/<secret>`; the owner makes the secret on the plugin's page.
 */
export type PluginHook = import("../../../../packages/plugin-sdk/hook.ts").PluginHookOptions & {
  accept?: import("../../../../packages/plugin-sdk/hook.ts").PluginHookAccept;
  handle(ctx: PluginContext, req: import("../../../../packages/plugin-sdk/hook.ts").PluginHookRequest): PluginHookResult | void | Promise<PluginHookResult | void>;
};
/**
 * Something a person can do to an object (merge it, rerun its failed checks): one of the plugin's own
 * tools, called with the object's key in `arg` (default `key`). The button on the item page and an
 * agent calling the tool are the same call, under the same approval rung. `statuses`: only in these
 * (the button is not shown otherwise); left out, in any.
 */
export type PluginObjectAction = import("../../../../packages/plugin-sdk/objects.ts").PluginObjectAction;
export type { PluginCreateField } from "../../../../packages/plugin-sdk/objects.ts";
/** How omem makes one for a person who agreed to it (src/loops/flows/plugins/object-create.ts). */
export type PluginObjectCreate = Omit<import("../../../../packages/plugin-sdk/objects.ts").PluginObjectCreate, "find"> & { find?(ctx: PluginContext, key: string): Promise<string | null> };
export type PluginObject = {
  kind: string;
  label: string;
  match(url: string): string | null;
  read(ctx: PluginContext, key: string): Promise<PluginObjectState>;
  workflow?(ctx: PluginContext, key: string): Promise<import("../../../../packages/plugin-sdk/objects.ts").PluginWorkflow>;
  readMany?(ctx: PluginContext, keys: string[]): Promise<import("../../../../packages/plugin-sdk/objects.ts").PluginObjectRead[]>;
  signals?: Record<string, string>;
  assess?(ctx: PluginContext, facts: import("../../../../packages/plugin-sdk/objects.ts").PluginAssessFacts): Promise<import("../../../../packages/plugin-sdk/objects.ts").PluginObjectSignal[]>;
  /** The kinds among its `links` that come under it and are put on the item with it (src/context/items/tracking/linked.ts). */
  follows?: string[];
  statuses: Record<string, string>;
  final: string[];
  poll?: { minutes: number };
  actions?: PluginObjectAction[];
  create?: PluginObjectCreate;
  /** Those of `final` that mean it is out for users (src/loops/flows/requests/finish.ts). */
  shipped?: string[];
};

/** A platform people connect (logging in with it, or only binding): see src/kernel/identity/connections/providers.ts LoginProvider. */
export type PluginConnector = import("../../identity/connections/providers.ts").LoginProvider & {
  /** What a person can turn on, each with the scopes it asks for (src/kernel/identity/features.ts); a function when they follow the owner's settings. */
  features?: import("../../identity/features.ts").Feature[] | (() => import("../../identity/features.ts").Feature[]);
};

export type PluginTool<S extends z.ZodObject = z.ZodObject> = {
  /** Must start with `<plugin id>_`. */
  name: string;
  description: string;
  schema: S;
  write?: boolean;
  /**
   * What it writes for people to read (docs/v2/kernel/output-check.md §2): looked over before the call runs, by the
   * template picked for the run or in the settings for `<plugin id>:<tool name>`. `field`: the argument with the
   * text; `target`: the argument saying where it goes, so the call that corrects one sent back is recognised.
   */
  writes?: { kind: "message" | "document"; label: string; field: string; target?: string };
  /** The plugin's page may call it too (as the owner, never another plugin's). */
  page?: boolean;
  /** Every call by an agent waits for the owner's OK (clicking, typing, anything done on a machine). */
  approval?: boolean;
  /** Offered to a run only when its person has connected one of this plugin's connectors (`<plugin id>-…`). */
  whenConnected?: boolean;
  /**
   * Members may call it too, not only the owner (a data plugin's tools are the owner's otherwise): it
   * runs as the caller — their settings, store and connections — and must touch only what is theirs.
   */
  members?: boolean;
  /** Permission checked for this tool only when it uses a shared connection. */
  loan?: string;
  /**
   * Which tool group it goes into (src/agents/tool-help.ts TOOL_GROUPS): the plugin id itself or
   * `<plugin id>-<purpose>` (`github-ci`); left out, the plugin's own group. Roles take a group with
   * `group:<id>`, so a plugin with many tools splits them by purpose instead of one long list.
   */
  group?: string;
  /**
   * The approval rung the tool starts on the first time omem sees it (`ask`: every call by an agent
   * waits for the owner's OK; `report`: done, then the owner is told). Seeded once: what the owner
   * picks in 设置 → 安全 → 工具审批 afterwards stays. Left out, no rung (an object action's tool: `ask`).
   */
  rung?: "ask" | "report";
  handler: (ctx: PluginContext, args: z.infer<S>) => string | Promise<string>;
};

/**
 * What a tool call was refused for that the person can fix (docs/v2/adapters/connectors.md, “权限不够”):
 * `features` / `scopes` of `provider` to authorize (the link opens the login page with them ticked,
 * and once the authorization comes back the conversation goes on by itself), or `link`: a page on the
 * platform itself for what authorizing again cannot fix (an organization that restricts the app).
 */
export type AccessNeed = { provider: string; features?: string[]; scopes?: string[]; reason: string; link?: string };

export type BlockGrade = {
  /** Kept with the block and shown on the page (it may reveal the answers now). */
  result: unknown;
  /** What the agent gets as the next message in the session. */
  message: string;
};

export type PluginBlock<S extends z.ZodObject = z.ZodObject> = {
  /** The agent hands one in with the tool `<plugin id>_<kind>` (host blocks: `plugin_<kind>`). */
  kind: string;
  description: string;
  schema: S;
  /** Display only (a chart): stored as shown, nothing to hand in. */
  display?: boolean;
  /** Normalize and check before storing (fill in ids…); throw to send the agent a reason. */
  prepare?: (data: z.infer<S>, ctx: PluginContext, warnings: string[]) => z.infer<S> | Promise<z.infer<S>>;
  /** What the page may see before submission: leave out the answers. */
  publicView?: (data: z.infer<S>) => unknown;
  grade?: (ctx: PluginContext & { blockId: string }, data: z.infer<S>, answers: Record<string, unknown>) => BlockGrade | Promise<BlockGrade>;
  /** What the tool returns to the agent after storing the block. */
  presented?: (data: z.infer<S>, blockId: string) => string;
  /** In a slot (`api.slot`): what it shows there, read as the person looking, in the item's space; must pass `schema`. */
  load?: (ctx: PluginContext, slot: PluginSlotContext) => z.infer<S> | Promise<z.infer<S>>;
  /** How omem's own pages draw it in a slot: display components (docs/v2/kernel/interactive-ui.md), no `page`. */
  view?: (data: z.infer<S>) => PluginSlotView;
};

/** Where a block can sit on omem's own pages (docs/v2/loops/flows.md §8, “界面插槽”). */
export type PluginSlotPlace = "item.panel" | "flow.stage" | "today";
/**
 * When a slot shows; not for `today`. `object`: one of this plugin's object kinds — on `item.panel` linked
 * to the item (one block per object), on `flow.stage` the kind the stage follows (`by` / `done`).
 * `stage`: stage ids (`flow.stage` only); `flow`: flow ids; `space`: the item's space.
 */
export type PluginSlotWhen = { object?: string; stage?: string | string[]; flow?: string | string[]; space?: string | string[] };
export type PluginSlot = { block: string; when?: PluginSlotWhen };
/** What a block in a slot is shown for: the item, the stage and the object it sits by (null where there is none). */
export type PluginSlotContext = { at: PluginSlotPlace; item: string | null; stage: string | null; object: { id: string; kind: string; key: string; title: string; status: string; link: string } | null };
export type PluginSlotView = { title?: string; components: unknown[] };

export type * from "../../../../packages/plugin-sdk/server.ts";
export type PluginApi = import("../../../../packages/plugin-sdk/server.ts").ProcessApi & {
  id: string;
  /** This plugin's local files, under plugin-data/<id>; the plugin creates it when first needed. */
  dataDir: string;
  /** A stateful object, named <plugin id>:<kind> by the host; its actions are the plugin's own tools. */
  object(def: PluginObject): void;
  /** A callback from outside: `POST /api/hooks/<plugin id>/<name>/<secret>`. */
  hook(def: PluginHook): void;
  /** The host's zod: plugins in the data directory cannot import packages. */
  z: typeof import("zod").z;
  /** In-process only. The host resolves identities, splits deliveries and unregisters on stop. */
  channel(def: PluginChannel): { receive(message: PluginChannelMessage): Promise<void> };
  tool<S extends z.ZodObject>(tool: PluginTool<S>): void;
  block<S extends z.ZodObject>(block: PluginBlock<S>): void;
  /** Put one of its display blocks (with `load` and `view`) on omem's own pages. In-process only; declare the block and objects first. */
  slot(at: PluginSlotPlace, def: PluginSlot): void;
  /** One of the services the manifest declares: started on first use, its address and the token it expects. */
  service(name: string): { ensure(): Promise<{ url: string; token: string }> };
  /** A platform people can connect; its id must start with `<plugin id>-`. Gone when the plugin's code is unloaded. */
  connector(def: PluginConnector): void;
  /**
   * Recognize a bearer credential omem did not issue (an organization's JWT) and say who it is
   * (docs/v2/app/remote-clients.md §6). Its id must start with `<plugin id>-` and, for a plugin in the
   * data directory, be declared in `permissions.authenticators`; only code trusted to run inside omem.
   */
  authenticator(def: import("../../identity/login/authenticators.ts").Authenticator): void;
  /**
   * A way for members to log in to a backend with their own account (docs/v2/kernel/agent-accounts.md §6):
   * `login` leads the person through signing in and writes the credentials where `ctx.env` points;
   * omem shows the link and code, keeps `ctx.secret` per person, calls `refresh` before `expiresAt` and
   * `logout` when they leave. A plugin in the data directory declares the backend in
   * `permissions.agentLogin`; only code trusted to run inside omem.
   */
  agentLogin(def: import("../../agent/accounts/agent-logins.ts").AgentLoginDef): void;
  /**
   * One authorization per person that provides several AI backends and command-line tools
   * (docs/v2/kernel/credentials.md): `login` leads the person through signing in, omem keeps the hold,
   * refreshes it before `expiresAt`, calls `provide` and mounts what `provides` declares. A plugin in
   * the data directory declares `permissions.credential: true`; only code trusted to run inside omem.
   */
  supportsMemberModelSources?: true;
  supportsMemberCommandEnv?: true;
  supportsOwnerCommandEnv?: true;
  supportsMemberInstallView?: true;
  supportsCommandTool?: true;
  supportsCommandToolUses?: true;
  supportsCommandModules?: true;
  supportsCommandRuntimes?: true;
  supportsDynamicCommandDescription?: true;
  supportsLoanCapabilities?: true;
  supportsDynamicGroup?: true;
  supportsCommandInputs?: true;
  supportsCommandDescribe?: true;
  supportsCommandQueries?: true;
  supportsCommandLead?: true;
  supportsDottedCommandLead?: true;
  supportsCodingTools?: true;
  supportsDownloads?: true;
  supportsOutcomeCredential?: true;
  supportsBrowserLogin?: true;
  supportsGitHosts?: true;
  acceptsCommandLoginEnv?(key: string): boolean;
  credential(def: import("../../agent/credentials/credential-registry.ts").CredentialDef): void;
  /**
   * The owner's values of this plugin's settings (manifest `settings`, 设置 → 插件), defaults filled in;
   * read it when needed (not once at load) so a change takes effect without reloading. Code running
   * isolated reads them per call through `ctx.settings()` instead.
   */
  settings(): PluginSettings;
  /** Where a command really lives on this machine, past any tool manager's shim (agent/commands/program-path.ts). */
  resolveCommand(name: string): import("../../agent/commands/program-path.ts").HostProgram;
  /** What the owner filled in for one of this plugin's connectors (its `appFields`: client id and secret…), read each time. */
  appConfig(provider: string): Record<string, string>;
  /** The host's fetch for a connector's own calls (exchanging codes, whoami): tests answer it without the network. */
  fetch: typeof fetch;
  /** A platform pack: features and readers for a connector (any plugin's). Gone when the plugin's code is unloaded. */
  platform(def: PluginPlatform): void;
  /** The platform packs registered now, any plugin's. */
  platforms(): PluginPlatform[];
  /** Text helpers: HTML (a page, a mail) as Markdown. */
  text: { html(html: string): string };
};

export type PluginRegister = (api: PluginApi) => void | Promise<void>;
