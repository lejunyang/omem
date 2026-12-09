import { join } from "node:path";
import { App } from "../core/app.ts";
import { lintText } from "./check/source-lint.ts";
import { lintDirectory } from "./lint.ts";
import { checkSpecName, loadSpec, readSpec } from "./spec.ts";
import type { Spec } from "./types.ts";

export type LintCliOptions = {
  spec?: string;
  space?: string;
  dir?: string;
  paths?: string[];
  base?: string;
  json?: boolean;
  maxWarnings?: string;
};

type LintCliResult = { exitCode: 0 | 1; stdout: string } | { exitCode: 2; stderr: string };

function readCliSpec(home: string, name: string | undefined, space: string | undefined): Spec {
  if (name !== undefined) {
    // The named-spec reader only needs the library path; a CI runner need not initialize a database.
    return readSpec({ libraryDir: join(home, "library") } as App, checkSpecName(name));
  }
  const app = App.open(home);
  try {
    const spec = loadSpec(app, space!);
    if (!spec) throw new Error(`空间 ${space} 没有可用的设计规范，请检查空间 id 和 uidesign.spec，或用 --spec 指定规范名`);
    return spec;
  } finally {
    app.db.close();
  }
}

/** Keep output and exit status separate so callers can run the command in-process. */
export async function runLintCli(home: string, opts: LintCliOptions): Promise<LintCliResult> {
  try {
    if ((opts.spec === undefined) === (opts.space === undefined) || opts.spec?.trim() === "" || opts.space?.trim() === "") {
      throw new Error("请指定 --spec <规范名> 或 --space <空间 id>，只选一个");
    }
    if (opts.dir === "") throw new Error("--dir 需要一个目录");
    if (opts.base !== undefined && !opts.base.trim()) throw new Error("--base 需要一个提交或分支");
    if (opts.paths?.includes("")) throw new Error("要检查的路径不能为空");
    let maxWarnings = Infinity;
    if (opts.maxWarnings !== undefined) {
      maxWarnings = Number(opts.maxWarnings);
      if (!/^\d+$/.test(opts.maxWarnings) || !Number.isSafeInteger(maxWarnings)) throw new Error("--max-warnings 需要一个非负整数");
    }
    const spec = readCliSpec(home, opts.spec, opts.space);
    const result = await lintDirectory(spec, opts.dir ?? process.cwd(), { paths: opts.paths, base: opts.base });
    const { findings, files } = result;
    const warnings = findings.filter((f) => f.level === "warn").length;
    const failed = findings.some((f) => f.level === "error") || warnings > maxWarnings;
    // JSON includes every finding; only the human-readable output folds repeated findings.
    const stdout = opts.json ? JSON.stringify({ findings, more: {}, files }, null, 2) : lintText(result);
    return { exitCode: failed ? 1 : 0, stdout };
  } catch (e) {
    return { exitCode: 2, stderr: `源码检查未完成：${e instanceof Error ? e.message : String(e)}` };
  }
}
