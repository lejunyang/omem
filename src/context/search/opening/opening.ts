import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import "./recovery.ts";
import type { TurnLead, TurnLeadsInput } from "../../../kernel/agent/session/leads.ts";
import { hitFilter, visibleHits } from "../../../kernel/identity/visibility.ts";
import { extend } from "../../../kernel/modules/extension-points.ts";
import { KIND_GROUPS } from "../../sources/catalog/placement.ts";
import { NOTED } from "../../sources/rows/findings.ts";
import type { Candidate } from "../candidates.ts";
import { planFor } from "../plan/layers.ts";
import { mergePlans, type PlanPatch, type Route, ROUTES } from "../plan/plan.ts";
import { plainText } from "../present.ts";
import { type Hit, search, type SearchOptions } from "../search.ts";
import { noteTurnWords, recordCandidates, searchResultRef } from "../search-log.ts";
import { usedIn } from "../uses/uses.ts";

/**
 * What a chat turn opens with (docs/v2/context/recall.md): the materials and Wiki pages closest in meaning to what
 * it is about, a line each. They are leads, not answers: the agent opens the ones that fit, instead of finding out by
 * several searches that they are there. By meaning only: word matches on a paragraph of context bring back whatever
 * is long. Code is left out: what it is about is found by name. A material is found by its own text, and by what was
 * noted of it when it was read, which is then what its line says. With them, what earlier ones from the same place came
 * to rest on: the next alert a rule fires on, the next stage of an item's flow, a problem much like one reported in the
 * group before. For a rule and a flow that may be code: the next alert is traced in the same files, whatever it says.
 */
const EACH = 40;
const PLAN: PlanPatch = {
  // Ranked by the passage, the pages and a long document's many passages would leave a handful of materials.
  whole: EACH, here: 1.3, rerank: false,
  // Half a share for what was noted: with a full one the chats it finds take the lines of documents that would have been opened.
  routes: { ...Object.fromEntries((Object.keys(ROUTES) as Route[]).map((r) => [r, false])), vector: true, asks: true, findings: 0.5 },
  // A chat somebody writes in every day is not always new: a material's age is counted from when it came in.
  kinds: { sources: { halfLife: 7, added: true }, pages: { halfLife: 7 }, code: { routes: ["uses"] } },
};
type Before = { near: number; plan: PlanPatch };
/** A rule fires on much the same thing each time, and a flow stays with its item: theirs count twice, however they are worded. A group talks of all sorts: there, only what was asked much like this. */
const SENT: Before = { near: 0, plan: { routes: { uses: 2 } } };
const SAID: Before = { near: 0.6, plan: { routes: { uses: 1 }, kinds: { code: false } } };
/** A question answered again knows nothing of what was noted since. */
const THEN: PlanPatch = { whole: EACH * 2, routes: { findings: false } };
/** An agent session a rule goes on with knows what it used; a group's other topics it does not. */
const usedBefore = (o: Pick<TurnLeadsInput, "origin" | "continuing">) =>
  !o.origin ? null : o.origin.startsWith("chat:") ? SAID : o.continuing ? null : SENT;

/**
 * The section it runs in, and how it looks: as is set for the space and the section (plan/layers.ts), over it the
 * opening's own, which switches nothing on again that is off there. `past`: answered again, a question would be looked
 * up by what was set since.
 */
export async function openingPlan(app: App, o: Pick<TurnLeadsInput, "spaceId" | "section" | "origin" | "continuing">, past = false): Promise<Pick<SearchOptions, "section"> & PlanPatch> {
  if (past) return mergePlans(PLAN, THEN);
  const [space, id] = o.section?.split("/") ?? [], section = id ? { space, id } : undefined;
  const kept = await planFor(app, { spaceId: section?.space ?? o.spaceId, section: id });
  const off = Object.fromEntries(Object.entries(kept.routes ?? {}).filter(([, share]) => !share));
  return { ...mergePlans(kept, PLAN, usedBefore(o)?.plan, { routes: off }), section };
}

const LINE = 120, NOTE = 180;
/** One line of it; the ids of chat messages and threads tell nobody anything. */
const clip = (text: string, n = LINE) => { const t = plainText(text.replace(/\(om_\w+\)|\s·\s话题 omt_\w+/g, "")).replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** `past`: a question answered again (loops/improve/replay) starts from what the library held when it was asked. */
export async function openingLeads(app: App, o: TurnLeadsInput, past?: { at: string; hits: (hits: Hit[]) => Hit[] | Promise<Hit[]> }): Promise<TurnLead[]> {
  if (app.config.embeddings.provider === "none") return [];
  if (o.runId) noteTurnWords(app, o.runId, o);
  const before = past ? null : usedBefore(o);
  let from: Candidate[] = [];
  const found = await search(app, o.about, {
    ...await openingPlan(app, o, !!past), only: [...(o.materials ? ["sources"] : []), ...(o.pages ? ["pages"] : [])],
    userId: o.userId, spaces: o.readable ? [...o.readable] : undefined, sourceSpaces: [o.spaceId], home: o.spaceId, conversationId: o.conversationId,
    usesFrom: before ? { origin: o.origin!, near: before.near } : undefined, now: past?.at, visible: await hitFilter(app, o.userId),
    // All of them, to have enough left without the ones it knows.
    limit: EACH * 4, record: false, countNotes: false, chosenFrom: (list) => { from = list; },
    admit: async (hits) => { const mine = await visibleHits(app, o.userId, hits); return past ? (await past.hits(mine)).slice(0, EACH) : mine; },
  });
  const gone = o.conversationId ? await usedIn(app, o.conversationId) : null;
  // One whose Feishu access is still to be checked has no line to show.
  const open = found.filter((h) => h.access !== "check" && !gone?.has(h.sourceId ?? "") && !o.exclude.has(searchResultRef(h)) && !(h.type === "page" && o.exclude.has(`[[${h.path}]]`)));
  // What is filed in the section goes first, up to half of the lines.
  const filed = open.filter((h) => h.filed).slice(0, Math.ceil(o.limit / 2)), leads = [...filed, ...open.filter((h) => !filed.includes(h))];
  if (!past) {
    const found = new Map(from.map((c) => [c.ref, c]));
    await recordCandidates(app, "opening", o.limit, leads.flatMap((h) => found.get(searchResultRef(h)) ?? []), o.runId);
  }
  const first = leads.slice(0, o.limit);
  const summaries = new Map((await all<{ id: string; summary: string }>(app.db, "select id, summary from pages where id in (select value from json_each(?))",
    JSON.stringify(first.flatMap((h) => (h.type === "page" ? [h.id] : []))))).map((p) => [p.id, p.summary]));
  return first.map((h) => ({ ref: searchResultRef(h), text: h.type === "page" ? pageLine(h, summaries.get(h.id)) : materialLine(h) }));
}

const day = (at = "") => at.slice(5, 10);
/** What it said then is not known when it changed since (`later`, in a question answered again). */
const said = (h: Hit, text: string) => h.later ? "提问之后改过，打开看" : clip(text);
const pageLine = (h: Hit, summary?: string) => `页面 ${h.id}「${clip(h.title, 60)}」（${day(h.at)}）：${said(h, summary || h.snippet)}${h.section && !h.later ? `（最接近的一节：${clip(h.section, 40)}）` : ""}`;
/** A file is told by its path; which lines matter this time is not known. */
const materialLine = (h: Hit) => h.sourceKind === "code" ? `src:${h.sourceId}「${clip(h.uri ?? h.title, 100)}」（代码）：以前同样的处理打开过` : `src:${h.sourceId}#L${h.lineStart}-L${h.lineEnd}「${clip(h.title, 60)}」（${KIND_GROUPS[h.sourceKind!] ?? h.sourceKind}，${day(h.added)}）：${h.snippet.startsWith(NOTED) ? clip(h.snippet.split("\n")[0], NOTE) : said(h, h.snippet)}`;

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
