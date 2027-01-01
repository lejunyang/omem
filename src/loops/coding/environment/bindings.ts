import { existsSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { App } from "../../../core/app.ts";
import { one, setKv } from "../../../core/db.ts";
import { json, sha256 } from "../../../core/util.ts";
import { getRun, runUser, type Run } from "../../../kernel/agent/run/runs.ts";
import { workDirOf } from "../branch/workspaces.ts";
import { executable, toolsDir } from "./storage.ts";
import { locate, sdkBinaries, type Managed } from "./install.ts";
import { installer } from "./project.ts";
import { needSchema, programOf, type Need } from "./recipe.ts";

type Tree = { space: string; slot?: string; path: string };
type Binding = { dir: string; tools: Managed[] };
type Selection = { id: string; tools: Need[] };
export type ToolView = { ro: string[]; bin?: string; executables?: string[]; env: Record<string, string> };
const empty = (): ToolView => ({ ro: [], env: {} });
const key = (id: string, space: string) => "coding.selection." + sha256(JSON.stringify([id, space]));
const project = (tree: Tree) => sha256(realpathSync(workDirOf(tree)));
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";

/** Save requirements only. Paths are reconstructed by the trusted resolver on each launch. */
export async function rememberTools(app: App, code: Run, tree: Tree, tools: Managed[]) {
  const entry: Selection = { id: project(tree), tools: tools.map(t => t.need.kind === "sdk" && t.version ?
    { kind: "sdk", name: t.need.name, version: t.version } : t.need) };
  await setKv(app.db, key(code.id, tree.space), JSON.stringify(entry));
}

/** A monorepo and another repository in the same turn can require different versions of the same executable. */
export function viewOf(app: App, bindings: Binding[]): ToolView {
  const installed = bindings.flatMap(b => b.tools);
  if (!installed.length) return empty();
  const env: Record<string, string> = {};
  const roots = [...new Set(installed.map(t => t.root))];
  const names = [...new Set(installed.map(t => programOf(t.need)))];
  const executables = [...new Set(installed.map(t => join(t.bin, programOf(t.need))))];
  if (bindings.length === 1) {
    for (const { need, root } of installed) {
      if (need.name === "go") env.GOROOT = root;
      if (need.name === "java") env.JAVA_HOME = root;
    }
    return { ro: roots, executables, bin: [...new Set(installed.map(t => t.bin))].join(delimiter), env };
  }
  const parent = toolsDir(app, "launchers");
  const target = join(parent, sha256(JSON.stringify([2, bindings])));
  if (!existsSync(target)) {
    const dir = mkdtempSync(join(parent, ".new-"));
    try {
      const entries = new Map<string, string[]>();
      for (const b of bindings) for (const tool of b.tools) {
        const names = [programOf(tool.need), ...(tool.need.kind === "sdk" ? sdkBinaries[tool.need.name] ?? [] : [])];
        for (const name of names) {
          const path = join(tool.bin, name);
          if (!executable(path, tool.root)) continue;
          const set = tool.need.name === "go" ? `export GOROOT=${quote(tool.root)}\n` : tool.need.name === "java" ? `export JAVA_HOME=${quote(tool.root)}\n` : "";
          const line = `${quote(b.dir + "/")}*) ${set}exec ${quote(path)} "$@" ;;\n`;
          entries.set(name, [...(entries.get(name) ?? []), line]);
        }
      }
      for (const [name, options] of entries) {
        // An unpinned repository keeps its normal command, even if a neighbour pins the same name.
        const body = `#!/bin/sh
case "$(pwd -P)/" in
${options.join("")}esac
set -f
IFS=:
for dir in $PATH; do
  case "$dir" in /*) ;; *) continue ;; esac
  cmd="$dir/${name}"
  if [ -f "$cmd" ] && [ -x "$cmd" ] && ! [ "$cmd" -ef "$0" ]; then exec "$cmd" "$@"; fi
done
exit 127
`;
        writeFileSync(join(dir, name), body, { flag: "wx", mode: 0o755 });
      }
      try { renameSync(dir, target); } catch (error) { if (!existsSync(target)) throw error; }
    } finally { rmSync(dir, { force: true, recursive: true }); }
  }
  if (realpathSync(target) !== target) throw new Error("工具入口目录已变化");
  return { ro: [...roots, target], bin: target, executables: [...executables, ...names.map(n => join(target, n))], env };
}

export async function selectedTools(app: App, runId: string, person: string, trees: Tree[]): Promise<ToolView> {
  const job = await getRun(app, runId);
  const codeId = job.kind === "code" ? job.id : job.kind === "agent" ? job.input.helperOf ?? job.input.secondLookOf :
    ["review", "coding-check", "coding-trial"].includes(job.kind) ? job.input.codeRunId : undefined;
  if (!trees.length || typeof codeId !== "string" || await runUser(app, codeId) !== person || await runUser(app, job.id) !== person) return empty();
  const bindings: Binding[] = [];
  for (const tree of trees) {
    const row = await one<{ value: string }>(app.db, "select value from kv where key=?", key(codeId, tree.space));
    const saved = json<Selection | null>(row?.value, null);
    if (!saved?.tools.length || saved.id !== project(tree) && !["agent", "coding-trial"].includes(job.kind)) {
      if (trees.length > 1) bindings.push({ dir: workDirOf(tree), tools: [] });
      continue;
    }
    const tools: Managed[] = [];
    for (const value of saved.tools) {
      const tool = await locate(app, needSchema.parse(value));
      if (!tool) throw new Error(`${value.name} 的安装已变化，请重新准备交办环境。`);
      tools.push(tool);
    }
    bindings.push({ dir: realpathSync(workDirOf(tree)), tools });
  }
  return viewOf(app, bindings);
}

/** Preserve the configured variables and arguments. A PATH assignment must not hide the selected project version. */
export function bindInstaller(command: string, view: ToolView) {
  const entry = installer(command);
  if (!view.bin || !entry?.path || process.platform === "win32") return command;
  const text = command.trim();
  const prefix = text.slice(0, entry.offset);
  const priority = 'PATH="${OMEM_COMMAND_GATE:+$OMEM_COMMAND_GATE:}"' + quote(view.bin) + ':"$PATH" ';
  return prefix + priority + text.slice(entry.offset);
}

export function pathFor(view: ToolView, base = process.env.PATH) {
  return view.bin ? { ...view.env, PATH: [view.bin, base].filter(Boolean).join(delimiter) } : {};
}
