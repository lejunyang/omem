export { toOtlp, OTLP_ATTRIBUTES } from "./otlp.ts";
export type { CloudIdentity } from "./cloud-identity.ts";
export type * from "./otlp.ts";
export type { TelemetryEventV1, TelemetryLevel, TelemetryType, TelemetryPattern, TelemetryContent, TelemetryContext, TelemetrySubscription } from "./telemetry.ts";
import type { TelemetrySubscription } from "./telemetry.ts";
import type { ZodType } from "zod";
export type { CommandDescription, CommandJudgeCall, CommandOutcomeCall, CommandOutcomeVerdict, CommandVerdict, CredentialApi, CredentialCommand, CredentialContext, CredentialDef, CredentialDownload, CredentialOutcome, CredentialPrompt, CredentialShow, CredentialStep } from "./credential.ts";
import type { PluginConnection } from "./objects.ts";

export type CallContext = {
  userId: string;
  spaceId: string;
  signal: AbortSignal;
  connection(provider: string): Promise<PluginConnection | null>;
};
export type WriteContext = CallContext & { idempotencyKey: string };
export type EventType = "item.status" | "item.created" | "review.finished" | "finding.decision" | "finding.resolution" | "finding.thread";
export type PluginEventV1 = {
  v: 1; id: string; type: EventType; at: string;
  entity: { kind: "item" | "run" | "finding"; id: string };
  spaceId: string; actor: { kind: "user" | "agent" | "host"; id?: string };
  data: Record<string, unknown>;
};
export type Subscription = {
  id: string; events: EventType[];
  handle(ctx: CallContext, event: Readonly<PluginEventV1>): Promise<void>;
};
export type ExternalItem = {
  key: string; url: string; title: string; status: string; kind?: "todo" | "watch";
  assignee?: string; parentKey?: string; revision?: string; updatedAt: string; summary?: string;
};
export type ItemProvider = {
  id: string; label: string; statuses: Record<string, "active" | "done" | "cancelled">;
  /** What a subscription's target is, shown beside the box the person types it in: "仓库，写成 owner/repo". */
  targetHint?: string;
  pull(ctx: CallContext, req: { target: string; cursor?: string }): Promise<{ items: ExternalItem[]; cursor?: string; done: boolean }>;
  setStatus?(ctx: WriteContext, req: { key: string; status: string; expectedRevision?: string }): Promise<{ revision?: string; status: string }>;
};
type MetricRequest = { metrics: readonly { id: string; query: unknown }[]; from: string; to: string };
type MetricProviderBase = { id: string; label: string; querySchema: ZodType };
type MetricWindowSample = { value: number; dims?: Record<string, string>; sampleCount?: number };
/** Whole-window aggregates. Report a genuine zero explicitly. Optional sampleCount is the source
 * population in this exact dimension, never the number of aggregate rows. */
export type MetricWindowResult =
  | { status: "missing" | "partial"; revision: number }
  | { status: "complete"; revision: number; coveredFrom: string; coveredThrough: string; dataAt: string; samples: MetricWindowSample[] };
export type MetricProvider = MetricProviderBase & {
  fixedWindow?: undefined;
  collect(ctx: CallContext, req: MetricRequest): Promise<{
    metricId: string; at: string; value: number; dims?: Record<string, string>; source?: string;
  }[]>;
};
export type WindowMetricProvider = MetricProviderBase & {
  /**
   * Opt-in read-only shadow collection. The host requests exactly one metric and one UTC [from,to)
   * window. Bump sourceVersion when query meaning/units or the calling identity of the source changes.
   * revision is monotonic per source/window; coverage and data timestamps come from the source, not Date.now().
   * No destructive read, cursor consumption, or async export. This runs only as a trusted process provider:
   * the connection adapter restricts GET/HEAD and redirects, not arbitrary execution inside trusted code.
   */
  fixedWindow: {
    readOnly: true; sourceVersion: string;
    /** Optional declared personal connector. The host invalidates evidence when its local binding changes. */
    connection?: string;
    /** Maximum supported exact window, in minutes. */
    maxMinutes?: number;
    /** For a live source, abandon unrepairable gaps once this many newer windows have sealed. */
    maxLagWindows?: number;
  };
  collect(ctx: CallContext, req: MetricRequest): Promise<MetricWindowResult>;
};
export type DiffAnchor = { path: string; line: number; startLine?: number; side: "LEFT" | "RIGHT"; head: string };
export type CommentRef = { id: string; url: string; revision?: string };
export type ThreadState = { state: "open" | "replied" | "resolved" | "outdated"; reply?: { author: string; at: string; summary: string } };
/** An invalid diff position is reported by throwing an Error with code REVIEW_ANCHOR_OUTDATED. */
export type ReviewProvider = {
  id: string; label: string; objectKind: string;
  publish(ctx: WriteContext, req: { objectKey: string; findingId: number; anchor: DiffAnchor; body: string }): Promise<CommentRef>;
  readThread(ctx: CallContext, ref: CommentRef): Promise<ThreadState>;
  resolve?(ctx: WriteContext, ref: CommentRef, note?: string): Promise<ThreadState>;
};
export type CiCheck = { name: string; state: "pending" | "success" | "failure" | "skipped"; url?: string };
export type CiStatus = {
  /** none: no check or run on this commit at all (yet). */
  state: "none" | "pending" | "success" | "failure";
  checks: CiCheck[];
  url?: string;
  /**
   * On failure, for whoever fixes it: the failed jobs, steps and the parts of their logs that went wrong,
   * kept short (the host cuts it at about 12,000 characters). `signature`: a stable mark of where it failed
   * (job and step names, no times or run numbers), to tell the same place failing again. `cause`: `infra`
   * when it does not look like the code (no runner, start-up failure, cancelled, timed out, network errors
   * fetching dependencies, a missing secret or permission); `unknown` when unsure.
   */
  failure?: { summary: string; signature: string; cause: "code" | "infra" | "unknown" };
};
/**
 * Continuous integration on a pushed commit (the host watches it after omem pushes a work branch). `match`:
 * whether a git remote URL is this provider's, and the repository's key (`owner/repo`) when it is. `status`
 * throws an Error with `code: "CI_NOT_CONNECTED"` when the person has no usable connection.
 */
export type CiProvider = {
  id: string; label: string;
  match(remoteUrl: string): string | null | Promise<string | null>;
  status(ctx: CallContext, req: { repo: string; sha: string; branch?: string }): Promise<CiStatus>;
};
export type DeviceOffer = { key: string; label: string; detail?: string; held?: boolean; expiresAt?: string };
export type DeviceLease = {
  key: string; label: string;
  /** `host:port` for `adb connect`, or the serial of a device already attached to this machine. */
  adb: string;
  expiresAt?: string;
  /** The person held this device before this call: omem leaves it held when the session closes. */
  held?: boolean;
};
export type DeviceProvider = {
  id: string; label: string;
  /** Devices this person holds (`held`) or may take now. */
  list(ctx: CallContext): Promise<DeviceOffer[]>;
  /** Take one (the named one, or any when no key) for about `minutes`. */
  acquire(ctx: WriteContext, req: { key?: string; minutes?: number }): Promise<DeviceLease>;
  release(ctx: WriteContext, req: { key: string }): Promise<void>;
  renew?(ctx: WriteContext, req: { key: string; minutes: number }): Promise<{ expiresAt?: string }>;
};
export type RetrievalKind ="chunk" | "page" | "memory";
export type RetrievalRef = { type: RetrievalKind | "source"; id: string; score?: number };
export type Retriever = {
  id: string; label: string;
  search(ctx: CallContext, req: { query: string; spaces: string[]; kinds: RetrievalKind[]; limit: number }): Promise<RetrievalRef[]>;
};
export type Reranker = {
  id: string; label: string;
  score(ctx: CallContext, req: { query: string; candidates: { id: string; text: string }[] }): Promise<number[]>;
};
/** The host supplies texts in the plugin's authorized spaces. Content may leave this machine. */
export type EmbedderProvider = {
  id: string; name: string;
  model: string; dimensions: number;
  maxBatch?: number; maxChars?: number;
  embed(texts: string[], kind: "query" | "passage", signal: AbortSignal): Promise<number[][] | Float32Array[]>;
};
export type SourceDisplay =
  | { kind: "table"; columns: string[]; rowLines: [number, number][] }
  | { kind: "records"; items: { title: string; lines: [number, number] }[] };
export type ParserInput = { name: string; url?: string; mimeType?: string; bytes: Uint8Array };
export type ParsedSource = { title?: string; text: string; meta?: Record<string, string>; display?: SourceDisplay };
export type SourceParser = {
  id: string; label: string;
  match: { extensions?: string[]; mimeTypes?: string[]; urlPatterns?: string[] };
  parse(ctx: CallContext, input: ParserInput): Promise<ParsedSource>;
};
export type WikiPageKind = {
  kind: string; label: string; describe: string; template: string;
  check?(ctx: CallContext, page: { slug: string; title: string; body: string }): Promise<{ line?: number; message: string }[]>;
  upkeep?: { everyDays?: number; onSourcesChanged?: boolean };
};
export type OutletIdentity = { provider: string; subject: string };
export type OutletRecipient = { id: string; identities: OutletIdentity[] };
export type OutNotification = {
  about?: { title: string; link: string };
  user: OutletRecipient; title: string; body: string; link: string | null;
  urgency: "normal" | "urgent" | "silent" | "later"; dedupKey: string;
};
export type OutAsk = OutNotification & {
  kind: string; options: { label: string }[]; fields: Record<string, unknown>[];
  requiresApproval: boolean; allowText: boolean; expiresAt: string | null;
};
export type Notifier = {
  id: string; name: string;
  resolve?(user: OutletRecipient, signal: AbortSignal): Promise<{ ok: boolean; hint?: string }>;
  deliver(n: OutNotification, signal: AbortSignal): Promise<{ ref?: string }>;
  update?(ref: string, n: OutNotification, signal: AbortSignal): Promise<void>;
  ask?(a: OutAsk, signal: AbortSignal): Promise<{ ref?: string }>;
  retract?(ref: string, signal: AbortSignal): Promise<void>;
};
export type OutletAnswer = {
  notifier: string; ref: string; user: OutletIdentity;
  choice?: number; values?: Record<string, unknown>; text?: string; approved?: boolean;
};
export type FlowEvidence = { text: string; link?: string };
export type FlowContext = {
  item: { id: string; title: string; spaceId: string };
  stage: { id: string; name: string; since: string };
  with: unknown;
  materials: { kind: string; ref: string }[];
};
export type FlowProvider = { id: string; name: string; describe: string; params?: Record<string, unknown> };
export type FlowSignal = FlowProvider & {
  check(ctx: FlowContext, signal: AbortSignal): Promise<{ done: boolean; evidence?: FlowEvidence[]; waitingOn?: string; recheckAfterSec?: number }>;
};
export type RunnerResult = { ref: string; status: "running" | "done" | "failed"; summary?: string; evidence?: FlowEvidence[] };
export type StageRunner = FlowProvider & {
  /** Repeat calls with the same key, including after a host restart, must return the same operation. */
  start(ctx: FlowContext & { attempt: number; idempotencyKey: string; settings: Record<string, unknown> }, signal: AbortSignal): Promise<RunnerResult>;
  check?(ref: string, signal: AbortSignal): Promise<RunnerResult>;
  cancel?(ref: string, signal: AbortSignal): Promise<void>;
};
export type GateScope = { flows?: string[]; stages?: string[] };
export type StageGate = {
  id: string; name: string; describe: string; applies?: GateScope;
  review(ctx: Pick<FlowContext, "item" | "stage"> & { result: { summary: string; evidence: FlowEvidence[] }; by: string },
    signal: AbortSignal): Promise<{ ok: true } | { ok: false; reason: string; evidence?: FlowEvidence[] }>;
};
export type ProcessApi = {
  telemetry(def: TelemetrySubscription): void;
  stageGate(def: StageGate): void;
  stageRunner(def: StageRunner): void;
  flowSignal(def: FlowSignal): void;
  answerAsk(input: OutletAnswer): Promise<void>;
  notifier(def: Notifier): void;
  retriever(def: Retriever): void;
  reranker(def: Reranker): void;
  embedder(def: EmbedderProvider): void;
  sourceParser(def: SourceParser): void;
  wikiPageKind(def: WikiPageKind): void;
  subscribe(def: Subscription): void;
  reviewProvider(def: ReviewProvider): void;
  itemProvider(def: ItemProvider): void;
  metricProvider(def: MetricProvider | WindowMetricProvider): void;
  ciProvider(def: CiProvider): void;
  deviceProvider(def: DeviceProvider): void;
};
