import { iterate } from "../../core/db.ts";
import { parseLineRef } from "../../context/sources/findings.ts";
import { KIND_LABEL } from "../../kernel/agent/run/run-scope.ts";
import type { SourcePassage } from "../../kernel/agent/runs/events.ts";
import { capabilityAccess } from "../../kernel/identity/capabilities.ts";
import { readableSourceIds, type SourceSummary } from "../../kernel/identity/visibility.ts";
import { classify } from "../../kernel/modules/context-classes.ts";
import { runTaskLabel } from "../../kernel/modules/model-tasks.ts";
import { metric, originOf, ratio, refRun, refs, type Ctx } from "./counting.ts";
import { section } from "./meta.ts";
import { runNotices } from "./sections.ts";
import type { RunRow } from "./slots.ts";
import { tokenUsage } from "./tokens.ts";
import type { RecordRef, Section } from "./types.ts";

const OUTPUT = {
  memories: "新记忆", findings: "整理结果", items: "事项更新", pages: "页面写入",
  nominations: "提名", notifications: "通知", asks: "提问",
};
type Output = keyof typeof OUTPUT;
type Read = SourcePassage & { run: RunRow; at: string };

const backgrounds = new WeakMap<Ctx, RunRow[]>();
export function backgroundRuns(c: Ctx) {
  const cached = backgrounds.get(c);
  if (cached) return cached;
  let rows = c.runs.filter(r => (r.started_at !== null || r.status === "done") && originOf(r) === "background");
  if (rows.length && !c.canReadAllRuns) {
    const access = capabilityAccess(c.app, c.viewer);
    rows = rows.filter(r => !r.space_id || access.source("runs.view", r.space_id, r.user_id === c.viewer));
  }
  backgrounds.set(c, rows);
  return rows;
}

// 一个版本一批。聊天按行号排序，重叠的区间并在一起；只相邻的两次读取各算各的。
function repeatedReads(materials: Map<string, SourceSummary>, reads: Map<string, Read[]>, names: Map<string, string>) {
  const records: RecordRef[] = [];
  for (const [source, passages] of reads) {
    const s = materials.get(source);
    if (!s) continue;
    const chat = s.kind === "chat" || s.kind === "conversation";
    const batches: { from: number; to: number; version?: string; at: string; runs: Set<RunRow> }[] = [];
    if (chat) passages.sort((a, b) => a.from - b.from);
    else passages.sort((a, b) => (a.version ?? "").localeCompare(b.version ?? ""));
    for (const p of passages) {
      if (p.from > p.to || (!chat && !p.version)) continue;
      let batch = batches.at(-1);
      if (!batch || (chat ? p.from > batch.to : p.version !== batch.version)) {
        batch = { from: p.from, to: p.to, version: p.version, at: p.at, runs: new Set() };
        batches.push(batch);
      }
      batch.to = Math.max(batch.to, p.to);
      if (p.at > batch.at) batch.at = p.at;
      batch.runs.add(p.run);
    }
    for (const b of batches) {
      const counts = new Map<string, number>();
      for (const r of b.runs) counts.set(r.kind, (counts.get(r.kind) ?? 0) + 1);
      if (counts.size < 2) continue;
      const batch = chat ? `L${b.from}–L${b.to}` : b.version!;
      records.push({ id: `${source}:${batch}`, at: b.at, label: `${s.title} · ${batch}`, link: `#/sources/${encodeURIComponent(source)}`,
        value: [...counts].map(([kind, n]) => `${names.get(kind)} ${n} 次`).join("、") });
    }
  }
  return records;
}

/** 只读汇总所需的列。分开取各类产物，同一轮里的多条记忆、提问和通知不会相乘。 */
function results(c: Ctx, runs: Map<string, RunRow>) {
  const db = c.app.db;
  const access = capabilityAccess(c.app, c.viewer);
  const inSpace = (id: string) => !c.f.space || c.f.space === id;
  const writes = new Set<string>();
  const counts = new Map<string, Partial<Record<Output, number>>>();
  const add = (id: string, key: Output) => {
    const sum = counts.get(id) ?? {};
    sum[key] = (sum[key] ?? 0) + 1;
    counts.set(id, sum);
  };
  const reads = new Map<string, Read[]>();
  const findings: { run: string; sources: string[] }[] = [];
  const sources = new Set<string>();
  const range = [c.f.start, c.f.end];
  for (const e of iterate<{ run_id: string; data: string | null; at: string }>(db,
    `select run_id, at, case when type in ('source-read','source-batch') then data end data
     from run_events where run_id in (select id from runs where created_at >= ? and created_at < ?)
       and type in ('tool-write','summary-written','source-read','source-batch')`, ...range)) {
    const run = runs.get(e.run_id);
    if (!run) continue;
    if (!e.data) { writes.add(run.id); continue; }
    const data = JSON.parse(e.data);
    const passages: SourcePassage[] = data.reads ?? [data];
    for (const p of passages) {
      const list = reads.get(p.source) ?? [];
      list.push({ ...p, run, at: e.at });
      reads.set(p.source, list);
      sources.add(p.source);
    }
  }
  for (const f of iterate<{ run_id: string; source_id: string; refs: string }>(db,
    `select f.run_id, f.source_id, f.refs from runs r cross join source_findings f
     where r.created_at >= ? and r.created_at < ? and f.run_id = r.id`, ...range)) {
    if (!runs.has(f.run_id)) continue;
    const refs = JSON.parse(f.refs) as string[];
    const ids = [f.source_id, ...refs.map(ref => parseLineRef(ref)!.sourceId)];
    findings.push({ run: f.run_id, sources: ids });
    for (const id of ids) sources.add(id);
  }
  const materials = new Map<string, SourceSummary>();
  readableSourceIds(c.app, c.viewer, [...sources], c.f.space, materials);
  for (const s of materials.values()) {
    if (!access.source("sources.view", s.space_id) || classify("sources", s).some(k => k !== "chats")) materials.delete(s.id);
  }
  for (const f of findings) if (f.sources.every(id => materials.has(id))) add(f.run, "findings");

  for (const m of iterate<{ run_id: string; space_id: string; user_id: string | null; supersedes: string | null }>(db,
    `select m.run_id, m.space_id, m.user_id, m.supersedes from runs r cross join memories m
     where r.created_at >= ? and r.created_at < ? and m.run_id = r.id`, ...range)) {
    if (!runs.has(m.run_id) || !inSpace(m.space_id) || !access.source("memories.view", m.space_id) || (!c.owner && m.user_id && m.user_id !== c.viewer)) continue;
    if (m.supersedes) writes.add(m.run_id);
    else add(m.run_id, "memories");
  }
  // 同一轮修改多个字段、补一条进展，或又写了变化台账，按涉及的事项去重。
  for (const i of iterate<{ run_id: string; space_id: string; user_id: string; kind: string }>(db,
    `with period as (select id from runs where created_at >= ? and created_at < ?), changed as (
       select run_id, item_id from item_events where run_id in (select id from period)
       union select x.run_id, x.item_id from period r cross join item_changes x where x.run_id = r.id
       union select p.run_id, p.item_id from period r cross join item_update_proposals p where p.run_id = r.id and p.status = 'apply')
     select c.run_id, i.space_id, i.user_id, i.kind from changed c join items i on i.id = c.item_id`, ...range)) {
    if (!runs.has(i.run_id) || !inSpace(i.space_id) || (!c.owner && i.user_id !== c.viewer) || !access.source("items.view", i.space_id, i.user_id === c.viewer)) continue;
    if (classify("items", i).length) writes.add(i.run_id);
    else add(i.run_id, "items");
  }
  for (const p of iterate<{ run_id: string; space_id: string; slug: string; kind: string | null }>(db,
    `select w.run_id, w.space_id, w.slug, p.kind from page_writes w left join pages p on p.id = w.space_id || '/' || w.slug
     where w.at >= ? and w.run_id is not null`, c.f.start)) {
    if (!runs.has(p.run_id) || !inSpace(p.space_id) || !access.source("wiki.view", p.space_id)) continue;
    if (classify("pages", p).length) writes.add(p.run_id);
    else add(p.run_id, "pages");
  }
  for (const n of iterate<{ run_id: string; space_id: string }>(db,
    `select n.run_id, n.space_id from runs r cross join distill_nominations n
     where r.created_at >= ? and r.created_at < ? and n.run_id = r.id`, ...range)) {
    if (runs.has(n.run_id) && inSpace(n.space_id) && access.source("wiki.view", n.space_id)) add(n.run_id, "nominations");
  }
  for (const a of iterate<{ run_id: string; user_id: string; kind: string }>(db,
    `select run_id, user_id, kind from asks where run_id in (select id from runs where created_at >= ? and created_at < ?)`, ...range)) {
    if (!runs.has(a.run_id) || (!c.owner && a.user_id !== c.viewer)) continue;
    if (a.kind === "question") add(a.run_id, "asks");
    else writes.add(a.run_id);
  }
  for (const n of runNotices(c, "run")) if (runs.has(n.run_id) && (c.owner || n.user_id === c.viewer)) add(n.run_id, "notifications");
  return { counts, writes, reads, materials };
}

export function yieldSection(c: Ctx): Section {
  const s = section("yield");
  const groups = new Map<string, RunRow[]>();
  const names = new Map<string, string>();
  const runs = new Map<string, RunRow>();
  for (const r of backgroundRuns(c)) {
    runs.set(r.id, r);
    if (!groups.has(r.kind)) {
      groups.set(r.kind, []);
      names.set(r.kind, runTaskLabel(r.kind) ?? KIND_LABEL[r.kind] ?? r.kind);
    }
    groups.get(r.kind)!.push(r);
  }
  if (!runs.size) return s;
  const { counts, writes, reads, materials } = results(c, runs);
  const usage = tokenUsage(c);
  for (const [kind, rows] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
    const row = names.get(kind)!;
    const cell = (key: string, col: string, value: number | null, records: RecordRef[], unit: string) =>
      s.metrics.push(metric(c, `yield:${kind}:${key}`, `${row} · ${col}`, value, records, unit, undefined, { table: "按运行种类", row, col }));
    const quiet = refs(rows.filter(r => r.status === "done" && !counts.has(r.id) && !writes.has(r.id)));
    const reported = rows.filter(r => usage.has(r.id)).map(r => ({ ...refRun(r), value: usage.get(r.id)!.input }));
    cell("runs", "启动", rows.length, refs(rows), "次");
    cell("quiet", "安静结束", quiet.length, quiet, "次");
    cell("ratio", "安静占比", ratio(quiet.length, rows.length), quiet, "%");
    cell("input", "输入", reported.length ? reported.reduce((n, r) => n + r.value, 0) : null, reported, "token");
    cell("coverage", "用量覆盖率", ratio(reported.length, rows.length), reported, "%");
    for (const key of Object.keys(OUTPUT) as Output[]) {
      const records: RecordRef[] = [];
      let total = 0;
      for (const r of rows) {
        const value = counts.get(r.id)?.[key];
        if (value) { records.push({ ...refRun(r), value }); total += value; }
      }
      if (total) cell(key, OUTPUT[key], total, records, "条");
    }
  }
  const repeated = repeatedReads(materials, reads, names);
  s.metrics.push(metric(c, "yield:repeated", "同一批新内容被几类任务读过", repeated.length, repeated, "份"));
  s.notes.push("按运行创建日期统计。做完时没有写入记录、也没发通知，算安静结束。占比和用量覆盖率都以启动次数为分母。",
    "输入只加每次运行最后一次报的分项用量。新记忆只算第一版，事项更新按每次运行改过的事项数，页面按保存次数。",
    "至少两类后台任务读过同一份材料的同一版本才算一份。聊天按重叠的行合并，同一批里每次运行只算一次。");
  return s;
}
