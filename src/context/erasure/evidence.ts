import { seqFilter, seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { ERASED } from "../../kernel/base/message-origins.ts";
import { resolveSourceRef } from "../wiki/pages/storage.ts";
import { ANSWER_GONE } from "./hide.ts";
import { bare, type Passages } from "./passages.ts";

const COVERED_LINE = new RegExp(`^${ERASED}(?: \\([\\w-]+\\))?$`);

/** What a reference shows as things are now, whichever deletions went over it: null when that is deleted. */
export async function passageAt(app: App, spaceId: string, ref: string): Promise<string | null> {
  const m = /^(?:(src|mem|msg):|(?=omem:\/\/spaces\/))([^#\s]+)(?:#L(\d+)(?:-L?(\d+))?)?$/.exec(ref);
  if (!m) return null;
  if (m[1] === "mem") {
    const text = (await one<{ content: string }>(app.db, "select content from memories where id = ? and status <> 'retracted'", m[2]))?.content;
    return text === undefined || text === ERASED ? null : text;
  }
  if (m[1] === "msg") {
    const text = (await one<{ text: string }>(app.db, "select text from messages where id = ?", m[2]))?.text;
    return text === undefined || text === ANSWER_GONE ? null : text;
  }
  const id = (await resolveSourceRef(app, spaceId, m[2]))?.id;
  const s = id ? await one<{ text: string }>(app.db, "select text from sources where id = ? and deleted_at is null", id) : undefined;
  if (!s) return null;
  const from = m[3] ? Number(m[3]) : 1, lines = s.text.split("\n").slice(from - 1, m[3] ? Number(m[4] ?? m[3]) : undefined).filter((l) => !COVERED_LINE.test(l));
  return lines.length ? lines.join("\n") : null;
}

/** Of a row's references, those that still show something; a kind that is no evidence of this sort stays. */
export const standing = (app: App, spaceId: string, refs: readonly string[]) => seqFilter(refs, async (r) => !/^(src|mem|msg):/.test(r) || await passageAt(app, spaceId, r) !== null);

/** Whether a new text has a deleted passage in it that none of what it cites says too. */
export async function repeats(app: App, prints: Passages, spaceId: string, text: string, refs: readonly string[]): Promise<boolean> {
  const found = prints.find(text, true).map(([a, b]) => bare(text.slice(a, b)));
  if (!found.length) return false;
  const said = await seqMap(refs, async (r) => bare(await passageAt(app, spaceId, r) ?? ""));
  return found.some((f) => !said.some((s) => s.includes(f)));
}
