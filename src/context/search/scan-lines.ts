/**
 * The line matching of the `scan` tool (agents/tools.ts), run in the read process next to its query.
 * A broad scan can match several chats of ten-odd MB each; sending their whole text back made the main
 * thread decode hundreds of MB. Each row comes back without its text: the indexes of its matching lines
 * and the lines around the first `perRow` of them (each cut to `lineMax` characters). Rows of a kind in
 * `textKinds` keep their text, because the caller hides some of their lines first (a replay's time cut).
 */
export type ScanLinesJob = { terms: string[]; context: number; perRow: number; lineMax: number; textKinds: string[] };
export type ScanLinesRow = Record<string, unknown> & { kind: string; text?: string; matched?: number[]; lineCount?: number; snippets?: Record<number, string> };

export function scanLines(rows: (Record<string, unknown> & { kind: string; text: string })[], job: ScanLinesJob): ScanLinesRow[] {
  const keep = new Set(job.textKinds);
  const out: ScanLinesRow[] = [];
  for (const row of rows) {
    if (keep.has(row.kind)) { out.push(row); continue; }
    const { text, ...rest } = row;
    const lines = text.split("\n");
    const matched: number[] = [];
    lines.forEach((l, i) => { if (job.terms.some((t) => l.toLowerCase().includes(t))) matched.push(i); });
    if (!matched.length) continue;
    const snippets: Record<number, string> = {};
    for (const i of matched.slice(0, job.perRow))
      for (let k = Math.max(0, i - job.context); k <= Math.min(lines.length - 1, i + job.context); k++)
        snippets[k] ??= lines[k].length > job.lineMax ? lines[k].slice(0, job.lineMax) : lines[k];
    out.push({ ...rest, matched, lineCount: lines.length, snippets });
  }
  return out;
}
