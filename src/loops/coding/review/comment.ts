import { stripRefs } from "../../../kernel/identity/shares.ts";
import { SEVERITY_LABEL, suggestionOf, type FindingRow } from "./review.ts";

/**
 * A finding as a comment on a merge request, for people who do not use omem: the title, then the blocks a
 * finding is written in (review.ts FINDING_FORMAT) under the names an outside reader expects, the
 * suggestion last. References into omem become plain words, and a code reference keeps its file and lines.
 */

/** The blocks of a finding's detail and what an outside reader sees them as; others keep their own name. */
const BLOCK: Record<string, string> = { 现在的实现: "背景", 问题: "问题", 触发条件: "触发条件" };
const HEADING = /^\*\*([^*\n]+?)\*\*[ \t]*[：:]?[ \t]*(.*)$/;
const FENCE = /^ {0,3}(?:`{3,}|~{3,})/;
/** `path/file.ts:12-30`, the way reviews cite code. */
const CODE = /\[([^\]]*)\]\(((?:[\w.@~-]+\/)*([\w.@~-]+\.\w{1,8})(?::L?(\d+)(?:[-–]L?(\d+))?)?)\)/g;

function plain(md: string) {
  return stripRefs(md.replace(CODE, (_all, label: string, path: string, file: string, from?: string, to?: string) => {
    const at = `\`${file}${from ? `:${from}${to && to !== from ? `-${to}` : ""}` : ""}\``;
    return !label || path.startsWith(label.replace(/[`]/g, "")) || label.includes(file) ? at : `${label}（${at}）`;
  })).replace(/(?<!!)\[([^\]]*)\]\((?!https?:)[^)\s]*\)/g, "$1").replace(/[ \t]+$/gm, "").trim();
}

/** A finding's detail as its blocks, in the order written; what comes before the first heading has no name. */
function blocksOf(detail: string) {
  const out: { name: string; lines: string[] }[] = [];
  let fenced = false;
  for (const line of detail.split(/\r?\n/)) {
    if (FENCE.test(line)) fenced = !fenced;
    const m = fenced ? null : HEADING.exec(line);
    const name = m?.[1].replace(/[：:]$/, "").trim();
    if (m && name && (BLOCK[name] || name === "源实现" || !m[2])) out.push({ name, lines: m[2] ? [m[2]] : [] });
    else if (out.length) out.at(-1)!.lines.push(line);
    else out.push({ name: "", lines: [line] });
  }
  return out.map((b) => ({ name: BLOCK[b.name] ?? b.name, text: plain(b.lines.join("\n")) })).filter((b) => b.text);
}

/** `link`: where the finding opens in a share of the review; `id`: its number, kept so a re-review finds the comment again. */
export function findingComment(f: Pick<FindingRow, "severity" | "title" | "detail" | "suggestion" | "owner_suggestion">, o: { link?: string; id?: number } = {}) {
  const suggestion = plain(suggestionOf(f));
  const foot = `${o.link ? `[完整依据](${o.link})` : ""}${o.id ? `（omem #${o.id}）` : ""}`;
  return [
    `**[${SEVERITY_LABEL[f.severity]}] ${plain(f.title)}**`,
    ...blocksOf(f.detail).map((b) => (b.name ? `**${b.name}**\n\n${b.text}` : b.text)),
    suggestion ? `**修法**\n\n${suggestion}` : "",
    foot,
  ].filter(Boolean).join("\n\n");
}
