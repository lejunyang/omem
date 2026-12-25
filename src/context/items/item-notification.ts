import { seqReplace } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import type { Notification } from "../../kernel/asks/notify.ts";
import { PROGRESS_TAIL } from "../../loops/flows/store.ts";
import { refName } from "./work/evidence.ts";

export { refName } from "./work/evidence.ts";

const CITED = /\[([^\]\n]*)\]\(((?:src|mem|msg):[^)\s]+)\)|(?<![\w/:.#(\[-])((?:src|mem|msg):[A-Za-z0-9_-]{6,}(?:#L\d+(?:-L?\d+)?)?)/g;
/** A label that says nothing about what is cited: empty, a number, a footnote mark. */
const BARE_LABEL = /^\s*[(（[]?\s*\d{0,3}\s*[)）\]]?\s*$/;

/**
 * A notice's text with its citations named for the reader: numbers (`[1](src:…)`) and bare references
 * become who said it where or which document (refName); the long quote an older notice pasted after
 * one (`原话：[1](src:…) 「…」`) goes, since the link opens the original. Citations outside the
 * notice's own evidence keep their words without a link (they may be old history of the item).
 */
export async function namedCitations(app: App, n: Pick<Notification, "sourceRefs" | "userId">, text: string): Promise<string> {
  const own = new Set(n.sourceRefs ?? []);
  return seqReplace(text
    .replace(/原话[:：]\s*(\[[^\]\n]*\]\((?:src|mem|msg):[^)\s]+\))\s*「[^」\n]*」/g, "$1")
    .replace(/原话[:：]\s*/g, "")
    .replace(/(\]\((?:src|mem|msg):[^)\s]+\))\s*「[^」\n]{30,}」/g, "$1"), CITED, async (all, label: string | undefined, ref: string | undefined, bare: string | undefined) => {
      const r = (ref ?? bare)!;
      if (own.size && !own.has(r) && !own.has(r.replace(/#.*$/, ""))) return label && !BARE_LABEL.test(label) ? label : "";
      const name = await refName(app, r, n.userId);
      if (!name) return label && !BARE_LABEL.test(label) ? label : "原文";
      const words = label && !BARE_LABEL.test(label) ? label : name;
      return `[${words.replace(/[[\]]/g, " ")}](${r})`;
    });
}

/** Notice cards answered on Feishu: what was chosen, shown in place of the buttons. */
export type NoticeAnswered = { by?: string; said: string };

/** Paragraphs of a markdown body; a code block with blank lines in it stays one paragraph. */
export function paragraphs(markdown: string): string[] {
  const out: string[] = [];
  for (const p of markdown.trim().split(/\n\s*\n/)) {
    const open = out.length && ((out.at(-1)!.match(/```/g) ?? []).length % 2 === 1);
    if (open) out[out.length - 1] += `\n\n${p}`;
    else if (p.trim()) out.push(p);
  }
  return out;
}

/** Shown open on a progress card; what a stage said past this goes into a closed fold, never cut. */
const FLOW_OPEN = 900;

/** Separate stage output from the flow and next steps so a card can fold only the stage output. */
export function splitFlowProgress(body: string, title: string) {
  const ps = paragraphs(body);
  const tailAt = ps.findIndex((p, i) => i > 0 && p.startsWith(PROGRESS_TAIL[0]));
  const head = ps[0] ?? title, middle = ps.slice(1, tailAt < 0 ? undefined : tailAt), tail = tailAt < 0 ? [] : ps.slice(tailAt);
  const open: string[] = [], folded: string[] = [];
  for (const p of middle) (!folded.length && open.join("\n\n").length + p.length <= FLOW_OPEN ? open : folded).push(p);
  // Nothing fits: the first paragraph still shows, cut at a line, and the whole goes into the fold.
  const cut = !open.length && folded.length > 0;
  if (cut) open.push(folded[0].split("\n").reduce((a, l) => a.length + l.length > FLOW_OPEN ? a : a ? `${a}\n${l}` : l, "") || folded[0].slice(0, FLOW_OPEN) + "…");
  return { head, open, folded, tail, cut };
}
