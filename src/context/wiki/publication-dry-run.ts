import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { findSpace } from "../../core/spaces.ts";
import { HttpError, sha256 } from "../../core/util.ts";
import { spaceHome } from "../../kernel/identity/context-ownership.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { sourceVisible } from "../../kernel/identity/visibility.ts";
import { getSource } from "../sources/store.ts";
import { perReaderCopy } from "../sources/shared/access.ts";
import { checkSlug, extractCites } from "./pages/storage.ts";
import { checkEvidence } from "./proposals/links.ts";

const MAX_ACTIVE_ACCOUNTS = 128;
const MAX_SOURCES = 32;
const MAX_READER_CHECKS = 256;
const MAX_DRAFT_UNITS = 256_000;

export type WikiPublicationDraft = Readonly<{
  spaceId: string;
  slug: string;
  title: string;
  summary: string | null;
  body: string;
}>;
type SourcePin = Readonly<{ sourceId: string; hash: string; updatedAt: string }>;
export type WikiPublicationReview = Readonly<{
  publisherId: string;
  draftVersion: string;
  /** Frozen by a trusted host. This is not a way for a caller to choose who may read a team page. */
  audience: { kind: "local-wiki"; readerIds: readonly string[] } | { kind: "unknown" };
  /** Complete provenance certified by the host, not a collection of citations inferred from prose. */
  lineage: { kind: "verified"; sources: readonly SourcePin[] } | { kind: "unknown" };
}>;

type BlockReason = "review-unknown" | "publisher" | "target" | "draft-changed" | "audience-unknown" | "audience-changed"
  | "lineage-unknown" | "unproved-citation" | "source-version-changed" | "source-not-ordinary" | "source-access-not-confirmed" | "proof-unavailable";
export type WikiPublicationDryRun =
  | { outcome: "allowed" }
  | { outcome: "blocked"; reason: BlockReason };

const blocked = (reason: BlockReason): WikiPublicationDryRun => ({ outcome: "blocked", reason });
const hashPattern = /^[0-9a-f]{64}$/;
const sourcePattern = /^[A-Za-z0-9_-]+$/;

/** Version of the exact approved fields, including the destination. This is not an approval token. */
export function wikiPublicationDraftVersion(draft: WikiPublicationDraft): string {
  return sha256(JSON.stringify(["wiki-publication-v1", draft.spaceId, draft.slug, draft.title, draft.summary, draft.body]));
}

/**
 * Isolated read-side decision for one proposed local team Wiki publication. Not wired to any production publisher.
 * Neither the review nor allowed is a lease: the eventual publisher must obtain this proof from the
 * host, enforce other checks, and apply a fresh gate to the actual destination and approved bytes.
 */
export function dryRunWikiPublication(app: App, actorId: string, draft: WikiPublicationDraft, review: WikiPublicationReview | null): WikiPublicationDryRun {
  try {
    return decide(app, actorId, draft, review);
  } catch {
    // An unavailable source or permission read cannot turn into a pass or expose underlying details.
    return blocked("proof-unavailable");
  }
}

/** The bounded authenticated Wiki audience for this local space, not a caller-supplied subset. */
export function localWikiPublicationAudience(app: App, spaceId: string): string[] | null {
  const active = all<{ id: string }>(app.db, "select id from users where status='active' and disabled_at is null order by id limit ?", MAX_ACTIVE_ACCOUNTS + 1);
  if (active.length > MAX_ACTIVE_ACCOUNTS) return null;
  return active.filter(row => can(app, row.id, "wiki.view", spaceId)).map(row => row.id);
}

function decide(app: App, actorId: string, draft: WikiPublicationDraft, review: WikiPublicationReview | null): WikiPublicationDryRun {
  if (!review) return blocked("review-unknown");
  if (!actorId || actorId !== review.publisherId) return blocked("publisher");
  const space = findSpace(app, draft.spaceId);
  if (!space || space.settings.mirror || spaceHome(app, draft.spaceId)?.level !== "space") return blocked("target");
  try { if (checkSlug(draft.slug) !== draft.slug) return blocked("target"); }
  catch { return blocked("target"); }
  if (!can(app, actorId, "wiki.write", draft.spaceId)) return blocked("publisher");
  if (typeof draft.title !== "string" || typeof draft.body !== "string" || (draft.summary !== null && typeof draft.summary !== "string")
    || draft.title.length + draft.body.length + (draft.summary?.length ?? 0) > MAX_DRAFT_UNITS || !draft.title.trim() || !draft.body.trim()
    || review.draftVersion !== wikiPublicationDraftVersion(draft)) return blocked("draft-changed");

  // This contract is only the authenticated local Wiki room. Do not silently resolve an unknown
  // audience to membership, or use a caller's selected subset of the actual Wiki readers.
  if (review.audience.kind !== "local-wiki") return blocked("audience-unknown");
  const expected = review.audience.readerIds;
  if (!expected.length || expected.length > MAX_ACTIVE_ACCOUNTS) return blocked("audience-unknown");
  const expectedIds = new Set(expected);
  if (expectedIds.size !== expected.length || expected.some(id => typeof id !== "string" || !id.trim())) return blocked("audience-unknown");
  const readers = localWikiPublicationAudience(app, draft.spaceId);
  if (!readers) return blocked("audience-unknown");
  if (readers.length !== expected.length || readers.some(id => !expectedIds.has(id))) return blocked("audience-changed");

  if (review.lineage.kind !== "verified") return blocked("lineage-unknown");
  const pins = review.lineage.sources;
  if (!pins.length || pins.length > MAX_SOURCES || (readers.length + 1) * pins.length > MAX_READER_CHECKS) return blocked("lineage-unknown");
  const sourceIds = new Set(pins.map(pin => pin.sourceId));
  if (sourceIds.size !== pins.length || pins.some(pin => !sourcePattern.test(pin.sourceId) || !hashPattern.test(pin.hash) || !pin.updatedAt))
    return blocked("lineage-unknown");
  const prose = [draft.title, draft.summary ?? "", draft.body];
  if (prose.some(text => extractCites(text).some(cite => !sourceIds.has(cite.ref)))) return blocked("unproved-citation");

  for (const pin of pins) {
    let source: ReturnType<typeof getSource>;
    try { source = getSource(app, pin.sourceId); }
    catch (error) { if (error instanceof HttpError && error.status === 404) return blocked("source-version-changed"); throw error; }
    if (source.id !== pin.sourceId || source.deletedAt || source.hash !== pin.hash || source.updatedAt !== pin.updatedAt)
      return blocked("source-version-changed");
    // The sharing gate also rejects expanded copies made under one reader. An explicit source
    // restriction is not an ordinary grant even when a legacy row has lost its document id.
    if (source.visibility !== "space" || perReaderCopy(source)
      || (space.settings.larkAccess && source.kind === "doc" && !source.meta.documentId)) return blocked("source-not-ordinary");
    // Use the same conservative admissibility as promotion: per-reader Feishu grants (even for
    // everyone present now) are not evidence this is ordinary information for a team page.
    try { checkEvidence(app, draft.spaceId, [`src:${pin.sourceId}`]); }
    catch (error) { if (error instanceof HttpError && error.status === 422) return blocked("source-not-ordinary"); throw error; }
    // A custom role can read Wiki but not source material. Check current local ACL without calling Feishu.
    if (sourceVisible(app, actorId, pin.sourceId) !== true
      || readers.some(id => sourceVisible(app, id, pin.sourceId) !== true)) return blocked("source-access-not-confirmed");
  }
  return { outcome: "allowed" };
}
