import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { relatedIds } from "../../../../core/spaces.ts";
import { extractCites, resolveSourceRef } from "../../../../context/wiki/store.ts";
import { isIndex } from "../../../../context/wiki/pages/kind.ts";
import { closedClassOf } from "../../../../kernel/modules/context-classes.ts";
import { sourceHidden, sourceRows } from "../../replay-view.ts";
import { sourceVisible } from "../../../../kernel/identity/visibility.ts";
import { linesOf } from "./materials.ts";
import { parseCite, type Cite, type WikiCopy } from "./copy.ts";
import type { Answered, Question } from "./exam.ts";
import { fence, modelMarker, task, type Ask } from "./model.ts";

type Passage = { cite: string; text: string };
type Block = { page: string; paragraph: number; body: string };
type Evidence = Passage & { block?: number; address?: string };
export type Proof = { found: string[]; supported: { page?: string; paragraph?: number; cite: string }[]; why: string };
type Read = Omit<Answered, "marked">;

/** 题纸可附原文。行号变了只认唯一的逐行原文，措辞、期限改变都要重新审题。
 *  这只校正题纸，读者看到的页面引用始终按它写的行号核对。 */
function passage(lines: string[], at: Cite, quote?: string): Passage | null {
  const { source, from, to } = at;
  if (!from || !to || from < 1 || to < from || !Number.isSafeInteger(to)) return null;
  let start = from - 1;
  const length = to - from + 1;
  if (quote !== undefined) {
    const want = quote.split("\n");
    if (!quote.trim() || want.length !== length) return null;
    const same = (i: number) => want.every((line, j) => lines[i + j] === line);
    if (!same(start)) {
      start = lines.findIndex((_, i) => same(i));
      if (start < 0 || lines.some((_, i) => i > start && same(i))) return null;
    }
  }
  if (start + length > lines.length) return null;
  const text = lines.slice(start, start + length).join("\n");
  return text.trim() ? { cite: `src:${source}#L${start + 1}-L${start + length}`, text } : null;
}

type Resolve = (c: Cite, quote?: string) => Promise<Passage | null>;
type Seen = { opened: string[]; blocks: Block[]; evidence: Evidence[] };

/** 只用通过工具权限检查、实际返回的段落。页名取返回的正式路径，防止别名、同名页和失败调用冒领。 */
async function seenPages(app: App, wiki: WikiCopy, reads: string[], resolve: Resolve): Promise<Seen> {
  const opened = new Set<string>(), blocks: Block[] = [], evidence: Evidence[] = [];
  for (const read of reads) {
    const head = read.split("\n", 1)[0];
    const page = wiki.pages.find(p => head.startsWith(`页面 ${wiki.spaceId}/${p.slug} ·`) || head.startsWith(`页面 ${wiki.spaceId}/${p.slug}（原路径 `));
    if (!page || opened.has(page.slug) || isIndex(page.slug, page.meta.kind) || page.meta.visibility === "private") continue;
    const start = read.indexOf("\n---\n# ");
    if (start < 0) continue;
    const heading = read.indexOf("\n\n", start + 5);
    if (heading < 0) continue;
    opened.add(page.slug);
    const body = read.slice(heading + 2).split("\n---\n被这些页面链接：", 1)[0];
    for (const [i, paragraph] of body.split(/\n\s*\n/).entries()) {
      const block = blocks.push({ page: page.slug, paragraph: i + 1, body: paragraph });
      for (const ref of extractCites(paragraph)) {
        if (!ref.lineStart || !ref.lineEnd) continue;
        const source = await resolveSourceRef(app, wiki.spaceId, ref.ref);
        const cite = source && page.cites.find(c => c.source === source.id && c.from === ref.lineStart && c.to === ref.lineEnd);
        const part = cite && await resolve(cite);
        if (part) evidence.push({ ...part, block });
      }
    }
  }
  return { opened: [...opened], blocks, evidence };
}

/** 材料组只取 read_source 返回的带行号原文。题纸没有指定的其他出处也能支持结论。 */
async function seenMaterials(reads: string[], resolve: Resolve): Promise<Seen> {
  const opened = new Set<string>(), lines = new Map<string, Evidence>();
  for (const read of reads) {
    const [, source, address] = /^材料 ([\w-]+) · ([^\n]+?) ·/.exec(read) ?? [];
    const ref = /^引用格式：[^\n]*\((src:[\w-]+#L\d+-L\d+)\)\n\n/m.exec(read);
    const cite = ref && parseCite(ref[1]);
    if (!source || !ref || cite?.source !== source) continue;
    for (const row of read.slice(ref.index + ref[0].length).split("\n")) {
      const line = /^ *(\d+)│(.*)$/.exec(row);
      if (!line) break;
      const n = Number(line[1]);
      if (n < cite.from || n > cite.to) continue;
      const p = await resolve({ source, from: n, to: n });
      if (!p || p.text !== line[2]) continue;
      opened.add(source);
      lines.set(p.cite, { ...p, address });
    }
  }
  return { opened: [...opened], blocks: [], evidence: [...lines.values()] };
}

const index = z.number().int().positive();
const verdict = z.object({ blocks: z.array(index), evidence: z.array(index), why: z.string().trim().min(1) });

/** 引用存在只说明可以核对。评判要指出直接写出答案的段落，以及能支持回答的原文。 */
async function examine(ask: Ask, q: Question, answer: string, expected: Passage[], { blocks, evidence }: Seen): Promise<Proof | null> {
  if (!blocks.length && !evidence.length) return { found: [], supported: [], why: "没有打开可核对的正文或原文" };
  const { note, put } = fence();
  // 同文的两份材料也能分清。材料编号和路径只列一次，长文每行只带序号。
  const sources = new Map<string, { number: number; id: string; address?: string }>();
  const quotes = evidence.map((e, i) => {
    const { source, from, to } = parseCite(e.cite)!;
    if (!sources.has(source)) sources.set(source, { number: sources.size + 1, id: source, address: e.address });
    return { id: i + 1, block: e.block, source: sources.get(source)!.number, from, ...(from !== to && { to }), text: e.text };
  });
  const context = [
    note, put("问题", q.question), put("读者回答", answer),
    ...(expected.length ? [put("参考答案", q.answer), put("参考原文", expected.map(p => p.text).join("\n……\n"))] : []),
    ...blocks.map((b, i) => put(`正文 ${i + 1}`, b.page + "\n" + b.body)),
    put("出处", JSON.stringify([...sources.values()])), put("引文", JSON.stringify(quotes)),
    task("核对留出题依据。选出直接写出问题答案的正文段落。引文的 id 是编号，block 是引用它的正文编号，source 对应出处编号，from、to 是起止行号。再核对读者回答，只有所选段落自己的引文能直接支持全部关键说法，包括适用条件、数字和期限，才选出这些引文。回答指明了出处时，还要与所选出处一致。没有正文时直接核对读者读过的原文。仅同主题、行号相交或靠常识推测都不算。缺证、相反或没给结论时引文留空。",
      '{"blocks":[正文编号],"evidence":[引文编号],"why":"指出哪句话有据、与原文相反或缺证"}。没有可选的写空数组。'),
  ].join("\n\n");
  if (context.length > 60_000) throw new Error("材料过长，无法完整核对");
  const checked = verdict.safeParse(await ask(`核对留出题依据：${q.id}`, () => context));
  if (!checked.success) return null;
  const { blocks: picks, evidence: refs, why } = checked.data;
  if (picks.some(n => !blocks[n - 1])) return null;
  const found = [...new Set(picks.map(n => blocks[n - 1].page))];
  const supported: Proof["supported"] = [];
  for (const n of new Set(refs)) {
    const e = evidence[n - 1];
    if (!e || (e.block && !picks.includes(e.block))) return null;
    const block = e.block && blocks[e.block - 1];
    supported.push({ cite: e.cite, ...(block && { page: block.page, paragraph: block.paragraph }) });
  }
  return { found, supported, why };
}

export async function holdoutMarker(app: App, spaceId: string, userId: string, ask: Ask, wiki?: WikiCopy) {
  const spaces = new Set([spaceId, ...await relatedIds(app, spaceId)]);
  const mark = modelMarker(app, ask);
  return async (q: Question, read: Read, reads: string[]): Promise<Answered> => {
    const skipped = (error: string): Answered => ({ ...read, error, marked: null });
    if (read.error || !read.answer?.trim()) return skipped(read.error ?? "没有给出回答");
    const lines = new Map<string, string[] | null>();
    const resolve: Resolve = async (c, quote) => {
      if (!lines.has(c.source)) {
        const row = await one<{ space_id: string; kind: string; uri: string }>(app.db,
          "select space_id, kind, uri from sources where id=? and deleted_at is null and kind not in ('conversation','work') and visibility <> 'private'", c.source);
        const visible = row && spaces.has(row.space_id) && !closedClassOf("sources", row) && await sourceVisible(app, userId, c.source) === true;
        const scope = visible && (await sourceRows(app, [c.source])).get(c.source);
        lines.set(c.source, scope && !sourceHidden({}, scope) ? await linesOf(app, c.source) : null);
      }
      const body = lines.get(c.source);
      return body ? passage(body, c, quote) : null;
    };
    const expected: Passage[] = [];
    if (q.from === "none" ? q.cites.length || q.answer.trim() : !q.cites.length || !q.answer.trim()) return skipped("题目类型与参考答案或引用不符");
    if (q.quotes && q.quotes.length !== q.cites.length) return skipped("题目原文与引用数不符");
    for (const [i, ref] of q.cites.entries()) {
      const c = parseCite(ref), part = c && await resolve(c, q.quotes?.[i]);
      if (!part) return skipped("题目依据不可读、行号无效或原文变了，请复核题目");
      expected.push(part);
    }
    const cites = expected.map(p => p.cite);
    const judged = await mark({ ...q, cites }, read.answer);
    if (!judged?.why.trim()) return skipped("评判没有给出结论和理由");
    const seen = wiki ? await seenPages(app, wiki, reads, resolve) : await seenMaterials(reads, resolve);
    const row: Answered = { ...read, marked: judged, expected: cites, opened: seen.opened };
    if (q.from === "none" && judged.mark === "unknown") return row;
    const proof = await examine(ask, q, read.answer, expected, seen);
    return proof ? { ...row, proof } : { ...row, error: "没有取得有效的页面与原文判定" };
  };
}
