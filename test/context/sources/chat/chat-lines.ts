import { textIndex, type TextRecord } from "../../../../src/context/search/text-index.ts";
import { terms } from "../../../../src/context/search/tokenize.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run, tx } from "../../../../src/core/db.ts";

export type Segment = { id: number; ord: number; kind: string; title: string; path: string; line_start: number; line_end: number; text: string; at: string | null; embedded: number };
export const segments = (app: App, id: string) => all<Segment>(app.db,
  "select id, ord, kind, title, path, line_start, line_end, text, at, embedding is not null embedded from chunks where source_id = ? order by ord, id", id);
export const cutOf = async (app: App, id: string) => (await one<{ chat_cut: number }>(app.db, "select chat_cut from sources where id = ?", id))!.chat_cut;

/** A message's line, as capture writes it. Letters for the number: the tokenizer splits digits off a word. */
export const tag = (i: number) => "wq" + [...String(i)].map((d) => "abcdefghij"[Number(d)]).join("");
export const line = (i: number, words = "") => `[2026-11-01 10:00] 小王: ${tag(i)}${words} (om_${i})`;
/** Messages of the lengths real chats have: most of them short, now and then a card, seldom a pasted log. The same every time. */
export function talk(n: number, from = 0): string[] {
  return Array.from({ length: n }, (_, k) => {
    const i = from + k, dice = (i * 7919 + 13) % 101;
    return line(i, "，这一句说的是退款流程。".repeat(dice < 80 ? dice % 7 : dice < 97 ? 20 + (dice % 30) : 300));
  });
}

/** Every line of the chat with words on it is in some segment, as the line is or in pieces that make it up. */
export function uncovered(lines: readonly string[], stored: readonly { line_start: number; line_end: number; text: string }[]): number[] {
  const whole = new Set<number>(), pieces = new Map<number, string>();
  for (const s of stored) {
    if (s.text === lines.slice(s.line_start - 1, s.line_end).join("\n")) for (let n = s.line_start; n <= s.line_end; n++) whole.add(n);
    else if (s.line_start === s.line_end) pieces.set(s.line_start, (pieces.get(s.line_start) ?? "") + s.text);
  }
  return lines.flatMap((l, i) => (!l.trim() || whole.has(i + 1) || pieces.get(i + 1) === l ? [] : [i + 1]));
}

/** What the cut before this one left of a chat: windows of 24 lines, one every 20, whatever they come to, and no time. With vectors, if it had any. */
export async function cutAsBefore(app: App, id: string, vector?: Uint8Array) {
  const s = (await one<{ space_id: string; uri: string; title: string; text: string }>(app.db, "select space_id, uri, title, text from sources where id = ?", id))!;
  const lines = s.text.split("\n"), index = await textIndex(app), records: TextRecord[] = [];
  await tx(app.db, async () => {
    await index.remove("chunk", (await segments(app, id)).map((c) => String(c.id)));
    await run(app.db, "delete from chunks where source_id = ?", id);
    for (let at = 0, ord = 0; ; at += 20, ord++) {
      const text = lines.slice(at, at + 24).join("\n"), end = Math.min(at + 24, lines.length);
      const r = await run(app.db, "insert into chunks(source_id,space_id,ord,kind,title,path,line_start,line_end,text,embedding) values(?,?,?,'message',?,'',?,?,?,?)", id, s.space_id, ord, s.title, at + 1, end, text, vector ?? null);
      records.push({ id: String(r.lastInsertRowid), spaceId: s.space_id, titleTerms: terms(`${s.title} ${s.title}  ${s.uri}`), bodyTerms: terms(text) });
      if (end === lines.length) break;
    }
    await index.put("chunk", records);
    await run(app.db, "update sources set chat_cut = 0 where id = ?", id);
  });
}
