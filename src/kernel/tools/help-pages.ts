import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The reference pages at skills/omem/references, by section. A page runs to 30,000 characters and a run
 * mostly needs one part of it, so omem_help gives the part: a section by its title, a group's own sections,
 * and with a tool's parameters the sections about that tool. A section is a `## ` heading with what follows;
 * comments right under the heading say where else it goes or not:
 *   `<!-- groups: a b -->`  only in the help of these tool groups (without it: of every group sharing the page);
 *   `<!-- tools: x y -->`   also with the parameters of these tools.
 */
export type HelpSection = { title: string; text: string; groups: string[]; tools: string[] };
export type HelpPage = { head: string; sections: HelpSection[] };

// They come with the program and change only with it.
const read = new Map<string, HelpPage>();

export function helpPage(skillDir: string | null, name: string): HelpPage | null {
  const file = skillDir && join(skillDir, "references", `${name}.md`);
  if (!file) return null;
  const had = read.get(file);
  if (had) return had;
  if (!existsSync(file)) return null;
  const parts = readFileSync(file, "utf8").replace(/\r\n/g, "\n").trim().split(/^(?=## )/m);
  const head = parts[0].startsWith("## ") ? "" : parts.shift()!.trim();
  const page = { head, sections: parts.map((part) => {
    const [, heading, marks] = /^(## [^\n]*)((?:\n<!-- (?:groups|tools): [^\n]*? -->)*)/.exec(part)!;
    const words = (kind: string) => [...marks.matchAll(new RegExp(`<!-- ${kind}: (.*?) -->`, "g"))].flatMap((m) => m[1].trim().split(/\s+/));
    return { title: heading.slice(3).trim(), text: (heading + part.slice(heading.length + marks.length)).trim(), groups: words("groups"), tools: words("tools") };
  }) };
  read.set(file, page);
  return page;
}

/** A page as the help of some of its groups: its opening words, their sections, then the names of the others. */
export function groupPage(page: HelpPage, groups: Set<string>): string {
  const mine = page.sections.filter((s) => !s.groups.length || s.groups.some((g) => groups.has(g)));
  const others = page.sections.filter((s) => !mine.includes(s));
  return [page.head, ...mine.map((s) => s.text),
    others.length ? `这一页还有这几节，要看就 omem_help(topic=节名)：${others.map((s) => s.title).join("；")}。` : ""].filter(Boolean).join("\n\n");
}

const plain = (title: string) => title.replace(/[「」“”"'`\s]/g, "");

/** The section of this name on any of these pages; quotes, spaces and a closing bracket (`（study 分组）`) may be left out. */
export function namedSection(pages: HelpPage[], title: string): HelpSection | null {
  const all = pages.flatMap((p) => p.sections), want = plain(title);
  return all.find((s) => plain(s.title) === want) ?? all.find((s) => plain(s.title).replace(/（[^（）]*）$/, "") === want) ?? null;
}

/** Sections whose names share words with one that was not found. */
export function nearSections(pages: HelpPage[], title: string): string[] {
  const words = plain(title).split(/[：、，,/（）]+/).filter((w) => w.length > 1);
  return pages.flatMap((p) => p.sections.map((s) => s.title)).filter((t) => words.some((w) => plain(t).includes(w))).slice(0, 5);
}
