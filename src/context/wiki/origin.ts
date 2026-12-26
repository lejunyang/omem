import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import type { RunTrigger } from "../../kernel/runs/run-trigger.ts";
import { isSearchAnswer } from "../search/answer.ts";
import type { NominationRow } from "./distill/nominations.ts";

export type Origin = "asked" | "guess";
type Writer = { kind: string; input: string; trigger: string | null; coverage?: boolean; corrected?: boolean };
type WriteInput = Record<string, unknown> & {
  brief?: { slug: string }; distill?: string[]; ids?: string[]; questionIds?: string[]; generation?: string;
};
type Nomination = Pick<NominationRow, "origin" | "corrected" | "result" | "batch_run" | "write_run"> & {
  kind: string | null; input: string | null; miss: number;
};

/** 同一页或同一条记忆可以合并多条提名。只要有一条源自实际问题，就算有人问过。 */
function derivedOrigin(writer: Writer, input: WriteInput, nominations: Nomination[]): Origin | null {
  const trigger: RunTrigger | null = writer.trigger ? JSON.parse(writer.trigger) : null;
  const asked = (kind: string, data: Record<string, unknown>) =>
    isSearchAnswer(kind, data) || (kind === "agent" && data.answer === true);
  const upkeep = ["ingest", "triage", "digest", "dream", "wiki-lint", "heartbeat"];
  if (asked(writer.kind, input)) return "asked";
  if (writer.kind === "wiki-write" && (input.questionIds?.length || input.correctionId || writer.corrected)) return "asked";
  let guess = upkeep.includes(writer.kind);
  if (writer.kind === "wiki-write" || writer.kind === "wiki-plan") {
    if (writer.coverage || (trigger?.via === "schedule" && trigger.source?.id === "wiki-coverage") || input.auto === true) guess = true;
    else if (trigger?.via === "chat" || trigger?.via === "guest") return "asked";
  }
  for (const n of nominations) {
    if (n.corrected || n.origin === "sweep" || n.origin === "backfill" || n.origin === "review" ||
        (n.origin === "scout" && (n.miss || n.kind === "miss-scout"))) return "asked";
    if (n.origin === "ingest") guess = true;
    if (n.origin === "run" && n.kind) {
      if (asked(n.kind, JSON.parse(n.input!))) return "asked";
      if (upkeep.includes(n.kind)) guess = true;
    }
  }
  return guess ? "guess" : null;
}

async function nominationsFor(app: App, ids: string[]) {
  return (await seqMap(ids, id => one<Nomination>(app.db, `select n.origin,n.corrected,n.result,n.batch_run,n.write_run,r.kind,r.input,
    exists(select 1 from distill_leads l where l.nomination=n.id and l.kind='miss') as miss
    from distill_nominations n left join runs r on r.id=n.run_id where n.id=?`, id))).filter(n => n !== undefined);
}

/** 这条提名写成新页面以后算在哪几类推测来的页面里：写页面的运行，和提名的那种运行。有人问过的、来由不清楚的没有。 */
export async function guessedKinds(app: App, id: string): Promise<string[]> {
  const nominations = await nominationsFor(app, [id]);
  if (derivedOrigin({ kind: "wiki-write", input: "{}", trigger: null }, {}, nominations) !== "guess") return [];
  return ["wiki-write", ...nominations.flatMap(n => n.kind ?? [])];
}

export async function pageOrigin(app: App, runId: string, spaceId: string, slug: string): Promise<Origin | null> {
  const writer = await one<Writer & { parent_kind: string | null }>(app.db, `select r.kind,r.input,r.trigger,p.kind as parent_kind
    from runs r left join runs p on p.id=r.parent_id where r.id=?`, runId);
  if (!writer) return null;
  const input: WriteInput = JSON.parse(writer.input);
  if (writer.kind === "wiki-write") {
    writer.corrected = writer.parent_kind === "wiki-sweep" ||
      !!await one(app.db, "select 1 from distill_rechecks where target=? and run_id=?", `page:${spaceId}/${slug}`, runId);
  }
  // 手动和夜间补写都登记规划运行。规划者也可以直接改已有页。
  const plan = writer.kind === "wiki-plan" ? runId : writer.kind === "wiki-write" ? input.generation : null;
  if (plan) writer.coverage = !!await one(app.db, "select 1 from wiki_coverage_tries where space_id=? and generation_id=? limit 1", spaceId, plan);
  const nominations = input.brief?.slug === slug && input.distill
    ? (await nominationsFor(app, input.distill)).filter(n => n.write_run === runId) : [];
  return derivedOrigin(writer, input, nominations);
}

/** 记忆的每个版本都记了写入运行。沉淀批次里只取写成这一条的提名。 */
export async function memoryOrigin(app: App, id: string): Promise<Origin | null> {
  const writer = await one<Writer & { run_id: string }>(app.db, `select m.run_id,r.kind,r.input,r.trigger
    from memories m join runs r on r.id=m.run_id where m.id=? and m.created_by='agent'`, id);
  if (!writer) return null;
  const input: WriteInput = JSON.parse(writer.input);
  const nominations = writer.kind === "distill" && input.ids
    ? (await nominationsFor(app, input.ids)).filter(n => n.batch_run === writer.run_id && JSON.parse(n.result).includes(`mem:${id}`)) : [];
  return derivedOrigin(writer, input, nominations);
}
