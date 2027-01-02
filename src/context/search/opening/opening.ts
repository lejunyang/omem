import type { App } from "../../../core/app.ts";
import { all, dbTurn } from "../../../core/db.ts";
import { now } from "../../../core/util.ts";
import "./recovery.ts";
import type { TurnLead, TurnLeadsInput } from "../../../kernel/agent/session/leads.ts";
import { hitFilter, visibleHits } from "../../../kernel/identity/visibility.ts";
import { extend } from "../../../kernel/modules/extension-points.ts";
import { KIND_GROUPS } from "../../sources/catalog/placement.ts";
import { SOURCE_KINDS } from "../../sources/store.ts";
import { planFor } from "../plan/layers.ts";
import { plainText } from "../present.ts";
import { type Hit, search } from "../search.ts";
import { noteTurnWords, recordCandidates } from "../search-log.ts";
import { usedIn } from "../uses/uses.ts";
import { NOTED } from "../vectors/finding-vectors.ts";

/**
 * What a chat turn opens with (docs/v2/context/recall.md): the materials and Wiki pages closest in meaning to what
 * it is about, a line each. They are leads, not answers: the agent opens the ones that fit, instead of finding out by
 * several searches that they are there. By meaning only: word matches on a paragraph of context bring back whatever
 * is long. Code is left out: what it is about is found by name. A material is found by its own text, and by what was
 * noted of it when it was read, which is then what its line says. With them, what earlier ones from the same place came
 * to rest on: the next alert a rule fires on, the next stage of an item's flow, a problem much like one reported in the
 * group before. For a rule and a flow that may be code: the next alert is traced in the same files, whatever it says.
 */
const KINDS = SOURCE_KINDS.filter((k) => k !== "code");
/** Candidates looked at of each: materials, pages, those used before. */
const POOL = 40;
/** How flat the ranks are joined (reciprocal rank fusion, as in search.ts). */
const FLAT = 60;
/** One from this space counts for more, and one that has not changed for long for down to half. */
const HERE = 1.3, HALF_LIFE_DAYS = 7;
const LINE = 120, NOTE = 180;
/** A rule fires on much the same thing each time, and a flow stays with its item: theirs count twice, however they are worded. A group talks of all sorts: there, only what was asked much like this. */
const SENT = { near: 0, weight: 2, kinds: SOURCE_KINDS }, SAID = { near: 0.6, weight: 1, kinds: KINDS };
/** An agent session a rule goes on with knows what it used; a group's other topics it does not. */
const usedBefore = (o: Pick<TurnLeadsInput, "origin" | "continuing">) =>
  !o.origin ? null : o.origin.startsWith("chat:") ? SAID : o.continuing ? null : SENT;

type Row = { id: string; space_id: string; title: string; kind: string; at: string; summary?: string };
/** One line of it; the ids of chat messages and threads tell nobody anything. */
const clip = (text: string, n = LINE) => { const t = plainText(text.replace(/\(om_\w+\)|\s·\s话题 omt_\w+/g, "")).replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** `past`: a question answered again (loops/improve/replay) starts from what the library held when it was asked. */
export async function openingLeads(app: App, o: TurnLeadsInput, past?: { at: string; hits: (hits: Hit[]) => Hit[] | Promise<Hit[]> }): Promise<TurnLead[]> {
  if (app.config.embeddings.provider === "none") return [];
  if (o.runId) noteTurnWords(app, o.runId, o);
  // Each ranked by itself and joined by rank. One search over all of them gives out its places by the passage: the pages,
  // the ones among them this person may not open, and a long document's many passages leave a handful of materials.
  const before = past ? null : usedBefore(o);
  // In a section it is looked up as a search there is.
  const [home, section] = o.section?.split("/") ?? [], within = section ? { kinds: (await planFor(app, { spaceId: home, section })).kinds, home, section } : {};
  const ranked = async (type: "chunk" | "page", weight: number, by: "vector" | "findings" | { origin: string; near: number } = "vector", kinds: readonly string[] = KINDS) => {
    const from = typeof by === "string" ? undefined : by;
    const hits = await visibleHits(app, o.userId, await search(app, o.about, {
      ...within, userId: o.userId, spaces: o.readable ? [...o.readable] : undefined, sourceSpaces: [o.spaceId], visible: await hitFilter(app, o.userId), only: type === "page" ? ["pages"] : kinds,
      routes: { fts: false, text: false, symbol: false, plugins: false, vector: by === "vector", asks: by === "vector", findings: by === "findings", uses: !!from }, usesFrom: from, conversationId: o.conversationId, rerank: false, record: false, countNotes: false, perSource: 1, limit: past ? POOL * 2 : POOL,
    }));
    return { weight, hits: past ? (await past.hits(hits)).slice(0, POOL) : hits };
  };
  const lists = await Promise.all([
    ...(o.materials ? [dbTurn(() => ranked("chunk", 1))] : []), ...(o.pages ? [dbTurn(() => ranked("page", 1))] : []),
    // Half a share: with a full one the chats it finds take the lines of documents that would have been opened.
    // What was noted since is not known to a question answered again.
    ...(o.materials && !past ? [dbTurn(() => ranked("chunk", 0.5, "findings"))] : []),
    ...(o.materials && before ? [dbTurn(() => ranked("chunk", before.weight, { origin: o.origin!, near: before.near }, before.kinds))] : []),
  ]);
  const found = new Map<string, { h: Hit; score: number; lanes: Record<string, number> }>();
  for (const { weight, hits } of lists) hits.forEach((h, i) => {
    const ref = h.type === "page" ? `page:${h.id}` : `src:${h.sourceId}`, had = found.get(ref), score = weight / (FLAT + i + 1);
    if (had) { had.score += score; had.lanes[h.via[0]] ??= i; if (h.snippet.startsWith(NOTED)) had.h = h; }
    else found.set(ref, { h, score, lanes: { [h.via[0]]: i } });
  });
  const ids = (type: Hit["type"]) => JSON.stringify([...found.values()].flatMap(({ h }) => (h.type !== type ? [] : [type === "chunk" ? h.sourceId! : h.id])));
  const rows = new Map<string, Row>([
    ...(await all<Row>(app.db, "select id, space_id, title, kind, captured_at at from sources where id in (select value from json_each(?))", ids("chunk"))).map((r) => [`src:${r.id}`, r] as const),
    ...(await all<Row>(app.db, "select id, space_id, title, kind, updated_at at, summary from pages where id in (select value from json_each(?))", ids("page"))).map((r) => [`page:${r.id}`, r] as const),
  ]);
  const at = Date.parse(past?.at ?? now()), gone = o.conversationId ? await usedIn(app, o.conversationId) : null;
  const worth = (score: number, r: Row) => score * (0.5 + 0.5 * 0.5 ** (Math.max(0, at - Date.parse(r.at)) / 86_400_000 / HALF_LIFE_DAYS)) * (r.space_id === o.spaceId ? HERE : 1);
  const leads = [...found]
    // One whose Feishu access is still to be checked has no line to show.
    .flatMap(([ref, { h, score, lanes }]) => {
      const r = rows.get(ref);
      return !r || h.access === "check" || gone?.has(h.sourceId ?? "") || o.exclude.has(ref) || (h.type === "page" && o.exclude.has(`[[${h.path}]]`)) ? [] : [{ ref, h, r, lanes, worth: worth(score, r) }];
    })
    .sort((a, b) => b.worth - a.worth);
  // What is filed in the section goes first, up to half of the lines.
  const filed = new Set(leads.filter((l) => l.h.filed).slice(0, Math.ceil(o.limit / 2)));
  if (filed.size) leads.splice(0, leads.length, ...filed, ...leads.filter((l) => !filed.has(l)));
  if (!past) await recordCandidates(app, "opening", o.limit, leads.map((l) => ({ ref: l.ref, line: l.h.lineStart, score: l.worth, lanes: l.lanes })), o.runId);
  return leads.slice(0, o.limit)
    .map(({ ref, h, r }) => ({ ref, text: h.type === "page" ? pageLine(h, r) : materialLine(h, r) }));
}

const day = (at: string) => at.slice(5, 10);
/** What it said then is not known when it changed since (`later`, in a question answered again). */
const said = (h: Hit, text: string) => h.later ? "提问之后改过，打开看" : clip(text);
const pageLine = (h: Hit, r: Row) => `页面 ${r.id}「${clip(r.title, 60)}」（${day(r.at)}）：${said(h, r.summary || h.snippet)}${h.section && !h.later ? `（最接近的一节：${clip(h.section, 40)}）` : ""}`;
/** A file is told by its path; which lines matter this time is not known. */
const materialLine = (h: Hit, r: Row) => r.kind === "code" ? `src:${r.id}「${clip(h.uri ?? r.title, 100)}」（代码）：以前同样的处理打开过` : `src:${r.id}#L${h.lineStart}-L${h.lineEnd}「${clip(r.title, 60)}」（${KIND_GROUPS[r.kind] ?? r.kind}，${day(r.at)}）：${h.snippet.startsWith(NOTED) ? clip(h.snippet.split("\n")[0], NOTE) : said(h, h.snippet)}`;

const BY = { task: "按这次任务的内容", turn: "按这条消息和它的前文" };
export function openingBlock(slot: keyof typeof BY, leads: readonly TurnLead[]): string {
  const prior = leads.filter(l => l.recovered);
  if (prior.length) {
    const rest = leads.filter(l => !l.recovered);
    return ["## 上次查过的依据", "沿用前用 read_source 核对适用条件、例外和时点。", ...prior.map(l => "- " + l.text),
      ...(rest.length ? ["", openingBlock(slot, rest)] : [])].join("\n");
  }
  return `## 可能用得上的材料和页面

${BY[slot]}自动找到的，每条只有一行，还没读过：对得上的先直接打开（材料用 read_source，页面用 read_page），不用再搜一遍；对不上的忽略，也不用提起。这里没有不等于没有，照常用 search 找。

${leads.map((l) => `- ${l.text}`).join("\n")}`;
}

extend("search", "turnLeads", openingLeads);
