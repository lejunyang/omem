import type { PluginConnection } from "../../src/kernel/modules/plugins/types.ts";
import { HEADERS } from "./api.ts";

/**
 * The checks of a commit (check runs and commit statuses together) and what they add up to. The PR
 * object's status field, `github_checks` and the CI follow-up all judge the same way.
 */
export type Verdict = "passed" | "failed" | "pending" | "none";
export const VERDICT_LABEL: Record<Verdict, string> = { passed: "通过", failed: "未通过", pending: "进行中", none: "没有检查" };
const FAILED = ["failure", "error", "timed_out", "cancelled", "action_required", "startup_failure"];
const OK = ["success", "neutral", "skipped"];

/** One state each (a check run's conclusion, or `pending` while it runs; a status's state). */
export function verdictOf(states: string[]): Verdict {
  if (!states.length) return "none";
  if (states.some((s) => FAILED.includes(s))) return "failed";
  if (states.some((s) => !OK.includes(s))) return "pending";
  return "passed";
}

export type CheckItem = { name: string; kind: "check" | "status"; status: string; conclusion: string | null; state: string; url: string | null; summary?: string };
export type Checks = { sha: string; verdict: Verdict; items: CheckItem[]; partial: boolean };

type CheckRun = { name: string; status: string; conclusion: string | null; html_url: string | null; details_url?: string | null; output?: { title?: string | null } | null; app?: { slug?: string } | null };
type Status = { context: string; state: string; target_url: string | null; description: string | null };

async function read<T>(c: PluginConnection, path: string): Promise<T | null> {
  const r = await c.fetch(path, { headers: HEADERS });
  if (!r.ok) return null;
  return (await r.json()) as T;
}

/**
 * All checks on a commit. A connection that may not read one of the two (fewer scopes, an app's
 * checks) still gets the other: `partial` says so.
 */
export async function commitChecks(c: PluginConnection, owner: string, repo: string, sha: string): Promise<Checks> {
  const base = `/repos/${owner}/${repo}`;
  const items: CheckItem[] = [];
  let partial = false;
  const runs: CheckRun[] = [];
  let total = 0;
  let readRuns = false;
  for (let page = 1; page <= 3; page++) {
    const r = await read<{ total_count: number; check_runs: CheckRun[] }>(c, `${base}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100&page=${page}`);
    if (!r) { partial = true; break; }
    readRuns = true;
    total = r.total_count;
    runs.push(...r.check_runs);
    if (runs.length >= total || !r.check_runs.length) break;
  }
  for (const x of runs) {
    const state = x.status === "completed" ? x.conclusion ?? "pending" : "pending";
    items.push({ name: x.name, kind: "check", status: x.status, conclusion: x.conclusion, state, url: x.html_url ?? x.details_url ?? null, ...(x.output?.title ? { summary: x.output.title } : {}) });
  }
  if (readRuns && total > runs.length) partial = true;
  const status = await read<{ state: string; total_count: number; statuses?: Status[] }>(c, `${base}/commits/${encodeURIComponent(sha)}/status`);
  if (!status) partial = true;
  const statuses = status?.statuses ?? [];
  for (const s of statuses) items.push({ name: s.context, kind: "status", status: s.state, conclusion: s.state === "pending" ? null : s.state, state: s.state, url: s.target_url, ...(s.description ? { summary: s.description } : {}) });
  // More statuses than one answer lists: the combined state stands for the rest.
  if (status && status.total_count > statuses.length) {
    if (!statuses.length) items.push({ name: "提交状态（合计）", kind: "status", status: status.state, conclusion: status.state === "pending" ? null : status.state, state: status.state, url: null });
    else { partial = true; items.push({ name: `其余 ${status.total_count - statuses.length} 个提交状态（合计）`, kind: "status", status: status.state, conclusion: null, state: status.state, url: null }); }
  }
  const states = items.map((i) => i.state);
  // Check runs not read (more than three pages) are not known to have passed.
  if (readRuns && total > runs.length) states.push("pending");
  return { sha, verdict: verdictOf(states), items, partial };
}

/** The checks in a few lines: the verdict first, then each failed or running one, then the rest. */
export function checksText(x: Checks, head: string) {
  const order = (i: CheckItem) => (FAILED.includes(i.state) ? 0 : OK.includes(i.state) ? 2 : 1);
  const lines = [...x.items].sort((a, b) => order(a) - order(b)).map((i) => `- ${i.name}（${i.kind === "check" ? "检查" : "状态"}）：${i.state === "pending" ? `进行中（${i.status}）` : i.state}${i.summary ? ` · ${i.summary.slice(0, 120)}` : ""}${i.url ? ` · ${i.url}` : ""}`);
  return [`${head}：${VERDICT_LABEL[x.verdict]}（${x.items.length} 项，提交 ${x.sha.slice(0, 7)}）${x.partial ? "；有一部分读不到（权限或数量），结论不完整" : ""}`, ...lines].join("\n");
}
