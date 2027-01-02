import { seqFilter, seqFlatMap, seqMap, seqSome } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { json, localStamp } from "../../core/util.ts";
import { audit, can } from "../../kernel/identity/permissions.ts";
import { spaceJobUser } from "../../kernel/identity/space-jobs.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { cancelRun, setRunOutput } from "../../kernel/agent/run/runs.ts";
import { generateWiki } from "../wiki/generate.ts";
import { evidenceText } from "../wiki/pages/links.ts";
import { extractCites, readPage, resolveSlug, type Page } from "../wiki/pages/storage.ts";
import { generationOf, noteWriteCheck, refusals } from "../wiki/verify.ts";
import { repeats, standing } from "./evidence.ts";
import { evidenceRef, marksIn, paragraphs, split } from "./pages.ts";
import { Passages, REMOVED } from "./passages.ts";
import { memoryStands, queueMemories } from "./memories.ts";
import { IN_HISTORY } from "./plan.ts";
import { contextOf, detailOf, itemsOf, printsOf, waits, type Detail, type Item, type Receipt, type Row } from "./rows.ts";
import { splice } from "./splice.ts";
import { cleanRuns } from "./traces.ts";

/**
 * The fourth step of a deletion (docs/v2/context/capture-privacy.md 4.2): pages and memories that rested on other things
 * too are written again from those, once the deleted text is wiped and cannot come back. A page goes through the usual
 * writing and checking (wiki/generate.ts), with only its covered paragraphs open; a memory through the usual review
 * (memories.ts). At night, or at once when the person asks; what several deletions left waiting on one page is one
 * writing. What comes back is held against the deletion's fingerprint before it is kept.
 */
const NIGHT = { from: 1, to: 7 };
/** Runs of ours at a time: the rest of the night's background work goes on beside them. */
const AT_ONCE = 6;
/** How long a device waits for the one the deletion was made on to have written it, before writing it itself. */
const WAIT_DAYS = 3;
/** Times a page or a memory is written before it is left to the person. */
export const TRIES = 2;

/** One page or memory, with every wiped deletion that left it waiting. */
export type Waiting = { kind: "page" | "memory"; ref: string; spaceId: string; erasures: string[]; detail: Detail };

export async function waitingFor(app: App, kind: Waiting["kind"], ref?: string): Promise<Waiting[]> {
  const out = new Map<string, Waiting>();
  for (const i of await all<Item>(app.db, `select i.* from erasure_items i join erasures e on e.id = i.erasure_id where e.status = 'erased' and i.kind = ? and i.state = ? ${ref === undefined ? "" : "and i.ref = ?"}
    order by e.erased_at, i.ref`, kind, kind === "page" ? "masked" : "rewrite", ...(ref === undefined ? [] : [ref]))) {
    const w = out.get(i.ref) ?? out.set(i.ref, { kind, ref: i.ref, spaceId: i.space_id!, erasures: [], detail: {} }).get(i.ref)!, d = detailOf(i);
    w.erasures.push(i.erasure_id);
    w.detail = { ...w.detail, ...d, left: { ...w.detail.left, ...d.left } };
  }
  return [...out.values()];
}
export async function note(app: App, w: Pick<Waiting, "kind" | "ref" | "erasures">, patch: Partial<Detail>, state?: "erased") {
  // Not `updated_at`: a page's versions up to the time on its item are not given out (wiki/pages/storage.ts).
  for (const i of await all<Item>(app.db, "select * from erasure_items where kind = ? and ref = ?", w.kind, w.ref)) if (w.erasures.includes(i.erasure_id))
    await run(app.db, "update erasure_items set detail = ?, state = ? where erasure_id = ? and kind = ? and ref = ?", JSON.stringify({ ...detailOf(i), ...patch }), state ?? i.state, i.erasure_id, i.kind, i.ref);
}
export const printsFor = async (app: App, erasures: string[]) => Passages.join(await seqMap(erasures, async (id) => (await printsOf(app, id)).all));

const night = (app: App) => { const h = Number(localStamp(Date.now(), app.config.timezone).slice(11, 13)); return h >= NIGHT.from && h < NIGHT.to; };
const going = async (app: App, runId: string) => { const g = await generationOf(app, runId); return g ? !g.reportedAt : !!await one(app.db, "select 1 from runs where id = ? and status in ('queued', 'running')", runId); };

/** Sees how what is waiting stands, and has the rest written. `now`: a deletion whose person does not want to wait for the night. */
export async function rewriteErased(app: App, now?: string) {
  const rest: Waiting[] = [], touched = new Set<string>();
  let busy = 0;
  for (const w of [...await waitingFor(app, "page"), ...await waitingFor(app, "memory")]) {
    if (w.detail.run) {
      if (await going(app, w.detail.run)) { busy++; continue; }
      const runs = (await generationOf(app, w.detail.run))?.pages.flatMap((p) => p.runs) ?? [w.detail.run];
      for (const id of w.erasures) await cleanRuns(app, await contextOf(app, (await one<Row>(app.db, "select * from erasures where id = ?", id))!), runs);
      await note(app, w, { run: undefined });
      for (const id of w.erasures) touched.add(id);
    }
    const stuck = w.kind === "page" ? await pageStands(app, w) : await memoryStands(app, w);
    if (stuck === "done") await note(app, w, { rewritten: true, stuck: undefined }, "erased");
    else if (!stuck || String(stuck) === String(w.detail.stuck)) { if (!stuck && !w.detail.stuck) rest.push(w); continue; }
    else await note(app, w, { stuck });
    for (const id of w.erasures) touched.add(id);
  }
  for (const id of touched) await conclude(app, id);
  const due = now ? rest.filter((w) => w.erasures.includes(now)) : night(app) ? (await seqFilter(rest, (w) => seqSome(w.erasures, (id) => ours(app, id)))).slice(0, Math.max(0, AT_ONCE - busy)) : [];
  for (const w of due) if (w.kind === "page") await queuePage(app, w);
  await queueMemories(app, due.filter((w) => w.kind === "memory"));
}

/** A page is about to change under the run writing it, which started from the page as it was: called off, to be written again from the start. */
export async function callOff(app: App, erasureId: string) {
  for (const i of await itemsOf(app, erasureId)) if (i.kind === "page") for (const w of await waitingFor(app, "page", i.ref)) if (w.detail.run && await going(app, w.detail.run)) {
    for (const id of (await generationOf(app, w.detail.run))?.pages.flatMap((p) => p.runs) ?? []) await cancelRun(app, id);
    await note(app, w, { run: undefined, tries: (w.detail.tries ?? 1) - 1 });
  }
}

/** Made here, or on a device that has not come back with what it wrote. */
async function ours(app: App, id: string) {
  const e = (await one<Row>(app.db, "select * from erasures where id = ?", id))!;
  return !json<Receipt>(e.receipt, {} as Receipt).received || Date.now() - Date.parse(e.erased_at!) > WAIT_DAYS * 86400_000;
}

/** What a receipt says of it follows; the fingerprint goes with the last of it. */
export async function conclude(app: App, id: string) {
  const every = await itemsOf(app, id), items = every.filter(waits), stuck = items.filter((i) => detailOf(i).stuck).length, e = (await one<Row>(app.db, "select * from erasures where id = ?", id))!;
  const receipt = json<Receipt>(e.receipt, {} as Receipt), beyond = receipt.beyond.filter((b) => b.what !== "rewrite" && b.what !== "stuck");
  if (items.length > stuck) beyond.push({ what: "rewrite", n: items.length - stuck, where: "还有别的依据的记忆和页面，去掉这份依据后夜里重写" });
  if (stuck) beyond.push({ what: "stuck", n: stuck, where: "重写了两次都没成，先停下了：你自己改，或者再试一次" });
  // Covered since the history was cleaned: a page another device brought, with its own versions.
  const again = receipt.history && every.some((i) => i.kind === "page" && i.state !== "left" && i.updated_at > receipt.history!.at);
  if (again && !beyond.some((b) => b.what === "history")) beyond.push(IN_HISTORY);
  await run(app.db, "update erasures set receipt = ? where id = ?", JSON.stringify({ ...receipt, beyond, ...(again && { history: undefined }) }), id);
  if (items.length) return;
  await run(app.db, "delete from erasure_prints where erasure_id = ?", id);
  if (every.some((i) => detailOf(i).rewritten)) await audit(app, e.user_id, "erasure.rewritten", `erasure:${id}`);
}

// ---- pages ---------------------------------------------------------------------------

export const refsOf = (text: string) => [...extractCites(text).map(evidenceRef), ...[...text.matchAll(/\bmem:[\w-]+/g)].map((m) => m[0])];

/** The page as it is now, wherever it was moved to. */
async function pageNow(app: App, ref: string): Promise<Page | null> {
  const { spaceId, slug } = split(ref), at = await resolveSlug(app, spaceId, slug);
  return at ? await readPage(app, spaceId, at) : null;
}

/** Done, whoever did it; the paragraphs that need the person; or neither: to be written. */
async function pageStands(app: App, w: Waiting): Promise<"done" | number[] | null> {
  const page = await pageNow(app, w.ref);
  if (!page) return "done";
  const text = paragraphs(page.body).filter((p) => p.trim()), prints = await printsFor(app, w.erasures);
  const covered = text.flatMap((p, i) => (marksIn(p).some((m) => w.erasures.includes(m.erasure)) ? [i + 1] : []));
  if (covered.length) return (w.detail.tries ?? 0) >= TRIES ? covered : null;
  const kept = await seqFlatMap(text, async (p, i) => (await repeats(app, prints, page.spaceId, p, refsOf(p)) ? [i + 1] : []));
  return kept.length ? kept : "done";
}

async function queuePage(app: App, w: Waiting) {
  const page = (await pageNow(app, w.ref))!, userId = await spaceJobUser(app, page.spaceId);
  if (!moduleEnabled("wiki") || !userId || !await can(app, userId, "wiki.write", page.spaceId)) return;
  const open = marksIn(page.body).filter((m) => w.erasures.includes(m.erasure)).map((m) => m.mark);
  const lines = await seqMap(open, async (mark) => {
    const left = await standing(app, page.spaceId, w.detail.left?.[mark] ?? []);
    return `- ${mark}：${left.length ? `剩下的依据是 ${left.join("、")}` : "没有剩下的依据，删掉这一段"}`;
  });
  const focus = [
    `这一页有 ${open.length} 段的依据被本人删掉了，正文里写着“这一段的依据已删除，正在重写”，后面跟着看不见的标记。这次只处理这几段，标记对应的依据：\n${lines.join("\n")}`,
    "先用 read_source 读剩下的依据，再把整段（连同标记）换成新写的一段：只写这些依据说了的内容，带引用。撑不起一段就删掉这一段，不硬写；不写“依据已删除”，不猜原来写过什么，也不去搜被删掉的内容。",
    "紧挨着它、顺着它往下说的那半句（“如上”“其中”）读不通了，一起改顺。别的段落逐字保留：改了宿主也会换回原文。标题和问法不改" + (page.meta.summary?.includes(REMOVED) ? "；摘要里有“［已删除］”，按改完的正文重写一句。" : "，摘要照旧。"),
  ].join("\n");
  const made = await generateWiki(app, { spaceId: page.spaceId, pages: [page.slug], focus, userId, notify: false, erased: open }) as Awaited<ReturnType<typeof generateWiki>> & { writeRuns: string[] };
  await note(app, w, { run: made.writeRuns[0], tries: (w.detail.tries ?? 0) + 1 });
}

type Sent = { title: string; summary: string; body: string };
/**
 * What `write_page` keeps of a page handed in by such a run, cited by id; null for every other run. `refused`: what the writer is
 * told instead. The second time a deleted passage comes back the run ends there and the page stays covered.
 */
export async function coveredOnly(app: App, runId: string | null | undefined, page: Page | null, sent: Sent, audience: Parameters<typeof evidenceText>[2]): Promise<(Sent & { written: string }) | { refused: string } | null> {
  if (!runId || !page) return null;
  const input = json<{ erased?: string[]; brief?: { slug: string } }>((await one<{ input: string }>(app.db, "select input from runs where id = ? and kind = 'wiki-write'", runId))?.input, {});
  if (!input.erased || input.brief?.slug !== page.slug) return null;
  const marks = new Set(input.erased), left = marksIn(sent.body).filter((m) => marks.has(m.mark)).length;
  if (left) return { refused: `还有 ${left} 段没有处理：“正在重写”那几段要连同标记换成新写的内容，撑不起一段就整段删掉。` };
  // Cited by id in both: the writer hands in ids, the page's file has paths.
  const [stood, came] = await seqMap([page, sent], (p) => evidenceText(app, p.body, audience));
  const { body, written } = splice(stood, came, marks), fresh = (was: string | undefined, is: string) => (was?.includes(REMOVED) ? is.replaceAll(REMOVED, "") : was ?? "");
  const title = fresh(page.meta.title, sent.title), summary = fresh(page.meta.summary, sent.summary);
  const erasures = [...new Set(marksIn(page.body).filter((m) => marks.has(m.mark)).map((m) => m.erasure))], prints = await printsFor(app, erasures);
  const kept = [...new Set((await seqFilter(written, (p) => repeats(app, prints, page.spaceId, p.text, refsOf(p.text)))).map((p) => p.n))];
  if (await repeats(app, prints, page.spaceId, `${title}\n${summary}`, [])) kept.push(0);
  if (kept.length) {
    await noteWriteCheck(app, runId, { rejected: ["erased-text"] });
    if (await refusals(app, runId, "erased-text") < TRIES) return { refused: `${where(kept)}里有整段已经删掉的原文。只按剩下的依据重新写，写不出就删掉这一段，再提交一次。` };
    for (const w of await waitingFor(app, "page")) if ((await pageNow(app, w.ref))?.id === page.id) await note(app, w, { stuck: kept });
    await setRunOutput(app, runId, { stayQuiet: "两次写的都带着已经删掉的原文，这一页先不改，交给本人看。" });
    return { refused: "两次写的都带着已经删掉的原文，这一页先不改，交给本人看。不用再提交，结束这次写作。" };
  }
  await setRunOutput(app, runId, { checkOnly: `这一页只重写了依据被删掉的几段，别的段落没有动，也改不了。只核对下面这几段和紧挨着的句子，别处的问题不用提：\n${written.map((p) => `- ${p.text}`).join("\n") || "（这几段都删掉了，看前后还通不通顺）"}` });
  return { title, summary, body, written: written.map((p) => p.text).join("\n\n") };
}
const where = (n: number[]) => n.map((x) => (x ? `第 ${x} 段` : "标题或摘要")).join("、");
