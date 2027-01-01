import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { HttpError, newId, now, sha256 } from "../../../core/util.ts";
import { changedLines, fileChanges, type FileChange, type Range } from "./changes.ts";
import type { Segment } from "./format.ts";
import type { Saved } from "./store.ts";

/**
 * What a reader makes of a tour (docs/v2/loops/coding/code-tour.md §6): where they are, the pieces they have
 * understood, what they asked there, and what should change or be asked of whoever wrote the code. It is theirs
 * and not the tour's: kept apart, one file per reader, and found again by the changed lines themselves when
 * the tour is written anew. Web page and VS Code read and write the same file.
 */
/** A piece of code by what it changes, so it is the same piece under other line numbers. */
export type Place = Range & { lines: string[] };
export type Question = { id: string; at: string; text: string; place?: Place; messageId: string; conversationId: string; /** Stays with the explanation. */ kept?: boolean };
/** `fix`: to change; `ask`: for whoever wrote the code. `sent`: the run it went out with. */
export type Item = { id: string; at: string; kind: "fix" | "ask"; text: string; place?: Place; sent?: string };
export type Notes = {
  /** The step last opened. */
  step?: string;
  read: Place[]; questions: Question[]; items: Item[];
  /** Questions the tour itself raised and the reader took off. */
  dropped: string[];
  conversationId?: string;
  /** The comments for a colleague's branch as the reader left them. */
  draft?: string;
};

const fileOf = (app: App, rootId: string, userId: string) => join(app.runsDir, rootId, "tour", "notes", `${sha256(userId).slice(0, 24)}.json`);
export function notesOf(app: App, rootId: string, userId: string): Notes {
  const file = fileOf(app, rootId, userId);
  return { read: [], questions: [], items: [], dropped: [], ...(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Partial<Notes> : {}) };
}
/** Read, changed and written in one go: two windows of the same reader never undo each other. */
export function changeNotes<T>(app: App, rootId: string, userId: string, change: (n: Notes) => T): T {
  const notes = notesOf(app, rootId, userId), result = change(notes);
  const file = fileOf(app, rootId, userId);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(notes));
  renameSync(`${file}.tmp`, file);
  return result;
}

// ---- finding a piece of code again ------------------------------------------------------------------

const hash = (l: string) => sha256(l).slice(0, 10);
export const keyOf = (p: Place) => sha256(JSON.stringify([p.space, p.file, p.side ?? "", p.lines.length ? p.lines : [p.start, p.end]])).slice(0, 12);
export function placeOf(files: FileChange[], r: Range): Place {
  const f = files.find((x) => x.space === r.space && x.path === r.file);
  const { space, file, start, end, side } = r;
  return { space, file, ...(start !== undefined ? { start, end } : {}), ...(side ? { side } : {}), lines: f ? changedLines(f, r).map(hash) : [] };
}
export type Piece = { step: string; index: number; key: string; seg: Segment; place: Place };
export function piecesOf(saved: Saved): Piece[] {
  const files = fileChanges(saved.patches);
  return saved.tour.steps.flatMap((s) => s.segments.map((seg, index) => {
    const place = placeOf(files, seg);
    return { step: s.id, index, key: keyOf(place), seg, place };
  }));
}
const sameFile = (a: Range, b: Range) => a.space === b.space && a.file === b.file;
/** The piece that now holds most of what was there; none once that code is gone. */
function pieceFor(pieces: Piece[], p: Place): Piece | undefined {
  const same = pieces.find((x) => x.key === keyOf(p));
  if (same) return same;
  const was = new Set(p.lines);
  return pieces.filter((x) => sameFile(x.place, p)).map((x) => ({ x, n: x.place.lines.filter((l) => was.has(l)).length }))
    .filter((c) => c.n * 2 >= Math.min(was.size, c.x.place.lines.length) && c.n > 0).sort((a, b) => b.n - a.n)[0]?.x;
}
/** Understood when every line it changes was, also when the tour now cuts the code up differently. */
function isRead(n: Notes, piece: Piece): boolean {
  const mine = n.read.filter((r) => sameFile(r, piece.place));
  if (!piece.place.lines.length) return mine.some((r) => keyOf(r) === piece.key);
  const seen = new Set(mine.flatMap((r) => r.lines));
  return piece.place.lines.every((l) => seen.has(l));
}

// ---- what the page shows and changes -----------------------------------------------------------------

/** What the code's author has to be asked because nothing says why; gone from the list once the reader took it off. */
const raised = (pieces: Piece[], n: Notes) => pieces.flatMap((p) => p.seg.why.filter((w) => w.source === "none").map((w) => ({ id: `auto:${sha256(`${p.key}${w.text}`).slice(0, 12)}`, kind: "ask" as const, text: w.text, place: p.place })))
  .filter((x) => !n.dropped.includes(x.id));

export function notesView(saved: Saved, n: Notes) {
  const pieces = piecesOf(saved), at = (p?: Place) => (p ? pieceFor(pieces, p)?.key ?? null : null);
  const where = ({ space, file, start, end, side }: Place) => ({ space, file, start, end, side });
  return {
    step: n.step ?? null, draft: n.draft ?? null, conversationId: n.conversationId ?? null,
    pieces: pieces.map((p) => ({ step: p.step, index: p.index, key: p.key, read: isRead(n, p) })),
    questions: n.questions.map(({ place, ...q }) => ({ ...q, kept: !!q.kept, key: at(place), where: place ? where(place) : null })),
    items: [...raised(pieces, n).map((x) => ({ ...x, at: null, sent: null })), ...n.items.map((x) => ({ ...x, sent: x.sent ?? null }))]
      .map(({ place, ...x }) => ({ ...x, key: at(place), where: place ? where(place) : null })),
  };
}
export type NotesView = ReturnType<typeof notesView>;

export type NotesChange =
  | { do: "step"; step: string }
  | { do: "read"; key: string; on: boolean }
  | { do: "add"; kind: Item["kind"]; text: string; key?: string }
  | { do: "edit"; id: string; text: string }
  | { do: "remove"; id: string }
  | { do: "keep"; id: string; on: boolean }
  | { do: "sent"; ids: string[]; run: string }
  | { do: "draft"; text: string };

export function applyChange(n: Notes, saved: Saved, c: NotesChange) {
  const pieces = piecesOf(saved);
  const piece = (key: string) => {
    const p = pieces.find((x) => x.key === key);
    if (!p) throw new HttpError(409, "导读已经重写，这段代码不在里面了，刷新后再试");
    return p;
  };
  const auto = (id: string) => raised(pieces, n).find((x) => x.id === id);
  const missing = () => new HttpError(404, "这一条已经不在了");
  switch (c.do) {
    case "step": n.step = c.step; return;
    case "draft": n.draft = c.text; return;
    case "read": {
      const p = piece(c.key);
      n.read = n.read.filter((r) => !sameFile(r, p.place) || keyOf(r) !== p.key);
      if (c.on) n.read.push(p.place);
      // Understood before the tour cut the code up differently: what is this piece's alone is taken out of those marks.
      else if (isRead(n, p)) {
        const others = new Set(pieces.filter((x) => x !== p && sameFile(x.place, p.place) && isRead(n, x)).flatMap((x) => x.place.lines));
        const own = p.place.lines.filter((l) => !others.has(l)), out = new Set(own.length ? own : p.place.lines);
        n.read = n.read.map((r) => (sameFile(r, p.place) ? { ...r, lines: r.lines.filter((l) => !out.has(l)) } : r)).filter((r) => r.lines.length);
      }
      return;
    }
    case "add": n.items.push({ id: newId("ti"), at: now(), kind: c.kind, text: c.text, ...(c.key ? { place: piece(c.key).place } : {}) }); return;
    case "edit": case "remove": {
      const own = n.items.find((x) => x.id === c.id), x = own ? null : auto(c.id);
      if (!own && !x) throw missing();
      if (x) n.dropped.push(x.id);
      if (c.do === "remove") n.items = n.items.filter((i) => i.id !== c.id);
      else if (own) own.text = c.text;
      else n.items.push({ id: newId("ti"), at: now(), kind: "ask", text: c.text, place: x!.place });
      return;
    }
    case "keep": {
      const q = n.questions.find((x) => x.id === c.id);
      if (!q) throw missing();
      q.kept = c.on;
      return;
    }
    case "sent":
      for (const id of c.ids) {
        const own = n.items.find((x) => x.id === id), x = own ? null : auto(id);
        if (own) own.sent = c.run;
        else if (x) { n.dropped.push(x.id); n.items.push({ id: newId("ti"), at: now(), kind: x.kind, text: x.text, place: x.place, sent: c.run }); }
      }
  }
}
