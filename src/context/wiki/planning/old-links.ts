import type { Citation } from "../../shared/addresses/markdown.ts";

export type OldLink = { id: string; href: string; excerpt?: string };
export type OldLinks = ReadonlyMap<string, OldLink>;
export const oldKey = (c: Citation) => JSON.stringify([c.ref, c.lineStart, c.lineEnd ?? c.lineStart]);
