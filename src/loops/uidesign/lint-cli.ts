import { join } from "node:path";
import { App } from "../../core/app.ts";
import { lintText } from "./check/source-lint.ts";
import { groupedText, lintDirectory, lintDirectoryBy, spacePicker } from "./lint.ts";
import { checkSpecName, loadSpec, readSpec, spaceSpecs } from "./spec.ts";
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

function readNamedSpec(home: string, name: string): Spec {
  // The named-spec reader only needs the library path; a CI runner need not initialize a database.
  return readSpec({ libraryDir: join(home, "library") } as App, checkSpecName(name));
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
    const dir = opts.dir ?? process.cwd();
    const args = { paths: opts.paths, base: opts.base };
    let out: { findings: import("./types.ts").Finding[]; files: number; text: string; extra?: Record<string, unknown> };
    if (opts.spec !== undefined) {
      const result = await lintDirectory(readNamedSpec(home, opts.spec), dir, args);
      out = { findings: result.findings, files: result.files, text: lintText(result) };
    } else {
      const app = await App.open(home);
      try {
        const space = opts.space!;
        if ((await spaceSpecs(app, space)).some((s) => !s.default)) {
          // Specs for some folders (uidesign.specs): each file by its path in --dir, files none covers not checked.
          const g = await lintDirectoryBy(spacePicker(app, space), dir, args);
          if (!g.result && !g.groups.length && !g.unmatched.length) throw new Error(`空间 ${space} 没有可用的设计规范`);
          if (!g.result && g.groups.some((x) => x.error)) throw new Error(g.groups.map((x) => `${x.spec}：${x.error}`).join("；"));
          out = {
            findings: g.result?.findings ?? [], files: g.result?.files ?? 0, text: groupedText(g, ""),
            extra: { specs: g.groups.map(({ result: _r, ...x }) => x), unmatched: g.unmatched },
          };
        } else {
          const spec = await loadSpec(app, space);
          if (!spec) throw new Error(`空间 ${space} 没有可用的设计规范，请检查空间 id 和 uidesign.spec，或用 --spec 指定规范名`);
          const result = await lintDirectory(spec, dir, args);
          out = { findings: result.findings, files: result.files, text: lintText(result) };
        }
      } finally {
        app.db.close();
      }
    }
    const { findings, files } = out;
    const warnings = findings.filter((f) => f.level === "warn").length;
    const failed = findings.some((f) => f.level === "error") || warnings > maxWarnings;
    // JSON includes every finding; only the human-readable output folds repeated findings.
    const stdout = opts.json ? JSON.stringify({ findings, more: {}, files, ...out.extra }, null, 2) : out.text;
    return { exitCode: failed ? 1 : 0, stdout };
  } catch (e) {
    return { exitCode: 2, stderr: `源码检查未完成：${e instanceof Error ? e.message : String(e)}` };
  }
}
