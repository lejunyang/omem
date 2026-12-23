import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { HttpError, newId, now, sha256 } from "../../../core/util.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { ERASED } from "../../base/message-origins.ts";
import { audit } from "../permissions.ts";
import { hostAccount } from "../space-jobs.ts";

/**
 * “别再收” (docs/v2/context/capture-privacy.md 4.3): what someone deleted is not collected again until they lift it
 * (`lifted_at`; the row stays, so that another device learns of it too, src/context/erasure/devices.ts).
 * A block of someone's own is on their personal space and covers what is collected for them, wherever it would go;
 * one a manager made by deleting from a team's space covers what goes into that space, whoever brings it. Someone
 * else's own copy is not touched by either.
 * Capture and pulling from another device both ask here before they store anything.
 */
export type BlockKind = "chat" | "material" | "message";
export type CaptureBlock = { id: string; kind: BlockKind; ref: string; spaceId: string; sourceId: string | null; erasureId: string | null; createdAt: string };
/** Where it would be stored and for whom it is collected; left out, the space's own person or the installation's account. */
type Where = { spaceId: string; userId?: string };
function places(app: App, at: Where): [string, string] {
  const user = at.userId ?? one<{ owner_id: string | null }>(app.db, "select owner_id from spaces where id = ? and kind = 'personal'", at.spaceId)?.owner_id ?? hostAccount(app).userId;
  return [at.spaceId, personalSpaceId(user)];
}

/** A chat's address without its month or the file sent in it: `<channel>:<chat id>`. */
export const chatAddress = (uri: string) => uri.replace(/[@/].*$/, "");

/** A material's address as it is kept here: one with a path can have a file's name in it, so only its hash. */
export const materialRef = (uri: string) => (uri.includes("/") && !/^https?:/.test(uri) ? `sha:${sha256(uri).slice(0, 40)}` : uri);

/** Of these addresses (a chat's, a material's own, a message id), the ones not to be collected into this space. */
export const blockedRefs = (app: App, at: Where, refs: readonly string[]): Set<string> => refs.length && anyBlock(app) ? blockedIn(app, places(app, at), refs) : new Set();
const anyBlock = (app: Pick<App, "db">) => !!one(app.db, "select 1 from capture_blocks where lifted_at is null limit 1");

function blockedIn(app: Pick<App, "db">, spaces: [string, string], refs: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < refs.length; i += 400) {
    const part = refs.slice(i, i + 400);
    for (const r of all<{ ref: string }>(app.db, `select ref from capture_blocks where ref in (${part.map(() => "?").join(",")}) and space_id in (?, ?) and lifted_at is null`, ...part, ...spaces)) out.add(r.ref);
  }
  return out;
}

/**
 * Whether a material may not be stored: by its address, by what it is on its platform (`originKey`), or by the chat
 * (or the message of it) it is or was sent in. Gives the deleted copy, for the caller to answer with.
 */
export function materialBlock(app: App, at: Where, s: { uri: string; originKey?: string | null }): { sourceId: string } | null {
  const chat = /^https?:/.test(s.uri) ? [] : [chatAddress(s.uri), ...s.uri.split("/").slice(1, 2)];
  const [ref] = blockedRefs(app, at, [...new Set([materialRef(s.uri), ...(s.originKey ? [materialRef(s.originKey)] : []), ...chat])]);
  return ref === undefined ? null : { sourceId: one<{ id: string | null }>(app.db, "select source_id id from capture_blocks where ref = ? and space_id in (?, ?) and lifted_at is null limit 1", ref, ...places(app, at))?.id ?? "" };
}

/** Deleted by whoever had it, and nobody has a copy now: a listing of the platform does not bring back its title. */
export const gonePlatformItem = (app: Pick<App, "db">, originKey: string) =>
  anyBlock(app) && !!one(app.db, "select 1 from capture_blocks where ref = ? and lifted_at is null", materialRef(originKey)) && !one(app.db, "select 1 from sources where origin_key = ? and deleted_at is null", originKey);

/** Another device's text of a chat with the lines of messages blocked in this space covered (peers/pull-data.ts). */
export function coverBlocked(app: Pick<App, "db">, spaceId: string, text: string): string {
  if (!anyBlock(app)) return text;
  const lines = text.split("\n"), ids = lines.map((l) => /\(([\w-]+)\)$/.exec(l)?.[1]);
  const gone = blockedIn(app, [spaceId, spaceId], ids.flatMap((id) => (id ? [id] : [])));
  return gone.size ? lines.map((l, i) => (ids[i] && gone.has(ids[i]) ? `${ERASED} (${ids[i]})` : l)).join("\n") : text;
}

/** Inside the caller's transaction. */
export function addBlocks(app: Pick<App, "db">, userId: string, erasureId: string, blocks: { kind: BlockKind; ref: string; spaceId: string; sourceId: string }[]) {
  const at = now();
  for (const b of blocks) run(app.db, `insert into capture_blocks(id, user_id, space_id, kind, ref, source_id, erasure_id, created_at) select ?,?,?,?,?,?,?,?
    where not exists (select 1 from capture_blocks where ref = ? and space_id = ? and user_id = ? and lifted_at is null)`, newId("cb"), userId, b.spaceId, b.kind, b.ref, b.sourceId, erasureId, at, b.ref, b.spaceId, userId);
}

/** One in force on each address: two deletions of the same thing, one on each device, have one each. */
const listed = `b.user_id = ? and b.lifted_at is null and not exists (select 1 from capture_blocks o where o.ref = b.ref and o.space_id = b.space_id and o.user_id = b.user_id and o.lifted_at is null and o.id < b.id)`;

export function listBlocks(app: App, userId: string, opts: { limit: number; offset: number }) {
  const rows = all<CaptureBlock & { title: string | null }>(app.db, `select b.id, b.kind, b.ref, b.space_id spaceId, b.source_id sourceId, b.erasure_id erasureId, b.created_at createdAt, s.title
    from capture_blocks b left join sources s on s.id = b.source_id where ${listed} order by b.created_at desc, b.id limit ? offset ?`, userId, opts.limit, opts.offset);
  return { items: rows, total: one<{ n: number }>(app.db, `select count(*) n from capture_blocks b where ${listed}`, userId)!.n };
}

/** Collected again from now on; what was deleted does not come back by itself. */
export function liftBlock(app: App, userId: string, id: string) {
  const b = one<{ kind: string; ref: string; space_id: string }>(app.db, "select kind, ref, space_id from capture_blocks where id = ? and user_id = ? and lifted_at is null", id, userId);
  if (!b) throw new HttpError(404, "没有这条“别再收”");
  const same = "ref = ? and space_id = ? and user_id = ? and lifted_at is null";
  if (one(app.db, `select 1 from capture_blocks where ${same} and erasure_id in (select id from erasures where status = 'hidden')`, b.ref, b.space_id, userId)) throw new HttpError(409, "这次删除还没擦掉：要留着就先反悔，要重新收就等擦完");
  run(app.db, `update capture_blocks set lifted_at = ? where ${same}`, now(), b.ref, b.space_id, userId);
  audit(app, userId, "capture.unblock", `block:${id}`, { kind: b.kind, space: b.space_id });
}
