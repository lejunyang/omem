import { inlinePrefix } from "../sources/links/inline.ts";

/**
 * Matching for the scan tool (app/tools/search.ts). The read process counts every matching line but
 * only sends the indexes and snippets the caller might display. A replay cuts chats by time first,
 * so rows of a kind in textKinds go back whole and the caller runs matchLines on their visible lines.
 */
export type ScanLinesJob = { terms: string[]; context: number; limit: number; lineMax: number; textKinds: string[]; sharedLimit: boolean; keepWholeRefs?: boolean };
type Source = { id: string; uri: string; date: string; kind: string; captured_at: string; level: string | null; updated_at: string };
type ScanLinesRow = Source & { text?: string; matched?: number[]; matchCount?: number; lineCount?: number; snippets?: Record<number, string> };
export type ScanLinesResult = { rows: ScanLinesRow[]; omittedSources: number; omittedHits: number };

// Lowercasing cannot create or remove these characters. Use the same shortcut in the SQL prefilter.
export const needsLower = (term: string) => !/^[\p{Unified_Ideograph}0-9]+$/u.test(term);

export function matchLines(lines: string[], terms: string[], limit: number, visible?: boolean[] | null) {
  const lower = terms.some(needsLower);
  const matched: number[] = [];
  let matchCount = 0;
  for (let i = 0; i < lines.length; i++) {
    if (visible && !visible[i]) continue;
    const line = lower ? lines[i].toLowerCase() : lines[i];
    if (!terms.some(t => line.includes(t))) continue;
    matchCount++;
    if (matched.length < limit) matched.push(i);
  }
  return { matched, matchCount };
}

export function scanLines(rows: (Source & { text: string })[], job: ScanLinesJob): ScanLinesResult {
  const keep = new Set(job.textKinds);
  const out: ScanLinesResult = { rows: [], omittedSources: 0, omittedHits: 0 };
  let remaining = job.limit;
  for (const row of rows) {
    if (keep.has(row.kind)) { out.rows.push(row); continue; }
    const lines = row.text.split("\n");
    const { matched, matchCount } = matchLines(lines, job.terms, remaining);
    if (!matchCount) continue;
    if (!remaining) {
      out.omittedSources++;
      out.omittedHits += matchCount;
      continue;
    }
    // Members and replays need a separate limit per source until the caller filters earlier rows.
    if (job.sharedLimit) remaining -= matched.length;
    const snippets: Record<number, string> = {};
    for (const i of matched)
      for (let k = Math.max(0, i - job.context); k <= Math.min(lines.length - 1, i + job.context); k++)
        snippets[k] ??= inlinePrefix(lines[k], job.lineMax, job.keepWholeRefs === true);
    const { text, ...rest } = row;
    out.rows.push({ ...rest, matched, matchCount, lineCount: lines.length, snippets });
  }
  return out;
}
