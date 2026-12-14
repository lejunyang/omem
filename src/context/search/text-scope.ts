import type { TextKind, TextQuery } from "./text-index.ts";

/**
 * The space condition of a text query, shared by SQLite and PostgreSQL: the named spaces, or every
 * space but the excluded ones; for chunks, also the originals a share entry lets this search read
 * (`visibility.entrySources`), and nothing else of their spaces. Null: nothing can match. The other
 * filters (kinds, source ids, deleted, ignored) are added after it and still apply to those originals.
 * `idSet` is the dialect's set read from one JSON array parameter (as for source ids): however many
 * originals, they take one parameter.
 */
export function textScope(kind: TextKind, alias: string, args: Pick<TextQuery, "spaces" | "visibility">, idSet: string): { sql: string; params: string[] } | null {
  const v = args.visibility ?? {};
  const originals = kind === "chunk" && v.entrySources?.length ? [...new Set(v.entrySources.map(e => e.originalId))] : [];
  const list = (ids: readonly string[]) => ids.map(() => "?").join(",");
  const inOriginals = `${alias}.source_id in ${idSet}`;
  const opened = originals.length ? [JSON.stringify(originals)] : [];
  if (args.spaces?.length === 0) return originals.length ? { sql: ` and ${inOriginals}`, params: opened } : null;
  if (args.spaces?.length) return originals.length
    ? { sql: ` and (${alias}.space_id in (${list(args.spaces)}) or ${inOriginals})`, params: [...args.spaces, ...opened] }
    : { sql: ` and ${alias}.space_id in (${list(args.spaces)})`, params: args.spaces };
  if (v.excludeSpaces?.length) return originals.length
    ? { sql: ` and (${alias}.space_id not in (${list(v.excludeSpaces)}) or ${inOriginals})`, params: [...v.excludeSpaces, ...opened] }
    : { sql: ` and ${alias}.space_id not in (${list(v.excludeSpaces)})`, params: v.excludeSpaces };
  return { sql: "", params: [] };
}
