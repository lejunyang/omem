/**
 * Wiki 栏目打开时现查的内容（docs/v2/context/wiki-outline.md“现查的内容”）。每一类由它自己的模块登记怎么列，
 * 名字就是 context 种类；提纲只照名字找，不认识具体是哪一类。种类关着的当没有。
 */
import type { ObjectAudience } from "./context-objects.ts";
import { contextActive } from "./context-state.ts";

export type ContentWhere = {
  /** 标题里有其中一个就列。 */
  title?: string[];
  status?: string;
  /** 这么多天内改过的。 */
  days?: number;
  /** 只看哪个目录以下，写法由这一类自己定。 */
  under?: string;
};
export type ContentRow = {
  /** 引用，如 item:…，照它自己的读工具打开。 */
  ref: string; title: string; note?: string; status?: string; updatedAt?: string;
  /** 网页上打开它的地址。 */
  href?: string;
};
export type ContentList = {
  label: string;
  /** 运行里有其中一个才给它列：没有就是这个角色不该看这一类。 */
  tools: readonly string[];
  /** 能按哪些状态挑。不写状态时列没结束的。 */
  statuses?: readonly string[];
  /** 能按目录挑的，说明目录怎么写。 */
  under?: { help: string; needed: boolean };
  /** 在 Wiki 目录树里有自己位置的：哪个目录，放在栏目下面时叫什么。别的只在打开栏目时列。 */
  tree?: { folder: string; title?: string };
  /** 改栏目的人在旁边看到的一句：列了它会有什么影响。 */
  hint?: string;
  /** 栏目说明里怎么提它。不写就是“另列<名字>”。 */
  says?: string;
  /** 规划和写作时接在 `says` 后面的一句。 */
  planning?: string;
  /** 每个读者都看得到的才给，最多 limit 条。整类都没有权限看的返回 null，栏目里不提它。`under` 是那个目录给人看的名字。 */
  list(input: ObjectAudience & { space: string; where: ContentWhere; limit: number }): Promise<{ rows: ContentRow[]; under?: string } | null>;
};

const lists = new Map<string, ContentList>();

export function registerContentList(kind: string, def: ContentList) {
  if (lists.has(kind)) throw new Error(`栏目内容 ${kind} 登记了两次`);
  lists.set(kind, def);
}
export const contentLists = (): ReadonlyMap<string, ContentList> => lists;
/** 现在能列的。没登记或者关着的是 undefined。 */
export const contentList = (kind: string) => (contextActive(kind) ? lists.get(kind) : undefined);

/** 标题对不对得上，各类共用一种比法。 */
export function titleMatcher(where: ContentWhere) {
  const words = where.title?.map(w => w.normalize("NFKC").toLowerCase());
  return (title: string) => !words?.length || words.some(w => title.normalize("NFKC").toLowerCase().includes(w));
}
export const changedSince = (where: ContentWhere) =>
  where.days ? new Date(Date.now() - where.days * 86_400_000).toISOString() : "";
