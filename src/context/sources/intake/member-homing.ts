import { seqFilter } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { personalSpaceOwner } from "../../../kernel/identity/space-jobs.ts";
import { all, dbTurn, one, run, setKv, tx } from "../../../core/db.ts";
import { OWNER, findUser } from "../../../core/users.ts";
import { json, now } from "../../../core/util.ts";
import type { Source } from "../store.ts";
import { missingReaders, startReaderChecks, waitForReaders } from "./member-readers.ts";

/**
 * A member's documents becoming team knowledge (docs/v2/loops/archive-routing.md, “成员的文档”).
 *
 * What a member's own Feishu connection reads lands in their personal space. A document there that
 * belongs to a team's business follows a mapped knowledge base or the archivist's judgement.
 * On once the member may capture into a team space and automatic moves are on. The owner turns it off for everyone
 * (`archive.members`), a member for themselves (`settings.larkDocs.teamHoming`).
 *
 * What it is kept to:
 * - only Feishu documents (never chats, calendar, minutes, a hand-made import, or a copy that carries
 *   other files as its reader saw them), and chats, events and minutes the member said may be shared
 *   (`meta.captureScope`, kernel/identity/capture/rules.ts);
 * - only into a space the member may capture into.
 *
 * Once filed, everyone who reads that space reads the document: that is what filing it there is for.
 * A member who wants theirs read in full only by those Feishu lets view them says so
 * (`settings.larkDocs.teamHomingByAccess`, off unless they turn it on): the document then carries
 * that as its own property (`sources.visibility = 'lark-access'`, src/kernel/identity/visibility.ts), apart
 * from the space's setting, and a manager of the space may change it on the document.
 */

/** The member whose personal space this is; null for the owner's, or for a space that is not personal. */
export async function memberOfSpace(app: App, spaceId: string): Promise<string | null> {
  const owner = await personalSpaceOwner(app, spaceId);
  return owner === OWNER ? null : owner;
}

/** Team spaces this member may capture into: where their documents may be filed. */
export async function teamSpacesFor(app: App, userId: string): Promise<string[]> {
  return seqFilter((await all<{ id: string }>(app.db, "select id from spaces where kind not in ('personal', 'worktree') order by id")).map((s) => s.id), (id) => can(app, userId, "capture.route", id));
}

/** The member's own switch (their account page); on unless they turned it off. */
export const memberHomingWanted = async (app: App, userId: string) => (await findUser(app, userId))?.settings.larkDocs?.teamHoming !== false;

/** Whether anything of this member's may be filed into team spaces now, as the installation has it. */
async function homingOpen(app: App, userId: string) {
  const cfg = app.config.archive;
  return cfg.autoMove && cfg.members !== false && (await teamSpacesFor(app, userId)).length > 0;
}
/** Whether this member's documents are filed into team spaces now. */
export const memberHomingOn = async (app: App, userId: string) => await homingOpen(app, userId) && await memberHomingWanted(app, userId);

/** A Feishu document, as the reader's connection gave it and nothing more. */
export const promotable = (s: { kind: string; meta?: Record<string, unknown> | null }) =>
  s.kind === "doc" && typeof s.meta?.documentId === "string" && !!s.meta.documentId && !s.meta.perReader;

/** Whether this of a member's is judged for a team space now: what they said may be shared (kernel/identity/capture/rules.ts), and documents while that is on. */
export const judgedForTeam = async (app: App, userId: string, s: { kind: string; meta?: Record<string, unknown> | null }) =>
  s.meta?.captureScope === "shared" ? await homingOpen(app, userId) && (s.kind !== "doc" || promotable(s)) : promotable(s) && await memberHomingOn(app, userId);

/** Told with the materials rather than in the role: a one-to-one stays where it is unless its owner said it may be shared. */
export const shareableNote = (list: { shareable?: true }[]) => (list.some((c) => c.shareable) ? "；带 shareable 的，它的主人说了这份可以共享，一对一私聊也按内容判断归属，看不出属于哪个空间的照旧留下" : "");

/** The member asked for their filed documents to be read in full only by those Feishu lets view them. */
export const memberHomingByAccess = async (app: App, userId: string) => (await findUser(app, userId))?.settings.larkDocs?.teamHomingByAccess === true;

/** Kept in `settings.larkDocs` beside the switches above: ask me before filing, and knowledge-base places to leave alone. */
export type HomingPrefs = { teamHomingAsk?: boolean; teamHomingSkipDirs?: { token: string; label: string }[] };
export const homingPrefs = async (app: App, userId: string) => ((await findUser(app, userId))?.settings.larkDocs ?? {}) as HomingPrefs;

/** What goes with filing a member's document into a team space: their read restriction, and that they have seen it. */
export async function markFiled(app: App, id: string, member: string, byAccess: boolean) {
  if (byAccess) await run(app.db, "update sources set visibility = 'lark-access' where id = ? and visibility = 'space'", id);
  // Who brought it in keeps being counted among those who have seen it.
  await run(app.db, "insert into source_viewers(source_id,user_id,evidence,at) values(?,?,'captured',?) on conflict(source_id,user_id) do nothing", id, member, now());
}

/** A mapped document goes through the same sharing filters as an archivist's move.
 * A copy already in the team space absorbs it and stays the team's. */
export async function fileForMember(app: App, member: string, s: Pick<Source, "id" | "spaceId" | "hash" | "kind" | "meta">,
  target: string, reason: string, asked: boolean) {
  const { fileSource } = await import("../filter/share.ts");
  const byAccess = await memberHomingByAccess(app, member);
  const detail = { member, ...(byAccess ? { byAccess: true } : {}) };
  const there = s.kind === "doc" && !!s.meta.wikiSpaceId && await one<{ id: string }>(app.db,
    `select t.id from sources t join sources s on s.id = ?
      where t.space_id = ? and t.kind = 'doc' and t.deleted_at is null and (t.origin_key = s.origin_key or t.uri = s.uri) limit 1`, s.id, target);
  if (there) {
    const { mergeSources } = await import("../links/duplicates.ts");
    await tx(app.db, async () => {
      await mergeSources(app, s.id, there.id, "kb-home");
      await run(app.db, "insert into source_moves(source_id,from_space,to_space,reason,at,mode,detail) values(?,?,?,?,?,'binding',?)",
        there.id, s.spaceId, target, reason, now(), JSON.stringify({ ...detail, mergedFrom: s.id }));
      await markFiled(app, there.id, member, byAccess);
    });
  } else {
    const filed = await fileSource(app, s.id, target, reason, asked ? "ai" : "binding", undefined, s.hash, detail, asked);
    await markFiled(app, filed.id, member, byAccess);
  }
}

const KB_NIGHTLY = 300;
type Candidate = { id: string; space: string };

/** File mapped documents first. The archivist's separate budget goes to new leads before the backlog.
 * One marked “忽略” stays out of search where it is: it is not carried into a team space. */
export async function sweepMemberHoming(app: App, limit = app.config.archive.nightly) {
  const { MEMBER_PENDING, queueArchive } = await import("./archive.ts");
  const { DRAFT_QUIET_DAYS, lastChanged, leftAlone } = await import("./doc-homing.ts");
  const { kbHome } = await import("./kb-home.ts");
  const { yielder } = await import("./homing.ts");
  const tick = yielder();
  startReaderChecks(app);
  const quiet = Date.now() - DRAFT_QUIET_DAYS * 86400_000;
  const retry: Candidate[] = [], backlog: Candidate[] = [];
  let mapped = 0;
  const members = await all<{ id: string; owner_id: string }>(app.db, "select id, owner_id from spaces where kind = 'personal' and owner_id is not null and owner_id != ?", OWNER);
  for (const { id: space, owner_id: member } of members) {
    if (!app.config.archive.autoMove || app.config.archive.members === false || !await memberHomingWanted(app, member)) continue;
    const allowed = new Set(await teamSpacesFor(app, member));
    if (!allowed.size) continue;
    const prefs = await homingPrefs(app, member);
    const drafts: Candidate[] = [], fresh: Candidate[] = [];
    const rows = await all<{ id: string; hash: string; meta: string; captured_at: string; updated_at: string; mode: string | null; reason: string;
      pending: number; decision_hash: string | null; verdict: string | null; suggested: string; detail: string | null }>(app.db,
      `select s.id, s.hash, s.meta, s.captured_at, s.updated_at, r.mode, r.reason, r.pending, r.decision_hash, r.verdict, r.suggested,
          case when r.verdict in ('unsure', 'readers') then (select m.detail from source_moves m where m.source_id = s.id order by m.id desc limit 1) end detail
        from sources s left join source_routes r on r.source_id = s.id
        where s.space_id = ? and s.kind = 'doc' and s.deleted_at is null and s.visibility <> 'private' and coalesce(s.attention, '') <> 'ignore'
          and coalesce(r.mode, '') <> 'manual' and coalesce(r.verdict, '') <> 'proposed'
          and (json_extract(s.meta, '$.wikiSpaceId') in (select id from wiki_spaces where status = 'mapped' union select wiki_space_id from wiki_node_homes)
            or r.verdict in ('unsure', 'draft', 'readers') or r.source_id is null or (r.mode = 'binding' and r.reason = '采集入口指定空间' and r.decision_hash is null))
        order by s.updated_at desc`, space);
    for (const r of rows) {
      await tick();
      const meta = json<Record<string, unknown>>(r.meta, {});
      if (!promotable({ kind: "doc", meta }) || meta.captureScope === "mine" || meta.captureScope === "private") continue;
      const home = await kbHome(app, meta);
      const direct = home && allowed.has(home.space);
      if (direct || r.verdict === "readers") {
        const target = direct ? home.space : json<string[]>(r.suggested, [])[0];
        if (!allowed.has(target) || (direct && mapped >= KB_NIGHTLY) || await leftAlone(app, meta, prefs)) continue;
        const checkedAt = json<{ readersCheckedAt?: string }>(r.detail, {}).readersCheckedAt;
        const hold = await missingReaders(app, r.id, meta, checkedAt);
        if (hold) {
          if (r.verdict !== "readers" || r.reason !== hold.reason || checkedAt !== hold.readersCheckedAt || r.suggested !== JSON.stringify([target]))
            await waitForReaders(app, r.id, space, r.hash, target, hold, {});
          continue;
        }
        if (!direct) {
          if (retry.length < limit) retry.push({ id: r.id, space });
          continue;
        }
        const kb = home.dir && await one<{ name: string }>(app.db, "select name from wiki_spaces where id = ?", home.kb);
        const reason = kb ? `《${kb.name}》${home.why}` : home.why;
        if (prefs.teamHomingAsk) {
          await run(app.db, `insert into source_routes(source_id, origin_space, mode, reason, decision_hash, pending, verdict, suggested)
            values(?, ?, 'fallback', ?, ?, 0, 'proposed', ?) on conflict(source_id) do update set mode = 'fallback', reason = excluded.reason,
            decision_hash = excluded.decision_hash, pending = 0, verdict = 'proposed', suggested = excluded.suggested`,
            r.id, space, reason, r.hash, JSON.stringify([home.space]));
        } else await fileForMember(app, member, { id: r.id, spaceId: space, hash: r.hash, kind: "doc", meta }, home.space, reason, false);
        mapped++;
        continue;
      }
      if (r.pending || retry.length >= limit) continue;
      if (r.verdict === "unsure") {
        const before = json<{ allowed?: string[] }>(r.detail, {}).allowed ?? [];
        if (json<string[]>(r.suggested, []).some(id => allowed.has(id) && !before.includes(id))) retry.push({ id: r.id, space });
      } else if (r.verdict === "draft") {
        if (r.decision_hash !== r.hash && Date.parse(r.updated_at) <= quiet && lastChanged({ capturedAt: r.captured_at, updatedAt: r.updated_at, meta }) <= quiet)
          drafts.push({ id: r.id, space });
      } else if (fresh.length < limit && (!r.mode || (r.mode === "binding" && r.reason === "采集入口指定空间" && !r.decision_hash))) fresh.push({ id: r.id, space });
    }
    backlog.push(...[...drafts.reverse(), ...fresh].slice(0, limit - backlog.length));
  }
  const batch = [...retry, ...backlog].slice(0, limit);
  for (const { id, space } of batch) {
    await dbTurn(async () => {
      await run(app.db, `insert into source_routes(source_id, origin_space, mode, reason, pending) values(?, ?, 'fallback', ?, 1)
        on conflict(source_id) do update set mode = 'fallback', reason = excluded.reason, pending = 1, verdict = null`, id, space, MEMBER_PENDING);
      await queueArchive(app, id, { soon: true });
    });
  }
  const queued = batch.length;
  if (queued) await setKv(app.db, "member_homing_last", JSON.stringify({ at: now(), queued }));
  return queued;
}
