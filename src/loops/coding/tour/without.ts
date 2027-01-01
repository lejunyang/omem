import type { Block, FileChange, Range } from "./changes.ts";

/**
 * A file as it would be without what a piece of the tour changed there (docs/v2/loops/coding/code-tour.md §9):
 * what it added is taken out, what it took out is put back.
 */
/** `remove`: it only added code; `restore`: it only took code out; `undo`: it wrote code over. */
export type Act = "remove" | "restore" | "undo";
/** `drop` lines go from line `at` (1-based) of the file as it is now, and `put` goes there. */
type Edit = { at: number; drop: number; put: string[] };

const words = (l: string) => new Set(l.match(/\w+/g));
function closest(line: string, among: string[]): number {
  const mine = words(line), score = among.map((l) => { const w = words(l); return [...w].filter((x) => mine.has(x)).length / (w.size + mine.size || 1); });
  return score.indexOf(Math.max(...score));
}
function editsOf(b: Block, r: Range): Edit[] {
  const from = r.start ?? 0, to = r.end ?? r.start ?? Infinity, inside = (n: number) => n >= from && n <= to;
  if (r.side === "old") {
    const put = b.removed.filter((_, i) => inside(b.oldStart + i));
    return put.length ? [{ at: b.newStart, drop: 0, put }] : [];
  }
  const lines = b.added.map((text, i) => ({ text, n: b.newStart + i })), mine = lines.filter((l) => inside(l.n));
  if (!b.added.length) return b.newStart >= from && b.newStart - 1 <= to ? [{ at: b.newStart, drop: 0, put: b.removed }] : [];
  if (!mine.length) return [];
  if (lines.every((l) => inside(l.n) || !l.text.trim())) return [{ at: b.newStart, drop: b.added.length, put: b.removed }];
  // Pieces that share the lines put in for old ones: each old line goes with the one that reads most like it.
  return [{ at: mine[0].n, drop: mine.length, put: b.removed.filter((old) => inside(b.newStart + closest(old, b.added))) }];
}
const edits = (f: FileChange, r: Range) => f.blocks.flatMap((b) => editsOf(b, r)).filter((e) => e.put.some((l) => l.trim()) || e.drop > 0);

/** What taking the piece back means for the file; null where there is no text to take back. */
export function actOf(f: FileChange, r: Range): Act | null {
  const list = f.binary ? [] : edits(f, r);
  if (!list.length) return null;
  const puts = list.some((e) => e.put.length), drops = list.some((e) => e.drop);
  return puts && drops ? "undo" : puts ? "restore" : "remove";
}

/** `now`: the file with the change, null for one it deleted. Null: the file would not be there. */
export function without(f: FileChange, r: Range, now: string | null): string | null {
  const lines = now === null ? [] : now.split("\n"), list = edits(f, r);
  for (const e of list.toSorted((a, b) => b.at - a.at)) lines.splice(e.at - 1, e.drop, ...e.put);
  if (now === null) return `${lines.join("\n")}\n`;
  return f.status === "added" && !lines.some((l) => l.trim()) ? null : lines.join("\n");
}
