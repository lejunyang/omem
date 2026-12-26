import { seqMap, seqReplace } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { truncate, webLink } from "../../core/util.ts";
import type { MentionInfo } from "./channel.ts";

/**
 * How a 有人找你 reminder reads for the owner (docs/v2/loops/mentions.md “提醒的样子”). The host puts the
 * title together: who, where, then the one-line point the handler handed in on its own (never the
 * first line of its answer, which carried drafts, separators and half a citation into titles). The
 * body is the handler's text, with what plainly is not for the owner taken out: a separator or a
 * heading of its working notes at the top, a lone link to the message at the end (the card has a
 * button for it), and bare ids of items and runs, which become their titles or go.
 */

const where = (m: Pick<MentionInfo, "chatKind" | "chatName">) => (m.chatKind === "p2p" ? "私聊" : `在「${m.chatName}」`);

/** A one-line point as words: no Markdown, no citation, no line break, no closing full stop. */
export function pointText(text: string | null | undefined, max = 40) {
  const t = String(text ?? "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_all, slug: string, label?: string) => label ?? slug)
    .replace(/\b(?:src|mem|msg|wiki)[:：][A-Za-z0-9_#\-/.]+/g, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/^[#>\-*\s]+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[。.；;，,：:]+$/, "");
  return truncate(t, max);
}

/** “小王 在「项目 A 讨论群」找你：退款口径按未发货行算，可以直接回” / “……找你，要你定：周三能不能上线”. */
export function mentionTitle(m: Pick<MentionInfo, "chatKind" | "chatName" | "senderName">, point: string | null | undefined, decide = false, senders?: string[]) {
  const who = senders?.length ? senders.join("、") : m.senderName;
  const p = pointText(point);
  return `${who} ${where(m)}找你${decide ? "，要你定" : ""}${p ? `：${p}` : ""}`;
}

const ID = /(?<![A-Za-z0-9_:/#=-])([ir])(0[a-z0-9]{8}[0-9a-f]{10})(?![A-Za-z0-9_-])/g;

/**
 * Bare ids of items and runs in a text for the owner: one that is found reads as its title (a link to
 * its page when the web address is set), one that is not is taken out. Ids inside links and code stay.
 */
export async function plainIds(app: App, text: string) {
  const linked = (label: string, route: string) => {
    const url = webLink(app, route);
    return /^https?:/.test(url) ? `[${label}](${url})` : `「${label}」`;
  };
  return (await seqMap(text.split(/(```[\s\S]*?```|`[^`\n]*`|\]\([^)]*\))/), async (part, i) => {
    if (i % 2) return part;
    return (await seqReplace(part, ID, async (_all, kind: string, rest: string) => {
      const id = kind + rest;
      const title = kind === "i"
        ? (await one<{ title: string }>(app.db, "select title from items where id = ?", id))?.title
        : (await one<{ title: string }>(app.db, "select title from runs where id = ?", id))?.title;
      if (!title) return "";
      return kind === "i" ? linked(truncate(title, 30).replace(/[[\]]/g, ""), `#/items/${id}`) : linked("那次处理的记录", `#/runs/${id}`);
    })).replace(/(事项|运行)\s+(?=[，。；、）)]|$)/gm, "$1").replace(/[ \t]{2,}/g, " ");
  })).join("");
}

/** A line that is only a link to the message: “[原消息](src:…)”, with or without brackets around it. */
const LONE_ORIGIN = /^\s*[（(]?\s*\[(?:原消息|原话|消息原文|查看原消息)\]\((?:src|msg):[^)]*\)\s*[）)]?\s*$/;

/**
 * The handler's text as the owner reads it: separators and blank lines at both ends go, so does a lone
 * link to the message at the end and bare ids. What it says is not touched.
 */
export async function ownerText(app: App, text: string) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const junk = (l: string) => !l.trim() || /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(l);
  while (lines.length && junk(lines[0])) lines.shift();
  while (lines.length && (junk(lines.at(-1)!) || LONE_ORIGIN.test(lines.at(-1)!))) lines.pop();
  return (await plainIds(app, lines.join("\n"))).trim();
}
