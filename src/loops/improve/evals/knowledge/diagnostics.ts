import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { one, withinTx } from "../../../../core/db.ts";
import { seqMap } from "../../../../core/seq.ts";
import { HttpError } from "../../../../core/util.ts";
import { can, requirePerm } from "../../../../kernel/identity/permissions.ts";
import { runSpaceLimit } from "../../../../kernel/identity/run-subjects.ts";
import { caseQuestions } from "../turns.ts";
import { listCases, removedCaseFor } from "../cases.ts";
import { questionOnly, scopeKey } from "./leads.ts";
import { inspectReference, Unavailable } from "./evidence.ts";
import { saveDraft } from "./expectations.ts";
import { reference } from "./score.ts";

const example = z.strictObject({
  key: z.string().trim().min(1).max(80), run: z.string().regex(/^r[0-9a-z]{6,40}$/), query: z.string().trim().min(1).max(500),
  label: z.string().trim().min(1).max(180), target: reference,
  origin: z.enum(["cited", "opened", "selected"]), hash: z.string().regex(/^[0-9a-f]{64}$/),
  workTerm: z.string().trim().min(1).max(200).optional(),
});
export const pack = z.strictObject({ version: z.literal(1), purpose: z.literal("debug"), cases: z.array(example).min(1).max(500) })
  .refine(p => new Set(p.cases.map(c => c.key)).size === p.cases.length && new Set(p.cases.map(c => c.run)).size === p.cases.length,
    "一个文件里题号和来源运行均不可重复");
export const importRequest = z.strictObject({ pack, apply: z.boolean().default(false) });
type Sample = z.infer<typeof example>;
type ImportResult = { key: string } & (
  | { status: "available"; notice?: string }
  | { status: "draft"; case: string; revision: string; notice?: string }
  | { status: "existing"; case: string }
  | { status: "changed" | "mode" | "removed" | "unavailable" | "error" }
);

async function importOne(app: App, user: string, row: Sample, apply: boolean): Promise<ImportResult> {
  const { anchor } = await caseQuestions(app, row.run, { scope: "turn" }, user);
  if (row.run !== anchor.run.id) return { key: row.key, status: "changed" };
  await scopeKey(app, user, row.run, anchor.spaceId);
  const r = row.target;
  if (r.kind === "memory" || !await can(app, user, "space.read", anchor.spaceId)) throw new Unavailable();
  const spaces = await runSpaceLimit(app, row.run);
  type Revision = { hash: string; space_id: string };
  const found = r.kind === "page"
    ? await one<Revision>(app.db, "select hash,space_id from pages where id=?", r.id)
    : await one<Revision>(app.db, "select hash,space_id from sources where id=? and deleted_at is null", r.id);
  if (!found) throw new Unavailable();
  const evidence = await inspectReference(app, user, spaces ?? [found.space_id], r);
  if (row.hash !== found.hash) return { key: row.key, status: "changed" };
  if (row.workTerm && (!evidence.work || r.from) || !row.workTerm && evidence.ignored) return { key: row.key, status: "mode" };
  const matching = await listCases(app, { userId: user, runId: row.run, status: "all" });
  for (const prior of matching) {
    if (await one(app.db, "select 1 from eval_expectations where user_id=? and case_id=? and run_id=? limit 1", user, prior.id, row.run))
      return { key: row.key, status: "existing", case: prior.id };
  }
  if (await removedCaseFor(app, user, row.run)) return { key: row.key, status: "removed" };
  const notice = evidence.notice ? { notice: evidence.notice } : {};
  if (!apply) return { key: row.key, status: "available", ...notice };
  const c = await questionOnly(app, user, anchor, [anchor], "owner", row.origin, "single");
  const label = await saveDraft(app, user, c.id, {
    base: null, turn: row.run, family: row.key, query: row.workTerm ?? row.query, origin: row.origin,
    mode: row.workTerm ? "work" : "search", key: { required: [{ label: row.label, anyOf: [r] }] },
    note: row.workTerm ? "诊断草稿，按给定业务词专查。原问题：" + row.query : "诊断草稿，须独立核对用途和具体行段",
  });
  return { key: row.key, status: "draft", case: c.id, revision: label.id, ...notice };
}

/** One transaction per case. A failed or interrupted import can be resumed without overwriting a reviewed revision. */
export async function importDiagnostics(app: App, user: string, input: z.input<typeof importRequest>) {
  await requirePerm(app, user, "improve.cases.edit");
  const { pack: data, apply } = importRequest.parse(input);
  const results = await seqMap(data.cases, async (row): Promise<ImportResult> => {
    try {
      return apply ? await withinTx(app.db, () => importOne(app, user, row, true)) : await importOne(app, user, row, false);
    } catch (e) {
      return { key: row.key, status: e instanceof HttpError && [403, 404].includes(e.status) ? "unavailable" : "error" };
    }
  });
  return { applied: apply, results };
}
