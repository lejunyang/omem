import { realpathSync } from "node:fs";
import { runUser } from "../../../kernel/agent/run/runs.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { repositorySandbox, workDirOf } from "../branch/workspaces.ts";
import { commandPlace, shell } from "../run/checks.ts";
import { authorize } from "./approvals.ts";
import { pathFor, rememberTools, viewOf } from "./bindings.ts";
import type { Work } from "./discovery.ts";
import { install, locate, recordInstallation, type Managed } from "./install.ts";
import { EnvironmentBlocked, environmentIssue } from "./issues.ts";
import type { Plan } from "./project.ts";
import { matchesVersion, programOf, specOf, type Need } from "./recipe.ts";

export type ActiveTool = { need: Need; version: string; source: "osdk" | "npm" | "plugin" | "path" };
const versionFlag = (need: Need) => need.name === "go" ? "version" : need.name === "java" ? "-version" : "--version";
const versionIn = (text: string) => text.match(/(?:^|\s|["']|go)v?(\d+(?:\.\d+){0,3}(?:-[A-Za-z0-9.-]+)?)(?=["'\s,)]|$)/m)?.[1] ?? "";

async function probe(work: Work, command: string, managed: Managed[] = []) {
  const { app, run, tree, signal, phase } = work;
  const dir = workDirOf(tree);
  const view = viewOf(app, [{ dir: realpathSync(dir), tools: managed }]);
  const place = await commandPlace(app, run.id, tree, view);
  const result = await shell(command, dir, signal, 30_000, place ? {} : pathFor(view), place);
  signal.throwIfAborted();
  const issue = environmentIssue(result.output, result.code);
  if (result.code === -1 || issue && ["sandbox", "login", "download"].includes(issue.reason))
    throw new EnvironmentBlocked(tree.space, phase, issue ?? { reason: "sandbox", message: "环境检查没能启动或超时，请核对沙箱和工作区。" });
  return result;
}

/** Run inside the actual command placement. Never test write access by changing the Git index. */
export async function verifyWorkspace(work: Work) {
  const { app, run, job, tree, phase, event } = work;
  const executor = await repositorySandbox(app, run.id) ? "sandbox" : "host";
  const details = { userId: await runUser(app, run.id), executor, space: tree.space, phase: "environment" };
  await audit(app, "host", "code.environment.preflight", job.id, details);
  event("status", { ...details, text: `在${executor === "sandbox" ? "沙箱里" : "本机"}检查 ${tree.space} 的 Git、工作区和临时目录。` });
  const command = process.platform === "win32" ? "git status --porcelain --untracked-files=no" : [
    'test "$(git rev-parse --is-inside-work-tree)" = true',
    "git status --porcelain --untracked-files=no >/dev/null",
    'p=$(mktemp -d ./.omem-write-XXXXXXXX) && rmdir "$p"',
    't=$(mktemp -d) && rmdir "$t"',
    ...(tree.commits ? ['test -w "$(git rev-parse --git-dir)"'] : []),
  ].join(" && ");
  const result = await probe(work, command);
  if (result.code !== 0) throw new EnvironmentBlocked(tree.space, phase, { reason: "repository",
    message: "工作区无法读取 Git，或工作区、临时目录、Git 目录不能写入，请核对挂载和权限。" });
}

async function verify(work: Work, need: Need, managed: Managed[]) {
  const program = programOf(need);
  if (need.kind !== "sdk" && need.kind !== "plugin") {
    const result = await probe(work, process.platform === "win32" ? `where ${program}` : `command -v ${program} >/dev/null`, managed);
    return { ok: result.code === 0, version: managed.find(t => t.need.name === need.name)?.version ?? "" };
  }
  const result = await probe(work, `${program} ${versionFlag(need)}`, managed);
  const version = versionIn(result.output);
  return { ok: result.code === 0 && !!version && matchesVersion(version, need), version };
}

export async function selectTools(work: Work, plan: Plan) {
  const { app, tree, phase, run, event } = work;
  const managed: Managed[] = [], selected: ActiveTool[] = [];
  const needs = [...plan.tools].sort((a, b) => Number(b.name === "node") - Number(a.name === "node"));
  for (const need of needs) {
    const setup = plan.setup?.manager === need.name ? plan.setup : undefined;
    if (need.kind !== "sdk" && (setup || need.kind === "npm" || need.kind === "plugin")) await authorize(work, plan.key, need, setup);
    let tool = need.kind === "sdk" && !need.version ? undefined : await locate(app, need);
    let result = (need.kind === "npm" || need.kind === "plugin") && !tool ? { ok: false, version: "" } : await verify(work, need, tool ? [...managed, tool] : managed);
    if (!result.ok && !tool) {
      tool = await locate(app, need) ?? await install(work, plan, need);
      result = await verify(work, need, [...managed, tool]);
    }
    if (!result.ok) throw new EnvironmentBlocked(tree.space, phase, {
      reason: need.kind === "sdk" ? "sdk" : "program", tool: need.name, ...(need.kind !== "provided" && { version: need.version }),
      message: `仓库要求 ${specOf(need)}，实际执行环境${result.version ? "使用 " + result.version : "未找到可用命令"}。请核对版本和挂载。` });
    if (tool) {
      managed.push(tool);
      await recordInstallation(app, tool);
    }
    const source = tool ? need.kind === "sdk" ? "osdk" : need.kind === "plugin" ? "plugin" : "npm" : "path";
    selected.push({ need, version: result.version, source });
    event("status", { phase: "environment", text: `${tree.space} 已核对 ${programOf(need)} ${result.version || "可用"}（${source === "path" ? "当前环境" : source}）` });
  }
  await rememberTools(app, run, tree, managed);
  return selected;
}
