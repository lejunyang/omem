import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { json, now } from "../../core/util.ts";
import { Hold } from "./held.ts";
import { Passages } from "./passages.ts";
import type { Leftover } from "./plan.ts";
import type { SweepContext } from "./traces.ts";

export const UNDO_HOURS = 24;
export type Receipt = {
  /** What went, by kind. */
  cleared: Record<string, number>;
  /** Records it was taken out of, by table. */
  found: Record<string, number>;
  files: number;
  beyond: Leftover[];
  /** The library's Git history was cleaned of it (history/carry-out.ts): when, and how many commits were rewritten. */
  history?: { at: string; commits: number };
  /** Carried out after another device: that one writes again what rested on it, and what it changed is newer than what is changed here. */
  received?: true;
};
export type Row = {
  id: string; user_id: string; scope: string; reason: string | null; status: "hidden" | "erased" | "restored"; sweep: string | null;
  hidden_at: string; erase_at: string; erased_at: string | null; restored_at: string | null; receipt: string; updated_at: string;
  /** What the person unticked: another device leaves it too. */
  kept: string;
};
export type Item = { erasure_id: string; kind: string; ref: string; class: string; space_id: string | null; state: string; detail: string; updated_at: string };
export type Detail = {
  /** For a chat taken in part: its lines, as ranges. */
  lines?: [number, number][];
  /** The item an event or a change is of. */
  item?: string;
  /** A page's covered paragraphs, by their mark: what each still stands on. */
  left?: Record<string, string[]>;
  /** Being written again: the run, how many times it was tried, and how many a memory came back with a deleted passage. */
  run?: string; tries?: number; refused?: number;
  /** Written again. */
  rewritten?: true;
  /** Twice it kept a deleted passage, or did not get done: the person looks at it. The paragraphs, from 1. */
  stuck?: number[];
  /** Came from another device after the deletion, and was cleaned on the way in: there is nothing here to put back. */
  late?: true;
};

export const itemsOf = (app: App, id: string) => all<Item>(app.db, "select * from erasure_items where erasure_id = ?", id);
export const detailOf = (i: { detail: string }) => json<Detail>(i.detail, {});
/** Still to be written again. */
export const waits = (i: Pick<Item, "kind" | "state">) => i.state === "rewrite" || i.kind === "page" && i.state === "masked";

/** Kept with what it has already: something of it may have come back and been taken again. */
export async function addPrints(app: App, id: string, passages: Passages, sole: Passages) {
  const had = await printsOf(app, id), everything = Passages.join([had.all, passages]);
  await run(app.db, "insert into erasure_prints(erasure_id, passages) values(?,?) on conflict(erasure_id) do update set passages = excluded.passages",
    id, JSON.stringify({ all: everything.encode(), sole: sole === passages && had.sole === had.all ? null : Passages.join([had.sole, sole]).encode() }));
}
/** The deletion's fingerprint: all its passages, and those nobody else still has. */
export async function printsOf(app: App, id: string): Promise<{ all: Passages; sole: Passages }> {
  const stored = json<{ all: string; sole: string | null } | null>((await one<{ passages: string }>(app.db, "select passages from erasure_prints where erasure_id = ?", id))?.passages, null);
  const everything = Passages.decode(stored?.all ?? null);
  return { all: everything, sole: stored?.sole ? Passages.decode(stored.sole) : everything };
}

/** For going through the records: whose they are, what to look for. */
export async function contextOf(app: App, e: Row): Promise<SweepContext> {
  const items = await itemsOf(app, e.id), targets = items.filter((i) => i.kind === "source" && i.class === "target");
  return {
    erasureId: e.id, hold: await Hold.open(app, e.id, e.erase_at <= now()), ...await printsOf(app, e.id), people: await peopleOf(app, e.user_id, targets.map((t) => t.space_id)),
    sources: new Map(targets.map((t) => [t.ref, !detailOf(t).lines])), related: new Set(items.flatMap((i) => (i.kind === "run" ? [i.ref] : []))),
  };
}
/** Whose the materials in these spaces were; null: a team's, so anyone's records may have them. */
export async function peopleOf(app: App, userId: string, spaces: (string | null)[]): Promise<Set<string> | null> {
  const homes = new Map((await all<{ id: string; owner_id: string | null }>(app.db, "select id, owner_id from spaces where kind = 'personal'")).map((s) => [s.id, s.owner_id]));
  return spaces.some((s) => !homes.has(s ?? "")) ? null : new Set([userId, ...spaces.flatMap((s) => homes.get(s!) ?? [])]);
}
