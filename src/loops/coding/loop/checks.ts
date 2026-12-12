import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { git } from "../../../core/git.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { ignoredText, worktreesOf, type IgnoredFiles } from "../../../agents/code.ts";
import { addTask, followDepth, getTask, listTasks, SIMPLIFY_LINES, retryTask, revertsCleanly, scheduleRevert, taskLabel, updateTask, workRootOf, TASK_STATE_LABEL, type CodeTask } from "../../../agents/code-tasks.ts";
import { checkScope, verifyGroup } from "../../../agents/code-overlap.ts";
import type { RoundContext } from "../../../agents/review-chain.ts";
import { checkLabel } from "../../../agents/review.ts";
import type { Run } from "../../../agents/runs.ts";

export const roundOf = (r: Run) => Number((r.input as { round?: number }).round ?? 1);

type RepoOut = { space: string; check: { command: string; code: number; output: string } | null; ignored?: IgnoredFiles[] };
const repoResults = (run: Run) => (run.output.repos ?? []) as RepoOut[];
export const brokenChecks = (run: Run) => repoResults(run).filter((r) => r.check && r.check.code !== 0);
const checkFailure = (broken: RepoOut[]) => broken.map((r) => `${r.space}：\`${r.check!.command}\` 退出码 ${r.check!.code}\n\n\`\`\`\n${truncate(r.check!.output.slice(-3000), 3000)}\n\`\`\``).join("\n\n");

/**
 * What the host itself finds after a round, as tasks for the coder: files the repository ignores
 * forced into the commits, and — when nothing else is left to do — a check that fails, so the work
 * is not approved red. Each is added once; one the coder handed to the owner or set aside stays so.
 */
export function hostFindings(app: App, rootId: string, run: Run) {
  const tasks = listTasks(app, rootId);
  const open = (title: string) => tasks.some((t) => t.title === title && !["done", "reverted"].includes(t.state));
  const ignored = ignoredText(repoResults(run));
  if (ignored && !open(IGNORED_TASK)) addTask(app, rootId, { title: IGNORED_TASK, doneWhen: `仓库的 .gitignore 忽略这些文件，提交里却有它们（多半是 \`git add -f\`）：\n\n${ignored}\n\n用 \`git rm -r --cached <路径>\` 撤回（文件留在工作区），提交生成它们的输入（IDL、生成配置）而不是产物；确实要入库的，用 report_task 交给本人说明理由。`, kind: "fix" }, "host");
  const broken = brokenChecks(run);
  if (broken.length && !tasks.some((t) => t.state === "todo") && !open(CHECK_TASK)) addTask(app, rootId, { title: CHECK_TASK, doneWhen: `${checkFailure(broken)}\n\n修到检查通过；失败和这次的改动无关（环境、外部服务）或检查命令本身要改的，用 report_task 交给本人说明。`, kind: "fix" }, "host");
}
const IGNORED_TASK = "撤回提交了的被忽略文件";
const CHECK_TASK = "检查没通过";

// ---- verification -----------------------------------------------------------------------------

/** The finished tasks this round's own verifications did not cover (a helper's, the last ones), each by the check that raised it. */
export async function verifyTasks(app: App, run: Run, tasks: CodeTask[], rc: RoundContext) {
  const groups = new Map<string, CodeTask[]>();
  for (const t of tasks) groups.set(t.verifier!, [...(groups.get(t.verifier!) ?? []), t]);
  const { infos } = await checkScope(app, run);
  rc.event("status", { text: `逐项验证：${[...groups].map(([c, l]) => `${checkLabel(infos, c)} 验证 ${l.map((t) => taskLabel(t.seq)).join("、")}`).join("；")}` });
  await Promise.allSettled([...groups].map(([check, list]) => verifyGroup(app, { run, check, tasks: list, runId: rc.runId, signal: rc.signal, event: rc.event })));
  if (rc.signal.aborted) throw new Error("CANCELLED");
}

export type VerifyVerdict = "fixed" | "not_fixed" | "regressed" | "withdrawn";

/** A check's verdicts on the tasks it verifies (verify_tasks). A broken task is reverted and redone once, else fixed going on. */
export function recordVerification(app: App, codeRunId: string, check: string, results: { task: number; verdict: VerifyVerdict; note?: string }[]) {
  const rootId = workRootOf(app, codeRunId);
  const worktrees = worktreesOf(app, rootId);
  const out: string[] = [];
  for (const r of results) {
    const t = getTask(app, rootId, r.task);
    if (t.state !== "verify") throw new HttpError(400, `${taskLabel(t.seq)} 现在是「${TASK_STATE_LABEL[t.state]}」，不在待验证`);
    if (t.verifier && t.verifier !== check) throw new HttpError(400, `${taskLabel(t.seq)} 由 ${t.verifier} 验证，不是 ${check}`);
    if (r.verdict !== "fixed" && !r.note?.trim()) throw new HttpError(400, `${taskLabel(t.seq)}：${r.verdict} 要写 note`);
    const note = { by: check, kind: "verify" as const, text: `${{ fixed: "验证通过", not_fixed: "没改好", regressed: "改出了新问题", withdrawn: "问题撤回" }[r.verdict]}${r.note?.trim() ? `：${r.note.trim()}` : ""}` };
    if (r.verdict === "fixed") updateTask(app, rootId, t.seq, { state: "done" }, note);
    else if (r.verdict === "withdrawn") {
      updateTask(app, rootId, t.seq, { state: "wontdo" }, note);
      for (const id of t.origin.findings ?? []) run(app.db, "update review_findings set state = 'rejected', triage_note = ? where id = ?", `验证时撤回：${truncate(r.note ?? "", 900)}`, id);
    } else if (r.verdict === "regressed" && t.reverts < 1 && revertsCleanly(app, rootId, worktrees, t.seq)) {
      updateTask(app, rootId, t.seq, {}, note);
      scheduleRevert(app, rootId, t.seq, r.note!.trim(), check);
    } else retryTask(app, rootId, t.seq, note);
    out.push(`${taskLabel(t.seq)}：${r.verdict}`);
  }
  return out;
}

// ---- stage review -----------------------------------------------------------------------------------

/** The change since the last stage review, in categories a reviewer plans by (not a verdict on it). */
export function changeFacts(dir: string, from: string): string {
  const rows = git(dir, ["diff", "--numstat", "-M", from, "HEAD"]).stdout.split("\n").filter(Boolean);
  const cats = new Map<string, { files: number; lines: number }>();
  const kind = (p: string) =>
    / => |\{.* => .*\}/.test(p) ? "移动或改名" :
    /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[jt]sx?$/.test(p) ? "测试" :
    /(^|\/)mocks?\//i.test(p) ? "mock 与样例数据" :
    /\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf|mp4|zip)$/i.test(p) ? "图片与二进制" :
    /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|go\.sum|Cargo\.lock)$/.test(p) ? "锁文件" :
    /\.(md|mdx|txt)$/i.test(p) ? "文档" :
    /\.(css|less|scss|sass)$/i.test(p) ? "样式" :
    /\.(json|ya?ml|toml|ini)$|(^|\/)\.[\w.-]*rc(\.\w+)?$|config\.[jt]s$/.test(p) ? "配置" : "源代码";
  for (const r of rows) {
    const [add, del, path] = r.split("\t");
    const k = kind(path);
    const c = cats.get(k) ?? { files: 0, lines: 0 };
    c.files += 1;
    c.lines += (Number(add) || 0) + (Number(del) || 0);
    cats.set(k, c);
  }
  return [...cats].map(([k, c]) => `- ${k}：${c.files} 个文件，${c.lines} 行`).join("\n") || "- 没有改动";
}

/** How each check did on this work so far: what it raised and what became of it. */
export function checkHistory(app: App, rootId: string, repositorySpaces?: string[]) {
  const fields = "r.check_name as check_name, f.state as state, f.task_id as task_id";
  const rows = repositorySpaces
    ? repositorySpaces.length ? all(app.db, `select ${fields} from runs x join reviews r on r.code_run_id = x.id join review_findings f on f.review_id = r.id where x.kind = 'code' and x.space_id in (${repositorySpaces.map(() => "?").join(",")}) and x.created_at >= ? and x.id != ? and coalesce(json_extract(x.input, '$.continueFrom'), '') != ?`, ...repositorySpaces, new Date(Date.now() - 30 * 86400_000).toISOString(), rootId, rootId) : []
    : all(app.db, `select ${fields} from runs x join reviews r on r.code_run_id = x.id join review_findings f on f.review_id = r.id where x.id = ? or json_extract(x.input, '$.continueFrom') = ?`, rootId, rootId);
  const by = new Map<string, { raised: number; accepted: number; rejected: number }>();
  for (const r of rows as { check_name: string; state: string; task_id: number | null }[]) {
    const c = by.get(r.check_name) ?? { raised: 0, accepted: 0, rejected: 0 };
    c.raised++;
    if (r.task_id || r.state === "accepted") c.accepted++;
    if (r.state === "rejected") c.rejected++;
    by.set(r.check_name, c);
  }
  return by;
}

/**
 * Why the simplify check has to look at this stage, or null. Patching piles up where nobody asks
 * "can this be less": it looks once when the change has grown large, and again whenever a fix of a
 * fix was made since it last looked (the next patch on that spot is better not written at all).
 */
export function simplifyDue(app: App, rootId: string, codeLines: number): string | null {
  const last = one(app.db, "select max(r.created_at) as at from reviews r join runs x on x.id = r.code_run_id where (x.id = ? or json_extract(x.input, '$.continueFrom') = ?) and r.check_name = 'review-simplify'", rootId, rootId) as { at: string | null } | undefined;
  if (!last?.at && codeLines >= SIMPLIFY_LINES) return `改动已有 ${codeLines} 行代码，还没有看过能不能写得更少`;
  const deep = listTasks(app, rootId).filter((t) => t.kind === "fix" && (!last?.at || t.createdAt > last.at) && followDepth(app, rootId, t.seq) >= 2);
  return deep.length ? `${deep.map((t) => taskLabel(t.seq)).join("、")} 是在修过的地方又修：先看这一处能不能收敛成更简单的写法` : null;
}
