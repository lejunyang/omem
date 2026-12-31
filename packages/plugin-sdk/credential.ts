/**
 * Credentials (docs/v2/kernel/credentials.md, phase 1): one authorization per person that provides several
 * AI backends and command-line tools. Declared in `register(api)`:
 *
 *     api.credential({
 *       id: "corp",
 *       name: "公司账号",
 *       required: true,
 *       async login(ctx, show) {
 *         const device = await startDeviceFlow(ctx.signal);
 *         show({ url: device.url, code: device.code });
 *         const token = await waitForToken(device, ctx.signal);
 *         await ctx.secret.set(token.refresh);
 *         await writeCredentials(ctx.home, token);
 *         return { user: token.user, expiresAt: token.expiresAt };
 *       },
 *       async refresh(ctx) { … return { expiresAt } or null },
 *       async check(ctx) { … return { state: "ok" | "expired" | "missing", … } },
 *       async logout(ctx) { await revoke(await ctx.secret.get()); },
 *       async provide(ctx) { await writeCredentials(ctx.home, await exchange(await ctx.secret.get())); },
 *       provides: { backends: ["somebackend"], commands: [{ name: "acme", install: ["~/.local/share/acme"], state: [".local/share/acme/data"] }] },
 *     });
 *
 * The manifest declares `permissions.credential: true`; omem calls it only once the owner trusts the
 * plugin and runs it inside omem. No imports here, so omem's own type checks can compare these with
 * the host's (src/kernel/agent/credentials/credentials.ts).
 */
export type CredentialContext = {
  /** Approved helper executable and a private directory for this login, never shared with other users. */
  commandTool?: { executable: string; directory: string };
  userId: string;
  /** This person's account folder (HOME inside the sandbox their runs start in); for the owner, this machine's HOME. */
  home: string;
  /** `HOME` for this person. */
  env: Record<string, string>;
  /** One secret omem keeps for the plugin per person and credential (in its vault, never in the account folder). */
  secret: { get(): Promise<string | null>; set(value: string | null): Promise<void> };
  /** The plugin's own settings (the owner's values from 设置 → 插件, defaults filled in). */
  settings: Record<string, string | number | boolean | string[]>;
  /**
   * This person's own values of the plugin's settings (each person keeps their own; for the owner the
   * same as `settings`). A command judge's context is the caller's: their choices (skip approval for
   * their own replies, say) are here, while `settings` stays the owner's plugin-wide configuration.
   */
  userSettings: Record<string, string | number | boolean | string[]>;
  /** Aborted when the login times out (11 minutes) or the person cancels or logs out. */
  signal: AbortSignal;
};

/**
 * Matches the JSON a failed command printed: the whole output, a whole line, or else the object inside a
 * line of text (`Error: {...} (errno=401)`). `equals` compares the field; `present` matches any non-empty value;
 * `contains` matches a string field holding that text (a message whose wording carries changing details).
 *
 * `credential` (under `unauthenticated` or `expired`, hosts with `supportsOutcomeCredential`): the login that is
 * missing is another credential of the same plugin (its `id`), not the one providing the command — a tool that
 * needs a second sign-in for some features. Its own check, when available, verifies the failure for the holder
 * before requesting sign-in. Renewable member access tokens go through renewal first.
 */
type OutcomeLogin = { credential?: string };
export type CredentialOutcome = OutcomeLogin & ({ json: string; equals: unknown } | { json: string; present: true } | { json: string; contains: string });
type CommandMatch = {
  subcommand?: string[];
  /** Exact argument vector, including flags. */
  args?: string[];
  /** Named options, e.g. { instance: "sample", verbose: true }. False requires absence. */
  options?: Record<string, string | boolean>;
};
/** Each capability and every named resource must be allowed when borrowing a login. */
export type LoanRequirement = { capability: string; resources?: string[] };
export type CommandDescription = {
  /** Plugin-local IDs from loanCapabilities. No effect on the caller's own login. */
  requires?: LoanRequirement[];
  /** Stable operation key (1–300 characters, single line, no control characters). */
  op: string;
  /** Effect on the remote service. Writing a local output file does not count. */
  effect: "read" | "write" | "unknown";
  /** Reclassify each invocation. Never use an operation fact, command-wide allow or reusable approval. */
  dynamic?: true;
  /** For a dynamic read: opaque, non-secret resource key for exact credential prechecks (1–1024 single-line characters). */
  resource?: string;
  /**
   * For a dynamic call of unknown effect whose whole content you read and found no write in: the approver may let the
   * run's other calls with the same key through (1–200 single-line characters). Leave it out when any part was not
   * read (a missing file, a template), so such a call is only ever approved once. Hosts without
   * `supportsDynamicGroup` reject this field.
   */
  group?: string;
  /** False if this invocation must never borrow a login, even for a read. */
  lendable?: boolean;
  label?: string;
  why?: string;
};
/** A part of the command's tree that has queries: `subcommand` is where it starts ("log", "user get"). */
export type CommandQueries = { subcommand: string; label?: string; count?: number };
export type CommandJudgeCall = {
  command: string; argv: readonly string[]; cwd: string; member: string; runId: string | null;
  /** Only on the final describe before running on a different member's login.
   * The host consumed this holder's one-shot approval for this exact call. Never set for automatic loans. */
  approvedBy?: string;
  /** The host's current reading of the operation, including any owner fact. */
  described?: Pick<CommandDescription, "op" | "effect" | "dynamic"> & { source: "owner" | "plugin" };
  /** The files the command's `inputs` named, as the run sees them. One that is missing here could not be read. */
  inputs?: readonly { path: string; text: string }[];
};
export type CommandVerdict = {
  action: "allow" | "approve" | "deny" | "log"; title?: string; reason?: string; approver?: "caller" | "owner"; key?: string;
  /**
   * With `approve`: the approval card also offers "以后不再审批" (or `label`). Choosing it adds `value` (one word,
   * no spaces) on its own line to this plugin's text setting `setting` of the person whose call was judged, so
   * the judge can let such calls through from then on; the person sees and edits the list in the plugin's settings.
   */
  remember?: { setting: string; value: string; label?: string };
  /** With `approve`: asks the owner to classify an operation whose effect is uncertain. */
  askEffect?: boolean;
};
/** One command-line tool the credential provides. */
export type CredentialCommand = {
  /** A prerequisite for this read. Pick a credential ID of this plugin or a module or runtime on this credential.
   * With loginFile, the host mounts this user's "session" read-only at /tmp/<loginFile> in the isolated executor. */
  requiresTool?(argv: readonly string[]): { id: string; loginFile?: string } | { nodeModule: string } | { runtime: string } | null;
  name: string;
  /**
   * Optional: only invocations whose subcommand starts with these words belong to this credential
   * (after global options, as in readOnly matches). Two credentials can then share one executable —
   * `demo-cli tickets …` for one login, the rest of `demo-cli` for another; the longest prefix wins.
   */
  subcommand?: string[];
  /** Global options before the subcommand. A trailing "=" takes a value ("--site="), otherwise a switch ("--json"). */
  lead?: string[];
  /** Per member command: source under this trusted plugin's private cacheDir, target beneath a declared state directory.
   * Publish only immutable installation artifacts. Never put login or runtime data in the shared cache.
   * The invoking member's HOME and argv are untrusted inputs; they cannot authorize programs or sources. */
  memberInstallView?(ctx: { cacheDir: string; memberHome: string; argv: readonly string[] }): readonly { source: string; target: string }[];
  /**
   * For `git` (hosts with `supportsGitHosts`): the hosts this login signs in to (`git.example.com`, `*.example.com`).
   * Members are then never sent to this login for a repository somewhere else. Without it, any host.
   */
  hosts?: string[];
  /** Install directories mounted read-only into members' sandboxes (`~` is this machine's HOME). */
  install?: string[];
  /** State directories it writes, relative to HOME. omem creates them in a member's account HOME. */
  state?: string[];
  /**
   * State files it writes, relative to HOME (e.g. `.acme/auth.json`). Declare a login file here, not in
   * `state`: omem creates only its folder, and mounts the file into a member's command once it exists.
   */
  stateFiles?: string[];
  /** Command login variable names (e.g. ACME_TOKEN) to restore for this invocation in the executor. */
  loginEnv?: string[];
  /** At execution only: supply this command's declared loginEnv keys for the selected member. Never called for the machine login or passed to the Agent. */
  memberCommandEnv?(ctx: CredentialContext, argv: readonly string[]): Promise<Record<string, string>>;
  /** Machine login only, including approved loans. Verify the complete argv before supplying declared loginEnv keys. */
  ownerCommandEnv?(ctx: CredentialContext, argv: readonly string[]): Promise<Record<string, string>>;
  /** Called after enabled operation rules, with the caller's read-only credential context. */
  judge?(call: CommandJudgeCall, ctx: CredentialContext): Promise<CommandVerdict | null> | CommandVerdict | null;
  /**
   * The input files this command line names (`--file query.sql`), at most 4, spelled as in argv. The host reads each
   * where the run sees it (UTF-8, up to 4 MiB total) and passes the text to `describe` and `judge` as `call.inputs`; an
   * approval is bound to that content.
   */
  inputs?(argv: readonly string[]): readonly string[];
  /** Fail closed if describe throws, times out or returns an invalid result; intentional null is an ordinary call. */
  strictDescribe?: true;
  /** Classify the full invocation in the owner's read-only context, within 3 seconds. */
  describe?(call: CommandJudgeCall, ctx: CredentialContext): Promise<CommandDescription | null> | CommandDescription | null;
  /** For ordinary calls, an explicit write in the effective description overrides a matching read pattern. */
  readOnly?: CommandMatch[];
  /**
   * Optional (hosts with `supportsCommandQueries`): the subcommand groups that have queries, offered to the
   * owner when picking what an Agent profile's guests may run. Only a list to pick from: each call is still
   * judged by `readOnly` and `describe`. Called when that page opens, within 15 seconds.
   */
  queries?(): Promise<CommandQueries[]> | CommandQueries[];
  /** Optional rules for replaying this command during an evaluation. */
  replay?: {
    /** Flag spellings (e.g. "--limit", "-o") ignored when comparing with a recording. */
    ignoreOptions?: string[];
    /** On a miss, allow a fresh query for up to `days` after the question. Also requires a `readOnly` match and no approval. */
    live?: { match: CommandMatch; days: number }[];
  };
  /**
   * Optional: decides when a call comes in that this exact invocation only reads, for calls `readOnly` cannot
   * list (a generic RPC judged by its method name, a SQL statement, a command tree too large to enumerate).
   * Legacy fallback for an unmatched call with no valid description. A true result can establish
   * read-only intent, but cannot prove access or select another lender after a denial. An available
   * resource precheck still applies when retrying with the owner's shared login.
   * Its context is the owner's (the login being lent), not the caller's; return false when unsure.
   */
  readOnlyCall?(call: CommandJudgeCall, ctx: CredentialContext): Promise<boolean> | boolean;
  resource?: { match: CommandMatch; key: string }[];
  /**
   * Optional: why a finished call of this command failed, judged by the plugin's own code (plain text,
   * several lines of JSON, a link in a field of its own: whatever the tool prints). Called for every
   * execution omem sees end, and again with `reported` when the agent says why it failed
   * (report_command_trouble): confirm it, correct the link or resource, or say it is something else
   * (`failed`), and omem goes by your answer instead of the agent's. null: no opinion (the declared
   * `outcomes`, built-in error checks and any applicable agent report follow). Its context is
   * the login that ran the call. Time limit: 3 seconds.
   */
  outcome?(call: CommandOutcomeCall, ctx: CredentialContext): Promise<CommandOutcomeVerdict | null> | CommandOutcomeVerdict | null;
  /**
   * The old declarative shortcut: JSON fields that mean no login, login expired or no permission (and where
   * the apply link is). Still read when `outcome` is absent or has no opinion; `outcome` wins when both answer.
   */
  outcomes?: { unauthenticated?: CredentialOutcome[]; expired?: CredentialOutcome[]; denied?: CredentialOutcome[]; applyUrl?: string | string[];
    /** Hosts a permission-application link read from the command's output may point to (`example.com`, `*.example.com`).
     *  With it, any other link is dropped before people see it; the plugin's own `outcome` hook is trusted as is. */
    applyHosts?: string[] };
};
/** A finished call of a credential command. `holder`: whose login ran it (the requester, or a login lent to them). */
export type CommandOutcomeCall = CommandJudgeCall & {
  code: number;
  /** The tail of what it printed, stdout and stderr together. */
  output: string;
  holder: string;
  /** Set when the agent reported why it failed. `applyUrl` is in `output`, the host checked that. */
  reported?: { kind: "unauthenticated" | "expired" | "denied"; applyUrl?: string; resource?: string; why: string };
};
export type CommandOutcomeVerdict = {
  /** `ok`: it worked (an exit code that is not 0 can still mean so); `failed`: some other failure, not a login or a permission. */
  reason: "denied" | "expired" | "unauthenticated" | "failed" | "ok";
  /** With `denied`: where to apply for access (http or https). */
  applyUrl?: string;
  /** With `denied`: the resource it was refused, when the command's `resource` declarations cannot tell. */
  resource?: string;
  /** With `unauthenticated` or `expired`: the missing login is this other credential of the plugin (see `CredentialOutcome`). */
  credential?: string;
  /** One sentence for the agent and the run record, mainly with `failed` after a report. */
  why?: string;
};
/**
 * Something a login asks the person on their account page (never in Feishu): a value to type, or one of a few
 * `choices` to pick. With `secret`, a password field: what they type goes only to this login, nowhere else.
 */
export type CredentialPrompt = {
  /** Up to 80 characters. */
  label: string;
  /** One or two sentences under it (up to 500 characters). */
  hint?: string;
  placeholder?: string;
  secret?: boolean;
  /** 1–8 options (value up to 64 characters): the answer is the value picked. */
  choices?: { value: string; label: string; hint?: string }[];
};
/**
 * One step of a login, shown in the person's row on the account page. At least one of `url`, `text` or `input`.
 * `text` is something to copy as it is (a public key, a command; up to 4000 characters, never a secret: anyone
 * looking at the page sees it). A step with `text` or `input` is done on that page, so the Feishu private chat
 * gets a link to it rather than to `url`. Each call replaces the step before it. `expiresInSec`: how long the
 * official link works (whole seconds). The card says so, and offers a new one afterwards; without it the card says 11 minutes.
 */
export type CredentialStep = { url?: string; code?: string; text?: string; input?: CredentialPrompt; expiresInSec?: number };
/**
 * `show(step)` with `input` returns what the person entered (only they can, from their own web session); it
 * rejects when the login ends first (11 minutes, cancelled, logged out) or a later `show` replaces the step.
 * Each answer is taken once. Without `input`, `show` returns nothing, as it always did.
 */
export type CredentialShow = {
  (step: CredentialStep & { input: CredentialPrompt }): Promise<string>;
  (step: CredentialStep): void;
};
/** An authenticated, read-only download source for a member's own sandbox. */
export type CredentialDownload = {
  /** Fixed HTTPS origin. No path, credentials, query or fragment. */
  origin: string;
  /** Public client settings. The host substitutes this source's loopback URL (ending in /) for {url}. */
  env: Record<string, string>;
  /** Only true permits a GET. The path is relative, decoded once and has no query or fragment. */
  accepts(path: string): boolean;
  /** Optional for UTF-8 HTML or JSON indexes with absolute artifact links. Files always stream by default. */
  index?: {
    accepts(path: string): boolean;
    /** The plugin verifies each original link. urlFor accepts only permitted relative paths on this source. */
    rewrite(body: string, urlFor: (relativePath: string) => string): string;
  };
  /** Full Authorization header value. Only the host receives it. */
  authorization(ctx: CredentialContext): Promise<string>;
};
export type ModelRuntime = "codex" | "claude";
export type MemberSourceModel = {id: string; name: string; group: string; runtimes: ModelRuntime[]; efforts?: string[]; defaultEffort?: string; contextWindow?: number; maxOutputTokens?: number};
export type MemberModelSource = {
  id: string; name: string; runtimes: Record<ModelRuntime,string>;
  /** Throw an Error with code MODEL_LOGIN_REQUIRED when the provider requires a fresh login. */
  catalog(ctx: CredentialContext): Promise<MemberSourceModel[]>;
  forward(ctx: CredentialContext, request: {runtime: ModelRuntime; model: string; body: Record<string,unknown>; signal: AbortSignal}): Promise<Response>;
};
/** A trusted, in-process plugin may prepare a member's private browser after that member consents.
 * Verify the current login and return its stable account id and only the login origin's cookies.
 * Return null for a missing/expired login, throw on verification errors. Times are Unix milliseconds.
 * The host sets Secure, HttpOnly and host-only scope. This result must never be sent to a tool or UI. */
export type CredentialBrowser = {
  origin: string;
  /** Optional one-click login. Only issue an HTTPS challenge here. Do not log in or poll until
   * complete is called with a fresh context after consent. Return null if already signed in. */
  prepareLogin?(ctx: CredentialContext): Promise<{
    url: string;
    expiresInSec: number;
    complete(ctx: CredentialContext): Promise<{ user: string; expiresAt?: number }>;
  } | null>;
  session(ctx: CredentialContext): Promise<{
    subject: string;
    expiresAt?: number;
    cookies: { name: string; value: string; path?: string; sameSite?: "Lax" | "Strict" | "None"; expiresAt?: number }[];
  } | null>;
};
/** A trusted private installer for one versioned coding tool. Write only immutable files under
 * directory, with one executable at bin/<name>. Never copy a login, token or cache into the output.
 * The host obtains permission before calling. Project documents and command lines are never passed. */
export type CodingToolInstaller = {
  name: string;
  install(input: { directory: string; version: string; signal: AbortSignal }): Promise<void>;
};

type CommandInstaller = CodingToolInstaller & {
  version: string;
  /** Command paths for display only. These do not register commands or grant access. */
  uses?: string[];
};

export type CredentialDef = {
  modelSource?: MemberModelSource;
  /** Unique within the plugin; the full name is `<plugin>:<id>`. */
  id: string;
  name: string;
  describe?: string;
  /** Shown as required in the onboarding list. */
  required?: boolean;
  /**
   * Call `show` with what the person does next: the link (and code) they open, omem puts it on their page and in
   * their Feishu private chat. A step can also carry `text` to copy or ask for `input` (see `CredentialShow`).
   */
  login(ctx: CredentialContext, show: CredentialShow): Promise<{ user: string; expiresAt?: number }>;
  /**
   * Optional: the owner's own login on this machine, through the tool's official flow (ctx.home is this
   * machine's HOME; ctx.secret cannot be written). Call `show` with the official link, resolve when it is
   * done. Without it, the owner logs in on the machine themselves and omem only checks.
   */
  ownerLogin?(ctx: CredentialContext, show: CredentialShow): Promise<{ user: string; expiresAt?: number }>;
  /**
   * Refreshes a member's access token, starting up to 30 minutes before `expiresAt`.
   * Return null only when a new authorization is required. Throw on temporary failures so omem
   * retries without prompting. A successful refresh is followed by provide.
   */
  refresh?(ctx: CredentialContext): Promise<{ expiresAt?: number } | null>;
  /** Read-only: is this person still logged in? */
  /**
   * `expiresAt`: for a member with a refresh callback, the access token deadline (not a reminder).
   * Otherwise, it is the actual login deadline. Leave it out of login results and give null here
   * if the tool handles renewal on its own and has no useful login deadline to report.
   */
  check?(ctx: CredentialContext): Promise<{ state: "ok" | "expired" | "missing"; user?: string; expiresAt?: number | null }>;
  /** When they log out (revoke what you hold); omem removes the secret and the declared state directories afterwards. */
  logout?(ctx: CredentialContext): Promise<void>;
  /** After a login or a refresh: write the credential where this person's tools look for it. */
  provide?(ctx: CredentialContext): Promise<void>;
  provides: {
    backends?: string[];
    commands?: CredentialCommand[];
    downloads?: CredentialDownload[];
    codingTools?: CodingToolInstaller[];
    commandTool?: CommandInstaller & { pathEnv?: string };
    /** A fixed helper package with bin/<name> and optional supporting files. The host alone supplies
     * its read-only path as the value of the declared tool path variable in this invocation. */
    commandRuntimes?: (CommandInstaller & { pathEnv: string })[];
    /** Install a fixed package and dependencies in node_modules instead of bin. The host exposes only
     * node_modules, read-only, to the selected command. No credentials, caches or links. */
    commandModules?: CommandInstaller[];
    browser?: CredentialBrowser;
  };
  /** Query access for req.user (the subject), using ctx only to authenticate the query.
   * For command lending, req.user is the requester if only a login is missing, or the consenting
   * holder if the requester lacks access and is borrowing the holder's read permission.
   * Only return verifiedRead for a command when the resource service confirms this subject can
   * read its entire result, and the complete argv is a read of exactly req.resource. Leave it
   * unset for advisory answers, ambiguous options, or a service that only checks the login in ctx.
   */
  /** req.user is the omem id; `account` is the account this person last logged in with for this credential
   * (from your login or check) and `email` the email omem has for them, each present when known. Map them to
   * the principal your service checks; answer allowed: null when you cannot tell who it is. */
  precheck?(ctx: CredentialContext, req: { resource: string; user: string; account?: string; email?: string; command?: { name: string; args: readonly string[] } }): Promise<{ allowed: boolean | null; verifiedRead?: true; missing?: string; applyUrl?: string }>;
};
export type CredentialApi = {
  /** Older hosts omit this flag and cannot register memberCommandEnv. */
  supportsMemberModelSources?: true;
  supportsMemberCommandEnv?: true;
  supportsOwnerCommandEnv?: true;
  supportsMemberInstallView?: true;
  supportsCommandTool?: true;
  supportsCommandToolUses?: true;
  supportsCommandModules?: true;
  supportsCommandRuntimes?: true;
  supportsDynamicCommandDescription?: true;
  /** Older hosts omit this flag: they reject a command's `inputs`. */
  supportsCommandInputs?: true;
  /** Older hosts omit this flag: they reject a description's `group`. */
  supportsLoanCapabilities?: true;
  supportsDynamicGroup?: true;
  /** Older hosts omit this flag: they reject a command's `describe` and a verdict's `askEffect`. */
  supportsCommandDescribe?: true;
  /** Older hosts omit this flag: they reject a command's `queries`. */
  supportsCommandQueries?: true;
  /** Older hosts reject a command's `lead`. */
  supportsCommandLead?: true;
  /** The host accepts dotted option names such as "--output.format=" in lead. */
  supportsDottedCommandLead?: true;
  supportsCodingTools?: true;
  supportsDownloads?: true;
  /** Older hosts omit this flag: they reject `credential` in an outcome rule and ignore it in an outcome verdict. */
  supportsOutcomeCredential?: true;
  /** A member can separately authorize a private browser profile backed by this login. */
  supportsBrowserLogin?: true;
  /** Older hosts omit this flag: they reject a command's `hosts`. */
  supportsGitHosts?: true;
  /** Check the host's declaration rules without reading values or claiming a variable. */
  acceptsCommandLoginEnv?(key: string): boolean;
  credential(def: CredentialDef): void;
  /** The owner's values of this plugin's settings; read when needed so a change takes effect without reloading. In-process plugins only. */
  settings(): Record<string, string | number | boolean | string[]>;
  /**
   * Where a command really lives on this machine, for a plugin that mounts or runs it itself: PATH decides, and a
   * tool manager's forwarding shim (which cannot run in a member's HOME) is replaced by the program it stands for.
   * `real` is the file behind `path`; `roots` are the install directories holding its interpreter and libraries.
   * Throws when it is not installed. Older hosts omit it.
   */
  resolveCommand?(name: string): { path: string; real: string; roots: string[] };
};
