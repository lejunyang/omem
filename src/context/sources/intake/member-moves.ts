import type { App } from "../../../core/app.ts";
import { all, one, run, setKv } from "../../../core/db.ts";
import { findUser, personalSpaceId } from "../../../core/users.ts";
import { HttpError, json, zonedParts, zoneMidnight } from "../../../core/util.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { moveSource } from "./archive.ts";
import { yielder } from "./homing.ts";
import { kbHome } from "./kb-home.ts";

/**
 * A member's own view of their documents that are now in team spaces (docs/v2/loops/archive-routing.md,
 * “成员看得见、移得回”). Whose a filed document is: `source_moves.detail.member`; they may take those
 * back, whatever their role in the space it is in now. Documents they captured straight into a space
 * because their knowledge base is filed there are listed too, and stay there.
 */

export type MemberDoc = { id: string; title: string; uri: string; space: string; spaceName: string; at: string; reason: string; pages: number; returnable: boolean };

/** `like` narrows the rows (it ignores case and reads `_` as any character); the parsed value decides. */
const jsonPair = (key: string, value: string) => `%${JSON.stringify({ [key]: value }).slice(1, -1)}%`;

/** Moves that filed a document of this member, newest first. */
const filings = (app: App, userId: string) =>
  all<{ source_id: string; at: string; reason: string; detail: string }>(app.db,
    "select source_id, at, reason, detail from source_moves where detail like ? order by id desc", jsonPair("member", userId))
    .filter((m) => json<{ member?: string }>(m.detail, {}).member === userId);

/** Pages of team spaces that cite the source (under its id or one merged into it). */
function citingPages(app: App, id: string): string[] {
  return all<{ id: string }>(app.db,
    `select distinct pg.id from page_cites c join pages pg on pg.id = c.page_id join spaces p on p.id = pg.space_id
      where p.kind not in ('personal', 'worktree') and (c.source_id = ? or c.source_id in (select alias_id from source_aliases where source_id = ?))`, id, id).map((r) => r.id);
}

type Found = Omit<MemberDoc, "pages">;
type Row = { id: string; title: string; uri: string; space: string; space_name: string; meta: string; captured_at: string };
const found = (r: Row, at: string, reason: string, returnable: boolean): Found =>
  ({ id: r.id, title: r.title, uri: r.uri, space: r.space, spaceName: r.space_name, at, reason, returnable });

/** The source as listed here: not deleted, and in a team space. */
const inTeam = (app: App, id: string) => one<Row>(app.db,
  `select s.id, s.title, s.uri, s.space_id space, p.name space_name, s.meta, s.captured_at from sources s join spaces p on p.id = s.space_id
    where s.id = ? and s.deleted_at is null and p.kind not in ('personal', 'worktree')`, id);

function teamDocs(app: App, userId: string): Found[] {
  const out = new Map<string, Found>();
  for (const m of filings(app, userId)) {
    if (out.has(m.source_id)) continue;
    const r = inTeam(app, m.source_id);
    if (r) out.set(r.id, found(r, m.at, m.reason, true));
  }
  const captured = all<Row>(app.db,
    `select s.id, s.title, s.uri, s.space_id space, p.name space_name, s.meta, s.captured_at from sources s join spaces p on p.id = s.space_id
      where s.kind = 'doc' and s.deleted_at is null and p.kind not in ('personal', 'worktree') and s.meta like ?`, jsonPair("capturedBy", userId));
  for (const r of captured) {
    if (out.has(r.id)) continue;
    const meta = json<Record<string, unknown>>(r.meta, {});
    if (meta.capturedBy === userId && kbHome(app, meta)?.space === r.space) out.set(r.id, found(r, r.captured_at, "所在知识库归到了这个空间", false));
  }
  return [...out.values()].sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
}

/** The member's documents now in team spaces, newest first; `spaces`: how many are in each, for the filter. */
export function memberDocs(app: App, userId: string, opts: { space?: string; limit: number; offset: number }) {
  const every = teamDocs(app, userId);
  const spaces = new Map<string, { id: string; name: string; n: number }>();
  for (const d of every) {
    const s = spaces.get(d.space) ?? spaces.set(d.space, { id: d.space, name: d.spaceName, n: 0 }).get(d.space)!;
    s.n++;
  }
  const picked = opts.space ? every.filter((d) => d.space === opts.space) : every;
  const items: MemberDoc[] = picked.slice(opts.offset, opts.offset + opts.limit).map((d) => ({ ...d, pages: citingPages(app, d.id).length }));
  return { items, total: picked.length, spaces: [...spaces.values()].sort((a, b) => a.id.localeCompare(b.id)) };
}

/**
 * The member takes documents back into their personal space; `manual` pins them there, so nothing files
 * them out again. Refused as a whole when one is not theirs. `pages`: team pages whose citations of the
 * returned ones no longer open.
 */
export async function returnMemberDocs(app: App, userId: string, ids: string[]) {
  const theirs = new Set(filings(app, userId).map((m) => m.source_id));
  if (ids.some((id) => !theirs.has(id))) throw new HttpError(403, "只能移回归过去的你自己的文档");
  const own = personalSpaceId(userId);
  const tick = yielder();
  const results: { id: string; ok: boolean; error?: string }[] = [];
  const pages = new Set<string>();
  for (const id of new Set(ids)) {
    try {
      const from = inTeam(app, id)?.space;
      if (!from) throw new HttpError(409, "已经删除，或已经不在团队空间里");
      const cited = citingPages(app, id);
      moveSource(app, id, own, "本人移回：就留在这里", "manual");
      // Moves leave a pointer where the source was. Kept, whatever is captured into that team space from
      // this address later would be written into the member's personal copy, and the team would get none.
      run(app.db, "delete from source_locations where source_id = ? and origin_space != ?", id, own);
      // Only its owner reads their personal space; checking Feishu there would lock them out once disconnected.
      run(app.db, "update sources set visibility = 'space' where id = ? and visibility = 'lark-access'", id);
      audit(app, userId, "source.team_return", `src:${id}`, { from, to: own });
      for (const p of cited) pages.add(p);
      results.push({ id, ok: true });
    } catch (e) {
      results.push({ id, ok: false, error: (e as Error).message });
    }
    await tick();
  }
  return { results, pages: pages.size };
}

/**
 * Monday's note to each member who had documents filed into team spaces in the week before (and still
 * has them there). Once a week each. Returns how many were told.
 */
export function sendHomingDigests(app: App, at = new Date()) {
  const zone = app.config.timezone;
  const today = zonedParts(at, zone);
  const monday = (weeksBack: number) => new Date(Date.UTC(today.year, today.month - 1, today.day - (today.weekday + 6) % 7 - weeksBack * 7)).toISOString().slice(0, 10);
  const week = monday(0);
  const moved = all<{ source_id: string; detail: string }>(app.db, "select source_id, detail from source_moves where at >= ? and at < ? and detail like ?",
    zoneMidnight(monday(1), zone).toISOString(), zoneMidnight(week, zone).toISOString(), "%\"member\":%");
  const members = new Map<string, { docs: Set<string>; spaces: Set<string> }>();
  for (const m of moved) {
    const who = json<{ member?: string }>(m.detail, {}).member;
    const doc = who ? inTeam(app, m.source_id) : undefined;
    if (!who || !doc) continue;
    const entry = members.get(who) ?? members.set(who, { docs: new Set(), spaces: new Set() }).get(who)!;
    entry.docs.add(doc.id);
    entry.spaces.add(doc.space_name);
  }
  let told = 0;
  for (const [userId, { docs, spaces }] of members) {
    const key = `member_homing_digest:${userId}`;
    if (findUser(app, userId)?.status !== "active" || one<{ value: string }>(app.db, "select value from kv where key = ?", key)?.value === week) continue;
    notify(app, {
      title: `上周有 ${docs.size} 篇文档归到了团队空间`,
      body: `归到了${[...spaces].join("、")}，能读那里的人都能看。点开看清单，不想放过去的可以移回个人空间。`,
      link: "#/account?section=team-documents", urgency: "later", userId,
    });
    setKv(app.db, key, week);
    told++;
  }
  return told;
}
