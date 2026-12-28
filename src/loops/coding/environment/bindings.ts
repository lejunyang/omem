import { existsSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { App } from "../../../core/app.ts";
import { one, setKv } from "../../../core/db.ts";
import { json, sha256 } from "../../../core/util.ts";
import { getRun, runUser, type Run } from "../../../kernel/agent/run/runs.ts";
import { workDirOf } from "../branch/workspaces.ts";
import { executable, toolsDir } from "./storage.ts";
import { locate, sdkBinaries, type Managed } from "./install.ts";
import { needSchema, programOf, type Need } from "./recipe.ts";

type Tree = { space: string; slot?: string; path: string };
type Binding = { dir: string; tools: Managed[] };
type Selection = { id: string; tools: Need[] };
export type ToolView = { ro: string[]; bin?: string; env: Record<string, string> };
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
  if (bindings.length === 1) {
    for (const { need, root } of installed) {
      if (need.name === "go") env.GOROOT = root;
      if (need.name === "java") env.JAVA_HOME = root;
    }
    return { ro: roots, bin: [...new Set(installed.map(t => t.bin))].join(delimiter), env };
  }
  const parent = toolsDir(app, "launchers");
  const target = join(parent, sha256(JSON.stringify(bindings)));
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
        const body = `#!/bin/sh\ncase "$(pwd -P)/" in\n${options.join("")}esac\nexit 127\n`;
        writeFileSync(join(dir, name), body, { flag: "wx", mode: 0o755 });
      }
      try { renameSync(dir, target); } catch (error) { if (!existsSync(target)) throw error; }
    } finally { rmSync(dir, { force: true, recursive: true }); }
  }
  if (realpathSync(target) !== target) throw new Error("工具入口目录已变化");
  return { ro: [...roots, target], bin: target, env };
}

export async function selectedTools(app: App, runId: string, person: string, trees: Tree[]): Promise<ToolView> {
  const job = await getRun(app, runId);
  const codeId = job.kind === "code" ? job.id : job.kind === "agent" ? job.input.helperOf ?? job.input.secondLookOf :
    job.kind === "review" || job.kind === "coding-check" ? job.input.codeRunId : undefined;
  if (!trees.length || typeof codeId !== "string" || await runUser(app, codeId) !== person || await runUser(app, job.id) !== person) return empty();
  const bindings: Binding[] = [];
  for (const tree of trees) {
    const row = await one<{ value: string }>(app.db, "select value from kv where key=?", key(codeId, tree.space));
    const saved = json<Selection | null>(row?.value, null);
    if (!saved?.tools.length || saved.id !== project(tree) && job.kind !== "agent") continue;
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

export function pathFor(view: ToolView, base = process.env.PATH) {
  return view.bin ? { ...view.env, PATH: [view.bin, base].filter(Boolean).join(delimiter) } : {};
}
