import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { AgentProfile } from "../../../core/config.ts";
import { sha256 } from "../../../core/util.ts";
import { baseSource, nodeLauncher } from "../backends/catalog.ts";
import { executorUsesPath } from "../commands/command-executor.ts";
import { inspectHostProgram, shimManager } from "../commands/program-path.ts";
import type { ConformancePlanId, Verdict } from "./sandbox-conformance.ts";

type Program = { file: string; prefix: string[] };

/** File access only. A Node adapter can have CLI flags after the entry point.
 * Never pass any of its configured arguments on to an unattended command. */
export function backendFiles(profile: AgentProfile, program: Program) {
  const first = profile.args[0];
  const script = nodeLauncher(profile.command) && first && isAbsolute(first) && /\.[cm]?[jt]s$/i.test(first) ? first : undefined;
  return [program.file, ...program.prefix.filter(isAbsolute), ...(script ? [script] : [])];
}

/** Keep the original plan id for the first program. A second executable or script
 * using that login needs a separate mount plan, but a model alias does not. */
export function backendEntries(profiles: AgentProfile[], resolve: (profile: AgentProfile) => Program | null) {
  const seen = new Map<string, Set<string>>();
  const entries: { id: ConformancePlanId; profile: AgentProfile; index: number }[] = [];
  for (const profile of profiles) {
    const program = resolve(profile);
    if (!program) continue;
    const source = baseSource(profile.source ?? profile.id);
    const id = `backend:${source}${profile.source && profile.transport.endsWith("-cli") ? "#" + profile.transport : ""}` as const;
    // An unresolved Node invocation cannot borrow a successful check of the bare interpreter.
    const signature = sha256(JSON.stringify([profile.transport, backendFiles(profile, program), nodeLauncher(profile.command) && !!profile.args.length]));
    const programs = seen.get(id) ?? new Set<string>();
    if (programs.has(signature)) continue;
    programs.add(signature);
    seen.set(id, programs);
    entries.push({ id: programs.size === 1 ? id : `${id}#entry-${signature.slice(0, 12)}`, profile, index: programs.size });
  }
  return entries;
}

type Inventory = readonly (readonly [string, string | null])[];

/** launchLent resolves the command before entering the sandbox. Pass a digest of both
 * that entry and its target, never the paths. A later PATH hit cannot replace it. */
export function probePrograms(inventory: Inventory) {
  const commands: [string, string][] = [], missingCommands: string[] = [], forwarders: string[] = [];
  for (const [name, file] of inventory) {
    if (!file) { missingCommands.push(name); continue; }
    let digest = "";
    try { digest = sha256(file + "\0" + realpathSync(file)); } catch { /* Disappeared after selection. */ }
    commands.push([name, digest]);
    if (shimManager(file) !== undefined) forwarders.push(name);
  }
  return { commands, missingCommands, forwarders };
}

/** Only for the all-kinds assessment. The executor trusts a narrower set of PATH
 * entries than a lent launch does. Do not run a manager to find out where a shim goes. */
export function assessExecutorPrograms(inventory: Inventory, writable: string[], guarded: readonly string[] = []): Verdict | undefined {
  const missing: string[] = [], different: string[] = [], uncertain: string[] = [];
  // Ordinary guarded programs have no lent launch. Compare the service's own PATH
  // with the executor's trusted subset, without adding these names to startup probes.
  const programs = new Map<string, string | null | undefined>(inventory);
  for (const name of guarded) {
    if (!programs.has(name) && executorUsesPath(name)) programs.set(name, inspectHostProgram(name, []));
  }
  let checked = 0;
  for (const [name, file] of programs) {
    if (file === null || !executorUsesPath(name)) continue;
    checked++;
    if (file === undefined) { uncertain.push(name); continue; }
    const selected = inspectHostProgram(name, writable);
    if (selected === null) missing.push(name);
    else if (!selected || shimManager(file) !== undefined) uncertain.push(name);
    else {
      try { if (realpathSync(selected) !== realpathSync(file)) different.push(name); }
      catch { uncertain.push(name); }
    }
  }
  if (!checked) return;
  const reason = [`静态核对宿主已装的 ${checked} 个命令`,
    missing.length && "执行器没有可信入口 " + missing.join("、"),
    different.length && "执行器和宿主选择了不同的程序 " + different.join("、"),
    uncertain.length && "转发程序或目标无法静态确认 " + uncertain.join("、")].filter(Boolean).join("。");
  return { id: "executor-commands", status: missing.length ? "fail" : different.length || uncertain.length ? "skipped" : "ok",
    reason, detail: { missing, different, uncertain } };
}
