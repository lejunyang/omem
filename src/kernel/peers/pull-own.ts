import { cpSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { one, run } from "../../core/db.ts";
import { columns, quote, rowBatches, valuesFor } from "./secure/batches.ts";

/**
 * What a pull leaves with the device it is about, and a backup of that device has all the same (`own` in a pull's
 * selection, asked for by peer-backup.ts): the kinds of sign-in its plugins declared, the owner's changes to the
 * judgment plans, and the evaluation set with what it froze (`evals/`). None of it holds a password or a token.
 * It is never merged: the copy's rows and files are replaced by the device's, so what is deleted there goes here too.
 */
export const OWN_TABLES = {
  credential_kinds: "凭据类型", decision_plan_layers: "判断方案和检索方式的改动",
  eval_cases: "评测题", eval_runs: "评测", eval_results: "评测结果", eval_pairs: "两两比较",
  eval_expectations: "独立预期", eval_cohorts: "知识题组", eval_retrieval_reports: "知识回归报告",
} as const;

/** Replace each table inside the merge transaction, including empty tables. */
export async function takeOwnTables(db: DatabaseSync, remote: DatabaseSync): Promise<string> {
  const taken: string[] = [];
  for (const [table, label] of Object.entries(OWN_TABLES)) {
    const theirs = await columns(remote, table);
    const cols = (await columns(db, table)).filter((c) => theirs.includes(c));
    await run(db, `delete from main.${table}`);
    if (cols.length) for await (const rows of rowBatches(remote, `select ${cols.map(quote).join(",")} from ${table}`)) {
      const { fields, values, params } = valuesFor(rows, cols);
      await run(db, `insert into main.${table}${fields} ${values}`, ...params);
    }
    taken.push(`${label} ${(await one<{ n: number }>(db, `select count(*) n from main.${table}`))!.n}`);
  }
  return taken.join("、");
}

/** The frozen materials of the evaluation set, after the merge went in. */
export function takeOwnFiles(from: string, home: string) {
  rmSync(join(home, "evals"), { recursive: true, force: true });
  if (existsSync(join(from, "evals"))) cpSync(join(from, "evals"), join(home, "evals"), { recursive: true });
}
