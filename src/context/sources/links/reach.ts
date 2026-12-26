import { seqFilter } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { findSpace, getSpace } from "../../../core/spaces.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { homeSpaces, PRIORITY, queueRecheck, yielder } from "../intake/homing.ts";
import { entryCite, entryCiteOpen, ENTRY_REVOKED } from "../shared/cites.ts";

/**
 * Whether the readers of a space can open what its Wiki pages cite (docs/v2/loops/archive-routing.md §5).
 * A reader is anyone with `space.read` there; a cited source is out of reach for a reader who may
 * not see it (its space, or the source's own visibility). Read-only; the Wiki check and the web use it.
 *
 * A space may cite thousands of sources: space-level readability is worked out once per (reader,
 * space), only sources with their own visibility are asked one by one, and the work yields to the
 * event loop as it goes.
 *
 * A share entry's citation (sources/shared/cites.ts) is its own entry here, apart from its original's
 * and other entries': `sourceId` is the entry, `space` its target, and readers are judged through it.
 */
export type ReachEntry = {
  sourceId: string;
  /** Empty when the asker may not see the source either. */
  title: string;
  space: string;
  pages: { slug: string; title: string }[];
  /** Readers of the space who cannot open it. */
  blocked: string[];
  /** Readers for whom Feishu has to be asked (a space filtering by document permission). */
  unknown: string[];
  /** In the owner's personal space and open to be judged again (queueUnreachable sends it). */
  rejudgeable: boolean;
  /** A share entry taken back: nobody reads it any more. */
  note?: string;
};

/** Active users who may read the space (the owner included). */
export async function spaceReaders(app: App, spaceId: string) {
  return seqFilter((await all<{ id: string }>(app.db, "select id from users where status = 'active' and disabled_at is null order by id")).map((u) => u.id), (u) => can(app, u, "space.read", spaceId));
}

type Row = { id: string; space_id: string; title: string; kind: string; deleted_at: string | null; visibility: string };

export async function citationReach(app: App, spaceId: string, viewer: string) {
  await getSpace(app, spaceId);
  const tick = yielder();
  const readers = await spaceReaders(app, spaceId);
  const homes = new Set(await homeSpaces(app));
  const rows = await all<{ sid: string; slug: string; title: string }>(app.db,
    `select distinct coalesce(a.source_id, pc.source_id) sid, p.slug, p.title from pages p join page_cites pc on pc.page_id = p.id
       left join source_aliases a on a.alias_id = pc.source_id where p.space_id = ? and pc.entry_id is null order by p.slug`, spaceId);
  const bySource = new Map<string, { slug: string; title: string }[]>();
  for (const r of rows) bySource.set(r.sid, [...(bySource.get(r.sid) ?? []), { slug: r.slug, title: r.title }]);
  const byEntry = new Map<string, { slug: string; title: string }[]>();
  for (const r of await all<{ eid: string; slug: string; title: string }>(app.db,
    "select distinct pc.entry_id eid, p.slug, p.title from pages p join page_cites pc on pc.page_id = p.id where p.space_id = ? and pc.entry_id is not null order by p.slug", spaceId))
    byEntry.set(r.eid, [...(byEntry.get(r.eid) ?? []), { slug: r.slug, title: r.title }]);
  await tick();
  // Who of the readers (and the asker) may read each space at all, worked out once per space.
  const people = [...new Set([...readers, viewer])];
  const spaceCache = new Map<string, { denied: Set<string>; perDoc: boolean }>();
  const spaceOf = async (space: string) => {
    let c = spaceCache.get(space);
    if (!c) {
      c = { denied: new Set(await seqFilter(people, async (u) => !await can(app, u, "space.read", space))), perDoc: !!(await findSpace(app, space))?.settings.larkAccess };
      spaceCache.set(space, c);
    }
    return c;
  };
  const entries: ReachEntry[] = [];
  const ids = [...bySource.keys()];
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    const found = await all<Row>(app.db, `select id, space_id, title, kind, deleted_at, visibility from sources where id in (${part.map(() => "?").join(",")})`, ...part);
    for (const s of found) {
      // Missing and deleted originals are the Wiki check's other finding (a dead citation).
      if (s.deleted_at) continue;
      const sp = await spaceOf(s.space_id);
      // Only a source with its own visibility (restricted, 仅私下, or under a Feishu permission filter — its space's or its own) is asked per person.
      const own = s.visibility !== "space" || sp.perDoc;
      const seen = async (u: string) => (own ? await sourceVisible(app, u, s.id) : !sp.denied.has(u));
      const blocked: string[] = [];
      const unknown: string[] = [];
      for (const u of readers) {
        const v = await seen(u);
        if (v === false) blocked.push(u);
        else if (v === "check") unknown.push(u);
      }
      if (!blocked.length && !unknown.length) continue;
      entries.push({ sourceId: s.id, title: await seen(viewer) === true ? s.title : "", space: s.space_id, pages: bySource.get(s.id)!.slice(0, 20), blocked, unknown, rejudgeable: homes.has(s.space_id) && !["code", "conversation", "activity"].includes(s.kind) });
    }
    await tick();
  }
  for (const [id, pages] of byEntry) {
    await tick();
    const e = await entryCite(app, id);
    // A deleted original is the Wiki check's finding, as for an original cited directly.
    if (!e || e.state === "gone") continue;
    const blocked: string[] = [];
    const unknown: string[] = [];
    for (const u of readers) {
      const v = await entryCiteOpen(app, u, e);
      if (v === false) blocked.push(u);
      else if (v === "check") unknown.push(u);
    }
    if (!blocked.length && !unknown.length) continue;
    entries.push({ sourceId: id, title: await entryCiteOpen(app, viewer, e) === true ? e.original!.title : "", space: e.entry.spaceId, pages: pages.slice(0, 20),
      blocked, unknown, rejudgeable: false, ...(e.state === "revoked" ? { note: ENTRY_REVOKED } : {}) });
  }
  entries.sort((a, b) => b.pages.length - a.pages.length);
  return { space: spaceId, readers, entries, citedSources: bySource.size + byEntry.size };
}

/** Send the cited sources out of reach that sit in the owner's personal space to be judged again, first in line. */
export async function queueUnreachable(app: App, spaceId: string, viewer: string) {
  const ids = (await citationReach(app, spaceId, viewer)).entries.filter((e) => e.rejudgeable).map((e) => e.sourceId);
  const tick = yielder();
  let queued = 0;
  for (let i = 0; i < ids.length; i += 200) {
    queued += await queueRecheck(app, ids.slice(i, i + 200), `被空间 ${spaceId} 的页面引用，用户打不开`, PRIORITY.unreachable);
    await tick();
  }
  return { queued, found: ids.length };
}
