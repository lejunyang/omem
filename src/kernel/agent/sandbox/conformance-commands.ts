import { realpathSync } from "node:fs";
import { sha256 } from "../../../core/util.ts";
import { inspectHostProgram, shimManager } from "../commands/program-path.ts";
import type { Verdict } from "./sandbox-conformance.ts";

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
export function assessExecutorPrograms(inventory: Inventory, writable: string[]): Verdict | undefined {
  const missing: string[] = [], different: string[] = [], uncertain: string[] = [];
  let checked = 0;
  for (const [name, file] of inventory) {
    if (!file) continue; // Optional programs missing on the host are already listed by the lent plan.
    checked++;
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
    different.length && "执行器和代跑选择了不同的程序 " + different.join("、"),
    uncertain.length && "转发程序或目标无法静态确认 " + uncertain.join("、")].filter(Boolean).join("。");
  return { id: "executor-commands", status: missing.length ? "fail" : different.length || uncertain.length ? "skipped" : "ok",
    reason, detail: { missing, different, uncertain } };
}
