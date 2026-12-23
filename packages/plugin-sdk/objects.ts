import type { CredentialContext } from "./credential.ts";
import type { PluginHookAccept, PluginHookOptions, PluginHookRequest } from "./hook.ts";
export type * from "./hook.ts";

/** The part of the host context used by object readers and tools. */
export type PluginObjectContext = {
  plugin: string; userId: string; spaceId: string; runId: string | null;
  actor: "agent" | "user"; conversationId: string | null;
  connection(provider: string): Promise<PluginConnection | null>;
  emit(signal: PluginSignal): Promise<void>;
  settings(): Record<string, string | number | boolean | string[]>;
  /** Save some of this user's values of the plugin's settings (checked against the manifest's fields; null resets one). Tool calls only. */
  saveSettings(patch: Record<string, unknown>): Promise<Record<string, string | number | boolean | string[]>>;
  /**
   * In the owner's rule run that may act as members: whom it may act as, each person's state as act_as
   * judges it (`usable`) and their Feishu open_id of omem's bot; `acting` is whose login it uses now.
   * `forMember` (the action's runAsFor is member): after act_as the call's `userId` is that member.
   * Null in any other call. Tool calls only.
   */
  runAs?(): Promise<PluginRunAs | null>;
  /**
   * This person's login of one of your own credentials (`id` as registered with api.credential), read-only,
   * or null when it cannot be used. Tool calls, `read` / `readMany` / `workflow` and callbacks in omem's process.
   */
  credential?(id: string): CredentialContext | null;
  /**
   * Keep an image or other bytes (a rendered frame, an export): on this call's run as one of its
   * artifacts, otherwise as a stored file of this person. Tool calls only; at most 20 MB.
   */
  saveArtifact?(input: PluginArtifactInput): Promise<PluginArtifact>;
};
/** `name`: a file name with its extension (frame.png); `caption`: a line shown with it. */
export type PluginArtifactInput = { name: string; data: Uint8Array; caption?: string };
/**
 * What was kept. `kind: "artifact"`: on the run (id `af…`, `url` opens it without logging in, like the
 * run's other artifacts); `kind: "file"`: a stored file (id `file:<name>`, `url` for people who may read
 * it). `path`: where it is on omem's machine, for an agent that reads images.
 */
export type PluginArtifact = { id: string; kind: "artifact" | "file"; name: string; mime: string; size: number; url: string; path?: string };
export type PluginRunAs = {
  ruleId: string; anyone: boolean; forMember: boolean; acting: string | null;
  members: { userId: string; name: string; status: "pending" | "granted" | "declined" | "revoked" | "unavailable"; reason: string | null; updatedAt: string | null; usable: boolean; larkOpenId: string | null }[];
};
/**
 * `features`: what the connection's owner granted and has not turned off in omem.
 * `shared`: the caller has not connected the platform and this is a connection someone shared with
 * them; the platform sees its owner (`ownerName`), so what is written for the caller should say who
 * asked for it (`forName`).
 */
export type PluginConnection = { account: string; scopes: string[]; features?: string[]; base: string | null; fetch(path: string, init?: RequestInit): Promise<Response>; shared?: PluginSharedConnection };
export type PluginSharedConnection = { owner: string; ownerName: string; for: string; forName: string };
export type PluginSignal = { kind: string; keys: Record<string, unknown>; payload?: unknown };
/**
 * `revision`: your own mark of a change that is not a status (head commit + comment count); when it
 * moves while the status stays, omem records `object.<kind>.updated`. `note`: what changed, in a line.
 */
export type PluginObjectState = { title: string; status: string; link: string; fields?: { label: string; value: string }[]; revision?: string; note?: string; facts?: PluginObjectFacts };
/** Someone as the platform knows them: their account there. omem matches them to its members by `email`, or by hand. */
export type PluginPerson = { id: string; name?: string; email?: string };
/**
 * What the platform says about the object now, kept and shown as you give it: omem reads no meaning into any
 * of it (whether it is over is `final`'s to say). Times are ISO dates or date-times with an offset.
 */
export type PluginObjectFacts = {
  /** The stages it is in now, by their `id` in `workflow`. It may be in several at once. */
  stages?: { id: string; since?: string; owners?: PluginPerson[]; due?: string }[];
  people?: (PluginPerson & { role: string })[];
  dueAt?: string;
  releaseAt?: string;
  /** What the platform itself records as holding it up. */
  blockers?: { reason: string; waitingOn?: string; since?: string }[];
  /** The chats bound to it: their id in the chat app and name. */
  chats?: { id: string; name?: string }[];
  /**
   * Related objects (story → development → release), all of them each time: `[]` when there are none; left out when they
   * could not be found out just now, and the last ones known stay; a `kind` without a prefix is your own.
   * Those of a kind this object `follows` are put on the item and read too. `label`: what to call the kind when no
   * plugin declares it (merge request). `waits`: this one is planned after that one and has to wait until it is over.
   */
  links?: { kind: string; key: string; label?: string; title?: string; url?: string; waits?: boolean }[];
};
/** The process one object goes through, in the platform's own names and order; each object may have another. */
export type PluginWorkflow = { id: string; label: string; stages: { id: string; label: string; group?: string }[] };
/**
 * One reminder about an object, from your own knowledge of the platform (stuck, about to be late, something missing).
 * `id`: one of the object's `signals`; `label`: what is written on it, the name in `signals` when left out;
 * `people`: who should look, whoever has its current stages when left out; `since`: an ISO date or date-time with an
 * offset, when you first gave it otherwise; `evidence`: what it goes by, a line each; `tone` is only its colour.
 */
export type PluginObjectSignal = {
  id: string; label?: string; detail?: string; people?: PluginPerson[]; since?: string;
  evidence?: { text: string; url?: string }[]; tone?: "info" | "warn" | "danger";
};
/** What omem knows about the object when it asks for reminders: the state just read, and what hangs on the same item. */
export type PluginAssessFacts = PluginObjectState & {
  key: string; facts: PluginObjectFacts; workflow: PluginWorkflow | null;
  /** When omem first saw it in this status. */
  statusSince: string;
  /** Today in omem's time zone, `YYYY-MM-DD`. */
  today: string;
  /** Workdays (omem's work calendar) it has been in each of its stages, by stage id; a stage without `since` is left out. */
  stayedDays: Record<string, number>;
  item: {
    dueAt: string | null;
    /** Whom the item waits on, in words. */
    waitingOn: string | null;
    /** The other requests it has to wait for that are not over yet, with how many workdays it has waited. */
    waitsFor?: { title: string; since: string; days: number }[];
    /** Workdays since anything last moved on it. */
    quietDays: number;
    /** The other objects on the item, of any plugin: `kind` is the full name (`github:pull-request`). */
    objects: (PluginObjectState & { kind: string; label: string; key: string; statusLabel: string; final: boolean })[];
    /** Coding handed to an Agent for the item. */
    coding: { title: string; stage: PluginCodingStage; at: string }[];
    /** Blockers and their resolutions omem noted from chats and documents, oldest first. */
    notes: { kind: "blocker" | "resolved"; text: string; at: string }[];
  };
};
/** `peer`: with an Agent on another device; `assistant`: back with the assistant that started it; `owner`: waiting for a person. */
export type PluginCodingStage = "coding" | "reviewing" | "peer" | "assistant" | "owner" | "done" | "applied" | "discarded";
/** One object of a batch: its state, or why it could not be read. */
export type PluginObjectRead = { key: string; state?: PluginObjectState; error?: string };
/**
 * A button on the object's card (merge, rerun failed checks): one of the plugin's own tools
 * (`<plugin id>_…`), called with the object's key in `arg` (default `key`). An agent calling the same
 * tool goes through the same approval rung. `statuses`: shown only in these; `confirm`: one more
 * sentence for the confirmation dialog. `to`: the status it leaves the object in; one of `shipped` is what omem
 * offers once the release is out. `ships`: it releases, publishes or merges, which people do themselves: omem never
 * offers it and never asks whether to do it unasked from now on.
 */
export type PluginObjectAction = { id: string; label: string; tool: string; arg?: string; statuses?: string[]; confirm?: string; to?: string; ships?: true };
/**
 * One field of what `create` asks for. Its value comes from the request (`from`: its title, what to do, how to tell it
 * is done, the due date as YYYY-MM-DD, the account here of whoever does it or asked for it), else `default`, else the
 * person fills it in on the card. `branch`, `repo` (the remote's address) and `object:<kind>` (the key of the item's
 * object of that kind) exist only once the work has got there: until then the object is not made.
 */
export type PluginCreateField = {
  id: string; label: string; type: "text" | "textarea" | "number" | "date" | "choice"; required?: boolean;
  /** `choice`: 2 to 12 of them. */
  options?: { value: string; label: string }[];
  from?: "title" | "detail" | "done" | "due" | "owner" | "requester" | "branch" | "repo" | `object:${string}`;
  default?: string | number;
};
/**
 * How omem makes one of these for a person, after they agreed to exactly these fields. `tool`: one of the plugin's own
 * tools, called as that person with their own login (never one shared with or lent to them) with the fields by `id` and
 * `idempotency_key`, the same for every try at the same object; what it returns has the object's link, one `match`
 * knows. `find`: the link of the object made with that key, or null; without it a try that broke off is never repeated
 * by itself.
 */
export type PluginObjectCreate = { tool: string; fields: PluginCreateField[]; find?(ctx: PluginObjectContext, key: string): Promise<string | null> };
export type PluginObject = {
  kind: string; label: string;
  match(url: string): string | null;
  read(ctx: PluginObjectContext, key: string): Promise<PluginObjectState>;
  /** The process this object goes through. Asked after every read: keep it per process, not per object. */
  workflow?(ctx: PluginObjectContext, key: string): Promise<PluginWorkflow>;
  /** Read up to 50 objects in one go (within 60 seconds); without it, polling calls `read` for each. */
  readMany?(ctx: PluginObjectContext, keys: string[]): Promise<PluginObjectRead[]>;
  /** The reminders `assess` may give, id to name: a team can turn each of them off. */
  signals?: Record<string, string>;
  /** The reminders it has now; the last answer stands until the next. Asked after a read when something changed, and once a day; not once it is final. Within 5 seconds. */
  assess?(ctx: PluginObjectContext, facts: PluginAssessFacts): Promise<PluginObjectSignal[]>;
  /**
   * The kinds of its `links` that come under it: a story's developments and releases. With the story on an item of a
   * team space, omem puts these on that item by itself, reads them with the same person's login, and takes them off when
   * the link is gone. Name only the way down: a release does not follow the stories it carries. Left out, `links` are
   * only shown. Another plugin's kind by its full name (`github:pull-request`).
   */
  follows?: string[];
  statuses: Record<string, string>; final: string[]; poll?: { minutes: number };
  actions?: PluginObjectAction[];
  create?: PluginObjectCreate;
  /** Those of `final` that mean it is out for users: reaching one, omem tells whoever asked for the work. */
  shipped?: string[];
};
/**
 * `refresh`: objects omem reads again now (kind without the plugin prefix). One nobody follows yet makes omem
 * pull the subscriptions that bring in that kind: it is taken in when their target covers it. `emit`: signals to record.
 */
export type PluginHookResult = { refresh?: { kind: string; key: string }[]; emit?: PluginSignal[] };
/** Called at `POST /api/hooks/<plugin id>/<name>/<secret>`; the owner makes the secret on the plugin's page. */
export type PluginHook = PluginHookOptions & { accept?: PluginHookAccept; handle(ctx: PluginObjectContext, req: PluginHookRequest): PluginHookResult | void | Promise<PluginHookResult | void> };
export type PluginObjectApi = { object(def: PluginObject): void; hook(def: PluginHook): void };
