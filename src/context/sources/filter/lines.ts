/**
 * A chat's text, one message a line: `[time · topic] who ↩ 回复 小林「…」: what they said → src:… (message id)`. What is
 * looked at and covered is the quote and what they said, with its line breaks (kept as ` ⏎ `) put back.
 */
const LINE = /^(\[[^\]]*\] [^:「]*?(?:: |(?= ↩ 回复 )))(.*?)((?: → src:[\w-]+)*)((?: \([\w-]+\))?)$/;
const BREAK = " ⏎ ";
export type ChatLine = { head: string; body: string; refs: string; tail: string; /** The message's id, when the line has one. */ id?: string; sender: string; at?: string };

export function readLine(line: string): ChatLine {
  const m = LINE.exec(line);
  if (!m) return { head: "", body: line.replaceAll(BREAK, "\n"), refs: "", tail: "", sender: "" };
  const [, head, body, refs, tail] = m, who = /^\[([^\]·]*)[^\]]*\] (.*?)(?:: )?$/.exec(head);
  return { head, body: body.replaceAll(BREAK, "\n"), refs, tail, ...(tail ? { id: tail.slice(2, -1) } : {}), sender: (who?.[2] ?? "").replace(/（[^（）]*）$/, ""), ...(who?.[1].trim() ? { at: who[1].trim() } : {}) };
}
/** The line with something else said in it. */
export function writeLine(l: ChatLine, body: string, refs = l.refs): string {
  const said = body.replace(/\r?\n/g, BREAK);
  // Without its quote the name still ends with a colon.
  return `${l.head}${l.head && !l.head.endsWith(": ") && !/^ ↩ 回复 /.test(said) ? ": " : ""}${said}${refs}${l.tail}`;
}
/** What was said, without what it replies to. */
export const withoutQuote = (body: string) => body.replace(/^ ↩ 回复 [^「]*「[\s\S]*?」: /, "");
