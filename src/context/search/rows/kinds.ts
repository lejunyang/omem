import type { App } from "../../../core/app.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import type { KindPlan } from "../plan/plan.ts";
import { encodeInTurn } from "../vectors/encode-turns.ts";
import type { Hit, HitType } from "../search.ts";

/** 一条内容凭哪几种文字被找到（docs/v2/context/retrieval-index.md 第 3.1 节）。`name` 只按原名对，不切词也不算向量。 */
export type RowPart = "title" | "body" | "ask" | "note" | "used" | "name";
/** 切词进关键词索引的几种。整理结果和旧问题只按意思找。 */
export const wordedPart = (part: string) => part === "title" || part === "body" || part === "ask";
/**
 * 正文的一段在原文里的小节和行号（从 1 开始）。`source`：这几行在哪份材料里，条目自己不是那份材料时才写；
 * `others`：它还依据别的材料，只看得到这一份的人不该看到它写了什么。
 */
export type RowPlace = { heading?: string; from?: number; to?: number; source?: string; others?: boolean };
export type IndexRow = {
  part: RowPart;
  text: string;
  /** 条目的标题之外还想让关键词碰到的字，例如路径、别名、标签。不显示，也不进向量。 */
  also?: string;
  place?: RowPlace;
};
export type IndexItem = {
  id: string;
  /** 属于子类时写子类，这样关掉一个子类、只查一个子类都只看这一列。 */
  kind: string;
  spaceId: string;
  section?: string;
  /** 已经失效、只在“含历史”时才查的写 false。 */
  live?: boolean;
  at: string;
  title: string;
  rows: IndexRow[];
};
/** 一条搜索结果，还没有名次。 */
export type OpenHit = Omit<Hit, "score" | "via">;
/** 凭哪一行找到的。插件只给编号，就没有。 */
export type Found = { part: RowPart; place: RowPlace; text?: string };
export type OpenContext = {
  query: string; keepWholeRefs: boolean; history?: boolean;
  /** 读回材料的几段，按片段编号。这次不查的、已经删掉的不在里面。 */
  passages(ids: readonly number[]): Promise<Map<number, OpenHit>>;
};
export type SearchKind = {
  /** 提供方的种类。行里的 kind 是它，或者它的子类。 */
  kind: string;
  /** 它还会写哪些子类。 */
  classes?: () => readonly string[];
  /** 这些条目现在该有的几行。没有了的、不该收的不返回，旧行随之删掉。 */
  items(app: App, ids: readonly string[]): Promise<IndexItem[]>;
  /**
   * 现在该收的全部条目：一条只读查询，列 id 和 version。version 要包含会改变这几行的一切，
   * 切法变了就改其中的规则号，旧行会自己重建。写成能直接套条件的简单查询，不要分组、去重：只查几条时用得上索引，
   * 一个 id 列出几次没关系，version 一样就行。
   */
  versions: string;
  /** 搜索结果里的类型。结果的来路按关键词找到时写 `label`，按意思找到时写 `meaning`，是问法对上的另写。 */
  type: HitType;
  label: string;
  meaning: string;
  /** 不另设时怎么查它，如新加的一类先每次最多一条。 */
  usual?: KindPlan;
  /**
   * 按条目编号读回成搜索结果。已经没有的、这次不该出现的不返回；谁能看由搜索那边统一核对。
   * 结果可以是别的东西：写在材料里的一条，就给那一段材料（`passages`），和按原文找到的同一段合成一条。
   */
  open(app: App, found: ReadonlyMap<string, Found | undefined>, ctx: OpenContext): Promise<Map<string, OpenHit>>;
};

/** 只写行的一类，不能单独拿来查：它是找别的东西的一路，如凭整理结果和旧问题找材料。 */
export type RowKind = Pick<SearchKind, "kind" | "classes" | "items" | "versions" | "label">;

const written = new Map<string, RowKind>(), kinds = new Map<string, SearchKind>();

/** 提供方在自己写库的文件里登记一次。后台补向量时，这一类和别的类轮流（vectors/encode-turns.ts）。 */
export function registerRowKind(def: RowKind) {
  written.set(def.kind, def);
  encodeInTurn({
    id: def.kind, label: def.label, on: () => contextActive(def.kind),
    step: async (app, size) => (await import("../vectors/embeddings.ts")).embedPendingRows(app, size, [def.kind]),
    left: async (app, spaces) => (await import("./embed.ts")).pendingRows(app, def.kind, spaces),
  });
}
export function registerSearchKind(def: SearchKind) {
  registerRowKind(def);
  kinds.set(def.kind, def);
}
function registered<T>(from: ReadonlyMap<string, T>, kind: string): T {
  const def = from.get(kind);
  if (!def) throw new Error(`没有登记检索种类 ${kind}`);
  return def;
}
export const rowKinds = (): readonly RowKind[] => [...written.values()];
export const rowKind = (kind: string): RowKind => registered(written, kind);
export const searchKinds = (): readonly SearchKind[] => [...kinds.values()];
export const searchKind = (kind: string): SearchKind => registered(kinds, kind);
/** 一个提供方写进行里的全部种类。 */
export const writtenKinds = (def: RowKind): string[] => [def.kind, ...(def.classes?.() ?? [])];
/** 其中现在开着的。父种类关着时全关。 */
export const openKinds = (kind: string): string[] => (contextActive(kind) ? writtenKinds(rowKind(kind)).filter(contextActive) : []);
