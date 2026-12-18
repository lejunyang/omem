// Not registered with an HTTP route, CLI, Agent, scheduler, or config. A production adapter is
// blocked until all published projections, including old ones, enforce current source ACL.
import { linkSync, lstatSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { App } from "../../core/app.ts";
import { dbBackend, one, run, tx } from "../../core/db.ts";
import { findSpace } from "../../core/spaces.ts";
import { now, sha256 } from "../../core/util.ts";
import { spaceHome } from "../../kernel/identity/context-ownership.ts";
import { can, isOwner } from "../../kernel/identity/permissions.ts";
import { getSource, sourceText } from "../sources/store.ts";
import { indexPage, pageFile, serializePage, type PageMeta } from "./pages/storage.ts";
import {
  dryRunWikiPublication, localWikiPublicationAudience, wikiPublicationDraftVersion, type WikiPublicationDraft,
  type WikiPublicationDryRun, type WikiPublicationReview,
} from "./publication-dry-run.ts";

export type VerifiedPublicationSelection = Readonly<{ spaceId: string; sourceId: string }>;
type Refused = Extract<WikiPublicationDryRun, { outcome: "blocked" }>;
type Rejection = Refused | { outcome: "blocked"; reason: "disabled" | "unsupported-store" | "unverified-content" | "target-exists" | "revision-changed" };
type Preview = Rejection | { outcome: "prepared"; revision: string; slug: string };
type Commit = Rejection | { outcome: "published"; pageId: string };
type Candidate = { outcome: "candidate"; draft: WikiPublicationDraft; meta: PageMeta; bytes: string; revision: string };
const blocked = <R extends Rejection["reason"]>(reason: R) => ({ outcome: "blocked" as const, reason });
const validId = /^[\p{L}\p{N}_-]{1,120}$/u;
const validSourceId = /^[A-Za-z0-9_-]{1,120}$/;
const validRevision = /^[a-f0-9]{64}$/;
const MAX_UNITS = 8_000;

function existingFile(path: string) {
  try { return lstatSync(path); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
}

function prepare(app: App, actorId: string, selected: VerifiedPublicationSelection): Candidate | Rejection {
  if (Object.keys(selected).sort().join(",") !== "sourceId,spaceId") return blocked("unverified-content");
  const { spaceId, sourceId } = selected;
  if (!validId.test(spaceId) || !validSourceId.test(sourceId) || !isOwner(app, actorId)) return blocked("publisher");
  const space = findSpace(app, spaceId);
  if (!space || space.settings.mirror || spaceHome(app, spaceId)?.level !== "space") return blocked("target");
  if (!can(app, actorId, "wiki.write", spaceId)) return blocked("publisher");
  const readers = localWikiPublicationAudience(app, spaceId);
  if (!readers?.length) return blocked("audience-unknown");
  const source = getSource(app, sourceId);
  // A single database-backed local note supplies every content byte. No prose, metadata, audience
  // or claim of lineage is accepted from a caller. Feishu, merged aliases, and links are not inputs.
  if (source.id !== sourceId || source.deletedAt || source.spaceId !== spaceId) return blocked("source-version-changed");
  if (source.kind !== "note" || !source.uri.startsWith("note:") || Object.keys(source.meta).length) return blocked("unverified-content");
  const slug = `verified-${sourceId}`;
  const cite = `[原件](src:${sourceId})`;
  const review: WikiPublicationReview = {
    publisherId: actorId, draftVersion: "",
    audience: { kind: "local-wiki", readerIds: readers },
    lineage: { kind: "verified", sources: [{ sourceId, hash: source.hash, updatedAt: source.updatedAt }] },
  };
  const meta: PageMeta = { title: "已核验的材料摘录", kind: "reference", updated: source.updatedAt.slice(0, 10) };
  const seed: WikiPublicationDraft = { spaceId, slug, title: meta.title, summary: null, body: cite };
  const check = (draft: WikiPublicationDraft) => dryRunWikiPublication(app, actorId, draft, { ...review, draftVersion: wikiPublicationDraftVersion(draft) });
  const admissible = check(seed);
  if (admissible.outcome === "blocked") return admissible;
  // No external link/attachment, HTML, wiki link, or hidden cite can become a second source.
  // The literal block itself is host-generated; exclude fences and chars that change parse scope.
  const text = sourceText(app, sourceId);
  if (!text.trim() || text.length > MAX_UNITS || sha256(text) !== source.hash || /[\x00-\x08\x0B-\x1F\x7F<>\[\]`]|:\/\/|\b(?:www\.|data:|file:|mem:|src:|wiki:|msg:)|\/(?:api\/files|api\/artifacts)|\b[a-f0-9]{16}\.[a-z0-9]+/i.test(text))
    return blocked("unverified-content");
  const draft = { ...seed, body: `\`\`\`text\n${text}\n\`\`\`\n\n${cite}` };
  const verified = check(draft);
  if (verified.outcome === "blocked") return verified;
  if (existingFile(pageFile(app, spaceId, slug)) || one(app.db, "select 1 from pages where space_id=? and slug=?", spaceId, slug)
    || one(app.db, "select 1 from page_aliases where space_id=? and alias=?", spaceId, slug)) return blocked("target-exists");
  const bytes = serializePage(meta, draft.body);
  const revision = sha256(JSON.stringify(["wiki-verified-note-v1", actorId, spaceId, space.updatedAt, sourceId,
    source.hash, source.updatedAt, readers, slug, bytes, "absent"]));
  return { outcome: "candidate", draft, bytes, meta, revision };
}

/** Dormant local host harness. Deliberately cannot authorize existing pages, arbitrary drafts, or any delivery. */
export function verifiedWikiPublication(app: App, options: { enabled?: boolean } = {}) {
  const available = () => !options.enabled ? blocked("disabled") : dbBackend(app.db) !== "sqlite" ? blocked("unsupported-store") : null;
  return {
    preview(actorId: string, selection: VerifiedPublicationSelection): Preview {
      try {
        const result = available() ?? tx(app.db, () => prepare(app, actorId, selection), { mode: "deferred" });
        return result.outcome === "candidate" ? { outcome: "prepared", revision: result.revision, slug: result.draft.slug } : result;
      } catch { return blocked("proof-unavailable"); }
    },
    commit(actorId: string, selection: VerifiedPublicationSelection, expectedRevision: string): Commit {
      let installed: { file: string; dev: number; ino: number } | undefined;
      try {
        const off = available();
        if (off) return off;
        if (!validRevision.test(expectedRevision)) return blocked("revision-changed");
        const result = tx(app.db, (): Commit => {
          // BEGIN IMMEDIATE prevents concurrent local SQLite ACL, reader, source and page index writes.
          // Trust neither the preview nor caller fields; re-render and recompute under the same lock.
          const receipt = prepare(app, actorId, selection);
          if (receipt.outcome !== "candidate") return receipt;
          if (receipt.revision !== expectedRevision) return blocked("revision-changed");
          const { draft: { spaceId, slug, body }, meta, bytes } = receipt;
          const file = pageFile(app, spaceId, slug), directory = dirname(file);
          if (!existingFile(directory)?.isDirectory() || realpathSync(directory) !== join(realpathSync(app.libraryDir), spaceId, "wiki")) return blocked("target");
          const staging = mkdtempSync(join(directory, ".verified-"));
          try {
            const candidate = join(staging, "candidate");
            writeFileSync(candidate, bytes, { mode: 0o600, flag: "wx" });
            const stat = lstatSync(candidate);
            const at = now();
            // No reader event before SQLite commit. The exact file can only be created, not replaced.
            run(app.db, "insert into page_writes(space_id,slug,at,actor,run_id) values(?,?,?,?,?)", spaceId, slug, at, "user", null);
            if (!indexPage(app, spaceId, slug, meta, body.trim() + "\n", at, undefined, at, false)) throw new Error("Wiki version already present");
            linkSync(candidate, file);
            installed = { file, dev: stat.dev, ino: stat.ino };
          } finally { rmSync(staging, { recursive: true, force: true }); }
          return { outcome: "published", pageId: `${spaceId}/${slug}` };
        });
        return result;
      } catch {
        // Do not remove an unrelated replacement. A process death between file and DB commit is
        // deliberately not claimed atomic; production registration still needs recovery/visibility.
        if (installed) try {
          const file = existingFile(installed.file);
          if (file?.dev === installed.dev && file?.ino === installed.ino) unlinkSync(installed.file);
        } catch { /* uncertain local write: do not retry */ }
        return blocked("proof-unavailable");
      }
    },
  };
}
