/** 限制单次展示的文字量。栏目文件、按名称查找和逐栏读取不受截断影响。 */
import { contentsNote, contentWords } from "./contents.ts";
import { sectionMatches } from "./field-list.ts";
import { HttpError } from "../../../core/util.ts";
import type { Section } from "./schema.ts";

const brief = (s: Section) => `- ${s.id}「${s.name}」 ${s.folder}/`;

/** 先试完整说明，放不下只列目录和用途，再放不下只列路径。始终在整栏之间停下。 */
export function sectionIndex(sections: Section[], format: (s: Section) => string, budget: number, canList = true, join = "\n") {
  const formats = [format, (s: Section) => `${brief(s)}　${s.when}`, brief];
  for (const [i, render] of formats.entries()) {
    const lines: string[] = [];
    let length = 0;
    for (const s of sections) {
      const line = render(s);
      if (length + line.length + join.length > budget - 140) break;
      lines.push(line);
      length += line.length + join.length;
    }
    if (lines.length < sections.length && i < formats.length - 1) continue;
    if (i === 0) return lines.join(join);
    const tip = canList ? "用 list_wiki_sections(query=关键词) 找其他栏目，传 section 读完整写法。" : "还可以用 list_pages 按目录查看。";
    return [`共 ${sections.length} 个栏目，这里只列 ${lines.length} 个简目。${tip}`, ...lines].join(join);
  }
  return "";
}

export type ListedSection = { section: Section; template?: { name: string; key: string } };
const cursor = (r: ListedSection) => r.template ? `${r.template.key}/${r.section.id}` : r.section.id;

export function sectionResults(items: ListedSection[], args: { query?: string; after?: string }, counts: Map<string, number>) {
  const matches = items.filter(({ section, template }) => sectionMatches(section, args.query ?? "",
    [...template ? [template.name, template.key] : [], ...contentWords(section), section.templateFrom ?? ""]));
  const start = args.after ? matches.findIndex(entry => cursor(entry) === args.after) + 1 : 0;
  if (args.after && !start) throw new HttpError(409, "栏目或查询条件已变化，请从头列出");
  const lines: string[] = [];
  let size = 0;
  for (let i = start; i < matches.length; i++) {
    const { section: s, template: t } = matches[i];
    const where = t ? `模板 ${t.name}（template=${JSON.stringify(t.key)}）` : `${counts.get(s.id) ?? 0} 页`;
    const text = `- ${s.id}「${s.name}」（${s.folder}/，${where}${contentsNote(s)}${s.templateFrom ? `，沿用写法 ${s.templateFrom}` : ""}）\n  什么时候看：${s.when}\n  回答：${s.answers}${s.collect ? `\n  收：${s.collect}` : ""}${s.skip ? `\n  不收：${s.skip}` : ""}`;
    if (lines.length && (size + text.length > 7600 || lines.length >= 30)) {
      lines.push(`匹配 ${matches.length} 栏，已列至第 ${i} 栏。保持查询条件，传 after=${JSON.stringify(cursor(matches[i - 1]))} 看下一批。`);
      break;
    }
    lines.push(text);
    size += text.length + 1;
  }
  return lines.join("\n") || "没有匹配的栏目。";
}
