import { changedLines, coverage, fileChanges, movedCode, rangeText, touchesChange, type FileChange, type Range } from "./changes.ts";
import type { Draft, Segment, Skim } from "./format.ts";
import { piecesOf } from "./notes.ts";
import { draftRanges, type Saved } from "./store.ts";

/**
 * A tour written anew after the code went on keeps what it already said about code that did not change: those
 * explanations are found again by the changed lines themselves and put in the new draft as they were, so only
 * the code that did change is explained again, and what the reader learned still holds.
 */
/** `id`: how the writer names a kept explanation when its step is handed in again. */
export type Carried = { id: string; seg: Segment };

const same = (a: string[], b: string[]) => a.length === b.length && a.every((l, i) => l === b[i]);
/** Where code a range was about is now: the same changed lines in the same file, nearest to where they were. */
export function findAgain(was: FileChange[], now: FileChange[], r: Range): Range | null {
  const at = (files: FileChange[]) => files.find((f) => f.space === r.space && f.path === r.file);
  const before = at(was), after = at(now);
  if (!before || !after || before.status !== after.status) return null;
  const lines = changedLines(before, r);
  if (!lines.length) return null;
  const whole = { space: r.space, file: r.file };
  if (r.start === undefined) return same(changedLines(after, whole), lines) ? whole : null;
  const end = r.end ?? r.start, old = r.side === "old";
  const on = (f: FileChange) => f.blocks.flatMap((b) => (old ? b.removed : b.added).map((text, i) => ({ text, n: (old ? b.oldStart : b.newStart) + i })).filter((l) => l.text.trim()));
  const mine = on(before).filter((l) => l.n >= r.start! && l.n <= end), theirs = on(after);
  // Its edges stay as far from the lines as they were drawn. Code only taken out is found by what was taken out there.
  const found = mine.length
    ? theirs.flatMap((_, i) => (mine.every((l, k) => theirs[i + k]?.text === l.text) ? [{ start: r.start! + theirs[i].n - mine[0].n, end: end + theirs[i + mine.length - 1].n - mine.at(-1)!.n }] : []))
    : after.blocks.flatMap((b) => before.blocks.filter((x) => same(x.removed, b.removed)).map((x) => ({ start: r.start! + b.newStart - x.newStart, end: end + b.newStart - x.newStart })));
  for (const x of found.filter((x) => x.start > 0).sort((a, b) => Math.abs(a.start - r.start!) - Math.abs(b.start - r.start!))) {
    const there: Range = { ...whole, ...x, ...(old ? { side: "old" as const } : {}) };
    if (touchesChange(after, there) && same(changedLines(after, there), lines)) return there;
  }
  return null;
}

/**
 * The draft a tour starts from, or null when so little of the old one still holds that it is better written whole.
 * `again`: pieces to explain anew although their code stayed (the reader kept answers that belong in them).
 */
export function carryOver(saved: Saved, patches: Saved["patches"], again: Set<string>): { draft: Draft; kept: Carried[] } | null {
  const was = fileChanges(saved.patches), now = fileChanges(patches), kept: Carried[] = [];
  const keys = piecesOf(saved);
  const steps = saved.tour.steps.map((s) => ({ ...s, segments: s.segments.flatMap((seg, i) => {
    const key = keys.find((p) => p.step === s.id && p.index === i)!.key, at = again.has(key) ? null : findAgain(was, now, seg);
    if (!at) return [];
    const { start: _s, end: _e, side: _o, ...rest } = seg, moved: Segment = { ...rest, ...at };
    kept.push({ id: `K${kept.length + 1}`, seg: moved });
    return [moved];
  }) })).filter((s) => s.segments.length);
  const skim = saved.tour.skim.filter((x) => x.by === "agent").flatMap((x): Skim[] => {
    const at = findAgain(was, now, x);
    return at ? [{ ...at, reason: x.reason, ...(x.note ? { note: x.note } : {}), by: "agent" }] : [];
  });
  const draft: Draft = { background: saved.tour.background, steps, skim };
  const cover = coverage(now, draftRanges(draft, now), movedCode(now));
  return steps.length && cover.covered * 2 >= cover.total ? { draft, kept } : null;
}

/** What the writer is told about it. */
export function carriedText(c: { draft: Draft; kept: Carried[] }, patches: Saved["patches"], multi: boolean): string {
  const files = fileChanges(patches), left = coverage(files, draftRanges(c.draft, files), movedCode(files)).missing;
  const id = (seg: Segment) => c.kept.find((k) => k.seg === seg)!.id;
  return [
    "## 上一份导读还能用的\n\n代码没变的讲解、背景和可以略读，已经原样放进这一份，不用重交：",
    c.draft.steps.map((s) => `- ${s.id} ${s.title}\n${s.segments.map((g) => `  - ${id(g)} ${rangeText(g, multi)} ${g.what}`).join("\n")}`).join("\n"),
    left.length ? `变了的、新加的在这些地方，只写这些：\n\n${left.slice(0, 80).map((r) => `- ${rangeText(r, multi)}`).join("\n")}` : "每一行改动都还有着落。看一遍讲解和现在的代码对不对得上。",
    "写进原来的步骤时，交那一步的全部代码段，没变的只写 `{ \"keep\": \"K3\" }`；放不进去的开新的一步。没变的讲解如果因为别处的改动说得不对了，就重写那一段。行为变了的，背景也重交。",
  ].join("\n\n");
}
