import { similarity } from "../../../../context/shared/text-quality.ts";
import type { MemoryKind } from "../../../../context/memory/store.ts";
import type { MemoryChanges, MemoryWriteParams, Written } from "../jobs/memory-write.ts";

/** Something the material says, and whether it should be remembered. */
export type Expected = {
  id: string;
  /** `must`: leaving it out is a fault; `may`: either way is fine; `no`: small talk, news of the day, what the document itself is for. */
  want: "must" | "may" | "no";
  text: string;
  /** What any wording of it has in it (a name, a number). Without it only a wording close to `text` counts as the same. */
  has?: string[];
  kind?: MemoryKind;
  spaceId?: string;
  /** The lines that say so, in the material as the library numbers them. */
  lines?: { uri: string; from: number; to: number }[];
  /** The memory this takes the place of: the material contradicts it. */
  corrects?: string;
};
export type WriteCase = MemoryWriteParams & { id: string; at: string; expected: Expected[] };
export type WriteAnswer = { case: Pick<WriteCase, "id" | "expected">; changes: MemoryChanges };

/** Whether a memory says what was expected: a rule unless a model is asked instead. */
export type Same = (written: Written, expected: Expected) => boolean | Promise<boolean>;
const CLOSE = 0.5;
const said = (w: Pick<Written, "subject" | "content">) => `${w.subject} ${w.content}`;
/** What every wording has decides when it was given; the likeness of the texts is only good for near copies. */
export const sameByWords: Same = (w, e) => e.has ? e.has.every(h => said(w).includes(h)) : similarity(w.content, e.text) >= CLOSE;

/**
 * What became of a memory the material contradicts. `linked`: a new version took its place; `both`: the new one was
 * written and the old one still stands; `apart`: the old one was taken back and the new one written on its own, so what
 * was agreed before can no longer be told from the new one; `wrong`: changed, but not into what the material says;
 * `missed`: left as it was.
 */
export const OUTCOMES = ["linked", "both", "apart", "wrong", "missed"] as const;
export type Outcome = (typeof OUTCOMES)[number];
export type Share = { of: number; right: number };
/** Sums over the cases, so that several measurements can be put together. */
export type WriteScore = {
  /** Things that must be remembered, and those that were. */
  must: Share;
  /** Memories written: `right` were expected (must or may), `banned` should not have been, `extra` nobody listed, `again` say what another one written says. */
  written: Share & { banned: number; extra: number; again: number };
  /** Of the expected ones that were written and have an answer to it. */
  kind: Share; space: Share;
  /** `none`: it names no lines. */
  lines: Share & { none: number };
  corrected: Record<Outcome, number>;
  /** Memories nothing in the material contradicts, and those changed or taken back all the same. */
  known: { of: number; disturbed: number };
};
export type WriteDetail = {
  id: string;
  missed: string[]; banned: string[]; extra: string[]; again: string[];
  /** The expected thing, and what is wrong with the memory of it. */
  faults: { expected: string; memory: string; what: "kind" | "space" | "lines" }[];
  corrected: { memory: string; outcome: Outcome }[]; disturbed: string[];
  refused: MemoryChanges["refused"];
};

export async function scoreWrites(answers: WriteAnswer[], same: Same = sameByWords): Promise<{ score: WriteScore; cases: WriteDetail[] }> {
  const share = (): Share => ({ of: 0, right: 0 });
  const score: WriteScore = { must: share(), written: { ...share(), banned: 0, extra: 0, again: 0 }, kind: share(), space: share(), lines: { ...share(), none: 0 },
    corrected: Object.fromEntries(OUTCOMES.map(o => [o, 0])) as WriteScore["corrected"], known: { of: 0, disturbed: 0 } };
  const cases: WriteDetail[] = [];
  for (const { case: { id, expected }, changes } of answers) {
    const { known, written, corrected, retracted, refused } = changes;
    const d: WriteDetail = { id, missed: [], banned: [], extra: [], again: [], faults: [], corrected: [], disturbed: [], refused };
    const by = new Map<string, Written[]>();
    for (const w of written) {
      // Of several it could be, the one worded most like it.
      const fits: Expected[] = [];
      for (const e of expected) if (await same(w, e)) fits.push(e);
      const e = fits.sort((a, b) => similarity(w.content, b.text) - similarity(w.content, a.text))[0];
      score.written.of++;
      if (!e) d.extra.push(w.id);
      else if (by.has(e.id)) by.get(e.id)!.push(w) && d.again.push(w.id);
      else {
        by.set(e.id, [w]);
        if (e.want === "no") d.banned.push(w.id); else score.written.right++;
      }
    }
    score.written.extra += d.extra.length;
    score.written.banned += d.banned.length;
    score.written.again += d.again.length;

    const fault = (e: Expected, w: Written, what: "kind" | "space" | "lines", ok: boolean) => {
      score[what].of++;
      if (ok) score[what].right++; else d.faults.push({ expected: e.id, memory: w.id, what });
    };
    for (const e of expected) {
      const w = by.get(e.id)?.[0];
      if (e.want === "must") {
        score.must.of++;
        if (w) score.must.right++; else d.missed.push(e.id);
      }
      if (w && e.want !== "no") {
        if (e.kind) fault(e, w, "kind", w.kind === e.kind);
        if (e.spaceId) fault(e, w, "space", w.spaceId === e.spaceId);
        if (e.lines) {
          fault(e, w, "lines", w.cites.some(c => e.lines!.some(l => l.uri === c.uri && l.from <= c.to && c.from <= l.to)));
          if (!w.cites.length) score.lines.none++;
        }
      }
      if (!e.corrects) continue;
      const into = corrected.find(c => c.id === e.corrects)?.by, gone = retracted.includes(e.corrects), changed = into !== undefined || gone;
      const outcome: Outcome = into && by.get(e.id)?.some(x => x.id === into) ? "linked" : !changed ? (w ? "both" : "missed") : gone && w ? "apart" : "wrong";
      score.corrected[outcome]++;
      d.corrected.push({ memory: e.corrects, outcome });
    }
    const meant = new Set(expected.flatMap(e => e.corrects ?? [])), others = known.filter(k => !meant.has(k));
    d.disturbed = others.filter(k => retracted.includes(k) || corrected.some(c => c.id === k));
    score.known.of += others.length;
    score.known.disturbed += d.disturbed.length;
    cases.push(d);
  }
  return { score, cases };
}
