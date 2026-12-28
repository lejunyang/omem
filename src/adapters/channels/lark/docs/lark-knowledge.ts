import { seqMap, seqSome } from "../../../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { all, one, run, tx, dbTurn, dbAfter } from "../../../../core/db.ts";
import { notify } from "../../../../kernel/asks/notify.ts";
import { createSpace, findSpace, kindLabel, listSpaces, relatedSpaces } from "../../../../core/spaces.ts";
import { HttpError, json, now, slugify } from "../../../../core/util.ts";
import { runRole } from "../../../../kernel/agent/run/runner.ts";
import { createRun, type RunContext } from "../../../../kernel/agent/run/runs.ts";
import { hostAccount, isHostJob, requireHostJob } from "../../../../kernel/identity/space-jobs.ts";
import { consumerActive } from "../../../../kernel/modules/context-state.ts";
import { assignedScout, offerScout } from "../knowledge/assignment.ts";
import { runUser, runSpaceLimit } from "../../../../kernel/identity/run-subjects.ts";
import { setNodeLevel } from "../../../../context/sources/intake/attention.ts";
import { wikiNodesChanged } from "../../../../context/sources/catalog.ts";
import { asOwner, cliUser } from "../identity/lark-auth.ts";
import { larkCli } from "../lark-cli.ts";
import { knowledgeOrigin } from "../bot/lark-host.ts";
import { FAILURE_KINDS, crawlSummary, getCrawl, stopCrawl, wikiChildren, type FailureKind } from "./lark-wiki.ts";
import {
  KB_STATUSES, type KbStatus, PRIORITIES, type Priority, KB_LEVELS, type KbLevel, newSpaceSchema, type NewSpace, type KbProposal, type KbSample, type Row,
  type KnowledgeBase, toKb, STATUS_LABELS, PRIORITY_LABELS, SCOUT_BATCH, RESCOUT_MS, SAMPLE_MS, KB_SAMPLE, pause, ROW, getKb, mustKb, directionHash,
} from "../knowledge/bases.ts";
import { ensureCrawl, shareOf, readingNow, lastReading, readingRunning, startReading, paceHold, digestBudget, digestPending, lastDigest } from "../knowledge/reading.ts";
import { failureCounts, retryFailures } from "../knowledge/failures.ts";
import { larkConfig } from "../module/config.ts";

export {
  KB_STATUSES, type KbStatus, PRIORITIES, type Priority, KB_LEVELS, type KbLevel, NEW_SPACE_KINDS, newSpaceSchema, type NewSpace, type KbProposal, type KbSample,
  type KnowledgeBase, STATUS_LABELS, PRIORITY_LABELS, KB_SAMPLE, setKbThrottleForTests, getKb, directionHash,
} from "../knowledge/bases.ts";
export {
  ensureCrawl, splitBudget, pickForPace, type KbReadResult, readingNow, type DailyReport, readKnowledgeDaily, lastReading, readingRunning, startReading, paceHold,
  tickKnowledgePace, digestBudget, deferDigest, type DigestReport, digestPending, lastDigest, knowledgeNightly,
} from "../knowledge/reading.ts";
export { FAILURE_LABELS, listFailures, retryFailures, backfillFailures } from "../knowledge/failures.ts";

/**
 * Knowledge bases the owner can see in Feishu, read a little every day (read-only, as the owner).
 *
 * - Discovery (weekly, or on demand): `wiki +space-list` lists every knowledge base the owner's
 *   login can see (the personal library comes from `wiki spaces get my_library`); each is kept in
 *   `wiki_spaces` with its description and type. One no longer listed is marked gone, not deleted.
 *   A new one gets a shallow look — its top-level titles and a few of their children — so there is
 *   something to judge it by.
 * - Sorting: the host does not decide which space a knowledge base belongs to. The kb-scout role
 *   reads the owner's direction (`lark.knowledge.direction`), the spaces there are and a batch of
 *   unsorted knowledge bases, and proposes for each: an existing space, a new space, ignore, or
 *   later — with a priority (its share of the daily reading) and the level its pages start at
 *   (`propose_knowledge_mapping`). The owner accepts or changes it on the sources page; with
 *   `autoApply` the proposals take effect at once and one notification says what was done.
 * - Reading: each mapped one has a crawl from its top-level nodes into its space (lark-wiki.ts),
 *   continued a share at a time — nightly (`dailyDocs` docs in all, split by priority), or all day
 *   (`readMode: steady`: a few docs every few minutes). Pages the space already has are passed over
 *   without spending the budget (their updates come from the docs check), and the knowledge base's
 *   initial level sits on its catalog node so every page below inherits it.
 * - Digesting: what was read is searchable at once and waits in `lark_kb_pending`; the nightly task
 *   hands `digestDocs` of it to the usual understanding of new material (scheduleIngest), and the
 *   owner can hand over what waits whenever there is quota to spare.
 * - Pages that could not be read are kept one by one with the reason (`lark_kb_failures`) until they
 *   are read, and can be queued again.
 */

export { knowledgeOrigin };

// ---- discovery ---------------------------------------------------------------------------------
type Listed = { space_id?: string; name?: string; description?: string; space_type?: string; visibility?: string };

/** Every knowledge base the owner's login can see (all pages), and whether the listing was complete. */
async function listSpacesAsOwner(app: App): Promise<{ spaces: Listed[]; complete: boolean }> {
  const v = await asOwner(app, "列出能看到的飞书知识库", () => larkCli(["wiki", "+space-list", "--as", "user", "--page-all", "--page-limit", "0", "--format", "json"], 300_000));
  const d = v?.data ?? v;
  const spaces = ((d?.spaces ?? d?.items ?? []) as Listed[]).filter((s) => s?.space_id);
  return { spaces, complete: !d?.has_more };
}

/** The personal library, which the listing never returns. */
async function myLibrary(app: App): Promise<Listed> {
  const v = await asOwner(app, "读取个人文档库", () => larkCli(["wiki", "spaces", "get", "--params", JSON.stringify({ space_id: "my_library" }), "--as", "user", "--format", "json"], 60_000));
  const d = v?.data ?? v;
  const s = d?.space ?? d;
  if (!s?.space_id) throw new Error("读不到个人文档库");
  return { ...s, space_type: s.space_type ?? "my_library", name: s.name || "我的文档库" };
}

export type DiscoveryReport = { at: string; found: number; added: number; gone: number; walked: number; errors: string[]; skipped?: string; scoutRunId?: string | null };

/**
 * List the knowledge bases, keep them, take a shallow look at new ones (at most `walk` per run, a
 * pause between calls), and hand the unsorted ones to the scout. Read-only on Feishu.
 */
export async function discoverKnowledgeBases(app: App, opts: { walk?: number; scheduled?: boolean } = {}): Promise<DiscoveryReport> {
  const at = now();
  const report: DiscoveryReport = { at, found: 0, added: 0, gone: 0, walked: 0, errors: [] };
  if (opts.scheduled && !(await cliUser())) return save(app, { ...report, skipped: "lark-cli 没有本人登录" });
  const listed = await listSpacesAsOwner(app);
  let library: Listed | null = null;
  try {
    library = await myLibrary(app);
  } catch (e) {
    report.errors.push(`个人文档库：${(e as Error).message.slice(0, 200)}`);
  }
  const byId = new Map<string, Listed>();
  for (const s of [...listed.spaces, ...(library ? [library] : [])]) byId.set(String(s.space_id), s);
  await tx(app.db, async () => {
    for (const [id, s] of byId) {
      const had = await one<{ discovered_at: string | null }>(app.db, "select discovered_at from wiki_spaces where id = ?", id);
      if (!had?.discovered_at) report.added++;
      await run(
        app.db,
        `insert into wiki_spaces(id, name, description, space_type, visibility, discovered_at, last_seen_at, gone_at, checked_at, updated_at) values(?,?,?,?,?,?,?,null,?,?)
         on conflict(id) do update set name = case when excluded.name != '' then excluded.name else wiki_spaces.name end, description = excluded.description,
         space_type = excluded.space_type, visibility = excluded.visibility, discovered_at = coalesce(wiki_spaces.discovered_at, excluded.discovered_at),
         last_seen_at = excluded.last_seen_at, gone_at = null, checked_at = excluded.checked_at, updated_at = excluded.updated_at`,
        id, String(s.name ?? ""), String(s.description ?? ""), s.space_type ?? null, s.visibility ?? null, at, at, at, at,
      );
    }
    report.found = byId.size;
    // Gone: listed before, not now. Only from a complete listing; the personal library only when it was read.
    if (listed.complete) {
      const missing = (await all<{ id: string; space_type: string | null }>(app.db, "select id, space_type from wiki_spaces where discovered_at is not null and gone_at is null"))
        .filter((r) => !byId.has(r.id) && (library || r.space_type !== "my_library"));
      for (const r of missing) await run(app.db, "update wiki_spaces set gone_at = ?, updated_at = ? where id = ?", at, at, r.id);
      report.gone = missing.length;
    } else report.errors.push("知识库列表没有读完（has_more），这次不标记消失的");
  });
  // Knowledge-base names title the trees (sources/catalog.ts): the next tree reads them again.
  wikiNodesChanged(app);
  const stale = new Date(Date.now() - SAMPLE_MS).toISOString();
  const toWalk = await all<{ id: string }>(
    app.db,
    `select id from wiki_spaces where discovered_at is not null and gone_at is null and status in ('new', 'later', 'proposed')
       and (sample is null or coalesce(json_extract(sample, '$.at'), '') < ?) order by sample is not null, discovered_at limit ?`,
    stale,
    Math.max(0, opts.walk ?? 100),
  );
  for (const { id } of toWalk) {
    await walkSample(app, id);
    report.walked++;
    await pause();
  }
  report.scoutRunId = await scheduleScout(app);
  return save(app, report);
}

async function save(app: App, report: DiscoveryReport) {
  await run(app.db, "insert into kv(key,value) values('lark_kb_discovery', ?) on conflict(key) do update set value = excluded.value", JSON.stringify(report));
  return report;
}

/** A shallow look at a knowledge base: its top-level titles and the children of the first few. */
export async function walkSample(app: App, id: string, caps = KB_SAMPLE): Promise<KbSample> {
  let sample: KbSample;
  try {
    const { nodes, more } = await wikiChildren(app, { spaceId: id, nodeToken: "" }, caps.roots);
    const roots: KbSample["roots"] = [];
    let expanded = 0;
    for (const n of nodes) {
      const item = { title: n.title, type: n.objType, children: [] as string[], more: false };
      if (n.hasChild && n.nodeType !== "shortcut" && expanded < caps.expand) {
        expanded++;
        await pause();
        try {
          const c = await wikiChildren(app, n, caps.children);
          item.children = c.nodes.map((x) => x.title);
          item.more = c.more;
        } catch {}
      } else if (n.hasChild) item.more = true;
      roots.push(item);
    }
    sample = { roots, rootCount: nodes.length, more, at: now() };
  } catch (e) {
    sample = { roots: [], rootCount: 0, more: false, at: now(), error: (e as Error).message.slice(0, 300) };
  }
  await run(app.db, "update wiki_spaces set sample = ?, updated_at = ? where id = ?", JSON.stringify(sample), now(), id);
  return sample;
}

const discovering = new WeakMap<App, Promise<DiscoveryReport>>();
/** Discovery in the background (the web, a peer): one at a time. */
export async function startDiscovery(app: App) {
  const running = discovering.get(app);
  if (running) return { started: false, running: true, last: await lastDiscovery(app) };
  const p = dbTurn(() => discoverKnowledgeBases(app))
    .catch((e) => dbAfter(() => {
      console.warn(`[omem] 发现飞书知识库失败：${(e as Error).message}`);
      return save(app, { at: now(), found: 0, added: 0, gone: 0, walked: 0, errors: [(e as Error).message.slice(0, 300)] });
    }))
    .finally(() => discovering.delete(app));
  discovering.set(app, p);
  return { started: true, running: true, last: await lastDiscovery(app) };
}
export const lastDiscovery = async (app: App) => json<DiscoveryReport | null>((await one<{ value: string }>(app.db, "select value from kv where key = 'lark_kb_discovery'"))?.value, null);
export const discoveryRunning = (app: App) => discovering.has(app);

// ---- sorting (kb-scout) ------------------------------------------------------------------------

/** Knowledge bases waiting for a proposal: new ones, and `later` ones once the direction changed; not looked at in the last week. */
async function scoutCandidates(app: App, limit = SCOUT_BATCH) {
  return (await all<{ id: string }>(
    app.db,
    `select id from wiki_spaces where discovered_at is not null and gone_at is null
       and (status = 'new' or (status = 'later' and coalesce(json_extract(proposal, '$.direction'), '') != ?))
       and (scouted_at is null or scouted_at < ?) order by discovered_at, id limit ?`,
    directionHash(app),
    new Date(Date.now() - RESCOUT_MS).toISOString(),
    limit,
  )).map((r) => r.id);
}

/** Queue a kb-scout run for the next batch, unless one is waiting or running (other than `except`). */
export async function scheduleScout(app: App, except?: string): Promise<string | null> {
  if (!consumerActive("kb-scout")) return null;
  const account = await hostAccount(app);
  const waiting = await all<{ id: string }>(app.db, "select id from runs where kind = 'kb-scout' and status in ('queued','running') and id != ?", except ?? "");
  if (await seqSome(waiting, async r => await isHostJob(app, r, account) && await runSpaceLimit(app, r.id) === null)) return null;
  const ids = await scoutCandidates(app);
  if (!ids.length) return null;
  return (await createRun(app, { kind: "kb-scout", userId: account.userId, spaceId: account.spaceId, title: `给 ${ids.length} 个飞书知识库提归属建议`, input: { kbIds: ids } })).id;
}

/** The owner changed the direction: what was put aside or passed over is looked at again. */
export async function directionChanged(app: App) {
  await run(app.db, "update wiki_spaces set scouted_at = null where discovered_at is not null and gone_at is null and status in ('new', 'later')");
  return scheduleScout(app);
}

const kbLine = (kb: KnowledgeBase) => {
  const s = kb.sample;
  const roots = s?.roots.map((r) => `  - ${r.title || "（未命名）"}${r.type && r.type !== "docx" ? `（${r.type}）` : ""}${r.children.length ? `：${r.children.join("、")}${r.more ? "……" : ""}` : r.more ? "（下面还有页面）" : ""}`).join("\n");
  const nodes = s ? `顶层 ${s.rootCount}${s.more ? "+" : ""} 个页面` : "还没看过目录";
  return [
    `### ${kb.id}《${kb.name || "（无名称）"}》`,
    `类型：${kb.spaceType === "my_library" ? "个人文档库" : kb.spaceType === "person" ? "个人知识库" : kb.spaceType === "team" ? "团队知识库" : (kb.spaceType ?? "未知")}${kb.visibility ? `，${kb.visibility === "public" ? "公开" : "私有"}` : ""}；${nodes}`,
    kb.description ? `简介：${kb.description}` : "",
    s?.error ? `目录读不了：${s.error}` : roots ? `目录：\n${roots}` : "",
    kb.status === "later" && kb.proposal ? `上次的判断（先放着）：${kb.proposal.reason}` : "",
  ].filter(Boolean).join("\n");
};

async function scoutTask(app: App, kbs: KnowledgeBase[]) {
  const knowledge = larkConfig(app).knowledge;
  const direction = knowledge?.direction?.trim();
  const mapped = (await all<Row>(app.db, `${ROW} where discovered_at is not null and status = 'mapped'`)).map(toKb);
  const spaces = await seqMap((await listSpaces(app))
    .filter((s) => s.kind !== "repo"), async (s) => {
      const rel = (await relatedSpaces(app, s.id)).map((r) => r.space);
      const kbsHere = mapped.filter((k) => k.targetSpace === s.id).map((k) => `《${k.name}》`);
      return `- ${s.id}（${s.name}，${kindLabel(s.kind)}）${s.description ? `：${s.description}` : ""}${rel.length ? `；相关：${rel.join("、")}` : ""}${kbsHere.length ? `；已归入的知识库：${kbsHere.join("、")}` : ""}`;
    });
  return [
    `本人的方向：${direction || "（本人还没写方向：只把明显属于已有空间、或明显和本人的工作相关的知识库提出来，其余 later）"}`,
    `已有空间（代码仓库空间不列，不往里放）：\n${spaces.join("\n") || "（只有个人空间）"}`,
    `待判断的知识库（${kbs.length}）：\n\n${kbs.map(kbLine).join("\n\n")}`,
    `对每个知识库调用一次 propose_knowledge_mapping（kb 填上面的 id）。${knowledge.autoApply === "all" ? "归入、不读、新建空间的建议都会直接生效；先放着只记录判断。" : knowledge.autoApply === "safe" ? "归入已有空间和不读的建议直接生效；新建空间等本人确认，先放着只记录判断。" : "归入、不读、新建空间的建议都等本人确认；先放着只记录判断。"}`,
  ].join("\n\n");
}

/** A personal assignment never reads the full catalogue, the host direction or private space descriptions. */
export async function scoutAccount(app: App, runId: string) {
  const userId = await runUser(app, runId);
  if (userId !== (await hostAccount(app)).userId) return assignedScout(app, runId, userId);
  const account = await requireHostJob(app, { id: runId });
  if (await runSpaceLimit(app, runId) !== null) throw new HttpError(403, "归属建议需要查看全部空间");
  return { ...account, assigned: false as const };
}

/** The kb-scout run, declared by the lark module (module/data.ts). */
export async function scoutRun(ctx: RunContext) {
  if (!consumerActive("kb-scout")) return { quiet: true, summary: "飞书知识库筛选未启用" };
  const account = await scoutAccount(ctx.app, ctx.run.id);
  const { userId, spaceId } = account;
  if (account.assigned) {
    const r = await runRole(ctx.app, { role: "kb-scout", userId, spaceId, spaces: [spaceId], task: account.task,
      runId: ctx.run.id, signal: ctx.signal, onEvent: (e) => ctx.event(e.type, e) });
    const kb = await getKb(ctx.app, (ctx.run.input.kbIds as string[])[0]);
    const made = kb?.proposal?.runId === ctx.run.id ? [kb] : [];
    await notifyProposals(ctx.app, made, ctx.run.id);
    return { summary: r.text.trim(), proposals: made.length };
  }
  const ids = (ctx.run.input.kbIds as string[] | undefined) ?? [];
  const kbs = (await seqMap(ids, (id) => getKb(ctx.app, id))).filter((k): k is KnowledgeBase => !!k && !k.goneAt && (k.status === "new" || k.status === "later"));
  if (!kbs.length) return { quiet: true, summary: "没有待判断的知识库" };
  try {
    const r = await runRole(ctx.app, { role: "kb-scout", userId, spaceId, spaces: null, task: await scoutTask(ctx.app, kbs), runId: ctx.run.id, signal: ctx.signal, onEvent: (e) => ctx.event(e.type, e) });
    await scoutAccount(ctx.app, ctx.run.id);
    await run(ctx.app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
    const made = (await seqMap(ids, (id) => getKb(ctx.app, id))).filter((k): k is KnowledgeBase => !!k && k.proposal?.runId === ctx.run.id);
    await notifyProposals(ctx.app, made, ctx.run.id);
    return { summary: r.text.trim(), proposals: made.length };
  } finally {
    await scoutAccount(ctx.app, ctx.run.id);
    const at = now();
    for (const id of ids) await run(ctx.app.db, "update wiki_spaces set scouted_at = ? where id = ?", at, id);
    if (!ctx.signal.aborted) await scheduleScout(ctx.app, ctx.run.id);
  }
}

const describeProposal = async (app: App, kb: KnowledgeBase, p: KbProposal | null = kb.proposal) => {
  if (!p) return "";
  const where = p.action === "create" ? `新建空间「${p.newSpace?.name}」（${p.newSpace?.id}）` : p.action === "map" ? `归入「${(await findSpace(app, p.space ?? ""))?.name ?? p.space}」` : p.action === "ignore" ? "不读" : "先放着";
  return `${where}${p.action === "map" || p.action === "create" ? `，优先级${PRIORITY_LABELS[p.priority]}` : ""}`;
};

/** One notification for a scout run: what was applied (autoApply), or what waits for the owner. */
export async function notifyProposals(app: App, made: KnowledgeBase[], runId: string | null) {
  const shown = made.filter((k) => k.proposal && (k.proposal.action !== "later" || k.status === "proposed"));
  if (!shown.length) return;
  const lines = await seqMap(shown.slice(0, 15), async (k) => `- ${k.status === "proposed" ? "待确认" : "已应用"}：《${k.name}》：${await describeProposal(app, k)}。${k.proposal!.reason}`);
  if (shown.length > 15) lines.push(`- 另有 ${shown.length - 15} 个`);
  const appliedCount = shown.filter((k) => k.status !== "proposed").length;
  const waiting = shown.length - appliedCount;
  const applied = waiting === 0;
  await notify(app, {
    userId: (await hostAccount(app)).userId,
    title: applied ? `飞书知识库：按建议处理了 ${shown.length} 个` : appliedCount ? `飞书知识库：已处理 ${appliedCount} 个，${waiting} 个等你确认` : `飞书知识库：${waiting} 个有归属建议等你确认`,
    body: `${lines.join("\n")}\n\n${applied ? "已归入的每天夜里读一些；要改在材料 → 知识库。" : appliedCount ? "已归入的每天夜里读一些；待确认的在材料 → 知识库确认、改目标或忽略，已应用的也能改回。" : "在材料 → 知识库确认、改目标或忽略；确认后每天夜里读一些。"}`,
    link: "#/sources/kb",
    runId,
    // Waiting for a word on where a knowledge base belongs is never pressing: it goes with the day's other progress.
    urgency: applied ? "silent" : "later",
  });
}

/**
 * Record a proposal for a knowledge base (the scout's tool). An owner's decision is not reopened. With
 * autoApply the proposal takes effect at once (`later` only records the judgement).
 */
export async function proposeMapping(app: App, id: string, p: Pick<KbProposal, "action" | "space" | "newSpace" | "priority" | "level" | "reason">, meta: { by: string; runId: string | null; assigned?: boolean }) {
  const kb = await mustKb(app, id);
  if (kb.goneAt) throw new HttpError(409, "这个知识库已经看不到了");
  if ((kb.status === "mapped" || kb.status === "ignored") && kb.decidedBy === "owner") throw new HttpError(409, `本人已经定过（${STATUS_LABELS[kb.status]}），不要再提`);
  if (meta.assigned && (!meta.runId || !["new", "later"].includes(kb.status))) throw new HttpError(409, "这项知识库归属已有决定或建议");
  const proposal: KbProposal = { ...p, by: meta.by, runId: meta.runId, at: now(), direction: directionHash(app) };
  await run(app.db, "update wiki_spaces set proposal = ?, status = ?, updated_at = ? where id = ?", JSON.stringify(proposal), !meta.assigned && p.action === "later" ? "later" : "proposed", now(), id);
  const { autoApply } = larkConfig(app).knowledge;
  if (!meta.assigned && p.action !== "later" && (autoApply === "all" || (autoApply === "safe" && (p.action === "map" || p.action === "ignore")))) {
    const r = await acceptProposal(app, id, "agent");
    return { applied: true, kb: r.kb, crawl: r.crawl, error: r.error };
  }
  return { applied: false, kb: (await getKb(app, id))! };
}

// ---- the owner's decisions ---------------------------------------------------------------------
export type Mapping = { action: "map" | "create" | "ignore" | "later"; space?: string; newSpace?: NewSpace; priority?: Priority; level?: KbLevel; dailyShare?: number | null };

/** Take the proposal as it stands. */
export async function acceptProposal(app: App, id: string, by: "owner" | "agent") {
  const kb = await mustKb(app, id);
  if (!kb.proposal) throw new HttpError(409, "这个知识库还没有建议");
  return applyMapping(app, id, { ...kb.proposal }, by);
}

/**
 * Decide where a knowledge base goes. map / create: the space (created when new; an existing one of
 * the same id is used), its priority and initial level, and a crawl from its top-level nodes that the
 * nightly reading continues. ignore / later: nothing is read; an open crawl stops.
 */
export async function applyMapping(app: App, id: string, m: Mapping, by: "owner" | "agent") {
  const kb = await mustKb(app, id);
  const at = now();
  if (m.action === "ignore" || m.action === "later") {
    if (kb.crawlId) await stopQuietly(app, kb.crawlId);
    await run(app.db, "delete from lark_kb_failures where kb_id = ?", id);
    await run(app.db, "update wiki_spaces set status = ?, decided_at = ?, decided_by = ?, crawl_id = null, updated_at = ? where id = ?", m.action === "ignore" ? "ignored" : "later", at, by, at, id);
    return { kb: (await getKb(app, id))!, crawl: null, error: null };
  }
  let target: string;
  if (m.action === "create") {
    const r = newSpaceSchema.safeParse(m.newSpace);
    if (!r.success) throw new HttpError(400, `新空间：${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`);
    const ns = r.data;
    const have = await findSpace(app, slugify(ns.id));
    target = have ? have.id : (await createSpace(app, { id: ns.id, name: ns.name, kind: ns.kind, description: ns.description })).id;
  } else {
    if (!m.space || !await findSpace(app, m.space)) throw new HttpError(400, `没有空间 ${m.space ?? "（未填）"}`);
    if ((await findSpace(app, m.space))!.kind === "repo" || (await findSpace(app, m.space))!.kind === "worktree") throw new HttpError(400, "知识库不放进代码仓库空间");
    target = m.space;
  }
  if (kb.crawlId && kb.targetSpace && kb.targetSpace !== target) await stopQuietly(app, kb.crawlId);
  // What failed on the way into another space is not owed to this one: its own walk finds the pages again.
  if (kb.targetSpace && kb.targetSpace !== target) await run(app.db, "delete from lark_kb_failures where kb_id = ? and space_id = ?", id, kb.targetSpace);
  await run(
    app.db,
    `update wiki_spaces set status = 'mapped', target_space = ?, priority = ?, level = ?, daily_share = ?, decided_at = ?, decided_by = ?, paused = 0,
       crawl_id = case when target_space = ? then crawl_id else null end, updated_at = ? where id = ?`,
    target, m.priority ?? kb.proposal?.priority ?? kb.priority, m.level ?? kb.proposal?.level ?? kb.level, m.dailyShare === undefined ? kb.dailyShare : m.dailyShare, at, by, target, at, id,
  );
  const mapped = (await getKb(app, id))!;
  await applyLevel(app, mapped, by);
  let crawl: ReturnType<typeof crawlSummary> | null = null;
  let error: string | null = null;
  try {
    crawl = crawlSummary(await ensureCrawl(app, mapped));
  } catch (e) {
    // The nightly reading tries again.
    error = (e as Error).message.slice(0, 300);
  }
  return { kb: (await getKb(app, id))!, crawl, error };
}

async function stopQuietly(app: App, crawlId: string) {
  try {
    const c = await getCrawl(app, crawlId);
    if (c.status === "running" || c.status === "paused") await stopCrawl(app, crawlId);
  } catch {}
}

/** The knowledge base's level on its catalog node in the target space (an owner's own choice there is kept). */
async function applyLevel(app: App, kb: KnowledgeBase, by: "owner" | "agent") {
  if (!kb.targetSpace || kb.level === "normal") return;
  try {
    await setNodeLevel(app, kb.targetSpace, `wiki:${kb.id}`, kb.level, by, { reason: `飞书知识库《${kb.name}》归入时定的初始关注程度`, future: true });
  } catch (e) {
    console.warn(`[omem] 知识库《${kb.name}》的初始关注程度没有设上：${(e as Error).message}`);
  }
}

export const kbActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("assign"), userId: z.string().min(1), space: z.string().min(1) }),
  z.object({ action: z.literal("accept") }),
  z.object({ action: z.literal("map"), space: z.string().min(1).max(80), priority: z.enum(PRIORITIES).optional(), level: z.enum(KB_LEVELS).optional(), dailyShare: z.number().int().min(0).max(2000).nullable().optional() }),
  z.object({ action: z.literal("create"), newSpace: newSpaceSchema, priority: z.enum(PRIORITIES).optional(), level: z.enum(KB_LEVELS).optional(), dailyShare: z.number().int().min(0).max(2000).nullable().optional() }),
  z.object({ action: z.literal("ignore") }),
  z.object({ action: z.literal("later") }),
  /** Back to “not judged yet”: the scout looks at it again. */
  z.object({ action: z.literal("reset") }),
  z.object({ action: z.literal("pause") }),
  z.object({ action: z.literal("resume") }),
  /** Read one batch (its share of the daily budget, or `limit`) now, in the background. */
  z.object({ action: z.literal("read"), limit: z.number().int().min(1).max(500).optional() }),
  z.object({ action: z.literal("update"), priority: z.enum(PRIORITIES).optional(), level: z.enum(KB_LEVELS).optional(), dailyShare: z.number().int().min(0).max(2000).nullable().optional() }),
  /** Hand what was read of it and still waits to understanding now (all of it, or `limit`). */
  z.object({ action: z.literal("digest"), limit: z.number().int().min(1).max(5000).optional() }),
  /** Queue its failed pages again (only these reasons; by default every one a second try can change). */
  z.object({ action: z.literal("retry"), kinds: z.array(z.enum(FAILURE_KINDS)).max(FAILURE_KINDS.length).optional() }),
]);
export type KbAction = z.infer<typeof kbActionSchema>;

/** The owner's action on one knowledge base (web, CLI, peer). Writes only omem's own data; reading stays read-only on Feishu. */
export async function kbAction(app: App, id: string, input: unknown) {
  const parsed = kbActionSchema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join(".") || "action"}: ${i.message}`).join("; "));
  const a = parsed.data;
  const kb = await mustKb(app, id);
  const at = now();
  switch (a.action) {
    case "assign":
      return offerScout(app, id, a.userId, a.space);
    case "accept":
      return acceptProposal(app, id, "owner");
    case "map":
    case "create":
      return applyMapping(app, id, a, "owner");
    case "ignore":
    case "later":
      return applyMapping(app, id, { action: a.action }, "owner");
    case "reset":
      if (kb.crawlId) await stopQuietly(app, kb.crawlId);
      await run(app.db, "delete from lark_kb_failures where kb_id = ?", id);
      await run(app.db, "update wiki_spaces set status = 'new', proposal = null, scouted_at = null, decided_at = null, decided_by = null, crawl_id = null, paused = 0, updated_at = ? where id = ?", at, id);
      return { kb: (await getKb(app, id))!, scoutRunId: await scheduleScout(app) };
    case "pause":
    case "resume":
      if (kb.status !== "mapped") throw new HttpError(409, "只有已归入空间的知识库能暂停或继续");
      await run(app.db, "update wiki_spaces set paused = ?, updated_at = ? where id = ?", a.action === "pause" ? 1 : 0, at, id);
      return { kb: (await getKb(app, id))! };
    case "update": {
      if (kb.status !== "mapped") throw new HttpError(409, "只有已归入空间的知识库能改优先级和份额");
      await run(app.db, "update wiki_spaces set priority = coalesce(?, priority), level = coalesce(?, level), daily_share = case when ? then ? else daily_share end, updated_at = ? where id = ?",
        a.priority ?? null, a.level ?? null, a.dailyShare !== undefined ? 1 : 0, a.dailyShare ?? null, at, id);
      const next = (await getKb(app, id))!;
      if (a.level && a.level !== kb.level) await applyLevel(app, next, "owner");
      return { kb: next };
    }
    case "read": {
      if (kb.status !== "mapped") throw new HttpError(409, "这个知识库还没有归入空间");
      const limit = a.limit ?? await shareOf(app, kb);
      return { kb, ...startReading(app, { kb: id, limit }) };
    }
    case "digest":
      return { kb, digest: await digestPending(app, { kb: id, limit: a.limit }) };
    case "retry":
      if (kb.status !== "mapped") throw new HttpError(409, "这个知识库还没有归入空间");
      return { kb, retry: await retryFailures(app, { kb: id, kinds: a.kinds }) };
  }
}

// ---- what there is to see ----------------------------------------------------------------------
export type KbProgress = {
  nodes: number; captured: number; read: number; known: number; skipped: number; failed: number; lastReadAt: string | null;
  /** Read and waiting for the digest. */
  pending: number;
  /** Pages still unread after a failure, by reason; `queued` of them are in the queue again. */
  missing: { total: number; queued: number; retryable: number; kinds: Partial<Record<FailureKind, number>> } | null;
  crawl: { id: string; status: string; queued: number; halted?: string } | null;
};

/** Knowledge bases found by discovery, with progress (`gone` for those no longer listed). */
export async function listKnowledgeBases(app: App, opts: { status?: KbStatus | "gone" | "all" } = {}) {
  const where = opts.status === "gone" ? "gone_at is not null" : opts.status && opts.status !== "all" ? "gone_at is null and status = ?" : opts.status === "all" ? "1" : "gone_at is null";
  const rows = (await all<Row>(app.db, `${ROW} where discovered_at is not null and ${where} order by name`, ...(opts.status && opts.status !== "all" && opts.status !== "gone" ? [opts.status] : []))).map(toKb);
  const nodes = new Map((await all<{ id: string; n: number; c: number }>(app.db, "select wiki_space_id id, count(*) n, sum(source_id is not null) c from wiki_nodes where wiki_space_id is not null group by 1")).map((r) => [r.id, r]));
  const reads = new Map((await all<{ id: string; read: number; known: number; skipped: number; failed: number; last: string }>(app.db, "select kb_id id, sum(read) read, sum(known) known, sum(skipped) skipped, sum(failed) failed, max(at) last from lark_kb_reads group by 1")).map((r) => [r.id, r]));
  const pending = new Map((await all<{ id: string; n: number }>(app.db, "select kb_id id, count(*) n from lark_kb_pending group by 1")).map((r) => [r.id, r.n]));
  const missing = await failureCounts(app);
  return seqMap(rows, async (kb) => {
    let crawl: KbProgress["crawl"] = null;
    if (kb.crawlId)
      try {
        const c = await getCrawl(app, kb.crawlId);
        crawl = { id: c.id, status: c.status, queued: c.queue.length, ...(c.status === "paused" && c.halted ? { halted: c.halted } : {}) };
      } catch {}
    const n = nodes.get(kb.id);
    const r = reads.get(kb.id);
    const progress: KbProgress = {
      nodes: n?.n ?? 0, captured: n?.c ?? 0, read: r?.read ?? 0, known: r?.known ?? 0, skipped: r?.skipped ?? 0, failed: r?.failed ?? 0, lastReadAt: r?.last ?? null,
      pending: pending.get(kb.id) ?? 0, missing: kb.status === "mapped" ? (missing.get(kb.id) ?? null) : null, crawl,
    };
    return { ...kb, progress };
  });
}

/** Counts by status, discovery, the reading and the digest, for the view, a peer and the CLI. */
export async function knowledgeOverview(app: App) {
  const counts = Object.fromEntries(KB_STATUSES.map((s) => [s, 0])) as Record<KbStatus, number> & { gone: number };
  counts.gone = 0;
  for (const r of await all<{ status: string; gone: number; n: number }>(app.db, "select status, gone_at is not null gone, count(*) n from wiki_spaces where discovered_at is not null group by 1, 2")) {
    if (r.gone) counts.gone += r.n;
    else if (r.status in counts) counts[r.status as KbStatus] += r.n;
  }
  const day = (await one<{ n: number | null }>(app.db, "select sum(read) n from lark_kb_reads where at > ?", new Date(Date.now() - 86400_000).toISOString()))?.n ?? 0;
  const missing = [...(await failureCounts(app)).values()].reduce((a, c) => ({ total: a.total + c.total, queued: a.queued + c.queued, retryable: a.retryable + c.retryable }), { total: 0, queued: 0, retryable: 0 });
  return {
    counts,
    discovery: { running: discoveryRunning(app), last: await lastDiscovery(app) },
    reading: { running: readingRunning(app), now: readingNow(app), last: await lastReading(app), day, hold: paceHold(app) },
    digest: { pending: (await one<{ n: number }>(app.db, "select count(*) n from lark_kb_pending"))!.n, budget: digestBudget(app), last: await lastDigest(app) },
    missing,
    settings: larkConfig(app).knowledge,
  };
}

/** “From the knowledge bases since <since>: N docs (space X a, Y b)”, for the brief; empty when nothing was read. */
export async function readsSince(app: App, since: string) {
  const rows = await all<{ space_id: string; n: number }>(app.db, "select space_id, sum(read) n from lark_kb_reads where at > ? group by 1 having sum(read) > 0 order by n desc", since);
  const total = rows.reduce((n, r) => n + r.n, 0);
  if (!total) return "";
  return `从飞书知识库读了 ${total} 篇（${(await seqMap(rows, async (r) => `${(await findSpace(app, r.space_id))?.name ?? r.space_id} ${r.n} 篇`)).join("、")}）`;
}
