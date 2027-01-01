import { seqFilter, seqFlatMap, seqSome } from "../../core/seq.ts";
import { copyFileSync, createReadStream, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { App } from "../../core/app.ts";
import { all, iterate, one, run, tx, type Db } from "../../core/db.ts";
import { findUser } from "../../core/users.ts";
import { json, now } from "../../core/util.ts";
import { ERASED } from "../../kernel/base/message-origins.ts";
import { materialBlock, materialRef } from "../../kernel/identity/capture/blocks.ts";
import { extend } from "../../kernel/modules/extension-points.ts";
import type { Incoming } from "../../kernel/peers/pull.ts";
import { isDefinitionPath } from "../metrics/definitions.ts";
import { pageFile, parsePage, serializePage } from "../wiki/pages/storage.ts";
import { definitionFile, definitionLocation, unbindDefinition } from "../wiki/records/files.ts";
import { citedFrom, runsOnlyAbout } from "./cited.ts";
import { Hold } from "./held.ts";
import { incomingFiles, incomingPath } from "./incoming-files.ts";
import { fileHeld, hide, type Hidden, type HideItem } from "./hide.ts";
import { marksIn, split } from "./pages.ts";
import { Passages } from "./passages.ts";
import { describe, relatedRuns, touchable, type Plan } from "./plan.ts";
import { conclude } from "./rewrite.ts";
import { addPrints, detailOf, itemsOf, peopleOf, UNDO_HOURS, type Row } from "./rows.ts";
import type { Targets } from "./scope.ts";
import { carryOut, goOn, keepItems, takeBack } from "./service.ts";
import { settle } from "./settle.ts";
import { splice } from "./splice.ts";
import { newSweep, sweepPage, type Sweep } from "./traces.ts";

/**
 * Deletions between a person's devices (docs/v2/context/capture-privacy.md 11.10). The record of one travels: what it was
 * of, what was unticked, “别再收”, when it is wiped, whether it was taken back. Each device carries it out on what it has
 * itself, before anything else of the other device is merged, and wipes at the time the first one set. What an undo
 * needs and the fingerprint never leave a device. From a device that has not heard of a deletion yet, what comes is
 * cleaned on the way in.
 */
type Db0 = { db: Db };

/** When the person said not to wait for the day; "" when it only ran out. */
const cutShort = (e: Row) => (Date.parse(e.erase_at) - Date.parse(e.hidden_at) < UNDO_HOURS * 3600_000 ? e.erase_at : "");
/** Their last word counts: an undo stands against a day that ran out elsewhere, not against “现在就擦” said after it. */
const undoStands = (undone: Row, other: Row) => undone.restored_at! > cutShort(other);
const erasure = (from: Db0, id: string) => one<Row>(from.db, "select * from erasures where id = ?", id);

/** The same material on the other side: by its id, else by where it is or what it is on its platform. */
async function sameIn(from: Db, to: Db, id: string): Promise<string | null> {
  if (await one(to, "select 1 from sources where id = ?", id)) return id;
  const merged = await one<{ id: string }>(to, "select source_id id from source_aliases where alias_id = ?", id);
  if (merged) return merged.id;
  const s = await one<{ space_id: string; uri: string; origin_key: string | null }>(from, "select space_id, uri, origin_key from sources where id = ?", id);
  if (!s) return null;
  const at = await one<{ id: string }>(to, "select id from sources where space_id = ? and (uri = ? or origin_key = ?)", s.space_id, s.uri, s.origin_key);
  if (at) return at.id;
  const ref = (await one<{ ref: string }>(from, "select ref from capture_blocks where source_id = ? and kind = 'material'", id))?.ref;
  return ref ? (await all<{ id: string; uri: string }>(to, "select id, uri from sources where space_id = ?", s.space_id)).find((x) => materialRef(x.uri) === ref)?.id ?? null : null;
}

const range = (lines: [number, number][]) => lines.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i));
const idAt = (line: string) => /\(([\w-]+)\)$/.exec(line)?.[1];
/**
 * Which lines of the copy at `to` are the ones a deletion covered in `from`: by their messages; one without a message id
 * by its number, as long as everything above it is the same on both sides.
 */
async function linesIn(from: Db, to: Db, fromId: string, toId: string, lines: number[]): Promise<Map<number, string | null>> {
  const text = async (db: Db, id: string) => (await one<{ text: string }>(db, "select text from sources where id = ?", id))?.text.split("\n");
  const messages = new Set((await all<{ ref: string }>(from, "select ref from capture_blocks where source_id = ? and kind = 'message' and lifted_at is null", fromId)).map((b) => b.ref));
  const theirs = await text(from, fromId), mine = await text(to, toId), out = new Map<number, string | null>();
  if (!mine) return new Map(lines.map((n) => [n, null]));
  mine.forEach((l, i) => { const id = idAt(l); if (id && messages.has(id)) out.set(i + 1, id); });
  const apart = theirs ? theirs.findIndex((l, i) => l !== mine[i] && !l.includes(ERASED)) : 0;
  for (const n of lines) if (theirs?.[n - 1] === ERASED && mine[n - 1] && (apart < 0 || n <= apart)) out.set(n, null);
  return out;
}

// ---- hearing of them -----------------------------------------------------------------

/** Every deletion the other side has, carried out, taken back or wiped here as it was there. Returns those taken back there after they were wiped here. */
async function receive(app: App, remote: Db): Promise<Row[]> {
  const back: Row[] = [];
  for (const r of await all<Row>(remote, "select * from erasures order by hidden_at")) {
    const mine = await erasure(app, r.id);
    if (r.status === "restored") {
      if (!mine) await record(app, r);
      else if (mine.status !== "restored" && undoStands(r, mine)) {
        if (mine.status === "erased") back.push(mine);
        await takeBack(app, mine, r.restored_at!, "erasure.undo");
      }
    } else if (mine && mine.status !== "restored") {
      if (mine.status === "hidden" && r.erase_at < mine.erase_at) await run(app.db, "update erasures set erase_at = ?, updated_at = ? where id = ?", r.erase_at, now(), r.id);
    } else if (!mine || !undoStands(mine, r)) await adopt(app, remote, r);
  }
  // Whatever is lifted on one side is on the other; those of a deletion in force come along.
  for (const b of await all<Record<string, string | null>>(remote, "select * from capture_blocks")) {
    const here = await one<{ lifted_at: string | null }>(app.db, "select lifted_at from capture_blocks where id = ?", b.id);
    if (here ? b.lifted_at && !here.lifted_at : ((await erasure(app, b.erasure_id!))?.status ?? "restored") !== "restored")
      await run(app.db, "insert into capture_blocks(id, user_id, space_id, kind, ref, source_id, erasure_id, created_at, lifted_at) values(?,?,?,?,?,?,?,?,?) on conflict(id) do update set lifted_at = excluded.lifted_at",
        b.id, b.user_id, b.space_id, b.kind, b.ref, b.source_id, b.erasure_id, b.created_at, b.lifted_at);
  }
  return back;
}

/** Only that it was: there is nothing of it here. */
async function record(app: App, r: Row) {
  await run(app.db, "insert into erasures(id, user_id, scope, reason, status, hidden_at, erase_at, erased_at, restored_at, receipt, kept, updated_at) values(?,?,?,?,?,?,?,?,?,?,?,?)",
    r.id, r.user_id, r.scope, r.reason, r.status, r.hidden_at, r.erase_at, r.erased_at, r.restored_at, r.receipt, r.kept, now());
}

async function adopt(app: App, remote: Db, r: Row) {
  const targets: Targets = new Map(), messages: Plan["resolved"]["messages"] = new Map(), also: HideItem[] = [];
  for (const t of await itemsOf({ db: remote } as App, r.id)) {
    const known: HideItem = { kind: t.kind, ref: t.ref, class: t.class as HideItem["class"], spaceId: t.space_id, state: t.state as HideItem["state"], detail: detailOf(t) };
    if (t.kind !== "source") continue;
    // A material that is not here, or that others collect too: noted, for what may still come.
    also.push(known);
    if (t.class !== "target") continue;
    const id = await sameIn(remote, app.db, t.ref), { lines } = detailOf(t);
    if (!id) continue;
    if (!lines) { targets.set(id, null); continue; }
    const at = await linesIn(remote, app.db, t.ref, id, range(lines));
    targets.set(id, new Set(at.keys()));
    messages.set(id, new Map([...at].flatMap(([n, m]) => (m ? [[n, m] as const] : []))));
  }
  if (!await findUser(app, r.user_id)) { await record(app, r); await keepItems(app, r.id, also); return; }
  const runs = await runsOnlyAbout(app, targets), kept = new Set(json<string[]>(r.kept, []));
  const cited = (await touchable(app, r.user_id, await citedFrom(app, targets, runs))).filter((c) => !kept.has(`${c.kind}:${c.id}`));
  const plan: Plan = { resolved: { targets, messages, apply: [], shared: [], managed: false }, targets, cited, runs };
  if (await erasure(app, r.id)) await run(app.db, "delete from erasure_items where erasure_id = ?", r.id);
  await carryOut(app, r, plan, { beyond: (await describe(app, r.user_id, plan)).beyond, quiet: true, also, audit: { action: "erasure.received", detail: { count: targets.size } } });
}

// ---- what comes from a device that has not heard -------------------------------------

type Cleaned = { e: Row; done: Hidden };
/** The other side's data as if it were this one's, to carry out a deletion on it before it is merged. */
const there = (app: App, from: Incoming): App => Object.create(app, { db: { value: from.db }, home: { value: from.dir }, libraryDir: { value: from.libraryDir }, filesDir: { value: from.filesDir }, emit: { value: () => {} } });

/** 口径的正文另有一份在对方的知识库里，手改过还没同步的也不带进来。加密暂存没有目录，按存放路径去掉。 */
async function dropDefinition(from: Incoming, other: App, id: string) {
  const at = await one<{ space: string; uri: string }>(from.db, "select space_id space, uri from sources where id = ? and kind = 'work'", id);
  if (!at || !isDefinitionPath(at.uri)) return;
  if (from.assets) await from.assets.remove("library/" + definitionLocation(at));
  else if (existsSync(from.libraryDir)) rmSync(definitionFile(other, at), { force: true });
  await unbindDefinition(other, id);
}

async function clean(app: App, from: Incoming): Promise<Cleaned[]> {
  const late = await seqFilter(await all<Row>(app.db, "select * from erasures where status <> 'restored' order by hidden_at"), async (e) => ["restored", undefined].includes((await erasure(from, e.id))?.status));
  if (!late.length) return [];
  const other = there(app, from), out: Cleaned[] = [];
  if (from.assets) incomingFiles.set(other, from.assets);
  const sources = new Map<string, boolean>(), related = new Set<string>(), people = new Set<string>();
  let anyone = false;
  for (const e of late) {
    const plan = await findUser(other, e.user_id) ? await planThere(app, from, other, e) : null;
    const said = plan ? await readThere(from, [...plan.targets.keys()]) : [];
    if (!plan || !(plan.cited.length || said.length || await seqSome([...plan.targets.keys()], (id) => one(from.db, "select 1 from sources where id = ? and deleted_at is null", id)))) continue;
    for (const [id, lines] of plan.targets) sources.set(id, lines === null);
    for (const id of await relatedRuns(other, plan)) related.add(id);
    const whose = await peopleOf(app, e.user_id, (await itemsOf(app, e.id)).flatMap((i) => (i.kind === "source" && i.class === "target" ? [i.space_id] : [])));
    if (whose) for (const p of whose) people.add(p); else anyone = true;
    out.push({ e, done: await tx(from.db, async () => {
      for (const [id, lines] of plan.targets) if (!lines) await dropDefinition(from, other, id);
      return hide(other, e.user_id, e.id, plan, await Hold.open(other, e.id, true, true), said);
    }) });
  }
  if (!out.length) return [];
  const c = { erasureId: out[0].e.id, hold: await Hold.open(other, out[0].e.id, true, true), all: Passages.join(out.map((x) => x.done.passages)), sole: Passages.join(out.map((x) => x.done.sole)), people: anyone ? null : people, sources, related };
  for (let s: Sweep | null = newSweep(""); s;) s = await sweepPage(other, c, s);
  for (const f of new Set([...await seqFlatMap(late, (e) => itemsOf(app, e.id)), ...out.flatMap((x) => x.done.items)].flatMap((i) => (i.kind === "file" ? [i.ref] : []))))
    if (!await fileHeld(app, f) && !await fileHeld(other, f)) {
      if (from.assets) await from.assets.remove("files/" + f);
      else rmSync(join(from.filesDir, f), { force: true });
    }
  return out;
}

async function planThere(app: App, from: Incoming, other: App, e: Row): Promise<Plan> {
  const targets: Targets = new Map(), messages: Plan["resolved"]["messages"] = new Map(), kept = new Set(json<string[]>(e.kept, []));
  for (const t of await itemsOf(app, e.id)) if (t.kind === "source" && t.class === "target") {
    const { lines } = detailOf(t), id = await sameIn(app.db, from.db, t.ref) ?? t.ref;
    if (lines) {
      const at = await linesIn(app.db, from.db, t.ref, id, range(lines));
      targets.set(id, new Set(at.keys()));
      messages.set(id, new Map([...at].flatMap(([n, m]) => (m ? [[n, m] as const] : []))));
      continue;
    }
    // Let in again since and collected anew: no longer the deletion's.
    const s = await one<{ space_id: string; uri: string; origin_key: string | null }>(app.db, "select space_id, uri, origin_key from sources where id = ? and deleted_at is null", t.ref);
    if (!s || await materialBlock(app, { spaceId: s.space_id, userId: e.user_id }, { uri: s.uri, originKey: s.origin_key })) targets.set(id, null);
  }
  const runs = await runsOnlyAbout(other, targets), cited = await citedFrom(other, targets, runs);
  return { resolved: { targets, messages, apply: [], shared: [], managed: false }, targets, runs, cited: (await touchable(other, e.user_id, cited)).filter((c) => !kept.has(`${c.kind}:${c.id}`)) };
}

/** What runs over there read of materials that did not come along (unchanged since the last pull): their text, for finding it elsewhere. */
async function readThere(from: Incoming, ids: string[]): Promise<string[]> {
  const away = await seqFilter(ids, async (id) => !await one(from.db, "select 1 from sources where id = ?", id)), out: string[] = [];
  if (away.length) for await (const e of iterate<{ data: string }>(from.db, "select data from run_events where type = 'tool'")) {
    const output = away.some((id) => e.data.includes(id)) && json<{ output?: unknown }>(e.data, {}).output;
    if (typeof output === "string") out.push(output);
  }
  return out;
}

// ---- pages ---------------------------------------------------------------------------

/** The same page's file in the other library. */
const fileThere = (app: App, from: Incoming, id: string) => { const { spaceId, slug } = split(id); return join(from.libraryDir, relative(app.libraryDir, pageFile(app, spaceId, slug))); };
const fileHere = (app: App, id: string) => { const { spaceId, slug } = split(id); return pageFile(app, spaceId, slug); };

// Reconcile erasures only when both pages can be parsed within the same limit.
// Copying a page verbatim needs no parsing.
function pageForMerge(file: string) {
  if (statSync(file).size > 8 * 1024 * 1024) throw new Error("待核对已删内容的页面过大，已停止导入");
  return readFileSync(file, "utf8");
}

async function theirPage(from: Incoming, file: string) {
  if (from.assets) return from.assets.text(incomingPath(from.dir, file));
  return existsSync(file) ? pageForMerge(file) : undefined;
}

/**
 * Before the libraries are merged. A page both sides covered, or one of them has written again since, is the same page
 * for Git: where nothing but the covered paragraphs differs, theirs is taken. A page of theirs just covered on the way
 * in gives way to the one here. While a deletion that touches their pages can still be taken back they are not merged
 * at all: Git would not bring the covered paragraphs again after an undo.
 */
async function library(app: App, from: Incoming, cleaned: Cleaned[]): Promise<boolean> {
  const covered = cleaned.flatMap(({ e, done }) => done.items.flatMap((i) => (i.kind === "page" ? [{ id: i.ref, open: e.erase_at > now() }] : [])));
  if (covered.some((p) => p.open)) return false;
  for (const { id } of covered) {
    const here = fileHere(app, id), theirs = fileThere(app, from, id);
    if (!existsSync(here)) continue;
    if (from.assets) {
      const page = await from.assets.get(incomingPath(from.dir, theirs));
      if (page?.kind === "file") await from.assets.replace(page, createReadStream(here));
    } else if (existsSync(theirs)) copyFileSync(here, theirs);
  }
  for (const p of await all<{ ref: string }>(app.db, "select distinct i.ref from erasure_items i join erasures e on e.id = i.erasure_id where e.status <> 'restored' and i.kind = 'page' and i.state = 'masked'")) {
    const [here, theirs] = [fileHere(app, p.ref), fileThere(app, from, p.ref)];
    const incoming = await theirPage(from, theirs);
    if (!existsSync(here) || incoming === undefined) continue;
    const mine = parsePage(pageForMerge(here)), other = parsePage(incoming);
    if (splice(mine.body, other.body, new Set(marksIn(mine.body).map((m) => m.mark))).body.trim() === other.body.trim()) writeFileSync(here, serializePage({ ...mine.meta, title: other.meta.title, summary: other.meta.summary, asks: other.meta.asks, updated: other.meta.updated }, other.body));
  }
  return true;
}

/** After everything is merged: what was cleaned on the way in is this device's to settle and to write again, and the pages of a deletion taken back elsewhere come back whole. */
async function merged(app: App, from: Incoming, cleaned: Cleaned[], back: Row[]) {
  for (const e of back) for (const i of await itemsOf(app, e.id)) if (i.kind === "page") {
    const [here, theirs] = [fileHere(app, i.ref), fileThere(app, from, i.ref)];
    const incoming = await theirPage(from, theirs);
    if (incoming !== undefined && (!existsSync(here) || marksIn(pageForMerge(here)).some((m) => m.erasure === e.id))) writeFileSync(here, incoming);
  }
  for (const { e, done } of cleaned) await tx(app.db, async () => {
    const came = done.items.filter((i) => !["source", "file", "run", "share"].includes(i.kind) && (i.kind !== "page" || existsSync(fileHere(app, i.ref)) && marksIn(pageForMerge(fileHere(app, i.ref))).some((m) => m.erasure === e.id)));
    if (!came.length) return;
    await keepItems(app, e.id, came.map((i) => ({ ...i, detail: { ...i.detail, late: true } })));
    await addPrints(app, e.id, done.passages, done.sole);
    if ((await erasure(app, e.id))!.status !== "erased") return;
    await settle(app, e.id, true);
    await conclude(app, e.id);
  });
}

extend("erasure", "peerErasure", {
  async incoming(app, from) {
    const back = await receive(app, from.db), cleaned = await clean(app, from);
    return { library: () => library(app, from, cleaned), merged: () => merged(app, from, cleaned, back) };
  },
  replaced: async (app, old) => void await receive(app, old),
  finish: goOn,
});
