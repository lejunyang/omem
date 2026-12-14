import type { TextKind, TextQuery } from "./text-index.ts";

/**
 * The space condition of a text query, shared by SQLite and PostgreSQL: the named spaces, or every
 * space but the excluded ones; for chunks, also the originals a share entry lets this search read
 * (`visibility.entrySources`), and nothing else of their spaces. Null: nothing can match. The other
 * filters (kinds, source ids, deleted, ignored) are added after it and still apply to those originals.
 */
export function textScope(kind: TextKind, alias: string, args: Pick<TextQuery, "spaces" | "visibility">): { sql: string; params: string[] } | null {
  const v = args.visibility ?? {};
  const originals = kind === "chunk" && v.entrySources?.length ? [...new Set(v.entrySources.map(e => e.originalId))] : [];
  const list = (ids: readonly string[]) => ids.map(() => "?").join(",");
  const orOriginals = originals.length ? ` or ${alias}.source_id in (${list(originals)})` : "";
  if (args.spaces?.length === 0) return originals.length ? { sql: ` and ${alias}.source_id in (${list(originals)})`, params: originals } : null;
  if (args.spaces?.length) return originals.length
    ? { sql: ` and (${alias}.space_id in (${list(args.spaces)})${orOriginals})`, params: [...args.spaces, ...originals] }
    : { sql: ` and ${alias}.space_id in (${list(args.spaces)})`, params: args.spaces };
  if (v.excludeSpaces?.length) return originals.length
    ? { sql: ` and (${alias}.space_id not in (${list(v.excludeSpaces)})${orOriginals})`, params: [...v.excludeSpaces, ...originals] }
    : { sql: ` and ${alias}.space_id not in (${list(v.excludeSpaces)})`, params: v.excludeSpaces };
  return { sql: "", params: [] };
}
