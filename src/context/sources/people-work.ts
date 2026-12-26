import { seqFilter, seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { json } from "../../core/util.ts";
import { OWNER } from "../../core/users.ts";
import { findItem, isClosed } from "../items/store.ts";
import { itemAccess } from "../items/access.ts";
import { listFindings, refsVisible } from "./findings.ts";
import { canonicalSubject, configuredOwnerId, personIds, personKey, profileFacts, subjectName, type ProfileFact } from "./profiles.ts";

/**
 * Who works on what (docs/v2/context/source-findings.md, 人和事对上): read from the shared facts and the
 * findings, never written here. A person's `works_on` facts may point at the owner's item or work line
 * (profile_facts.item_id); findings name the people of each thing they record. Both are read as the
 * reader may see them (every cited source visible, in the run's spaces; the item readable), so a
 * member's or a guest's run gets only its part. What is over (the item closed, nothing new for weeks)
 * is told apart from what is current.
 */

export type Reader = { userId?: string; scope?: string[] | null };
export type WorkItemRef = { id: string; title: string; kind: string; status: string; open: boolean; lineId: string | null };
export type PersonWork = { fact: ProfileFact; item: WorkItemRef | null; current: boolean };
export type PersonOnItem = { subject: string; name: string | null; owner: boolean; roles: string[]; facts: ProfileFact[]; lastAt: string };
export type PersonItem = { item: WorkItemRef; roles: string[]; facts: ProfileFact[]; lastAt: string };

const userOf = (r: Reader) => r.userId ?? OWNER;

/** A person's subject from what a caller has: `person:<…>`, an open_id or an email. */
async function personSubject(app: App, who: string): Promise<string> {
  const w = who.trim();
  return (await canonicalSubject(app, w.startsWith("person:") ? w : `person:${w}`)).subject;
}

/** An item as a reader may see it, with the work line it is or hangs under. */
async function itemRef(app: App, id: string, userId: string): Promise<WorkItemRef | null> {
  const item = await findItem(app, id);
  if (!item || !await itemAccess(app, userId, item, "read")) return null;
  const parent = item.parentId ? await findItem(app, item.parentId) : undefined;
  return {
    id: item.id, title: item.title, kind: item.kind, status: item.status, open: !isClosed(item.status),
    lineId: item.kind === "line" ? item.id : parent?.kind === "line" ? parent.id : null,
  };
}

/**
 * The owner as a person (`person:<key>`): from the id the nightly write-up last saw on the owner's own
 * messages (kv, work-state-job.ts), else the id the main bot's settings name the owner by (configuredOwnerId,
 * never an extra bot's). Null when neither is known.
 */
export async function ownerSubject(app: App): Promise<string | null> {
  const id = (await one<{ value: string }>(app.db, "select value from kv where key = ?", OWNER_ID_KEY))?.value || configuredOwnerId(app);
  return id ? `person:${await personKey(app, id)}` : null;
}
export const OWNER_ID_KEY = "profile_owner_id";
export async function noteOwnerId(app: App, id: string) {
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", OWNER_ID_KEY, id);
}

/**
 * What a person works on, as the reader may see it: current first, newest first; with `includePast`,
 * then what is over (its item closed, or nothing new cited it for three weeks), marked `current: false`.
 */
export async function personWork(app: App, who: string, reader: Reader = {}, opts: { includePast?: boolean; limit?: number } = {}): Promise<PersonWork[]> {
  const userId = userOf(reader);
  return (await seqMap((await profileFacts(app, userId, await personSubject(app, who), { scope: reader.scope ?? null, includeStale: true }))
    .filter((f) => f.aspect === "works_on"), async (f) => ({ fact: f, item: f.itemId ? await itemRef(app, f.itemId, userId) : null, current: !f.stale })))
    .filter((w) => opts.includePast || w.current)
    .sort((a, b) => Number(b.current) - Number(a.current) || (a.fact.updatedAt < b.fact.updatedAt ? 1 : -1))
    .slice(0, opts.limit ?? 8);
}

/**
 * The people on an item, or on a work line and the items under it: who has a current `works_on` fact
 * pointing there, and who the findings of those items name (with their part: driver, asker, decider,
 * helper). Most recent first. `owner` marks the owner (ownerSubject).
 */
export async function peopleOnItem(app: App, itemId: string, reader: Reader = {}, limit = 12): Promise<PersonOnItem[]> {
  const userId = userOf(reader);
  const item = await findItem(app, itemId);
  if (!item || !await itemAccess(app, userId, item, "read")) return [];
  const ids = [item.id, ...(await all<{ id: string }>(app.db, "select id from items where parent_id = ?", item.id)).map((r) => r.id)];
  const out = new Map<string, PersonOnItem>();
  const me = await ownerSubject(app);
  const at = async (subject: string) => {
    let p = out.get(subject);
    if (!p) out.set(subject, (p = { subject, name: await subjectName(app, subject, userId), owner: subject === me, roles: [], facts: [], lastAt: "" }));
    return p;
  };
  const factSubjects = await all<{ subject: string }>(app.db, "select distinct subject from profile_facts where item_id in (select value from json_each(?)) and aspect = 'works_on' and superseded_at is null and retracted = 0", JSON.stringify(ids));
  for (const { subject } of factSubjects) {
    const canonical = subject.startsWith("person:") ? `person:${await personKey(app, subject.slice(7))}` : subject;
    for (const f of await profileFacts(app, userId, canonical, { scope: reader.scope ?? null }))
      if (f.aspect === "works_on" && f.itemId && ids.includes(f.itemId)) {
        const p = await at(canonical);
        if (!p.facts.some((x) => x.id === f.id)) p.facts.push(f);
        if (!p.roles.includes("works_on")) p.roles.push("works_on");
        if (f.updatedAt > p.lastAt) p.lastAt = f.updatedAt;
      }
  }
  for (const id of ids)
    for (const f of await listFindings(app, userId, { item: id, limit: 200, scope: reader.scope ?? null }))
      for (const who of f.people) {
        if (!who.id) continue;
        const p = await at(`person:${await personKey(app, who.id.replace(/^person:/, ""))}`);
        if (!p.roles.includes(who.role)) p.roles.push(who.role);
        if (f.createdAt > p.lastAt) p.lastAt = f.createdAt;
      }
  return [...out.values()].sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1)).slice(0, limit);
}

/**
 * The items and work lines a person is on, as the reader may see them: those their current `works_on`
 * facts point at, and those whose findings name them. Open ones only unless `includeClosed`; most
 * recent first.
 */
export async function personItems(app: App, who: string, reader: Reader = {}, opts: { includeClosed?: boolean; limit?: number } = {}): Promise<PersonItem[]> {
  const userId = userOf(reader);
  const subject = await personSubject(app, who);
  const ids = await personIds(app, subject.slice(7));
  const out = new Map<string, PersonItem>();
  const at = async (itemId: string) => {
    if (out.has(itemId)) return out.get(itemId)!;
    const item = await itemRef(app, itemId, userId);
    if (!item || (!item.open && !opts.includeClosed)) return null;
    const p: PersonItem = { item, roles: [], facts: [], lastAt: "" };
    out.set(itemId, p);
    return p;
  };
  for (const f of await profileFacts(app, userId, subject, { scope: reader.scope ?? null, includeStale: !!opts.includeClosed }))
    if (f.aspect === "works_on" && f.itemId) {
      const p = await at(f.itemId);
      if (!p) continue;
      p.facts.push(f);
      if (!p.roles.includes("works_on")) p.roles.push("works_on");
      if (f.updatedAt > p.lastAt) p.lastAt = f.updatedAt;
    }
  // Findings name people by the id they wrote under, which may be one the address book does not tie to their email.
  const key = subject.slice(7);
  const known = new Map<string, boolean>(ids.map((id) => [id, true]));
  const isThem = async (id: string) => {
    let v = known.get(id);
    if (v === undefined) known.set(id, (v = await personKey(app, id.replace(/^person:/, "")) === key));
    return v;
  };
  const cache = new Map<string, boolean>();
  const rows = await all<{ item_id: string; refs: string; people: string; created_at: string }>(app.db,
    "select item_id, refs, people, created_at from source_findings where superseded_at is null and retracted = 0 and item_id is not null and people != '[]' order by created_at desc limit 2000");
  for (const r of rows) {
    const mine = await seqFilter(json<{ id: string; role: string }[]>(r.people, []), async (x) => x.id && await isThem(x.id));
    if (!mine.length || !await refsVisible(app, userId, json<string[]>(r.refs, []), reader.scope ?? null, cache)) continue;
    const p = await at(r.item_id);
    if (!p) continue;
    for (const x of mine) if (!p.roles.includes(x.role)) p.roles.push(x.role);
    if (r.created_at > p.lastAt) p.lastAt = r.created_at;
  }
  return [...out.values()].sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1)).slice(0, opts.limit ?? 12);
}
