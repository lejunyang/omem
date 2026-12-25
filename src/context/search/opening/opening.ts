import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { now } from "../../../core/util.ts";
import type { TurnLead, TurnLeadsInput } from "../../../kernel/agent/session/leads.ts";
import { hitFilter, visibleHits } from "../../../kernel/identity/visibility.ts";
import { extend } from "../../../kernel/modules/extension-points.ts";
import { KIND_GROUPS } from "../../sources/catalog/placement.ts";
import { SOURCE_KINDS } from "../../sources/store.ts";
import { plainText } from "../present.ts";
import { type Hit, search } from "../search.ts";
import { noteTurnWords } from "../search-log.ts";
import { usedIn } from "../uses/uses.ts";

/**
 * What a chat turn opens with (docs/v2/context/recall.md): the materials and Wiki pages closest in meaning to what
 * it is about, a line each. They are leads, not answers: the agent opens the ones that fit, instead of finding out by
 * several searches that they are there. By meaning only: word matches on a paragraph of context bring back whatever
 * is long. Code is left out: what it is about is found by name.
 */
const KINDS = SOURCE_KINDS.filter((k) => k !== "code");
/** Fused candidates looked at. */
const POOL = 40;
/** One from this space counts for more, and one that has not changed for long for down to half. */
const HERE = 1.3, HALF_LIFE_DAYS = 7;
const LINE = 120;

type Row = { id: string; space_id: string; title: string; kind: string; at: string; summary?: string };
/** One line of it; the ids of chat messages and threads tell nobody anything. */
const clip = (text: string, n = LINE) => { const t = plainText(text.replace(/\(om_\w+\)|\s·\s话题 omt_\w+/g, "")).replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** `past`: a question answered again (loops/improve/replay) starts from what the library held when it was asked. */
export async function openingLeads(app: App, o: TurnLeadsInput, past?: { at: string; hits: (hits: Hit[]) => Hit[] }): Promise<TurnLead[]> {
  if (app.config.embeddings.provider === "none") return [];
  if (o.runId) noteTurnWords(app, o.runId, o.about);
  const found = visibleHits(app, o.userId, await search(app, o.about, {
    userId: o.userId, spaces: o.readable ? [...o.readable] : undefined, sourceSpaces: [o.spaceId], visible: hitFilter(app, o.userId),
    types: [...(o.materials ? ["chunk" as const] : []), ...(o.pages ? ["page" as const] : [])], sourceKinds: KINDS,
    routes: { fts: false, text: false, symbol: false, plugins: false, uses: false }, rerank: false, record: false, countNotes: false, perSource: 1, limit: past ? POOL * 2 : POOL,
  }));
  const hits = past ? past.hits(found).slice(0, POOL) : found;
  const ids = (type: Hit["type"]) => JSON.stringify(hits.flatMap((h) => (h.type !== type ? [] : [type === "chunk" ? h.sourceId! : h.id])));
  const rows = new Map<string, Row>([
    ...all<Row>(app.db, "select id, space_id, title, kind, captured_at at from sources where id in (select value from json_each(?))", ids("chunk")).map((r) => [`src:${r.id}`, r] as const),
    ...all<Row>(app.db, "select id, space_id, title, kind, updated_at at, summary from pages where id in (select value from json_each(?))", ids("page")).map((r) => [`page:${r.id}`, r] as const),
  ]);
  const at = Date.parse(past?.at ?? now()), gone = o.conversationId ? usedIn(app, o.conversationId) : null;
  const worth = (h: Hit, r: Row) => h.score * (0.5 + 0.5 * 0.5 ** (Math.max(0, at - Date.parse(r.at)) / 86_400_000 / HALF_LIFE_DAYS)) * (r.space_id === o.spaceId ? HERE : 1);
  return hits
    // One whose Feishu access is still to be checked has no line to show.
    .flatMap((h) => {
      const ref = h.type === "page" ? `page:${h.id}` : `src:${h.sourceId}`, r = rows.get(ref);
      return !r || h.access === "check" || gone?.has(h.sourceId ?? "") || o.exclude.has(ref) || (h.type === "page" && o.exclude.has(`[[${h.path}]]`)) ? [] : [{ ref, h, r, worth: worth(h, r) }];
    })
    .sort((a, b) => b.worth - a.worth)
    .slice(0, o.limit)
    .map(({ ref, h, r }) => ({ ref, text: h.type === "page" ? pageLine(h, r) : materialLine(h, r) }));
}

const day = (at: string) => at.slice(5, 10);
/** What it said then is not known when it changed since (`later`, in a question answered again). */
const said = (h: Hit, text: string) => h.later ? "提问之后改过，打开看" : clip(text);
const pageLine = (h: Hit, r: Row) => `页面 ${r.id}「${clip(r.title, 60)}」（${day(r.at)}）：${said(h, r.summary || h.snippet)}${h.section && !h.later ? `（最接近的一节：${clip(h.section, 40)}）` : ""}`;
const materialLine = (h: Hit, r: Row) => `src:${r.id}#L${h.lineStart}-L${h.lineEnd}「${clip(r.title, 60)}」（${KIND_GROUPS[r.kind] ?? r.kind}，${day(r.at)}）：${said(h, h.snippet)}`;

const BY = { task: "按这次任务的内容", turn: "按这条消息和它的前文" };
export const openingBlock = (slot: keyof typeof BY, leads: readonly TurnLead[]) => `## 可能用得上的材料和页面

${BY[slot]}自动找到的，每条只有一行，还没读过：对得上的先直接打开（材料用 read_source，页面用 read_page），不用再搜一遍；对不上的忽略，也不用提起。这里没有不等于没有，照常用 search 找。

${leads.map((l) => `- ${l.text}`).join("\n")}`;

extend("search", "turnLeads", openingLeads);
