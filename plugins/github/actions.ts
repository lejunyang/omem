import { gh, refused, type Hub } from "./api.ts";
import { dropRunnerNoise, TEST_FAILURE } from "./ci.ts";

/**
 * GitHub Actions: a run's jobs and steps, and the logs of what failed, cut to what helps (the lines
 * around the failed step and the end), with timestamps and colour codes taken out. The CI follow-up
 * calls `failedRunSummary` the same way `github_run` does.
 */
export type Step = { name: string; status: string; conclusion: string | null; number: number };
export type Job = { id: number; name: string; status: string; conclusion: string | null; html_url: string; started_at: string | null; completed_at: string | null; steps?: Step[] };
export type Run = { id: number; name: string | null; display_title?: string; status: string; conclusion: string | null; event: string; head_branch: string | null; head_sha: string; html_url: string; run_attempt?: number; created_at: string; updated_at: string; workflow_id?: number; path?: string };

const BAD = ["failure", "timed_out", "cancelled", "startup_failure", "action_required"];
export const failedJob = (j: Job) => !!j.conclusion && BAD.includes(j.conclusion);

export async function runJobs(h: Hub, owner: string, repo: string, runId: number) {
  const jobs: Job[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = await gh<{ total_count: number; jobs: Job[] }>(h, `/repos/${owner}/${repo}/actions/runs/${runId}/jobs?per_page=100&page=${page}`, { what: `读运行 ${runId} 的任务` });
    jobs.push(...r.body.jobs);
    if (jobs.length >= r.body.total_count || !r.body.jobs.length) break;
  }
  return jobs;
}

/** Log lines as people read them: no `2026-…Z ` prefix, no colour codes. */
export function cleanLog(raw: string) {
  return raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/, ""));
}

/**
 * A job's log cut to the part that helps: around each failed step (Actions marks steps with
 * `##[group]Run …`; the failed one's lines carry `##[error]`), each failed test the runner reported
 * on its own line, and the last lines, at most `max` characters. Without any of these, the end.
 */
export function cutLog(raw: string, max: number, tail = 60) {
  const lines = dropRunnerNoise(cleanLog(raw));
  const keep = new Set<number>();
  lines.forEach((l, i) => {
    if (/##\[error\]|::error|\bError:|FAILED|✗|Process completed with exit code [1-9]/.test(l)) for (let k = Math.max(0, i - 25); k <= Math.min(lines.length - 1, i + 5); k++) keep.add(k);
    // A failed test's report follows its own line.
    if (TEST_FAILURE.test(l)) for (let k = Math.max(0, i - 3); k <= Math.min(lines.length - 1, i + 25); k++) keep.add(k);
  });
  for (let k = Math.max(0, lines.length - tail); k < lines.length; k++) keep.add(k);
  const out: string[] = [];
  let last = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i > last + 1) out.push(`…（省略 ${i - last - 1} 行）`);
    out.push(lines[i]);
    last = i;
  }
  let text = out.join("\n").replace(/##\[(group|endgroup)\]/g, "");
  if (text.length > max) text = `…（前面省略 ${text.length - max} 字）\n${text.slice(text.length - max)}`;
  return text;
}

/**
 * One job's raw log. GitHub answers with a redirect to a short-lived address that carries its own
 * signature (no token): the connection only reaches api.github.com, so the log itself is fetched with
 * the host's fetch (`download`).
 */
export async function jobLog(h: Hub, download: typeof fetch, owner: string, repo: string, jobId: number) {
  const r = await h.c.fetch(`/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`, { headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } });
  if (r.status >= 300 && r.status < 400) {
    const at = r.headers.get("location");
    if (!at || !/^https:\/\//.test(at)) throw new Error(`GitHub 给的日志地址不对：${at ?? "没有 location"}`);
    const log = await download(at, { redirect: "follow" });
    if (!log.ok) throw new Error(`日志下载失败：HTTP ${log.status}（链接几分钟就过期，可以再试一次）`);
    return log.text();
  }
  const text = await r.text();
  if (r.ok) return text;
  if (r.status === 410 || r.status === 404) throw new Error(`任务 ${jobId} 的日志没有了（过期或被删了）：HTTP ${r.status}`);
  throw await refused(h, r, text, `读任务 ${jobId} 的日志`);
}

export type RunSummary = { run: Run; jobs: Job[]; failed: { job: Job; steps: Step[]; log: string | null; logError?: string }[]; text: string };

/**
 * What a run did and, when it failed, why: the jobs, the failed steps and their logs (cut). `logs`
 * false leaves the logs out; `max` caps the logs' total length (characters).
 */
export async function failedRunSummary(h: Hub, download: typeof fetch, owner: string, repo: string, runId: number, opts: { logs?: boolean; max?: number } = {}): Promise<RunSummary> {
  const max = opts.max ?? 12_000;
  const { body: run } = await gh<Run>(h, `/repos/${owner}/${repo}/actions/runs/${runId}`, { what: `读运行 ${runId}` });
  const jobs = await runJobs(h, owner, repo, runId);
  const bad = jobs.filter(failedJob);
  const failed: RunSummary["failed"] = [];
  const each = bad.length ? Math.max(1500, Math.floor(max / Math.min(bad.length, 4))) : max;
  let used = 0;
  for (const job of bad) {
    const steps = (job.steps ?? []).filter((s) => !!s.conclusion && BAD.includes(s.conclusion));
    const entry: RunSummary["failed"][number] = { job, steps, log: null };
    if (opts.logs !== false && used < max) {
      try {
        entry.log = cutLog(await jobLog(h, download, owner, repo, job.id), Math.min(each, max - used));
        used += entry.log.length;
      } catch (e) {
        entry.logError = (e as Error).message;
      }
    }
    failed.push(entry);
  }
  return { run, jobs, failed, text: runText(owner, repo, run, jobs, failed, opts.logs !== false && used >= max && bad.length > failed.filter((f) => f.log).length) };
}

const stepMark = (s: Step) => (s.conclusion === "success" ? "✓" : s.conclusion === "skipped" ? "–" : s.conclusion ? "✗" : "…");
export function runLine(r: Run) {
  return `#${r.id} ${r.display_title ?? r.name ?? ""} · ${r.name ?? ""} · ${r.event} · ${r.head_branch ?? ""}@${r.head_sha.slice(0, 7)} · ${r.status === "completed" ? r.conclusion ?? "completed" : r.status}${r.run_attempt && r.run_attempt > 1 ? ` · 第 ${r.run_attempt} 次` : ""} · ${r.created_at.slice(0, 16).replace("T", " ")} · ${r.html_url}`;
}

function runText(owner: string, repo: string, run: Run, jobs: Job[], failed: RunSummary["failed"], capped: boolean) {
  const out = [`${owner}/${repo} 运行 ${runLine(run)}`, `任务 ${jobs.length} 个，失败 ${failed.length} 个：`];
  for (const j of jobs) {
    const bad = failedJob(j);
    out.push(`- ${bad ? "✗" : j.conclusion === "success" ? "✓" : "·"} ${j.name}（任务 ${j.id}）：${j.status === "completed" ? j.conclusion : j.status}`);
    if (bad) for (const s of j.steps ?? []) if (s.conclusion !== "success" && s.conclusion !== "skipped") out.push(`  ${stepMark(s)} 第 ${s.number} 步 ${s.name}：${s.conclusion ?? s.status}`);
  }
  for (const f of failed) {
    if (f.log) out.push(`\n## 任务 ${f.job.name} 的日志（失败步骤附近和末尾）\n${f.log}`);
    else if (f.logError) out.push(`\n## 任务 ${f.job.name} 的日志：没取到（${f.logError}）`);
  }
  if (capped) out.push("\n（日志总长到上限了，后面的任务没取；用 job=<任务 id> 单独取，或把 max 调大）");
  return out.join("\n");
}
