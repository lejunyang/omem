import { seqFilter, seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { fileSource } from "../filter/share.ts";
import { all, one, run, setKv } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { findUser, personalSpaceId, updateUser } from "../../../core/users.ts";
import { HttpError, json, zonedParts, zoneMidnight } from "../../../core/util.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { audit, can } from "../../../kernel/identity/permissions.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { moveSource } from "./archive.ts";
import { judgeReadiness } from "./doc-homing.ts";
import { pinHere, settleAtHome, yielder } from "./homing.ts";
import { kbHome } from "./kb-home.ts";
import { homingPrefs, judgedForTeam, markFiled, memberHomingByAccess, memberOfSpace, type HomingPrefs } from "./member-homing.ts";
import { getSource } from "../store.ts";

/**
 * A member's own view of their documents that are now in team spaces (docs/v2/loops/archive-routing.md,
 * “成员看得见、移得回”). Whose a filed document is: `source_moves.detail.member`; they may take those
 * back, whatever their role in the space it is in now. Documents they captured straight into a space
 * because their knowledge base is filed there are listed too, and stay there. Here as well: the
 * documents waiting for their yes, where they said to leave documents alone, and the one-time second
 * look at what was filed before readiness was judged. The owner sees and takes back his own the same way
 * (what a rule or the archivist moved out of his personal space, homing.ts); the rest of filing his is in 归档规则.
 */

/** `access`: who reads it there (the source's visibility). `review`: judged afterwards to be something that had better not be in the team space. */
export type MemberDoc = { id: string; title: string; uri: string; space: string; spaceName: string; access: string; at: string; reason: string; pages: number; returnable: boolean; review?: Review["kind"] };
type Review = { kind: "draft" | "personal"; at: string };
type Filing = { member?: string; review?: Review };

/** `like` narrows the rows (it ignores case and reads `_` as any character); the parsed value decides. */
const jsonPair = (key: string, value: string) => `%${JSON.stringify({ [key]: value }).slice(1, -1)}%`;

/** Moves that filed a document of this member, newest first. */
const filings = async (app: App, userId: string) =>
  (await all<{ id: number; source_id: string; at: string; reason: string; detail: string }>(app.db,
    "select id, source_id, at, reason, detail from source_moves where detail like ? order by id desc", jsonPair("member", userId)))
    .filter((m) => json<Filing>(m.detail, {}).member === userId);

/** Pages of team spaces that cite the source (under its id or one merged into it). */
async function citingPages(app: App, id: string): Promise<string[]> {
  return (await all<{ id: string }>(app.db,
    `select distinct pg.id from page_cites c join pages pg on pg.id = c.page_id join spaces p on p.id = pg.space_id
      where p.kind not in ('personal', 'worktree') and (c.source_id = ? or c.source_id in (select alias_id from source_aliases where source_id = ?))`, id, id)).map((r) => r.id);
}

type Found = Omit<MemberDoc, "pages"> & { reviewedAt?: string };
type Row = { id: string; title: string; uri: string; space: string; space_name: string; visibility: string; meta: string; captured_at: string };
const found = (r: Omit<Row, "meta" | "captured_at">, at: string, reason: string, returnable: boolean): Found =>
  ({ id: r.id, title: r.title, uri: r.uri, space: r.space, spaceName: r.space_name, access: r.visibility, at, reason, returnable });

/** The source as listed here: not deleted, and in a team space. */
const inTeam = (app: App, id: string) => one<Row>(app.db,
  `select s.id, s.title, s.uri, s.space_id space, p.name space_name, s.visibility, s.meta, s.captured_at from sources s join spaces p on p.id = s.space_id
    where s.id = ? and s.deleted_at is null and p.kind not in ('personal', 'worktree')`, id);

async function teamDocs(app: App, userId: string): Promise<Found[]> {
  const out = new Map<string, Found>();
  for (const m of await filings(app, userId)) {
    if (out.has(m.source_id)) continue;
    const r = await inTeam(app, m.source_id);
    const review = json<Filing>(m.detail, {}).review;
    if (r) out.set(r.id, { ...found(r, m.at, m.reason, true), ...(review ? { review: review.kind, reviewedAt: review.at } : {}) });
  }
  const captured = await all<Row>(app.db,
    `select s.id, s.title, s.uri, s.space_id space, p.name space_name, s.visibility, s.meta, s.captured_at from sources s join spaces p on p.id = s.space_id
      where s.kind = 'doc' and s.deleted_at is null and p.kind not in ('personal', 'worktree') and s.meta like ?`, jsonPair("capturedBy", userId));
  for (const r of captured) {
    if (out.has(r.id)) continue;
    const meta = json<Record<string, unknown>>(r.meta, {});
    if (meta.capturedBy === userId && (await kbHome(app, meta))?.space === r.space) out.set(r.id, found(r, r.captured_at, "所在知识库归到了这个空间", false));
  }
  return [...out.values()].sort((a, b) => Number(!!b.review) - Number(!!a.review) || b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
}

/** The owner's, newest first: the last move of each, by a rule or the archivist, out of his personal space to where it still is. */
const hostMoves = (app: App, userId: string, opts: { space?: string; id?: string; limit: number; offset: number }) =>
  all<Omit<Row, "meta" | "captured_at"> & { at: string; reason: string }>(app.db,
    `select s.id, s.title, s.uri, s.space_id space, p.name space_name, s.visibility, m.at, m.reason
      from source_moves m join sources s on s.id = m.source_id and s.space_id = m.to_space join spaces p on p.id = s.space_id join spaces h on h.id = m.from_space
        left join source_routes r on r.source_id = m.source_id
      where h.kind = 'personal' and h.owner_id = ? and p.kind not in ('personal', 'worktree') and s.deleted_at is null and coalesce(m.mode, r.mode, '') in ('ai', 'rule', 'binding', 'follow')
        and not exists (select 1 from source_moves l where l.source_id = m.source_id and l.id > m.id) and (? = '' or s.space_id = ?) and (? = '' or s.id = ?)
      order by m.id desc limit ? offset ?`, userId, opts.space ?? "", opts.space ?? "", opts.id ?? "", opts.id ?? "", opts.limit, opts.offset);
/** A page of them, and how many are in each space: the same moves, counted. */
async function hostDocs(app: App, userId: string, opts: { space?: string; limit: number; offset: number }) {
  const spaces = await all<{ id: string; name: string; n: number }>(app.db,
    `select s.space_id id, p.name, count(*) n
      from source_moves m join sources s on s.id = m.source_id and s.space_id = m.to_space join spaces p on p.id = s.space_id join spaces h on h.id = m.from_space
        left join source_routes r on r.source_id = m.source_id
      where h.kind = 'personal' and h.owner_id = ? and p.kind not in ('personal', 'worktree') and s.deleted_at is null and coalesce(m.mode, r.mode, '') in ('ai', 'rule', 'binding', 'follow')
        and not exists (select 1 from source_moves l where l.source_id = m.source_id and l.id > m.id)
      group by s.space_id, p.name order by s.space_id`, userId);
  const items = await seqMap(await hostMoves(app, userId, opts), async (r): Promise<MemberDoc> => ({ ...found(r, r.at, r.reason, true), pages: (await citingPages(app, r.id)).length }));
  return { items, total: spaces.filter((s) => !opts.space || s.id === opts.space).reduce((n, s) => n + s.n, 0), spaces };
}

/** Their documents now in team spaces, newest first; `spaces`: how many are in each, for the filter. */
export async function memberDocs(app: App, userId: string, opts: { space?: string; limit: number; offset: number }) {
  if (userId === (await hostAccount(app)).userId) return hostDocs(app, userId, opts);
  const every = await teamDocs(app, userId);
  const spaces = new Map<string, { id: string; name: string; n: number }>();
  for (const d of every) {
    const s = spaces.get(d.space) ?? spaces.set(d.space, { id: d.space, name: d.spaceName, n: 0 }).get(d.space)!;
    s.n++;
  }
  const picked = opts.space ? every.filter((d) => d.space === opts.space) : every;
  const items: MemberDoc[] = await seqMap(picked.slice(opts.offset, opts.offset + opts.limit), async ({ reviewedAt: _, ...d }) => ({ ...d, pages: (await citingPages(app, d.id)).length }));
  return { items, total: picked.length, spaces: [...spaces.values()].sort((a, b) => a.id.localeCompare(b.id)) };
}

/**
 * They take documents back into their personal space; `manual` pins them there, so nothing files
 * them out again. Refused as a whole when one is not theirs. `pages`: team pages whose citations of the
 * returned ones no longer open.
 */
export async function returnMemberDocs(app: App, userId: string, ids: string[]) {
  const theirs = userId === (await hostAccount(app)).userId ? new Set(await seqFilter(ids, async (id) => (await hostMoves(app, userId, { id, limit: 1, offset: 0 })).length)) : new Set((await filings(app, userId)).map((m) => m.source_id));
  if (ids.some((id) => !theirs.has(id))) throw new HttpError(403, "只能移回归过去的你自己的文档");
  const own = personalSpaceId(userId);
  const tick = yielder();
  const results: { id: string; ok: boolean; error?: string }[] = [];
  const pages = new Set<string>();
  for (const id of new Set(ids)) {
    try {
      const from = (await inTeam(app, id))?.space;
      if (!from) throw new HttpError(409, "已经删除，或已经不在团队空间里");
      const cited = await citingPages(app, id);
      await fileSource(app, id, own, "本人移回：就留在这里");
      // Moves leave a pointer where the source was. Kept, whatever is captured into that team space from
      // this address later would be written into the member's personal copy, and the team would get none.
      await settleAtHome(app, id, own);
      await audit(app, userId, "source.team_return", `src:${id}`, { from, to: own });
      for (const p of cited) pages.add(p);
      results.push({ id, ok: true });
    } catch (e) {
      results.push({ id, ok: false, error: (e as Error).message });
    }
    await tick();
  }
  return { results, pages: pages.size };
}

/** Documents judged ready for a team space that wait for the member's yes. */
async function waitingDocs(app: App, userId: string) {
  return seqFlatMap(await all<{ id: string; title: string; uri: string; hash: string; suggested: string; reason: string }>(app.db,
    `select s.id, s.title, s.uri, s.hash, r.suggested, r.reason from sources s join source_routes r on r.source_id = s.id
      where s.space_id = ? and s.deleted_at is null and r.verdict = 'proposed' and r.mode != 'manual' order by s.updated_at desc, s.id`, personalSpaceId(userId)), async ({ suggested, ...d }) => {
      const space = await findSpace(app, json<string[]>(suggested, [])[0] ?? "");
      return space ? [{ ...d, target: space.id, targetName: space.name }] : [];
    });
}

/** Knowledge bases and directories the member's documents sit in: what they may say to leave alone. */
async function dirsOf(app: App, userId: string) {
  const dirs = new Map<string, string>();
  for (const r of await all<{ space_id: string; meta: string }>(app.db,
    "select space_id, meta from sources where kind = 'doc' and deleted_at is null and (space_id = ? or meta like ?)", personalSpaceId(userId), jsonPair("capturedBy", userId))) {
    const m = json<Record<string, string | undefined>>(r.meta, {});
    if (r.space_id !== personalSpaceId(userId) && m.capturedBy !== userId) continue;
    if (!m.wikiSpaceId) continue;
    const kb = m.wikiSpaceName || m.wikiSpaceId;
    dirs.set(m.wikiSpaceId, `${kb}（整个知识库）`);
    if (m.wikiParentNodeToken && m.wikiPath) dirs.set(m.wikiParentNodeToken, `${kb} / ${m.wikiPath}`);
  }
  return [...dirs].map(([token, label]) => ({ token, label })).sort((a, b) => a.label.localeCompare(b.label));
}

export async function memberHomingSettings(app: App, userId: string) {
  const prefs = await homingPrefs(app, userId);
  return { ask: !!prefs.teamHomingAsk, skipDirs: prefs.teamHomingSkipDirs ?? [], dirs: await dirsOf(app, userId), waiting: await waitingDocs(app, userId) };
}

export async function setMemberHomingSettings(app: App, userId: string, patch: { ask?: boolean; skipDirs?: { token: string; label: string }[] }) {
  const prefs: HomingPrefs = { ...(patch.ask !== undefined ? { teamHomingAsk: patch.ask } : {}), ...(patch.skipDirs ? { teamHomingSkipDirs: patch.skipDirs } : {}) };
  await updateUser(app, userId, { settings: { larkDocs: { ...(await findUser(app, userId))?.settings.larkDocs, ...prefs } } });
  await audit(app, userId, "account.team-homing", userId, patch);
  return memberHomingSettings(app, userId);
}

/** The member's answer on waiting documents: file them, or keep them where they are for good. */
export async function decideWaitingDocs(app: App, userId: string, ids: string[], file: boolean) {
  const waiting = new Map((await waitingDocs(app, userId)).map((d) => [d.id, d]));
  if (ids.some((id) => !waiting.has(id))) throw new HttpError(409, "有的文档已经不在等你点头的清单里，请刷新");
  const tick = yielder();
  const results: { id: string; ok: boolean; error?: string }[] = [];
  for (const id of new Set(ids)) {
    const d = waiting.get(id)!;
    try {
      if (!file) await pinHere(app, id, "本人决定：就留在这里");
      else {
        if (!await judgedForTeam(app, userId, await getSource(app, id)) || !await can(app, userId, "capture.route", d.target)) throw new HttpError(403, `现在不能归到「${d.targetName}」`);
        const byAccess = await memberHomingByAccess(app, userId);
        const filed = await fileSource(app, id, d.target, d.reason, "ai", undefined, d.hash, { member: userId, ...(byAccess ? { byAccess: true } : {}) }, true);
        await markFiled(app, filed.id, userId, byAccess);
        await audit(app, userId, "source.team_file", `src:${id}`, { to: d.target });
      }
      results.push({ id, ok: true });
    } catch (e) {
      results.push({ id, ok: false, error: (e as Error).message });
    }
    await tick();
  }
  return { results };
}

const REVIEW = "doc_homing_review";

/**
 * Once, over what was filed before readiness was judged: up to `limit` a night get the same judgement,
 * and drafts and personal content are marked in the member's list. Nothing moves. Stops for the night
 * when the decision model is needed and not there.
 */
export async function reviewFiledDocs(app: App, limit = app.config.archive.nightly) {
  const state = json<{ upTo: number; last: number; done?: boolean } | null>((await one<{ value: string }>(app.db, "select value from kv where key = ?", REVIEW))?.value, null)
    ?? { upTo: (await one<{ id: number | null }>(app.db, "select max(id) id from source_moves"))?.id ?? 0, last: 0 };
  if (state.done) return 0;
  const rows = await all<{ id: number; source_id: string; detail: string }>(app.db,
    "select id, source_id, detail from source_moves where id > ? and id <= ? and detail like ? order by id limit ?", state.last, state.upTo, "%\"member\":%", limit);
  const tick = yielder();
  let marked = 0;
  let stopped = false;
  for (const m of rows) {
    const detail = json<Filing>(m.detail, {});
    const doc = detail.member ? await inTeam(app, m.source_id) : undefined;
    // The newest filing is the one the list reads.
    if (doc && !(await filings(app, detail.member!)).some((f) => f.source_id === m.source_id && f.id > m.id)) {
      const r = await judgeReadiness(app, doc.id, { userId: detail.member!, spaceId: doc.space });
      if (!r.judged) {
        stopped = true;
        break;
      }
      if (r.outcome === "draft" || r.outcome === "personal") {
        await run(app.db, "update source_moves set detail = ? where id = ?", JSON.stringify({ ...detail, review: { kind: r.outcome, at: new Date().toISOString() } }), m.id);
        marked++;
      }
    }
    state.last = m.id;
    await tick();
  }
  await setKv(app.db, REVIEW, JSON.stringify({ ...state, done: !stopped && rows.length < limit }));
  return marked;
}

/**
 * Monday's note to each member who had documents filed into team spaces in the week before (and still
 * has them there), has some waiting for their yes, or had some marked as better not there. Once a week
 * each. Returns how many were told.
 */
export async function sendHomingDigests(app: App, at = new Date()) {
  const zone = app.config.timezone;
  const today = zonedParts(at, zone);
  const monday = (weeksBack: number) => new Date(Date.UTC(today.year, today.month - 1, today.day - (today.weekday + 6) % 7 - weeksBack * 7)).toISOString().slice(0, 10);
  const week = monday(0);
  const moved = await all<{ source_id: string; detail: string }>(app.db, "select source_id, detail from source_moves where at >= ? and at < ? and detail like ?",
    zoneMidnight(monday(1), zone).toISOString(), zoneMidnight(week, zone).toISOString(), "%\"member\":%");
  const members = new Map<string, { docs: Set<string>; spaces: Set<string> }>();
  for (const m of moved) {
    const who = json<{ member?: string }>(m.detail, {}).member;
    const doc = who ? await inTeam(app, m.source_id) : undefined;
    if (!who || !doc) continue;
    const entry = members.get(who) ?? members.set(who, { docs: new Set(), spaces: new Set() }).get(who)!;
    entry.docs.add(doc.id);
    entry.spaces.add(doc.space_name);
  }
  const since = zoneMidnight(monday(1), zone).toISOString();
  const everyone = await seqFlatMap(await all<{ id: string }>(app.db, "select id from spaces where kind = 'personal' order by id"), async (s) => await memberOfSpace(app, s.id) ?? []);
  let told = 0;
  for (const userId of everyone) {
    const { docs, spaces } = members.get(userId) ?? { docs: new Set<string>(), spaces: new Set<string>() };
    const waiting = (await waitingDocs(app, userId)).length;
    const marked = (await teamDocs(app, userId)).filter((d) => d.review);
    if (!docs.size && !waiting && !marked.some((d) => d.reviewedAt! >= since)) continue;
    const key = `member_homing_digest:${userId}`;
    if ((await findUser(app, userId))?.status !== "active" || (await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value === week) continue;
    const also = [
      docs.size && waiting ? `还有 ${waiting} 篇等你点头。` : "",
      marked.length ? `清单最前面的 ${marked.length} 篇可能不该在团队里（草稿或个人内容）。` : "",
    ].join("");
    await notify(app, {
      title: docs.size ? `上周有 ${docs.size} 篇文档归到了团队空间` : waiting ? `有 ${waiting} 篇文档等你点头再归到团队空间` : `有 ${marked.length} 篇归到团队空间的文档可能不该在那里`,
      body: (docs.size ? `归到了${[...spaces].join("、")}，能读那里的人都能看。点开看清单，不想放过去的可以移回个人空间。` : "点开看清单。") + also,
      link: "#/account?section=team-documents", urgency: "later", userId,
    });
    await setKv(app.db, key, week);
    told++;
  }
  return told;
}
