import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { all, one, run, withinTx } from "../../../../core/db.ts";
import { seqMap } from "../../../../core/seq.ts";
import { HttpError, json, newId, now } from "../../../../core/util.ts";
import { requirePerm } from "../../../../kernel/identity/permissions.ts";
import { getCase, type EvalCase } from "../cases.ts";
import { inspectAll, questionScope, sameEvidence, stamps, Unavailable, type Stamp } from "./evidence.ts";
import { delivery } from "./delivery.ts";
import { criteria, references, type Outcome } from "./score.ts";

export const keyId = z.string().regex(/^ek[0-9a-z]{6,40}$/);
export const submission = z.strictObject({
  base: keyId.nullable(), turn: z.string().min(1).max(100).optional(),
  query: z.string().trim().min(1).max(500), family: z.string().trim().min(1).max(180),
  origin: z.enum(["manual", "cited", "opened", "selected", "independent"]).default("manual"),
  mode: z.enum(["search", "work"]).default("search"), key: criteria,
  note: z.string().trim().min(1).max(1500), critical: z.boolean().default(false),
});
export type Submission = z.input<typeof submission>;
type Definition = Omit<z.infer<typeof submission>, "base" | "turn" | "family" | "note"> & { asOf: string; diagnostic: boolean };
export type Label = {
  id: string; user_id: string; case_id: string; edition: number; parent_id: string | null;
  state: "draft" | "reviewed"; run_id: string; family: string; body: string; evidence: string; spaces: string; note: string; created_at: string;
};
const latest = (app: App, user: string, caseId: string) => one<Label>(app.db,
  "select * from eval_expectations where user_id=? and case_id=? order by edition desc limit 1", user, caseId);
export const rawLabel = (app: App, user: string, id: string) => one<Label>(app.db,
  "select * from eval_expectations where user_id=? and id=?", user, id);

export function unpack(r: Label) {
  const { query, origin, key, mode, critical, asOf, diagnostic } = JSON.parse(r.body) as Definition;
  return {
    id: r.id, caseId: r.case_id, edition: r.edition, state: r.state, previous: r.parent_id,
    turn: r.run_id, family: r.family, note: r.note, at: r.created_at, reviewer: r.state === "reviewed" ? r.user_id : null,
    query, origin, key, mode, critical, asOf, diagnostic,
  };
}
export const stampOf = (r: Label) => JSON.parse(r.evidence) as Stamp[];

/** Only a reader who can still see the question and every input can see its label, even in an old report. */
export async function readLabel(app: App, user: string, id: string) {
  const r = await rawLabel(app, user, id);
  if (!r) throw new Unavailable();
  const c = await getCase(app, r.case_id, user), label = unpack(r);
  const granted = new Set(await questionScope(app, c, r.run_id));
  const spaces = json<string[]>(r.spaces, []).filter(s => granted.has(s));
  const evidence = await inspectAll(app, user, spaces, label.key);
  const fixed = stampOf(r);
  if (fixed.some((s, i) => s.space !== evidence[i]?.space || s.object !== evidence[i]?.object)) throw new Unavailable();
  return { ...label, evidence: evidence.map((e, i) => ({ ...e, savedRevision: fixed[i].revision })),
    spaces, stale: !sameEvidence(fixed, evidence) };
}
export type Checked = Awaited<ReturnType<typeof readLabel>>;

export async function labelHistory(app: App, user: string, caseId: string) {
  await requirePerm(app, user, "improve.cases.edit");
  await getCase(app, caseId, user);
  const rows = await all<Label>(app.db, "select * from eval_expectations where case_id=? and user_id=? order by edition desc", caseId, user);
  const cache = new Map<string, Awaited<ReturnType<typeof delivery>>>();
  return seqMap(rows, async r => {
    try {
      const label = await readLabel(app, user, r.id);
      if (label.stale) return label;
      const trace = cache.get(label.turn) ?? await delivery(app, label.turn);
      cache.set(label.turn, trace);
      return { ...label, delivery: { compact: trace.compact, restored: trace.restored, chars: trace.chars,
        results: references(label.key).map((ref, i) => trace.match(ref, label.evidence[i]) ?? null) } };
    }
    catch (e) {
      if (e instanceof HttpError && [403, 404, 409].includes(e.status))
        return { id: r.id, edition: r.edition, unavailable: true as const };
      throw e;
    }
  });
}

async function append(app: App, c: EvalCase, prior: Label | undefined, data: Pick<Label, "state" | "family" | "body" | "spaces" | "evidence" | "run_id" | "note">) {
  const id = newId("ek");
  await run(app.db, `insert into eval_expectations
    (id,user_id,case_id,edition,parent_id,state,run_id,family,body,evidence,spaces,note,created_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, c.userId, c.id, (prior?.edition ?? 0) + 1, prior?.id ?? null, data.state, data.run_id, data.family,
    data.body, data.evidence, data.spaces, data.note, now());
  return readLabel(app, c.userId, id);
}

export async function saveDraft(app: App, user: string, caseId: string, request: Submission) {
  const d = submission.parse(request);
  return withinTx(app.db, async () => {
    const c = await getCase(app, caseId, user);
    const prior = await latest(app, user, caseId);
    if ((prior?.id ?? null) !== d.base) throw new HttpError(409, "预期已有新修订，请重读后合并");
    const turn = d.turn ?? c.baseRunId ?? "";
    const spaces = await questionScope(app, c, turn);
    const seen = await inspectAll(app, user, spaces, d.key);
    if (d.mode === "work" && seen.some(e => !e.work)) throw new HttpError(400, "工作文件专查只接受工作文件");
    if (d.mode === "work" && references(d.key).some(r => r.from)) throw new HttpError(400, "工作文件专查只对文件计分。核实行段请选普通检索");
    const diagnostic = !!(prior && unpack(prior).diagnostic) || ["cited", "opened", "selected"].includes(d.origin);
    const body: Definition = { query: d.query, origin: d.origin, key: d.key, mode: d.mode, critical: d.critical, diagnostic,
      asOf: c.turns.find(t => t.runId === turn)?.asOf ?? c.asOf };
    return append(app, c, prior, { state: "draft", family: d.family, body: JSON.stringify(body), run_id: turn,
      spaces: JSON.stringify(spaces), evidence: JSON.stringify(stamps(seen)), note: d.note });
  });
}

export const reviewRequest = z.strictObject({ trial: z.string().min(1).max(100), note: z.string().trim().min(1).max(1500) });
export async function reviewDraft(app: App, user: string, id: string, request: z.infer<typeof reviewRequest>) {
  const { trial, note } = reviewRequest.parse(request);
  return withinTx(app.db, async () => {
    const label = await readLabel(app, user, id), prior = await latest(app, user, label.caseId);
    if (!prior || prior.id !== id || label.stale || label.state !== "draft") throw new Unavailable("revision");
    const test = await one<{ outcomes: string }>(app.db,
      "select outcomes from eval_retrieval_reports where id=? and user_id=? and cohort_id is null", trial, user);
    const [check] = json<Outcome[]>(test?.outcomes, []);
    if (!check?.result || check.revision !== id) throw new HttpError(409, "请先成功试跑这版预期，漏搜也可以核实");
    const c = await getCase(app, prior.case_id, user);
    return append(app, c, prior, { ...prior, state: "reviewed", note });
  });
}

/** Removing a case also removes the only copies of its independent prompts and answer keys. */
export async function forgetLabels(app: App, user: string, caseId: string) {
  await run(app.db, "delete from eval_expectations where case_id=? and user_id=?", caseId, user);
}

/** Only the most recent revision of each case is offered for a new selection. Old sets keep their own ids. */
export async function listLabels(app: App, user: string, offset = 0) {
  await requirePerm(app, user, "improve.cases.edit");
  const rows = await all<Label>(app.db, `select a.* from eval_expectations a where a.user_id=?
    and not exists (select 1 from eval_expectations b where b.case_id=a.case_id and b.edition>a.edition)
    order by a.created_at desc,a.id desc limit 51 offset ?`, user, offset);
  const items = [];
  for (const r of rows.slice(0, 50)) {
    try {
      const { id, caseId, edition, state, query, family, critical, diagnostic, stale, mode } = await readLabel(app, user, r.id);
      items.push({ id, caseId, edition, state, query, family, critical, diagnostic, stale, mode });
    } catch (e) {
      if (!(e instanceof HttpError && [403, 404, 409].includes(e.status))) throw e;
    }
  }
  return { items, more: rows.length > 50 };
}
