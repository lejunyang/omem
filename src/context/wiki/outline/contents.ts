/** 栏目打开时现查的内容：照栏目里写的类别和条件，向登记的各类要（kernel/modules/content-lists.ts）。 */
import type { App } from "../../../core/app.ts";
import { seqMap } from "../../../core/seq.ts";
import { zonedParts } from "../../../core/util.ts";
import type { ObjectAudience } from "../../../kernel/modules/context-objects.ts";
import { contentList, contentLists, type ContentRow, type ContentWhere } from "../../../kernel/modules/content-lists.ts";
import type { Section, SectionContent } from "./schema.ts";

/** `problem`：手写的栏目文件里这一类写错了，列不出来的原因。 */
export type OpenContent = { kind: string; label: string; where: string; rows: ContentRow[]; more: boolean; problem?: string };

const whereOf = ({ where }: SectionContent): ContentWhere => ({ ...where, title: where?.title === undefined ? undefined : [where.title].flat() });
/** 条件给人看的写法，没有条件是空的。`name`：目录给人看的名字。 */
export function whereText(c: SectionContent, name?: string) {
  const { title, status, days, under } = { ...whereOf(c), ...(name && { under: `「${name}」` }) };
  return [title && `标题含${title.map(t => `“${t}”`).join("或")}`, status, days && `${days} 天内改过`, under && `在 ${under} 下`].filter(Boolean).join("，");
}
const listed = (s: Section) => [...new Set((s.contents ?? []).map(c => c.kind))].flatMap(kind => contentList(kind) ?? []);
/** 栏目说明那一行后面跟的：列了哪几类，关着的不算。没有 contents 的栏目是空的。 */
export function contentsNote(s: Section) {
  const defs = listed(s), plain = defs.filter(d => !d.says).map(d => d.label);
  return [...defs.flatMap(d => d.says ?? []), plain.length && `另列${plain.join("、")}`].filter(Boolean).map(t => "，" + t).join("");
}
/** 按名字找栏目时也认列了哪几类。 */
export const contentWords = (s: Section) => listed(s).flatMap(d => [d.label, d.says ?? ""]);
/** 给规划和写作的几行：另有现查的内容，页面里不用再抄一份。 */
export const contentsPlan = (s: Section) => [...new Set((s.contents ?? []).flatMap(c => {
  const def = contentList(c.kind), where = whereText(c);
  return !def ? [] : def.says ? [`- ${[def.says, def.planning].filter(Boolean).join("，")}`] : [`- 打开时现查${def.label}${where && `（${where}）`}，页面里不用再抄一份`];
}))].join("\n");
/** 能列哪些类别。各类能写什么条件，写错时 contentProblem 会说。 */
export const contentKinds = () => [...contentLists()].map(([kind, d]) => `${kind}（${d.label}）`).join("、");

/** 照这样写列不出来的原因，没有问题是空的。关着的种类照样可以写。 */
export function contentProblem(c: SectionContent): string {
  const def = contentLists().get(c.kind), { status, under } = c.where ?? {};
  if (!def) return `没有「${c.kind}」这一类，能列的有 ${contentKinds()}`;
  if (status && !def.statuses?.includes(status)) return def.statuses ? `${def.label}没有状态「${status}」，可以写 ${def.statuses.join("、")}` : `${def.label}不分状态，去掉 status`;
  if (under && !def.under) return `${def.label}不按目录挑，去掉 under`;
  if (!under && def.under?.needed) return `${def.label}要写 under：${def.under.help}`;
  return "";
}

/** 打开一栏时查一遍。这几个读者都看得到的才有；没有权限看的、关着的、这次运行没有读工具的整类不提，写错的说一声。 */
export async function openContents(scope: ObjectAudience & { tools: ReadonlySet<string> | null }, space: string, section: Section, limit = 20): Promise<OpenContent[]> {
  if (scope.spaces && !scope.spaces.includes(space)) return [];
  return (await seqMap(section.contents ?? [], async (c): Promise<OpenContent[]> => {
    const def = contentList(c.kind), problem = contentProblem(c);
    if (problem && (def || !contentLists().has(c.kind))) return [{ kind: c.kind, label: def?.label ?? c.kind, where: "", rows: [], more: false, problem }];
    if (!def || scope.tools && !def.tools.some(t => scope.tools!.has(t))) return [];
    const found = await def.list({ app: scope.app, readers: scope.readers, spaces: scope.spaces, space, where: whereOf(c), limit: limit + 1 });
    return found ? [{ kind: c.kind, label: def.label, where: whereText(c, found.under), rows: found.rows.slice(0, limit), more: found.rows.length > limit }] : [];
  })).flat();
}

/** 给助手看的一段，跟在页面列表后面。 */
export const contentsText = (app: App, contents: OpenContent[]) => contents.map(c => c.problem ? `${c.label}列不出来，栏目文件里写错了：${c.problem}` : [
  `${c.label}${c.where ? `（${c.where}）` : ""}：${c.rows.length ? "" : "没有"}`,
  ...c.rows.map(r => `- ${r.ref}「${r.title}」${[r.status, r.note, r.updatedAt && `${zonedParts(r.updatedAt, app.config.timezone).date} 更新`].filter(Boolean).join("，")}`),
  ...(c.more ? ["…还有更多"] : []),
].join("\n")).join("\n\n");
