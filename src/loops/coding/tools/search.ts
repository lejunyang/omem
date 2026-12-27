import { seqFilter } from "../../../core/seq.ts";
import { z } from "zod";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { space, canRead } from "../../../kernel/tools/scope.ts";
import { indexBranch, runOverlaySpaces } from "../branch/worktree-index.ts";
import { def } from "../../../kernel/tools/registry.ts";
import { withOverlays, shadowedFiles } from "../../../context/search/search.ts";
import { all } from "../../../core/db.ts";
import { truncate } from "../../../core/util.ts";
import { codeOrigins } from "../../../context/sources/code/code-basis.ts";
import { spacesFor } from "../../../kernel/tools/turn.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { readableSourceQuery } from "../../../kernel/identity/visibility.ts";
import { spacePredicate } from "../../../kernel/identity/permissions.ts";

/** A repository space and its index of `branch` (created or refreshed), to search the code as it is on that branch. */
export async function branchSpaces(ctx: ToolContext, requested: string | null | undefined, branch: string) {
  const repo = await space(ctx, requested);
  const idx = await indexBranch(ctx.app, repo, branch);
  return { spaces: [repo, idx.space], idx };
}

/** Overlays searched without naming a branch: only this run's own delegation's or branch review's (docs/v2/context/code-index.md). */
export const runOverlays = async (ctx: ToolContext) => (ctx.runId ? await seqFilter(await runOverlaySpaces(ctx.app, ctx.runId), (id) => canRead(ctx, id)) : []);

export function registerFindSymbolTool() {
  def({
    name: "find_symbol",
    write: false,
    description:
      "代码导航：按名称（或 Class.method）找定义，以及谁调用它、它调用了谁。已按导入关系解析到具体定义的列在“已解析”，只能按名称匹配的（可能同名误报）单独列出。",
    schema: z.object({ name: z.string(), space: z.string().optional(), branch: z.string().optional().describe("看某个分支上的定义（space 填仓库空间）") }),
    also: { symbol: "name", query: "name" },
    handler: async (ctx, a) => {
      // Without a branch: the repositories' baselines, plus this run's own delegation (docs/v2/context/code-index.md).
      const ov = a.branch ? { spaces: (await branchSpaces(ctx, a.space, a.branch)).spaces, exclude: [] as string[], overlays: [] as string[] } : await withOverlays(ctx.app, await spacesFor(ctx, a.space), await runOverlays(ctx));
      const sp = ov.spaces;
      const filter = sp ? `and y.space_id in (${sp.map(() => "?").join(",")})` : ov.exclude.length ? `and y.space_id not in (${ov.exclude.map(() => "?").join(",")})` : "";
      const filterParams = sp ?? ov.exclude;
      const shadow = await shadowedFiles(ctx.app, sp, ov.overlays);
      // A call or import can name a second file. Check the other end as well as the definition.
      const readers = readersFor(ctx);
      const readable = readers.length > 1 ? await readableSourceQuery(ctx.app, readers) : null;
      const scope = spacePredicate(readable ? ctx.spaces : null, "sources.space_id");
      const visible = (id: "y.source_id" | "r.source_id" | "r.to_source_id") => {
        if (!readable) return "";
        const match = `exists (${readable.sql} and sources.id=${id} and sources.deleted_at is null and ${scope.sql})`;
        return id === "r.to_source_id" ? ` and (r.to_source_id is null or ${match})` : ` and ${match}`;
      };
      const params = readable ? [...readable.params, ...scope.params] : [];
      type Def = { id: number; source_id: string; space_id: string; uri: string; qname: string; kind: string; line_start: number; line_end: number; signature: string };
      // By name and by qualified name as two indexed lookups: `name = ? or qname = ?` in one query
      // scanned every symbol of the spaces (a code space has a million).
      const lookup = (column: "name" | "qname") => all<Def>(
        ctx.app.db,
        `select y.id, y.source_id, y.space_id, s.uri, y.qname, y.kind, y.line_start, y.line_end, y.signature from symbols y join sources s on s.id = y.source_id where y.${column} = ? ${filter} and s.deleted_at is null${visible("y.source_id")} order by y.id limit 20`,
        a.name,
        ...filterParams,
        ...params,
      );
      const seen = new Set<number>();
      const defs = [...await lookup("name"), ...await lookup("qname")]
        .sort((x, y) => x.id - y.id)
        .filter((d) => !seen.has(d.id) && seen.add(d.id) && !shadow.get(d.space_id)?.has(d.uri))
        .slice(0, 20);
      type R = { source_id: string; uri: string; from_qname: string; line: number; kind: string; qualifier: string | null; to_qname: string | null; to_uri: string | null; to_name: string };
      const sel = `select r.source_id, s.uri, r.from_qname, r.line, r.kind, r.qualifier, r.to_qname, r.to_name, t.uri as to_uri from code_refs r join sources s on s.id = r.source_id left join sources t on t.id = r.to_source_id`;
      const at = (r: R) => `${r.uri}:${r.line} 在 ${r.from_qname || "(模块顶层)"} 中`;
      const out = [`定义（${defs.length}）：`, ...defs.map((d) => `- ${d.kind} ${d.qname} @ ${d.uri}:${d.line_start}-${d.line_end} [${d.source_id}]\n  ${truncate(d.signature, 160)}`)];
      for (const d of defs.slice(0, 5)) {
        const callers = await all<R>(ctx.app.db, `${sel} where r.to_source_id = ? and r.to_qname = ? and r.kind = 'call' and s.deleted_at is null${visible("r.source_id")} limit 40`, d.source_id, d.qname, ...params);
        const callees = await all<R>(ctx.app.db, `${sel} where r.source_id = ? and r.from_qname = ? and r.kind = 'call'${visible("r.to_source_id")} order by r.line limit 60`, d.source_id, d.qname, ...params);
        const importers = await all<R>(ctx.app.db, `${sel} where r.to_source_id = ? and r.kind = 'import' and s.deleted_at is null${visible("r.source_id")} limit 30`, d.source_id, ...params);
        out.push(`\n## ${d.qname}（${d.uri}）`);
        out.push(`被调用（已解析 ${callers.length}）：`, ...callers.map((r) => `- ${at(r)}${r.qualifier ? `（${r.qualifier}.${r.to_name}）` : ""}`));
        const inner = callees.filter((r) => r.to_qname);
        const outer = callees.filter((r) => !r.to_qname);
        out.push(`调用（已解析 ${inner.length}）：`, ...inner.map((r) => `- ${r.to_qname} @ ${r.to_uri}（第 ${r.line} 行）`));
        if (outer.length) out.push(`调用（外部或未解析）：${outer.map((r) => (r.qualifier ? `${r.qualifier}.` : "") + r.to_name).join(", ")}`);
        if (importers.length) out.push(`导入此文件的模块：${[...new Set(importers.map((r) => r.uri))].join(", ")}`);
      }
      const short = a.name.split(".").pop()!;
      const loose = await all<R>(
        ctx.app.db,
        `${sel} where r.to_name = ? and r.kind = 'call' and r.to_qname is null ${filter.replace(/y\./g, "r.")} and s.deleted_at is null${visible("r.source_id")} limit 40`,
        short,
        ...filterParams,
        ...params,
      );
      if (loose.length) out.push(`\n仅按名称匹配的调用（未能解析，可能是同名或动态调用，${loose.length}）：`, ...loose.map((r) => `- ${at(r)}${r.qualifier ? `（${r.qualifier}.${r.to_name}）` : ""}`));
      const versions = await codeOrigins(ctx, defs.map((d) => d.space_id));
      if (versions.length) out.push(`\n代码来自：\n${versions.join("\n")}`);
      return out.join("\n");
    },
  });
}
