import { all, dbTurn, one } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { extend } from "../../../kernel/modules/extension-points.ts";
import { runSubjects, readersFor } from "../../../kernel/identity/run-subjects.ts";
import { canReadRun } from "../../../kernel/identity/permissions.ts";
import { addRunEvent } from "../../../kernel/agent/runs/events.ts";
import { takeCompaction, type Offered } from "../../../kernel/agent/runs/source-receipts.ts";
import type { Restore, Restored } from "../../../kernel/agent/session/recovery.ts";
import { permitted } from "../objects/catalog.ts";
import { original } from "../objects/evidence.ts";
import { queryTerms } from "../tokenize.ts";

const cited = (text: string) => new Set([...text.matchAll(/\bsrc:([\w-]+)/g)].map(m => m[1]));
type Read = { seq: number; read: Offered };
type Previous = { id: string; text: string; related: boolean };

/** Only the immediately preceding answer in the current conversation. Never search other people's histories. */
async function preceding(ctx: ToolContext, at: Extract<Restore, { at: "turn" }>): Promise<Previous | undefined> {
  const { app } = ctx;
  const last = await one<{ id: string; text: string }>(app.db, `select run_id as id,text from messages
    where conversation_id=? and role='assistant' and run_id<>? order by created_at desc,id desc limit 1`, at.thread, ctx.runId!);
  if (!last?.id || !await canReadRun(app, ctx.userId, last.id)) return;
  const prior = await runSubjects(app, last.id);
  if (prior.beneficiaryId !== ctx.userId || prior.identityId !== ctx.userId) return;
  const reply = new Set(queryTerms(last.text.slice(0, 1500)));
  const related = queryTerms(at.text).some(t => t.length >= 2 && reply.has(t));
  return { ...last, related };
}

async function checked(ctx: ToolContext, req: Restore): Promise<Restored> {
  const { app, runId } = ctx, readers = readersFor(ctx);
  const note = req.at === "handover" ? req.note : "";
  const requested = cited(req.at === "turn" || req.at === "history" ? req.text : note);
  const none = { leads: [], unsafe: (!!note || req.at === "history") && requested.size > 0 };
  if (!runId || ctx.actor !== "agent" || ctx.view || ctx.shadow || ctx.role === "guest" || readers.length !== 1 ||
      ctx.boardAccess || ctx.incomingWork || (ctx.tools && !ctx.tools.has("read_source"))) return none;
  const opening = app.config.search.opening;
  const limit = Math.min(2, req.at === "turn" && req.fresh ? opening.first : opening.later);
  if ((!opening.enabled || !limit) && !note && req.at !== "history") return none;
  const subject = await runSubjects(app, runId);
  if (subject.identityId !== ctx.userId || subject.beneficiaryId !== ctx.userId) return none;
  const spaces = ctx.sourceSpaces?.filter(s => !ctx.spaces || ctx.spaces.includes(s)) ?? ctx.spaces ?? undefined;
  const audience = { app, spaces, readers };
  if (req.at === "history") {
    if (requested.size > 24) return none;
    const allowed = await permitted(audience, "sources.view");
    for (const id of requested) if (!await original(audience, allowed, { id, historical: { at: req.time } })) return none;
    return { leads: [] };
  }
  const previous = req.at === "turn" ? await preceding(ctx, req) : undefined;
  if (req.at === "turn" && !previous) return none;
  const sourceRun = previous?.id ?? runId;
  const events = await all<{ seq: number; type: string; data: string }>(app.db,
    `select seq,type,data from run_events where run_id=? and type in ('source-read','source-echo','status','evidence-restore')
        order by seq desc limit 100`, sourceRun);
  const acknowledged = new Set<number>();
  let compact = 0, restored = 0;
  const reads: Read[] = [];
  for (const e of events) {
    if (e.type === "source-echo") acknowledged.add(json<{ read: number }>(e.data, { read: 0 }).read);
    else if (e.type === "source-read") {
      const read = json<Offered | null>(e.data, null);
      if (read?.returned) reads.push({ seq: e.seq, read });
    } else if (e.type === "evidence-restore") restored ||= e.seq;
    else if (json<{ compact?: unknown }>(e.data, {}).compact) compact ||= e.seq;
  }
  if (req.at === "turn" && !req.fresh && compact <= restored) return none;
  if (!reads.length) return none;
  const before = req.at === "tool" ? req.before : req.at === "turn" && !req.fresh ? compact : Infinity;
  const newReads = reads.filter(r => r.seq > before).map(r => r.read);
  const citedLast = cited(previous?.text ?? "");
  const priority = (r: Read) => Number(requested.has(r.read.source)) * 4 + Number(citedLast.has(r.read.source)) * 2 + Number(acknowledged.has(r.seq));
  const candidates = reads.filter(({ read, seq }) => seq < before &&
    !newReads.some(r => r.source === read.source && r.from <= read.from && r.to >= read.to) &&
    (!previous || requested.has(read.source) || previous.related && citedLast.has(read.source)))
    .sort((a, b) => priority(b) - priority(a) || b.seq - a.seq);
  if (!candidates.length) return none;
  const allowed = await permitted(audience, "sources.view");
  const leads: Restored["leads"] = [], seen = new Set<string>();
  let unsafe = false, echoes = 0;
  for (const { read: r, seq } of candidates) {
    if (!note && leads.length >= limit) break;
    if (seen.has(r.source)) continue;
    seen.add(r.source);
    const entry = await original(audience, allowed, { id: r.source, from: r.from, to: r.to, version: r.version });
    if (!entry || entry.revision !== r.returned?.revision) { unsafe = true; continue; }
    if (!opening.enabled || leads.length >= limit) continue;
    if (acknowledged.has(seq)) echoes++;
    const ref = "src:" + r.source;
    leads.push({ ref, recovered: true,
      text: `${ref}#L${r.from}-L${r.to}（修订 ${entry.revision.slice(0, 10)}，${acknowledged.has(seq) ? "后端完整回报" : "工具曾返回，送达未知"}）` });
  }
  if (note && [...requested].some(id => !seen.has(id))) unsafe = true;
  if (req.at !== "tool") takeCompaction(app, sourceRun);
  if (leads.length) await addRunEvent(app, runId, "evidence-restore", { at: req.at, count: leads.length,
    chars: leads.reduce((n, l) => n + l.text.length, 0), echoes });
  return { leads, unsafe };
}

export const recoverEvidence = (ctx: ToolContext, req: Restore) => dbTurn(() => checked(ctx, req));
extend("search", "recoverEvidence", recoverEvidence);
