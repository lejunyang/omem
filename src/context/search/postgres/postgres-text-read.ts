import type { TextKind, TextQuery } from "../text-index.ts";
import { textEmpty, textRead } from "../sql/text-read.ts";
export { textDefinitions as postgresTextDefinitions, textOwners as postgresTextOwners, textMatches as postgresTextMatches } from "../sql/text-read.ts";

/** A set of ids read from one JSON array parameter (source ids, ids left out, the originals a share entry opens). */
const ID_SET = "(select value from json_array_elements_text(cast(? as json)) as ids(value))";

export const postgresTextEmpty = (kind: TextKind, args: TextQuery) => textEmpty(kind, args, ID_SET);
export const postgresTextRead = (kind: TextKind, args: TextQuery) => textRead(kind, args, ID_SET);

/** Quoted tsquery lexemes, not SQL literals: quotes and backslashes have their own escaping. */
export function postgresOrQuery(terms: string[]): string {
  return terms.map(term => "'" + term.replace(/\\/g, "\\\\").replace(/'/g, "''") + "'").join(" | ");
}
