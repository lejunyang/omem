import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";
import type { Offered } from "../../../../kernel/agent/runs/source-receipts.ts";
import type { Evidence } from "./evidence.ts";
import type { Reference } from "./score.ts";

type Row = { seq: number; type: string; data: string };
type Seen = { seq: number; read: Offered };

function coverage(ref: Reference, rows: Seen[]) {
  if (!rows.length) return "unknown";
  if (!ref.from || !ref.to) return "object";
  const last = ref.to;
  let next = ref.from, overlap = false;
  for (const { read } of rows.slice().sort((a, b) => a.read.from - b.read.from)) {
    if (read.to < ref.from || read.from > last) continue;
    overlap = true;
    if (read.from <= next) next = Math.max(next, read.to + 1);
    if (next > last) return "all";
  }
  return overlap ? "some" : "elsewhere";
}

/** For the authorized label editor only. Never consult these events when searching or generating a key. */
export async function delivery(app: App, turn: string) {
  const rows = await all<Row>(app.db, `select seq,type,data from run_events
      where run_id=? and type in ('source-read','source-echo','status','evidence-restore') order by seq`, turn);
  const echoes = new Set<number>(), reads: Seen[] = [];
  let compact = 0, restored = 0, chars = 0;
  for (const r of rows) {
    if (r.type === "source-read") {
      const read = json<Offered | null>(r.data, null);
      if (read?.returned) reads.push({ seq: r.seq, read });
    } else if (r.type === "source-echo") {
      const seq = json<{ read?: number }>(r.data, {}).read;
      if (seq && seq < r.seq) echoes.add(seq);
    } else if (r.type === "evidence-restore") {
      const v = json<{ count?: number; chars?: number }>(r.data, {});
      restored += v.count ?? 0;
      chars += v.chars ?? 0;
    } else if (json<{ compact?: unknown }>(r.data, {}).compact) compact++;
  }
  return { compact, restored, chars, match: (ref: Reference, evidence: Evidence) => {
    if (ref.kind !== "source" || !evidence.returnedRevision) return;
    const found = reads.filter(({ read: r }) => r.source === ref.id && r.returned?.revision === evidence.returnedRevision &&
      r.version === evidence.updatedAt);
    return { returned: coverage(ref, found), echoed: coverage(ref, found.filter(r => echoes.has(r.seq))),
      firstRead: reads.findIndex(r => found.includes(r) && (!ref.from || r.read.from <= ref.to! && r.read.to >= ref.from)) + 1 || null };
  } };
}
