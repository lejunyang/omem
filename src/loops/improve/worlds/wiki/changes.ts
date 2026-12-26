import { seqFlatMap } from "../../../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { all, dbTurn } from "../../../../core/db.ts";
import { sourceVisible } from "../../../../kernel/identity/visibility.ts";
import type { SourceKind } from "../../../../context/sources/store.ts";
import { asMaterial, GROWS, type Material } from "../intake.ts";
import { bare, dice, mutatePage, said, share, type Mutation, type MutationKind } from "../mutate.ts";
import { linesOf } from "./materials.ts";
import { fence, task, type Ask } from "./model.ts";

/**
 * Questions for a Wiki that is kept up (docs/v2/loops/worlds.md 第 7 节): some material changes, and with it what may
 * still be said. `fact`: a value, a name or a “not” in a passage a page cites; `gone`: the sentence taken out;
 * `reworded`: the same said in other words, so that nothing in the Wiki has to change; `real`: what did change.
 */
export const CHANGES = { fact: "说法变了", gone: "说法删掉了", reworded: "只换了说法", real: "真的改动" } as const;
export type Change = keyof typeof CHANGES;
const claimSchema = z.object({ id: z.string(), /** null: said for the first time. */ was: z.string().nullable(), /** null: not said any more. */ now: z.string().nullable(), cites: z.array(z.string()) });
export type Claim = z.infer<typeof claimSchema>;
const materialSchema = z.object({ uri: z.string(), title: z.string(), kind: z.custom<SourceKind>(v => typeof v === "string"), text: z.string(), meta: z.record(z.string(), z.unknown()).optional(), spaceId: z.string().optional() });
export const updateCaseSchema = z.object({ id: z.string().min(1), what: z.enum(Object.keys(CHANGES) as [Change, ...Change[]]), materials: z.array(materialSchema), claims: z.array(claimSchema), /** The page the changed passage was picked from. */ page: z.string().optional() });
export type UpdateCase = z.infer<typeof updateCaseSchema>;

/** Words another can stand in for without changing what is said, that way round. */
const SAME = [["如果", "假如"], ["假如", "如果"], ["因此", "所以"], ["所以", "因此"], ["但是", "不过"], ["例如", "比如"], ["比如", "例如"], ["以及", "和"], ["目前", "现在"], ["现在", "目前"], ["并且", "而且"], ["或者", "或"], ["需要", "要"], ["可以", "能"], ["然后", "接着"]] as const;
/** A page that cites a hundred lines says something of them, not everything. */
const MAX_LINES = 40;

/** Whether the page says it: for a value or a name with that very word near it, for a “not” in nearly the same words. */
function states(body: string, m: Mutation) {
  const { was } = said(m), whole = new RegExp(`(?<![\\w.])${m.from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`);
  return body.split("\n").some(l => m.kind === "negation" ? share(bare(was), bare(l)) >= 0.5 : whole.test(l) && share(bare(was), bare(l)) >= 0.3);
}

/** The sentence as a reader sees it: documents from the web keep their markup. */
const shown = (s: string) => s.replace(/<\/?[a-z][^<>]*>/gi, "").replace(/\s+/g, " ").trim();
/** A sentence of this many characters says too much for one of its words to be what a page took from it. */
const LONGEST = 160;
/**
 * Whether the change reads like something that could have been written: not the version of something named (“Node 20”,
 * “0.x”), not a name put beside itself, and not a line of markup taken for a sentence.
 */
function plausible(m: Mutation) {
  const { was } = said(m), text = shown(was);
  // Letters: “2'15''–3'03''” says nothing.
  if (text.length > LONGEST || text.replace(/[^\p{L}]/gu, "").length < 6) return false;
  if (m.kind === "name") return !was.includes(m.to);
  if (m.kind !== "number") return true;
  let at = 0;
  while (m.after[at] === m.before[at]) at++;
  while (/\d/.test(m.before[at - 1] ?? "")) at--;
  return !/[A-Za-z][\s\-_]*$/.test(m.before.slice(0, at)) && !/^\d+\.x/i.test(m.before.slice(at));
}

/**
 * `count` changes made to documents this space's pages cite, one a document, the kinds taking turns; the same seed makes
 * the same ones. Only where the page does say what is changed, and the document says it once: a person should look them
 * over all the same, another document may still say it the old way.
 */
export async function makeChanges(app: App, o: { spaceId: string; userId: string; count: number; seed: number }): Promise<UpdateCase[]> {
  const roll = dice(o.seed), used = new Set<string>(), out: UpdateCase[] = [], turns: Change[] = ["fact", "reworded", "fact", "gone"];
  const left = (await all<{ slug: string; body: string; source: string; kind: string; from: number; to: number }>(app.db, `select p.slug, p.body, c.source_id source, s.kind, c.line_start "from", c.line_end "to"
    from page_cites c join pages p on p.id = c.page_id join sources s on s.id = c.source_id
    where p.space_id = ? and s.deleted_at is null and c.entry_id is null and c.line_start is not null and s.kind not in ('code', 'activity', 'work', 'image') and p.kind <> 'index' order by p.slug, c.source_id, c.line_start`, o.spaceId))
    .filter(c => !GROWS.has(c.kind as Material["kind"]) && c.to - c.from < MAX_LINES);
  while (out.length < o.count && left.length) {
    const [cite] = left.splice(roll(left.length), 1), what = turns[out.length % turns.length];
    if (used.has(cite.source) || await sourceVisible(app, o.userId, cite.source) !== true) continue;
    const lines = await linesOf(app, cite.source), there = lines?.slice(cite.from - 1, cite.to);
    if (!lines || !there?.join("").trim()) continue;
    const add = async (changed: string[], claims: Omit<Claim, "id" | "cites">[]) => {
      used.add(cite.source);
      const id = `u${out.length + 1}`;
      out.push({ id, what, page: cite.slug, materials: [await asMaterial(app, cite.source, [...lines.slice(0, cite.from - 1), ...changed, ...lines.slice(cite.to)].join("\n"))],
        claims: claims.map((c, i) => ({ id: `${id}.${i + 1}`, ...c, cites: [`src:${cite.source}#L${cite.from}-L${cite.to}`] })) });
    };
    if (what === "reworded") {
      // “不需要” is not “不要”.
      const pair = SAME.find(([word]) => there.some(l => l.includes(word)) && !there.some(l => l.includes(`不${word}`)));
      if (pair) await add(there.map(l => l.replaceAll(pair[0], pair[1])), []);
      continue;
    }
    const kinds = ([["number", "negation", "name"], ["negation", "name", "number"], ["name", "number", "negation"]] satisfies MutationKind[][])[roll(3)];
    const m = kinds.flatMap(kind => [0, 1, 2].flatMap(again => mutatePage(there.join("\n"), kind, o.seed + out.length + again * 7919) ?? [])).find(m => states(cite.body, m) && plausible(m) && (what !== "gone" || !said(m).was.includes("<")));
    if (!m) continue;
    const { was, now } = said(m);
    if (lines.some((l, i) => (i < cite.from - 1 || i >= cite.to) && share(bare(was), bare(l)) >= 0.6)) continue;
    if (what === "gone") await add(there.with(m.line - 1, m.before.replace(was, "")).filter((l, i) => i !== m.line - 1 || l.replace(/[\s\-*+>|\d.)、]/g, "")), [{ was: shown(was), now: null }]);
    else await add(m.body.split("\n"), [{ was: shown(was), now: shown(now) }]);
  }
  return out;
}

/** Lines of each that the other has not got: what a reader is shown of a change. */
function differing(was: string, now: string) {
  const a = was.split("\n"), b = now.split("\n"), inA = new Set(a), inB = new Set(b);
  return { gone: a.filter(l => l.trim() && !inB.has(l)), come: b.filter(l => l.trim() && !inA.has(l)) };
}
const SHOWN = 12_000;

/** Material that did change since, with a model's word on what is not said any more and what is said instead: to be looked over like the points. */
export async function draftRealChanges(app: App, spaceId: string, materials: readonly Material[], ask: Ask): Promise<UpdateCase[]> {
  return Promise.all(materials.map(async (m, i): Promise<UpdateCase> => dbTurn(async () => {
    const known = (await all<{ id: string; text: string }>(app.db, "select id, text from sources where space_id = ? and uri = ? and deleted_at is null", m.spaceId ?? spaceId, m.uri))[0], id = `r${i + 1}`;
    const { gone, come } = GROWS.has(m.kind) ? { gone: [], come: m.text.split("\n") } : differing(known?.text ?? "", m.text);
    const told = await ask<{ claims?: { was?: unknown; now?: unknown }[] }>(`看改了什么：${m.title}`, () => {
      const { note, put } = fence();
      return [note, put("删掉的行", gone.join("\n").slice(0, SHOWN)), put("新写的行", come.join("\n").slice(0, SHOWN)),
        task("一份材料改过了。说说哪些说法因此变了，最多 5 条，只挑写进 Wiki 会让人查到旧结论的。每条写成不看材料也看得懂的一句话。",
          "旧说法不成立了、有新说法的，两边都写；只是没有了的，`now` 写空；以前没有说过的，`was` 写空。只换了措辞或格式的不算，没有就交空列表。", `{"claims": [{"was": "以前怎么说", "now": "现在怎么说"}]}`)].join("\n\n");
    });
    const text = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : null;
    const claims = (Array.isArray(told?.claims) ? told.claims : []).map(c => ({ was: text(c.was), now: text(c.now) })).filter(c => c.was || c.now);
    return { id, what: "real", materials: [m], claims: claims.map((c, k) => ({ id: `${id}.${k + 1}`, ...c, cites: known ? [`src:${known.id}#L1-L1`] : [] })) };
  })));
}

/**
 * What a later library of the same space has that an earlier one had not, or had otherwise: the space frozen a week
 * later, held against itself. Of a chat the lines that were added.
 */
export async function materialsBetween(then: App, later: App, spaceIds: readonly string[]): Promise<Material[]> {
  const had = async (space: string, uri: string) => (await all<{ hash: string; text: string }>(then.db, "select hash, text from sources where space_id = ? and uri = ? and deleted_at is null", space, uri))[0];
  return seqFlatMap(await all<{ id: string; space_id: string; uri: string; hash: string }>(later.db, `select id, space_id, uri, hash from sources where space_id in (select value from json_each(?)) and deleted_at is null and kind not in ('code', 'activity', 'work', 'image', 'conversation') order by updated_at, id`, JSON.stringify(spaceIds)), async ({ id, space_id, uri, hash }) => {
    const was = await had(space_id, uri);
    if (was?.hash === hash) return [];
    const m = await asMaterial(later, id);
    if (!was || !GROWS.has(m.kind)) return m;
    // Rewritten further up as well: only what follows the last line it had can be told apart from it.
    const added = m.text.startsWith(`${was.text}\n`) ? m.text.slice(was.text.length + 1) : m.text.split("\n").slice(was.text.split("\n").length).join("\n");
    return added.trim() ? { ...m, text: added } : [];
  });
}
