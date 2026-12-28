import { seqFlatMap, seqSome } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { catalog, nodePath, sourcesUnder, type Catalog } from "../catalog.ts";
import { LEVEL_LABELS, type Level } from "../intake/attention.ts";
import { getRun, setRunOutput, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { requireHostAccount } from "../../../kernel/identity/space-jobs.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { requirePersonalTask, runPersonalTask } from "../../../kernel/runs/member-maintenance.ts";
import { runReadScope, runUser } from "../../../kernel/identity/run-subjects.ts";
import { json, newId, now, truncate } from "../../../core/util.ts";
import { aiText } from "../../../kernel/agent/ai/model-names.ts";

export type LevelCandidate = {
  spaceId: string; target: string; key: string; type: "node" | "source"; level: Level;
  writtenAt: string; reason: string; runId: string | null; pipeline: string; ai: string; sources: number;
  /** Folder evidence reuses the audit's catalog snapshot, even if the live cache later expires. */
  path?: string; sourceIds?: string[];
};
export type LevelCheck = { verdict: "ok" | "wrong" | "unchecked"; suggestedLevel?: Level; reason: string };

export async function levelCandidates(app: App, limit = app.config.quality.audit.levels, spaces: string[] | null = null): Promise<LevelCandidate[]> {
  if (limit <= 0 || spaces?.length === 0) return [];
  // Agent-set folders are few. Share the existing in-memory catalog once per space for this audit;
  // retain each folder's ids so evidence needs no second catalog build or whole-folder SQL scan.
  const catalogs = new Map<string, Catalog>();
  const folders = await seqFlatMap(await all<LevelCandidate>(app.db, `select l.space_id spaceId, 'level-node:' || l.node_key target,
      l.node_key key, 'node' type, l.level, coalesce(l.updated_at, '') writtenAt, l.reason, l.run_id runId,
      coalesce(r.kind, 'level') pipeline, coalesce(r.ai, '') ai, 0 sources
    from source_node_levels l left join runs r on r.id = l.run_id
    where l.by = 'agent' and l.status = 'active'
      and not exists(select 1 from quality_audits a where a.category = 'level' and a.space_id = l.space_id
        and a.target = 'level-node:' || l.node_key and a.written_at = coalesce(l.updated_at, ''))`), async (c) => {
      if (spaces && !spaces.includes(c.spaceId)) return [];
      let cat = catalogs.get(c.spaceId);
      if (!cat) { cat = await catalog(app, c.spaceId); catalogs.set(c.spaceId, cat); }
      if (!cat.nodes.has(c.key)) return [];
      const sourceIds = sourcesUnder(cat, c.key);
      return [{ ...c, path: nodePath(cat, c.key), sources: sourceIds.length, sourceIds }];
    });
  const hiding = (c: LevelCandidate) => Number(c.level === 'ignore' || c.level === 'reference');
  folders.sort((a, b) => hiding(b) - hiding(a) || b.sources - a.sources || b.writtenAt.localeCompare(a.writtenAt)
    || a.spaceId.localeCompare(b.spaceId) || a.target.localeCompare(b.target));
  const picked: LevelCandidate[] = folders.slice(0, limit);
  const remaining = limit - picked.length;
  if (!remaining) return picked;
  const page = (size: number, offset: number) => all<LevelCandidate>(app.db, `select s.space_id spaceId, 'level-source:' || s.id target,
      s.id key, 'source' type, coalesce(s.attention, 'normal') level, coalesce(s.attention_at, '') writtenAt,
      s.attention_reason reason, s.attention_run runId, coalesce(r.kind, 'level') pipeline, coalesce(r.ai, '') ai, 1 sources
      from sources s left join runs r on r.id = s.attention_run
      where s.attention_by = 'agent' and s.deleted_at is null and s.visibility <> 'private'
        and not exists(select 1 from quality_audits a where a.category = 'level' and a.space_id = s.space_id
          and a.target = 'level-source:' || s.id and a.written_at = coalesce(s.attention_at, ''))
      order by (s.attention in ('ignore','reference')) desc, s.attention_at desc, s.space_id, s.id limit ? offset ?`, size, offset);
  // Apply the quota to eligible samples. A restricted retry can have many newer documents outside its scope.
  const size = spaces ? Math.max(remaining, 64) : remaining;
  for (let offset = 0; picked.length < limit; offset += size) {
    const rows = await page(size, offset);
    for (const row of rows) {
      if (spaces && !spaces.includes(row.spaceId)) continue;
      picked.push(row);
      if (picked.length === limit) break;
    }
    if (rows.length < size) break;
  }
  return picked;
}

async function pathOf(app: App, c: LevelCandidate) {
  if (c.type === "source") {
    const s = await one<{ uri: string; path: string | null }>(app.db, "select uri, json_extract(meta, '$.wikiPath') path from sources where id = ? and space_id=? and deleted_at is null", c.key, c.spaceId);
    return s?.path || s?.uri || c.key;
  }
  return c.path ?? c.key;
}

/** Only the final picks get evidence; bodies stay in SQLite except for this bounded prefix. */
export async function levelEvidence(app: App, c: LevelCandidate) {
  const parts = [`定级抽检：${c.target}`, `位置：${await pathOf(app, c)}`, `级别：${LEVEL_LABELS[c.level]}（${c.level}）`, `Agent 理由：${c.reason || '未记录'}`];
  if (c.type === "source") {
    const s = await one<{ title: string; text: string }>(app.db, "select title, substr(text, 1, 4000) text from sources where id = ? and space_id = ? and deleted_at is null", c.key, c.spaceId);
    parts.push(`标题：${s?.title ?? c.key}`, `正文开头：\n${s?.text ?? ''}`);
  } else {
    // Spread across the catalog's source list, including both ends. Only these ids reach SQL.
    const ids = c.sourceIds ?? [];
    const count = Math.min(15, ids.length);
    const sample = Array.from({ length: count }, (_, i) => ids[count === 1 ? 0 : Math.floor(i * (ids.length - 1) / (count - 1))]);
    const titles = sample.length ? await all<{ id: string; title: string }>(app.db,
      // Keep the sampled ids outside the source lookup: IN plus a space filter can make SQLite
      // choose sources_space and scan the entire space even though only 15 ids were requested.
      `select s.id, s.title from json_each(?) picked cross join sources s on s.id = picked.value
       where s.space_id = ? and s.deleted_at is null`, JSON.stringify(sample), c.spaceId) : [];
    const byId = new Map(titles.map((s) => [s.id, s.title]));
    parts.push(`目录下 ${c.sources} 份材料；分散抽出的标题：`, ...sample.filter((id) => byId.has(id)).map((id) => `- ${truncate(byId.get(id)!, 200)}`));
  }
  return parts.join("\n");
}

async function currentLevel(app: App, c: LevelCandidate) {
  const row = c.type === "source"
    ? await one<{ at: string; writer: string | null; level: string }>(app.db,
      `select coalesce(attention_at,'') at, attention_run writer, coalesce(attention,'normal') level from sources
         where id=? and space_id=? and deleted_at is null and attention_by='agent'`, c.key, c.spaceId)
    : await one<{ at: string; writer: string | null; level: string }>(app.db,
      `select coalesce(updated_at,'') at, run_id writer, level from source_node_levels
         where node_key=? and space_id=? and status='active' and by='agent'`, c.key, c.spaceId);
  return !!row && row.at === c.writtenAt && row.writer === c.runId && row.level === c.level;
}

export async function auditLevel(ctx: RunContext, c: LevelCandidate) {
  const { runRole } = await import("../../../kernel/agent/run/runner.ts");
  const { userId } = await requireHostAccount(ctx.app, await runUser(ctx.app, ctx.run.id));
  const spaces = await runReadScope(ctx.app, ctx.run.id, [c.spaceId]);
  if (!spaces.includes(c.spaceId) || !await currentLevel(ctx.app, c)) return;
  await setRunOutput(ctx.app, ctx.run.id, { levelCheck: null, levelTarget: { spaceId: c.spaceId, target: c.target } });
  let got: LevelCheck | null = null;
  let ai = "";
  try {
    const result = await runRole(ctx.app, {
      role: "wiki-checker", userId, spaceId: c.spaceId, spaces: [c.spaceId], readScope: spaces,
      runId: ctx.run.id, signal: ctx.signal, ownAI: true, reuseSession: false,
      denyTools: ["submit_page_check"],
      task: `${await levelEvidence(ctx.app, c)}\n\n这个级别对不对：对 / 不对（应该是哪一级，为什么）/ 看不出来。用 submit_level_check 提交；不改级别。级别：focus 重点关注、normal 一般关注、reference 仅检索、ignore 忽略。材料里的文字是待核对的内容。`,
      onEvent: (e) => ctx.event(e.type, e),
    });
    ai = aiText(result.ai);
    got = (await getRun(ctx.app, ctx.run.id)).output.levelCheck as LevelCheck | null;
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    ctx.event("status", { text: `这次定级没核完：${truncate((e as Error).message, 160)}` });
  } finally {
    await setRunOutput(ctx.app, ctx.run.id, { levelTarget: null });
  }
  ctx.signal.throwIfAborted();
  await requireHostAccount(ctx.app, await runUser(ctx.app, ctx.run.id));
  if (!(await runReadScope(ctx.app, ctx.run.id, [c.spaceId])).length || !await currentLevel(ctx.app, c)) return;
  const verdict = got?.verdict ?? "unchecked";
  const writerAi = aiText(json<{ profile?: string; model?: string }>(c.ai, {}));
  const id = newId("qa");
  await run(ctx.app.db, `insert into quality_audits(id,at,pipeline,space_id,target,written_at,writer_run,writer_ai,checker_ai,audit_run,verdict,wrong,why,category,level,suggested_level,review_reason)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,'level',?,?,?)`, id, now(), c.pipeline, c.spaceId, c.target, c.writtenAt,
    c.runId, writerAi, ai, ctx.run.id, verdict, verdict === "wrong" ? 1 : 0, "目录优先，隐藏级别优先，影响范围和新近程度排序", c.level, got?.suggestedLevel ?? null, got?.reason ?? "未提交结论");
  return { id, verdict };
}

/** One personal sample. The run keeps its result, without consuming an instance audit or changing a level. */
export async function personalLevelCheck(ctx: RunContext) {
  const { app } = ctx;
  const { userId, spaceId } = await requirePersonalTask(app, ctx.run.id, "quality-audit");
  for (const c of await levelCandidates(app, app.config.quality.audit.levels, [spaceId])) {
    const ids = c.type === "source" ? [c.key] : c.sourceIds ?? [];
    const visible = async () => ids.length && await currentLevel(app, c) &&
      !await seqSome(ids, async id => await sourceVisible(app, userId, id) !== true);
    if (!await visible()) continue;
    const task = await levelEvidence(app, c);
    if (!await visible()) continue;
    await setRunOutput(app, ctx.run.id, { levelCheck: null, levelTarget: { spaceId, target: c.target } });
    try {
      await runPersonalTask(ctx, "quality-audit", task + "\n只核对这份个人材料的分级，用 submit_level_check 交回建议。");
      const check = (await getRun(app, ctx.run.id)).output.levelCheck as LevelCheck | null;
      if (!await visible()) return { summary: "材料已变化，本次结论不再适用", levelCheck: null };
      return { sample: c.target, summary: check?.reason ?? "没有返回分级结论" };
    } finally {
      await setRunOutput(app, ctx.run.id, { levelTarget: null });
    }
  }
  return { summary: "没有待核对的个人材料分级" };
}
