import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { sha256 } from "../../core/util.ts";

/**
 * Texts kept by their sha256 in a directory of their own, each once however many times it is put there. Which are still
 * wanted is known by whoever keeps the hashes: `strays` gives them a part of the directory at a time to look through.
 */
const HASH = /^[0-9a-f]{64}$/;
export const textPath = (hash: string) => join(hash.slice(0, 2), `${hash}.zst`);

/** The text's hash, and how many bytes it takes here. */
export function putText(root: string, text: string, hash = sha256(text)): { hash: string; stored: number } {
  const file = join(root, textPath(hash)), body = zstdCompressSync(text);
  if (!existsSync(file)) {
    mkdirSync(join(root, hash.slice(0, 2)), { recursive: true });
    // Never half a file under a hash's name.
    const part = `${file}.${process.pid}.part`;
    writeFileSync(part, body);
    renameSync(part, file);
  }
  return { hash, stored: body.length };
}

/** Null when it is not here (or not whole). */
export function getText(root: string, hash: string): string | null {
  if (!HASH.test(hash)) return null;
  try {
    const text = zstdDecompressSync(readFileSync(join(root, textPath(hash)))).toString("utf8");
    return sha256(text) === hash ? text : null;
  } catch { return null; }
}

export const dropText = (root: string, hash: string) => { if (HASH.test(hash)) rmSync(join(root, textPath(hash)), { force: true }); };

/** The hashes stored under one of the 256 parts (`00`…`ff`). */
export function storedIn(root: string, part: string): string[] {
  try { return readdirSync(join(root, part)).flatMap((n) => (n.endsWith(".zst") ? [n.slice(0, -4)] : [])); } catch { return []; }
}
