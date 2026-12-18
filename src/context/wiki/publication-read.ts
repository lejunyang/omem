import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { App } from "../../core/app.ts";
import { all, dbBackend, one, tx } from "../../core/db.ts";
import { findSpace } from "../../core/spaces.ts";
import { HttpError, sha256 } from "../../core/util.ts";
import { spaceHome } from "../../kernel/identity/context-ownership.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { sourceVisible } from "../../kernel/identity/visibility.ts";
import { getSource } from "../sources/store.ts";
import { pageFile, serializePage, type Page } from "./pages/storage.ts";
import { checkEvidence } from "./proposals/links.ts";
import { currentLocalNoteReceipt, localWikiSpaceId, verifiedNoteProjection, verifiedWikiSlug, verifiedWikiSourceId } from "./verified-note.ts";

const blocked = () => new HttpError(404, "当前版本没有可核实的 Wiki 正文");
const localFixtures = new WeakMap<App, ReadonlySet<string>>();

/** No config, startup or client can activate this. Other projections are not yet safe to enable. */
export function setVerifiedWikiReadSpacesForTests(app: App, spaceIds: readonly string[]) {
  localFixtures.set(app, new Set(spaceIds));
}
export function isVerifiedWikiReadSpace(app: App, spaceId: string) {
  return localFixtures.get(app)?.has(spaceId) === true;
}
export function suppressUnverifiedWikiIndex(app: App, spaceId: string) {
  if (isVerifiedWikiReadSpace(app, spaceId)) throw blocked();
}

/** Only the exact current projection is returned. An untrusted file is never the source of returned bytes. */
function readVerifiedCurrent(app: App, viewers: readonly string[], spaceId: string, slug: string): Page | null {
  if (!localWikiSpaceId.test(spaceId) || viewers.some(id => !id || !can(app, id, "wiki.view", spaceId))) return null;
  const space = findSpace(app, spaceId);
  if (!space || space.settings.mirror || spaceHome(app, spaceId)?.level !== "space") return null;
  const sourceId = slug.slice("verified-".length), id = `${spaceId}/${slug}`;
  if (!verifiedWikiSourceId.test(sourceId) || verifiedWikiSlug(sourceId) !== slug) return null;
  const receipt = currentLocalNoteReceipt(app, id);
  if (!receipt || receipt.sourceId !== sourceId || viewers.some(id => !receipt.readerIds.includes(id))) return null;
  const source = getSource(app, sourceId);
  if (source.id !== sourceId || source.deletedAt || source.spaceId !== spaceId || source.visibility !== "space"
      || source.hash !== receipt.sourceHash || source.updatedAt !== receipt.sourceUpdatedAt
      || viewers.some(id => sourceVisible(app, id, sourceId) !== true)) return null;
  checkEvidence(app, spaceId, [`src:${sourceId}`]);
  const projection = verifiedNoteProjection(app, source);
  if (!projection) return null;
  const { meta } = projection, body = projection.body.trim() + "\n";
  const bytes = Buffer.from(serializePage(meta, body));
  if (sha256(bytes) !== receipt.pageHash) return null;
  const row = one<{ hash: string; title: string; summary: string; kind: string; body: string; asks: string }>(app.db,
    "select hash,title,summary,kind,body,asks from pages where id=? and space_id=? and slug=?", id, spaceId, slug);
  if (!row || row.title !== meta.title || row.summary !== "" || row.kind !== meta.kind || row.asks !== "[]"
      || row.body !== body || row.hash !== receipt.pageHash) return null;
  const pins = all<{ source_id: string; hash: string; line_start: number | null; line_end: number | null; entry_id: string | null }>(app.db,
    "select source_id,hash,line_start,line_end,entry_id from page_cites where page_id=? limit 2", id);
  const [pin] = pins;
  if (pins.length !== 1 || pin.source_id !== sourceId || pin.hash !== source.hash
      || pin.line_start !== null || pin.line_end !== null || pin.entry_id !== null) return null;

  // Check the actual file version, not the latest Git ref, alias or only the DB index. No following
  // symlinks, and bounded read. Even during a concurrent rename, the response is the verified bytes.
  const file = pageFile(app, spaceId, slug);
  if (realpathSync(dirname(file)) !== join(realpathSync(app.libraryDir), spaceId, "wiki") || constants.O_NOFOLLOW === undefined) return null;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== bytes.length) return null;
    const actual = Buffer.alloc(bytes.length + 1);
    const count = readSync(fd, actual, 0, actual.length, 0);
    if (count !== bytes.length || !actual.subarray(0, count).equals(bytes)) return null;
  } finally { closeSync(fd); }
  return { id, spaceId, slug, meta, body, updatedAt: source.updatedAt };
}

/** Real reader seam, strictly current in an explicitly armed synthetic space; other spaces stay legacy. */
export function wikiCurrentBodyForReader(app: App, viewerId: string, spaceId: string, slug: string, current = true, otherSubjects: readonly string[] = []): Page | undefined {
  if (!isVerifiedWikiReadSpace(app, spaceId)) return undefined;
  if (!current || dbBackend(app.db) !== "sqlite") throw blocked();
  let projection: Page | null;
  try { projection = tx(app.db, () => readVerifiedCurrent(app, [...new Set([viewerId, ...otherSubjects])], spaceId, slug), { mode: "deferred" }); }
  catch { throw blocked(); }
  if (!projection) throw blocked();
  return projection;
}
