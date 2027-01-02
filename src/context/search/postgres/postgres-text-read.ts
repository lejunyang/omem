import type { TextKind, TextQuery } from "../text-index.ts";
import { textEmpty, textRead } from "../sql/text-read.ts";
export { textDefinitions as postgresTextDefinitions, textOwners as postgresTextOwners, textMatches as postgresTextMatches } from "../sql/text-read.ts";

/** A set read from one JSON array parameter: ids (of sources, those left out, the originals a share entry opens) or words. */
export const TEXT_SET = "(select value from json_array_elements_text(cast(? as json)) as ids(value))";

export const postgresTextEmpty = (kind: TextKind, args: TextQuery) => textEmpty(kind, args, TEXT_SET);
/** `join`: from an index table `f` to the kind's own. */
export function postgresTextRead(kind: TextKind, args: TextQuery) {
  const read = textRead(kind, args, TEXT_SET);
  return { ...read, join: `join ${kind === "chunk" ? "chunks c on c.id = f.id join sources s on s.id = c.source_id" : "search_rows r on r.id = f.id"}` };
}

/** Quoted tsquery lexemes, not SQL literals: quotes and backslashes have their own escaping. */
export function postgresOrQuery(terms: string[]): string {
  return terms.map(term => "'" + term.replace(/\\/g, "\\\\").replace(/'/g, "''") + "'").join(" | ");
}
