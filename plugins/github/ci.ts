import type { CallContext, CiCheck, CiProvider, CiStatus, PluginConnection } from "../../src/kernel/modules/plugins/types.ts";

/**
 * CI on a pushed commit (the host's watch after a push, src/loops/coding/checks/code-ci.ts): check runs and commit
 * statuses together; when one failed, the failed GitHub Actions jobs, their failed steps and the parts of
 * their logs that went wrong.
 */

const HEADERS = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
/** Whole summary, all failed jobs together. */
export const SUMMARY_LIMIT = 12_000;

/** owner/repo of a GitHub remote: https (with or without credentials), scp-like SSH and ssh://. */
export function githubRemote(url: string): string | null {
  const u = url.trim();
  const m = /^https?:\/\/(?:[^@/]+@)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(u)
    ?? /^(?:[\w.-]+@)?github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(u)
    ?? /^ssh:\/\/(?:[\w.-]+@)?github\.com(?::\d+)?\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(u);
  return m ? `${m[1]}/${m[2]}` : null;
}

type CheckRun = { id: number; name: string; status: string; conclusion: string | null; html_url?: string | null; details_url?: string | null; app?: { slug?: string } | null };
type CommitStatus = { context: string; state: string; target_url?: string | null };
type WorkflowRun = { id: number; name?: string | null; status: string; conclusion: string | null; html_url: string };
type Job = { id: number; name: string; status: string; conclusion: string | null; html_url?: string | null; steps?: { name: string; number: number; conclusion: string | null }[] };

const FAILED = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "error"]);
const SKIPPED = new Set(["neutral", "skipped", "stale"]);
/** Conclusions that are about the runner, not the code. */
const INFRA_CONCLUSIONS = new Set(["cancelled", "timed_out", "startup_failure"]);
const INFRA_LOG = /runner has received a shutdown signal|lost communication with the server|no space left on device|ECONNRESET|ETIMEDOUT|EAI_AGAIN|getaddrinfo|could not resolve host|TLS handshake timeout|50[234] (?:Bad Gateway|Service Unavailable|Gateway Time-?out)|API rate limit exceeded|Resource not accessible by integration|secret .*(?:not set|is empty|missing)|Permission denied \(publickey\)|npm ERR! network|unable to access 'https?:|failed to download|connection (?:reset|refused|timed out)/i;

export function checkRunState(r: Pick<CheckRun, "status" | "conclusion">): CiCheck["state"] {
  if (r.status !== "completed") return "pending";
  const c = r.conclusion ?? "";
  if (c === "success") return "success";
  if (SKIPPED.has(c)) return "skipped";
  return FAILED.has(c) ? "failure" : "pending";
}
const statusState = (s: string): CiCheck["state"] => (s === "success" ? "success" : s === "failure" || s === "error" ? "failure" : "pending");

/** Pending while anything still runs; then failure if one failed; all skipped or neutral is a pass. */
export function overall(checks: CiCheck[]): CiStatus["state"] {
  if (!checks.length) return "none";
  if (checks.some((c) => c.state === "pending")) return "pending";
  return checks.some((c) => c.state === "failure") ? "failure" : "success";
}

async function getJson<T>(c: PluginConnection, path: string): Promise<{ body: T; next: boolean }> {
  const r = await c.fetch(path, { headers: HEADERS });
  const t = await r.text();
  if (!r.ok) throw new Error(`GitHub ${path.split("?")[0]}：HTTP ${r.status} ${t.slice(0, 200)}`);
  return { body: JSON.parse(t) as T, next: /rel="next"/.test(r.headers.get("link") ?? "") };
}

/** Check runs (all pages, up to 500) and commit statuses on one commit. */
export async function commitChecks(c: PluginConnection, repo: string, sha: string): Promise<{ runs: CheckRun[]; statuses: CommitStatus[] }> {
  const runs: CheckRun[] = [];
  for (let page = 1; page <= 5; page++) {
    const { body, next } = await getJson<{ total_count: number; check_runs: CheckRun[] }>(c, `/repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`);
    runs.push(...body.check_runs);
    if (!next || runs.length >= body.total_count) break;
  }
  const { body } = await getJson<{ statuses?: CommitStatus[] }>(c, `/repos/${repo}/commits/${sha}/status?per_page=100`);
  return { runs, statuses: body.statuses ?? [] };
}

export function stripLog(text: string) {
  return text
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/, ""));
}

/**
 * What the runner itself prints around a failed step, taken out of cleaned log lines so the excerpt is
 * spent on the failure: a step's `env:` block becomes one line, and what follows the job's last error
 * from "Post job cleanup." on (cache restore, git config clean-up) is dropped. A post step that failed
 * has its own `##[error]` after that line and stays.
 */
export function dropRunnerNoise(lines: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== "env:") { out.push(lines[i]); continue; }
    let n = 0;
    while (i + 1 < lines.length && /^ {2}\S/.test(lines[i + 1])) { i++; n++; }
    out.push(n ? `env: …（${n} 个变量）` : "env:");
  }
  const lastError = out.findLastIndex((l) => l.includes("##[error]"));
  const post = lastError < 0 ? -1 : out.findIndex((l, i) => i > lastError && l.startsWith("Post job cleanup."));
  return post < 0 ? out : out.slice(0, post);
}

/**
 * A test runner's own line for one failed test (TAP `not ok`, Rust's panic, Go's `--- FAIL`, the
 * reporters of node and jest). The step's `##[error]` comes only after the rest of the suite has run,
 * often hundreds of lines later.
 */
export const TEST_FAILURE = /^\s*not ok \d+|\bpanicked at |^\s*--- FAIL|^\s*✖ |^FAIL\s|AssertionError/;

/**
 * The part of a job's log that tells what failed: from where the failing step's output starts (its
 * `##[group]`, or some lines before the first `##[error]`) to just after the error, the first failed
 * test when the runner reported it earlier than that, and the last lines;
 * within `limit` characters, the end of each part kept when it has to be cut.
 */
export function logExcerpt(text: string, limit: number): string {
  const lines = dropRunnerNoise(stripLog(text));
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  const err = lines.findIndex((l) => l.includes("##[error]"));
  const parts: [number, number][] = [];
  if (err >= 0) {
    let start = Math.max(0, err - 60);
    for (let i = err; i >= start; i--) if (lines[i].startsWith("##[group]")) { start = i; break; }
    parts.push([start, Math.min(lines.length, err + 15)]);
  }
  const tail = Math.max(0, lines.length - 30);
  if (!parts.length || tail > parts[0][1]) parts.push([tail, lines.length]);
  else parts[0][1] = lines.length;
  const test = lines.findIndex((l) => TEST_FAILURE.test(l));
  if (test >= 0 && test < parts[0][0]) parts.unshift([Math.max(0, test - 3), Math.min(parts[0][0], test + 30)]);
  const cut = (s: string, n: number) => (s.length <= n ? s : `……\n${s.slice(s.length - n + 3)}`);
  const texts = parts.map(([a, b]) => lines.slice(a, b).join("\n"));
  if (texts.length === 1) return cut(texts[0], limit);
  const each = Math.floor((limit - 8 * (texts.length - 1)) / texts.length);
  return texts.map((t) => cut(t, each)).join("\n……\n");
}

/** A job's log: the API answers with a redirect to a short-lived address, fetched without our token. */
async function jobLog(c: PluginConnection, hostFetch: typeof fetch, repo: string, job: number): Promise<string | null> {
  const r = await c.fetch(`/repos/${repo}/actions/jobs/${job}/logs`, { headers: HEADERS });
  if (r.status >= 300 && r.status < 400) {
    const location = r.headers.get("location");
    if (!location) return null;
    const got = await hostFetch(location, { redirect: "follow" });
    return got.ok ? got.text() : null;
  }
  return r.ok ? r.text() : null;
}

type FailedJob = { run: WorkflowRun; job: Job; steps: string[]; log: string | null };

/** The failed jobs of the failed workflow runs on this commit, with their logs. */
async function failedJobs(c: PluginConnection, hostFetch: typeof fetch, repo: string, sha: string): Promise<FailedJob[]> {
  const { body } = await getJson<{ workflow_runs: WorkflowRun[] }>(c, `/repos/${repo}/actions/runs?head_sha=${sha}&per_page=50`);
  const out: FailedJob[] = [];
  for (const run of body.workflow_runs.filter((r) => r.status === "completed" && FAILED.has(r.conclusion ?? ""))) {
    const { body: jobs } = await getJson<{ jobs: Job[] }>(c, `/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`);
    for (const job of jobs.jobs.filter((j) => FAILED.has(j.conclusion ?? ""))) {
      if (out.length >= 6) return out;
      const steps = (job.steps ?? []).filter((s) => FAILED.has(s.conclusion ?? "")).map((s) => s.name);
      let log: string | null = null;
      try { log = await jobLog(c, hostFetch, repo, job.id); } catch { /* The summary goes on without this log. */ }
      out.push({ run, job, steps, log });
    }
  }
  return out;
}

export function jobCause(j: Pick<FailedJob, "job" | "log" | "steps">): "code" | "infra" | "unknown" {
  if (INFRA_CONCLUSIONS.has(j.job.conclusion ?? "")) return "infra";
  if (j.log && INFRA_LOG.test(j.log)) return "infra";
  return j.steps.length && j.job.conclusion === "failure" ? "code" : "unknown";
}

/** What failed, for whoever fixes it: each failed job (sharing the limit evenly), then the other failed checks by name. */
export function failureOf(jobs: FailedJob[], others: CiCheck[], limit = SUMMARY_LIMIT): NonNullable<CiStatus["failure"]> {
  const heads = jobs.map((j) => `### ${j.run.name ?? "工作流"} / ${j.job.name}${j.steps.length ? `（失败的步骤：${j.steps.join("、")}）` : ""}${j.job.conclusion && j.job.conclusion !== "failure" ? `，结论 ${j.job.conclusion}` : ""}${j.job.html_url ? `\n${j.job.html_url}` : ""}`);
  const rest = others.length ? `### 其他没过的检查\n${others.map((c) => `- ${c.name}${c.url ? `：${c.url}` : ""}`).join("\n")}` : "";
  const room = Math.max(0, limit - heads.join("\n").length - rest.length - 40 * jobs.length);
  const each = jobs.length ? Math.floor(room / jobs.length) : 0;
  const parts = jobs.map((j, i) => `${heads[i]}\n\n${j.log ? "```\n" + logExcerpt(j.log, each) + "\n```" : "（没能取到日志）"}`);
  const summary = [...parts, rest].filter(Boolean).join("\n\n").slice(0, limit);
  const signature = [...jobs.map((j) => `${j.run.name ?? ""}/${j.job.name}/${j.steps.join("+")}`), ...others.map((c) => `check:${c.name}`)].sort().join("|");
  const causes = jobs.map(jobCause);
  const cause = !jobs.length ? "unknown" : causes.every((c) => c === "infra") ? "infra" : causes.includes("code") ? "code" : "unknown";
  return { summary, signature, cause };
}

export function githubCi(api: { fetch: typeof fetch }): CiProvider {
  return {
    id: "actions", label: "GitHub 检查",
    match: githubRemote,
    async status(ctx: CallContext, { repo, sha }) {
      const c = await ctx.connection("connect-github");
      if (!c) throw Object.assign(new Error("没有连接 GitHub：在账号页连接后再查"), { code: "CI_NOT_CONNECTED" });
      const { runs, statuses } = await commitChecks(c, repo, sha);
      const checks: CiCheck[] = [
        ...runs.map((r) => ({ name: r.name, state: checkRunState(r), ...(r.html_url || r.details_url ? { url: (r.html_url || r.details_url)! } : {}) })),
        ...statuses.map((s) => ({ name: s.context, state: statusState(s.state), ...(s.target_url ? { url: s.target_url } : {}) })),
      ];
      const url = `https://github.com/${repo}/commit/${sha}/checks`;
      let state = overall(checks);
      if (state === "none") {
        // Just pushed: the runs are queued before their checks exist.
        const { body } = await getJson<{ workflow_runs: WorkflowRun[] }>(c, `/repos/${repo}/actions/runs?head_sha=${sha}&per_page=20`);
        if (body.workflow_runs.some((r) => r.status !== "completed")) state = "pending";
      }
      if (state !== "failure") return { state, checks, url };
      const actions = new Set(runs.filter((r) => r.app?.slug === "github-actions").map((r) => r.name));
      const others = checks.filter((ch) => ch.state === "failure" && !actions.has(ch.name));
      const jobs = await failedJobs(c, api.fetch, repo, sha);
      // Failed Actions checks whose jobs could not be read are listed by name.
      const read = new Set(jobs.map((j) => j.job.name));
      const unread = checks.filter((ch) => ch.state === "failure" && actions.has(ch.name) && !read.has(ch.name));
      return { state, checks, url, failure: failureOf(jobs, [...others, ...unread]) };
    },
  };
}
