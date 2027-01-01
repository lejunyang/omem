import { seqFlatMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { git } from "../../../core/git.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { repositoryCommand, worktreesOf, type Check } from "../code.ts";
import { checkCommandOf, checkHistoryOf as history, requireCheckEvidence, type CheckEvidence as Evidence } from "./code-check-state.ts";
import { gitDirOf, listTasks, retryTask, taskLabel, workRootOf } from "../tasks/code-tasks.ts";
import { getRun, setRunOutput, type Run } from "../../../kernel/agent/run/runs.ts";
import { environmentIssue, EnvironmentBlocked } from "../environment/issues.ts";
import { workDirOf } from "../branch/workspaces.ts";

export type RepositoryCheckChoice = { space: string; mode: "full" | "focused" | "skip"; commands?: string[]; covers?: string[]; reruns_failure?: boolean; reason: string };
type Choice = RepositoryCheckChoice;

const wordsOnly = /^[\w./:@=-]+(?: +[\w./:@=-]+)*$/;
const testRunner = /^(?:(?:pnpm exec|npx|npm exec --) )?(?:vitest run|jest|playwright test|pytest|node --test)$/;
const testPath = /^(?:\.\/)?\w[\w./@-]*\.(?:[cm]?[jt]sx?|py)$/;

export function allowedCheckCommand(full: string, proposed: string, scripts: Record<string, unknown> = {}) {
  if (!wordsOnly.test(proposed)) return false;
  const command = proposed.replace(/ +/g, " ");
  const segments = new Set<string>();
  const expand = (source: string, depth: number) => {
    const parts = source.trim().split(/ *&& */);
    if (!parts.every(part => wordsOnly.test(part))) return;
    for (const raw of parts) {
      const part = raw.replace(/ +/g, " ");
      if (segments.has(part) || segments.size >= 100) continue;
      segments.add(part);
      const script = /^(?:npm|pnpm|yarn|bun) run ([\w:-]+)$/.exec(part)?.[1];
      if (script && depth < 5 && typeof scripts[script] === "string") expand(scripts[script], depth + 1);
    }
  };
  expand(full, 0);
  if (segments.has(command)) return true;
  return [...segments].some(part => {
    const filtered = /^pnpm --filter (\.\/[\w@][\w@./-]*) run ([\w:-]+)$/.exec(command);
    if (filtered && !filtered[1].split("/").includes("..") && [`pnpm -r run ${filtered[2]}`, `pnpm --recursive run ${filtered[2]}`].includes(part)) return true;
    const runner = command.startsWith(`${part} `) ? part : command.startsWith(`pnpm exec ${part} `) && !part.includes(" exec ") ? `pnpm exec ${part}` : "";
    if (!testRunner.test(part) || !runner) return false;
    const args = command.slice(runner.length + 1).split(" ");
    return args.every((arg, index) => testPath.test(arg) && !arg.split("/").includes("..") ||
      ((arg === "-t" || arg === "--testNamePattern" || arg === "--grep") && /^[\w-]+$/.test(args[index + 1] ?? "")) ||
      (index > 0 && ["-t", "--testNamePattern", "--grep"].includes(args[index - 1]) && /^[\w-]+$/.test(arg)));
  });
}

/** How each package manager starts a program a script names, without fetching it when it is missing. */
const STARTS: Record<string, string> = { pnpm: "pnpm exec ", npm: "npx --no-install ", yarn: "yarn run " };
/** The check's own test runner over these test files only; null where the check names none that takes files. */
export function checkOfTests(full: string, scripts: Record<string, unknown>, files: string[]): string | null {
  const paths = files.filter(file => testPath.test(file) && !file.split("/").includes("..")).slice(0, 20).join(" ");
  const find = (source: string, manager: string | null, depth: number): string | null => {
    for (const raw of source.trim().split(/ *&& */)) {
      const part = raw.trim().replace(/ +/g, " ");
      if (!wordsOnly.test(part)) continue;
      if (testRunner.test(part)) {
        // Named in a script, it is only found the way the package manager looks for it.
        const start = manager === null || /^(?:pnpm|npx|npm|node|pytest)\b/.test(part) ? "" : STARTS[manager];
        if (start !== undefined) return `${start}${part} ${paths}`;
      }
      const [, pm, name] = /^(npm|pnpm|yarn|bun)(?: run)? ([\w:-]+)$/.exec(part) ?? [];
      const inner = name && depth < 5 && typeof scripts[name] === "string" ? find(scripts[name], pm, depth + 1) : null;
      if (inner) return inner;
    }
    return null;
  };
  return paths ? find(full, null, 0) : null;
}

export const documentation = (file: string) => /^(?:docs\/[^\n]+|README(?:\.[\w-]+)?)\.md$/i.test(file);

export const isTest = (file: string) => /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|\.(?:spec|test)\./.test(file);
export function packageScripts(dir: string, commit: string): Record<string, unknown> {
  const manifest = git(dir, ["show", `${commit}:package.json`]);
  // Without one that can be read, only the configured command itself counts.
  try { return manifest.ok ? JSON.parse(manifest.stdout)?.scripts ?? {} : {}; } catch { return {}; }
}

async function facts(app: App, run: Run) {
  const root = await workRootOf(app, run.id);
  const prior = await history(app, root);
  return seqFlatMap(await worktreesOf(app, root), async tree => {
    const full = await checkCommandOf(app, run, tree.space);
    if (!full) return [];
    const path = workDirOf(tree);
    const head = git(path, ["rev-parse", "HEAD"]).stdout.trim();
    // A failed recheck supersedes every older pass for the same command and commit.
    const seen = new Set<string>();
    const rows = prior.filter(row => {
      if (row.space !== tree.space || row.full !== full || seen.has(row.head)) return false;
      seen.add(row.head);
      return true;
    });
    const current = rows.find(row => row.mode === "full" && row.passed && row.head === head);
    const baseline = current ?? rows.find(row => row.mode === "full" && row.passed && git(path, ["merge-base", "--is-ancestor", row.head, head]).ok);
    const from = baseline?.head ?? tree.diffBase ?? tree.start ?? tree.base;
    const diff = git(path, ["diff", "--name-only", "--no-renames", "-z", from, head]);
    const files = diff.ok ? diff.stdout.split("\0").filter(Boolean) : null;
    const failure = rows[0] && !rows[0].passed ? rows[0] : undefined;
    return [{ tree, full, head, baseline, files, failure, scripts: packageScripts(path, head) }];
  });
}

export async function reviewCheckFacts(app: App, run: Run) {
  const repos = await facts(app, run);
  if (!repos.length) return "";
  const root = await workRootOf(app, run.id);
  return [
    "## 仓库检查：随 `plan_review` 写 `repository_checks`（每仓库一项）",
    "`full` 跑配置的完整命令；`focused` 写配置（含 package.json 脚本）里的子命令或原测试工具加用例过滤，`covers` 列出全量通过后由这些检查覆盖的非文档文件、`reason` 说明依据；`skip` 只用于已有全量通过且无变动或只改文档。不填、无法核对或不满足交付覆盖时按全量。同一提交已通过不重复跑。上次失败时先选能重跑失败用例和覆盖新增改动的命令，并填 `reruns_failure: true`；没有全量基线时，这些命令通过后仍须全量。",
    ...repos.map(({ tree, full, baseline, files, failure }) => {
      const categories = new Map<string, string[]>();
      for (const file of files ?? []) {
        const key = `${documentation(file) ? "文档" : isTest(file) ? "测试" : "代码或配置"} · ${file.includes("/") ? file.split("/")[0] : "仓库根目录"}`;
        categories.set(key, [...(categories.get(key) ?? []), file]);
      }
      return [`- ${tree.space}：完整命令 ${JSON.stringify(full)}；${baseline ? `上次全量通过 ${baseline.head}，用时 ${baseline.checks.at(-1)!.ms}ms` : "没有同历史上的全量通过记录"}`,
        files === null ? "变更路径不可核对" : files.length ? truncate([...categories].map(([key, paths]) => `  - ${key}：${paths.join("、")}`).join("\n"), 6000) : "无文件变更",
        failure ? `  - 上次没通过：${failure.checks.filter(check => check.code !== 0).map(check => `${check.command}\n${truncate(check.output.slice(-1600), 1600)}`).join("\n")}` : ""].filter(Boolean).join("\n");
    }),
    "### 编码 Agent 的单项验证",
    ...(await listTasks(app, root)).flatMap(task => {
      const note = task.notes.findLast(note => note.kind === "coder" && note.text.includes("验证：")) ?? task.notes.findLast(note => note.kind === "coder");
      return note ? [`- ${taskLabel(task.seq)}：${truncate(note.text, 600)}`] : [];
    }),
  ].join("\n");
}

const WIDER: Record<Choice["mode"], number> = { full: 2, focused: 1, skip: 0 };
/** Two entries for one repository as one: the wider of the two, both lists of commands when both name some. */
const joined = (a: Choice, b: Choice): Choice => {
  const mode = WIDER[a.mode] >= WIDER[b.mode] ? a.mode : b.mode, both = [a, b].filter(x => x.mode === mode);
  const list = (of: (x: Choice) => string[] | undefined) => { const all = [...new Set(both.flatMap(x => of(x) ?? []))]; return all.length ? all : undefined; };
  return { ...both[0], commands: list(x => x.commands), covers: list(x => x.covers), reruns_failure: both.some(x => x.reruns_failure) || undefined, reason: [...new Set(both.map(x => x.reason))].join("；") };
};

/**
 * The checks as they are kept: one entry per repository that has a check command. One named twice is put together and
 * one without a command left out (`left`), so that the whole plan is not handed in again for it.
 */
export async function validateRepositoryChecks(app: App, run: Run, asked: Choice[]) {
  const known = new Map((await facts(app, run)).map(item => [item.tree.space, item]));
  const kept = new Map<string, Choice>();
  for (const choice of asked) if (known.has(choice.space)) kept.set(choice.space, kept.has(choice.space) ? joined(kept.get(choice.space)!, choice) : choice);
  const choices = [...kept.values()], left = [...new Set(asked.map(x => x.space).filter(id => !known.has(id)))];
  for (const choice of choices) {
    const repo = known.get(choice.space)!;
    const commands = choice.commands ?? [];
    if (choice.mode !== "focused" && commands.length) throw new HttpError(400, "只有 focused 能填 commands");
    if (choice.mode === "focused" && (!commands.length || commands.some(command => !allowedCheckCommand(repo.full, command, repo.scripts))))
      throw new HttpError(400, `${choice.space} 的点名命令不是允许的配置子命令或测试过滤，改用 full 或改正命令`);
    if (choice.mode === "skip" && !canSkip(repo)) throw new HttpError(400, `${choice.space} 还没有全量基线，或有非纯文档变更，不能跳过`);
  }
  return { choices, left };
}

type Facts = Awaited<ReturnType<typeof facts>>[number];
const canSkip = (repo: Facts) => !!repo.baseline && !repo.failure && !!repo.files?.every(documentation);

export async function runStageChecks(app: App, run: Run, choices: Choice[], signal: AbortSignal, event: (type: string, data: unknown) => void,
  options: { force?: boolean; spaces?: string[]; validate?: () => Promise<void>; pause?: "check" | "sync" | "recheck" } = {}) {
  const evidence: Evidence[] = [];
  const earlier = ((await getRun(app, run.id)).output.repositoryCheckEvidence ?? []) as Evidence[];
  const results = ((await getRun(app, run.id)).output.repos ?? []) as ({ space: string; check: Check | null } & Record<string, unknown>)[];
  const repos = (await facts(app, run)).filter(repo => !options.spaces || options.spaces.includes(repo.tree.space));
  if (options.force && !repos.length) throw new HttpError(409, "没有配置仓库检查命令。");
  let blocked: EnvironmentBlocked | undefined;
  for (const repo of repos) {
    const { tree, full, head, baseline, files } = repo;
    const status = git(workDirOf(tree), ["status", "--porcelain", "--untracked-files=no"]);
    if (!head || !status.ok || status.stdout.trim()) throw new HttpError(409, `${tree.space} 还有未提交的受跟踪改动，不能记录仓库检查通过`);
    const choice = options.force ? undefined : choices.find(item => item.space === tree.space);
    const cached = !options.force && baseline?.head === head;
    const commands = [...new Set(choice?.commands ?? [])];
    const focused = choice?.mode === "focused" && commands.length > 0 && commands.every(command => allowedCheckCommand(full, command, repo.scripts)) && (!repo.failure || choice.reruns_failure);
    const covered = !!baseline && !!files?.every(file => documentation(file) || choice?.covers?.includes(file));
    let mode: Choice["mode"] = cached || commands.includes(full) ? "full" : choice?.mode === "skip" && canSkip(repo) ? "skip" : focused && covered ? "focused" : "full";
    const reason = options.force ? "重新检查当前提交" : cached ? "同一提交已通过全量" : mode === choice?.mode ? choice.reason : "没有可核对的全量基线及变更覆盖，按全量检查";
    const checks: Check[] = cached ? baseline.checks : [];
    for (const command of cached || mode === "skip" ? [] : mode === "focused" ? commands : [...(focused && repo.failure ? commands : []), full].filter((command, index, all) => all.indexOf(command) === index)) {
      const scope = command === full ? "full" : "focused";
      event("status", { text: `${tree.space} 检查（${scope === "full" ? "全量" : "相关"}）：${command}` });
      await options.validate?.();
      const check = await repositoryCommand(app, run, tree, command, signal);
      if (signal.aborted) throw signal.reason;
      const changed = git(workDirOf(tree), ["status", "--porcelain", "--untracked-files=no"]);
      if (check.commit !== head || !changed.ok || changed.stdout.trim()) {
        check.code = 1;
        check.output += "\n检查改变了提交或受 Git 跟踪的文件，不能计为通过。";
      }
      await options.validate?.();
      checks.push(check);
      event("check", { ...check, space: tree.space, scope });
      if (check.code !== 0) { mode = scope; break; }
    }
    const failure = checks.find(check => check.code !== 0);
    const check = failure ?? checks.at(-1) ?? null;
    const issue = failure && options.pause ? environmentIssue(failure.output, failure.code) : undefined;
    if (issue && options.pause) blocked ??= new EnvironmentBlocked(tree.space, options.pause, issue);
    const output = results.find(result => result.space === tree.space);
    if (output) {
      const lessons = output.check?.command === "学到的约定" ? output.check : null;
      output.check = check && lessons ? { ...check, code: check.code || lessons.code, output: [check.output, lessons.output].filter(Boolean).join("\n\n") } : check ?? lessons;
    }
    const summary = failure ? `未通过：${failure.command}` : mode === "full" ? `全量通过于 ${head.slice(0, 12)}${cached ? "（复用）" : ""}` :
      `全量通过于 ${baseline!.head.slice(0, 12)}，之后${mode === "focused" ? `运行 ${commands.join("；")}` : "无代码变更，未重跑"}`;
    evidence.push({ space: tree.space, full, head, passed: !failure, ...(baseline ? { baseline: baseline.head } : {}), mode, reason, checks, summary });
    const saved = [...evidence, ...earlier.filter(previous => !evidence.some(current => current.space === previous.space && current.full === previous.full && current.head === previous.head))];
    await setRunOutput(app, run.id, { repositoryCheckEvidence: saved });
  }
  await setRunOutput(app, run.id, { repos: results, check: results.length === 1 ? results[0].check : undefined });
  if (blocked) throw blocked;
  return evidence.every(row => row.passed) && results.every(row => options.spaces && !options.spaces.includes(row.space) || !row.check || row.check.code === 0);
}

export async function assertStageCoverage(app: App, run: Run, spaces?: string[]) {
  const root = await workRootOf(app, run.id);
  if (!(await getRun(app, root)).input.taskMode) return;
  for (const tree of await worktreesOf(app, root)) {
    if (spaces && !spaces.includes(tree.space)) continue;
    const full = await checkCommandOf(app, run, tree.space);
    if (!full) continue;
    const path = await gitDirOf(app, tree);
    const head = path ? git(path, ["rev-parse", tree.commits ? `refs/heads/${tree.branch}` : "HEAD"]).stdout.trim() : "";
    await requireCheckEvidence(app, root, tree.space, full, head);
  }
}

export async function checkEvidenceText(app: App, run: Run) {
  const rows = await history(app, await workRootOf(app, run.id));
  return [...new Set(rows.map(row => row.space))].map(space => `${space}：${rows.find(row => row.space === space)!.summary}`).join("\n\n");
}

export async function returnFailedTasks(app: App, run: Run) {
  const root = await workRootOf(app, run.id);
  const tasks = (await listTasks(app, root)).filter(task => task.state === "done");
  for (const { tree, head, baseline } of await facts(app, run)) {
    const failed = (await history(app, root)).find(row => row.space === tree.space && row.head === head);
    if (!failed || failed.passed) continue;
    const path = workDirOf(tree);
    const from = baseline?.head ?? tree.diffBase ?? tree.start ?? tree.base;
    const newCommits = new Set(git(path, ["rev-list", `${from}..${head}`]).stdout.trim().split("\n"));
    const candidates = tasks.filter(task => task.commits[tree.space]?.some(sha => newCommits.has(sha)));
    const details = failed.checks.filter(check => check.code !== 0).map(check => `${check.command}：\n${check.output.slice(-2400)}`).join("\n");
    const named = candidates.filter(task => {
      const files = new Set(task.origin.files ?? []);
      for (const sha of task.commits[tree.space] ?? []) if (newCommits.has(sha)) {
        const diff = git(path, ["diff-tree", "--no-commit-id", "-r", "--no-renames", "--name-only", "-z", sha]);
        if (diff.ok) for (const name of diff.stdout.split("\0").filter(Boolean)) files.add(name);
      }
      return [...files].some(file => details.includes(file));
    });
    const chosen = named.length ? named : candidates.length === 1 ? candidates : [];
    for (const task of chosen) if (!(await listTasks(app, root)).some(item => item.seq === task.seq && item.state === "todo"))
      await retryTask(app, root, task.seq, { by: "host", kind: "host", text: `仓库检查未通过，请先重跑失败用例，再核实是否由本项导致：\n${details}` });
  }
}
