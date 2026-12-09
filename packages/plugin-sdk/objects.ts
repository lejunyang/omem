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
export type PluginObjectState = { title: string; status: string; link: string; fields?: { label: string; value: string }[]; revision?: string; note?: string };
/**
 * A button on the object's card (merge, rerun failed checks): one of the plugin's own tools
 * (`<plugin id>_…`), called with the object's key in `arg` (default `key`). An agent calling the same
 * tool goes through the same approval rung. `statuses`: shown only in these; `confirm`: one more
 * sentence for the confirmation dialog.
 */
export type PluginObjectAction = { id: string; label: string; tool: string; arg?: string; statuses?: string[]; confirm?: string };
export type PluginObject = {
  kind: string; label: string;
  match(url: string): string | null;
  read(ctx: PluginObjectContext, key: string): Promise<PluginObjectState>;
  statuses: Record<string, string>; final: string[]; poll?: { minutes: number };
  actions?: PluginObjectAction[];
};
/** `refresh`: objects omem reads again now (kind without the plugin prefix); `emit`: signals to record. */
export type PluginHookResult = { refresh?: { kind: string; key: string }[]; emit?: PluginSignal[] };
/** Called at `POST /api/hooks/<plugin id>/<name>/<secret>`; the owner makes the secret on the plugin's page. */
export type PluginHook = PluginHookOptions & { accept?: PluginHookAccept; handle(ctx: PluginObjectContext, req: PluginHookRequest): PluginHookResult | void | Promise<PluginHookResult | void> };
export type PluginObjectApi = { object(def: PluginObject): void; hook(def: PluginHook): void };
