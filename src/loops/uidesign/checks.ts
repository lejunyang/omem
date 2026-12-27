/**
 * Interface checks kept as records (docs/v2/loops/ui-design.md §8.5): one row per check — a source check of
 * a coding task or a run (`uidesign_lint`), a page check of a probe (`uidesign_check`), later a
 * comparison against a baseline — and its findings beside it, each with a status people change in
 * batches (open / fixed / ignored, with a note).
 *
 * A check's `target` says what was checked (`task:<work>:T<n>`, `run:<id>`, a page address with its
 * scene). Checking the same target again carries each ignored finding's status and note over, matched
 * by its finding id, else by what it is (rule, file or node, the value written, the value expected):
 * a source finding's id holds its line, which moves as code is edited above it. Nobody handles the
 * same finding twice.
 *
 * Everything here is scoped by space: a list keeps to the spaces a person may read, a status change
 * needs that the finding's space is readable. “忽略并记成例外” does not touch the spec: it makes a
 * proposal (spec-proposals.ts) a person with `uidesign.spec.edit` accepts or not.
 */
import { seqFlatMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, tx } from "../../core/db.ts";
import { HttpError, newId, now, truncate } from "../../core/util.ts";
import { readProbe } from "./probe/store.ts";
import { proposeSpecChange } from "./spec-proposals.ts";
import { spaceSpecs, specChain } from "./spec.ts";
import type { Finding, FindingLevel, ProbeNode, RuleId } from "./types.ts";

export type CheckKind = "source" | "page" | "compare";
/**
 * clean: no open finding; warned: only warnings (or `design`) open; errors: open errors (nothing held
 * up by them); blocked: a task's finish_task was refused for its errors; released: let through after
 * being held up three times in a row; unchecked: the spec did not read, nothing was checked.
 */
export type CheckOutcome = "clean" | "warned" | "errors" | "blocked" | "released" | "unchecked";
export type FindingStatus = Finding["status"];
export type CheckSummary = { error: number; warn: number; design: number; ignored: number; files?: number; nodes?: number; note?: string };

export type UiCheck = {
  id: string;
  spaceId: string;
  runId: string | null;
  /** The delegation (its first run) a task's or a coding run's check belongs to. */
  workId: string | null;
  taskSeq: number | null;
  kind: CheckKind;
  target: string;
  scene: string | null;
  spec: string | null;
  probeId: string | null;
  /** A comparison: what the page was compared against (`figma:<file>:<node>`, `proto:<id>:<version>:<scene>`, `probe:<id>`) and that baseline's probe. */
  baseline: string | null;
  baselineProbeId: string | null;
  outcome: CheckOutcome;
  summary: CheckSummary;
  createdBy: string;
  createdAt: string;
};
/** A finding as kept: `id` is the row's own (what a status change names), `findingId` the checker's. */
export type StoredFinding = Omit<Finding, "id"> & {
  id: string; findingId: string; check: string; spaceId: string; statusBy: string | null; statusAt: string | null; updatedAt: string;
};

type CheckRow = {
  id: string; space_id: string; run_id: string | null; work_id: string | null; task_seq: number | null; kind: CheckKind; target: string; scene: string | null;
  spec: string | null; probe_id: string | null; outcome: CheckOutcome; summary: string; created_by: string; created_at: string;
  baseline?: string | null; baseline_probe_id?: string | null;
};
type FindingRow = {
  id: string; check_id: string; space_id: string; finding_id: string; rule: string; layer: Finding["layer"]; level: FindingLevel; node: string | null; file: string | null;
  line: number | null; expected: string | null; actual: string | null; delta: number | null; fix: string | null; shot: string | null; status: FindingStatus; note: string | null;
  status_by: string | null; status_at: string | null; updated_at: string;
};

const toCheck = (r: CheckRow): UiCheck => ({
  id: r.id, spaceId: r.space_id, runId: r.run_id, workId: r.work_id, taskSeq: r.task_seq, kind: r.kind, target: r.target, scene: r.scene,
  spec: r.spec, probeId: r.probe_id, baseline: r.baseline ?? null, baselineProbeId: r.baseline_probe_id ?? null, outcome: r.outcome, summary: JSON.parse(r.summary) as CheckSummary, createdBy: r.created_by, createdAt: r.created_at,
});
const toFinding = (r: FindingRow): StoredFinding => {
  const f: StoredFinding = {
    id: r.id, findingId: r.finding_id, check: r.check_id, spaceId: r.space_id, rule: r.rule, layer: r.layer, level: r.level, status: r.status,
    statusBy: r.status_by, statusAt: r.status_at, updatedAt: r.updated_at,
  };
  if (r.node !== null) f.node = r.node;
  if (r.file !== null) f.file = r.file;
  if (r.line !== null) f.line = r.line;
  if (r.expected !== null) f.expected = r.expected;
  if (r.actual !== null) f.actual = r.actual;
  if (r.delta !== null) f.delta = r.delta;
  if (r.fix !== null) f.fix = r.fix;
  if (r.shot !== null) f.shot = r.shot;
  if (r.note !== null) f.note = r.note;
  return f;
};

/** What a finding is, apart from where its line went: the same problem found again. */
const sameness = (f: Pick<Finding, "rule" | "file" | "node" | "actual" | "expected">) => [f.rule, f.file ?? "", f.node ?? "", f.actual ?? "", f.expected ?? ""].join("\u0001");

/** The last check of a target (of this kind) that checked something (not one whose spec did not read), or null. */
export async function lastCheckOf(app: App, spaceId: string, target: string, kind: CheckKind): Promise<UiCheck | null> {
  const r = await one<CheckRow>(app.db, "select * from uidesign_checks where target = ? and space_id = ? and kind = ? and outcome <> 'unchecked' order by created_at desc, id desc limit 1", target, spaceId, kind);
  return r ? toCheck(r) : null;
}

/**
 * Findings with what people decided on the target's last check carried over: an ignored one stays
 * ignored (its note too). A fixed one that is found again is open: it was not fixed.
 */
export async function carryStatus(app: App, spaceId: string, target: string, kind: CheckKind, findings: Finding[]): Promise<Finding[]> {
  if (!findings.length) return findings;
  const last = await lastCheckOf(app, spaceId, target, kind);
  if (!last) return findings;
  const before = await all<FindingRow>(app.db, "select * from uidesign_findings where check_id = ? and status = 'ignored' limit 5000", last.id);
  if (!before.length) return findings;
  const byId = new Map(before.map((r) => [r.finding_id, r]));
  const byWhat = new Map<string, FindingRow[]>();
  for (const r of before) {
    const key = sameness(toFinding(r));
    byWhat.set(key, [...byWhat.get(key) ?? [], r]);
  }
  const used = new Set<string>();
  return findings.map((f) => {
    let hit = byId.get(f.id);
    if (hit && used.has(hit.id)) hit = undefined;
    if (!hit) hit = (byWhat.get(sameness(f)) ?? []).find((r) => !used.has(r.id));
    if (!hit) return f;
    used.add(hit.id);
    return { ...f, status: "ignored", ...(hit.note ? { note: hit.note } : {}) };
  });
}

export function summarize(findings: Finding[], extra: Omit<CheckSummary, "error" | "warn" | "design" | "ignored"> = {}): CheckSummary {
  const open = findings.filter((f) => f.status === "open");
  return {
    error: open.filter((f) => f.level === "error").length,
    warn: open.filter((f) => f.level === "warn").length,
    design: open.filter((f) => f.level === "design").length,
    ignored: findings.filter((f) => f.status === "ignored").length,
    ...extra,
  };
}

export type NewCheck = {
  spaceId: string; runId: string | null; workId?: string | null; taskSeq?: number | null; kind: CheckKind; target: string; scene?: string | null;
  spec?: string | null; probeId?: string | null; baseline?: string | null; baselineProbeId?: string | null; outcome: CheckOutcome; findings: Finding[]; summary?: Omit<CheckSummary, "error" | "warn" | "design" | "ignored">; by: string;
};

/** At most this many findings are kept per check (the rest are counted, not stored). */
const MAX_KEPT = 2000;

/** Keep one check and its findings (statuses as given: call carryStatus first). */
export async function recordCheck(app: App, c: NewCheck): Promise<UiCheck> {
  const id = newId("uck");
  const at = now();
  const kept = c.findings.slice(0, MAX_KEPT);
  const summary = summarize(c.findings, { ...c.summary, ...(c.findings.length > MAX_KEPT ? { note: `${c.summary?.note ? `${c.summary.note}；` : ""}只存了前 ${MAX_KEPT} 条问题，共 ${c.findings.length} 条` } : {}) });
  await tx(app.db, async () => {
    await run(app.db, `insert into uidesign_checks(id,space_id,run_id,work_id,task_seq,kind,target,scene,spec,probe_id,baseline,baseline_probe_id,outcome,summary,created_by,created_at)
      values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, c.spaceId, c.runId, c.workId ?? null, c.taskSeq ?? null, c.kind, c.target, c.scene ?? null, c.spec ?? null,
    c.probeId ?? null, c.baseline ?? null, c.baselineProbeId ?? null, c.outcome, JSON.stringify(summary), c.by, at);
    for (const f of kept) {
      await run(app.db, `insert into uidesign_findings(id,check_id,space_id,finding_id,rule,layer,level,node,file,line,expected,actual,delta,fix,shot,status,note,status_by,status_at,updated_at)
        values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,null,null,?)`, newId("ufd"), id, c.spaceId, f.id, f.rule, f.layer, f.level, f.node ?? null, f.file ?? null, f.line ?? null,
      f.expected ?? null, f.actual ?? null, f.delta ?? null, f.fix ?? null, f.shot ?? null, f.status, f.note ?? null, at);
    }
  });
  await app.emit({ type: "changed", entity: "uidesign-check", id, spaceId: c.spaceId });
  return getCheck(app, id);
}

export async function getCheck(app: App, id: string): Promise<UiCheck> {
  const r = await one<CheckRow>(app.db, "select * from uidesign_checks where id = ?", id);
  if (!r) throw new HttpError(404, `没有这次检查：${id}`);
  return toCheck(r);
}

/** A check a person (their readable spaces, null: all) may see; 404 otherwise. */
export async function readCheck(app: App, spaces: string[] | null, id: string): Promise<UiCheck> {
  const c = await getCheck(app, id);
  if (spaces && !spaces.includes(c.spaceId)) throw new HttpError(404, `没有这次检查：${id}`);
  return c;
}

export type CheckQuery = { space?: string; work?: string; run?: string; target?: string; kind?: CheckKind; limit?: number };

/** Apply all filters, including the readable spaces, before limiting the newest checks. */
export async function listChecks(app: App, spaces: string[] | null, q: CheckQuery = {}): Promise<UiCheck[]> {
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
  if (q.space && spaces && !spaces.includes(q.space)) throw new HttpError(403, "不能看这个空间");
  const args = [q.run ?? "", q.run ?? "", q.kind ?? "", q.kind ?? "", limit];
  // Keep the leading comparison on a column with an index, including for a single space.
  const read = (space = "") => {
    if (q.work) return all<CheckRow>(app.db, `select * from uidesign_checks where work_id = ?
      and (? = '' or target = ?) and (? = '' or space_id = ?) and (? = '' or run_id = ?) and (? = '' or kind = ?)
      order by created_at desc, id desc limit ?`, q.work, q.target ?? "", q.target ?? "", space, space, ...args);
    if (q.target) return all<CheckRow>(app.db, `select * from uidesign_checks where target = ?
      and (? = '' or space_id = ?) and (? = '' or run_id = ?) and (? = '' or kind = ?)
      order by created_at desc, id desc limit ?`, q.target, space, space, ...args);
    if (space) return all<CheckRow>(app.db, `select * from uidesign_checks where space_id = ?
      and (? = '' or run_id = ?) and (? = '' or kind = ?) order by created_at desc, id desc limit ?`, space, ...args);
    return all<CheckRow>(app.db, `select * from uidesign_checks where (? = '' or run_id = ?) and (? = '' or kind = ?)
      order by created_at desc, id desc limit ?`, ...args);
  };
  if (q.space || !spaces) return (await read(q.space)).map(toCheck);
  const rows = await seqFlatMap(spaces, read);
  return rows.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)).slice(0, limit).map(toCheck);
}

const LEVEL_ORDER: Record<FindingLevel, number> = { error: 0, warn: 1, design: 2 };
const byLevel = (a: StoredFinding, b: StoredFinding) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0) || a.rule.localeCompare(b.rule);

/** The findings of one check, errors first. */
export async function checkFindings(app: App, checkId: string, status?: FindingStatus): Promise<StoredFinding[]> {
  return (await all<FindingRow>(app.db, "select * from uidesign_findings where check_id = ? and (? is null or status = ?) limit 5000", checkId, status ?? null, status ?? null)).map(toFinding).sort(byLevel);
}

/** Findings by status across the readable spaces (newest change first). */
export async function listFindings(app: App, spaces: string[] | null, q: { space?: string; status?: FindingStatus; limit?: number } = {}): Promise<StoredFinding[]> {
  const limit = Math.min(Math.max(q.limit ?? 100, 1), 500);
  if (q.space && spaces && !spaces.includes(q.space)) throw new HttpError(403, "不能看这个空间");
  const status = q.status ?? "open";
  const inSpace = (s: string) => all<FindingRow>(app.db, "select * from uidesign_findings where space_id = ? and status = ? order by updated_at desc limit ?", s, status, limit);
  const rows = q.space ? await inSpace(q.space) : spaces ? await seqFlatMap(spaces, inSpace) : await all<FindingRow>(app.db, "select * from uidesign_findings where status = ? order by updated_at desc limit ?", status, limit);
  return rows.sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, limit).map(toFinding);
}

export type FindingUpdate = { id: string; status: FindingStatus; note?: string; exception?: boolean };
export type UpdateResult = { id: string; status: FindingStatus; proposal?: string; error?: string };

const RULE_IDS = new Set<RuleId>(["token-color", "spacing-scale", "font-scale", "raw-control", "component-override", "text-overflow", "contrast", "pattern-consistency"]);

/** The exception a finding would be in the spec: its rule, where (file, or the page and the node's selector), why, who, when. */
function exceptionOf(app: App, f: StoredFinding, c: UiCheck, reason: string, by: string) {
  if (!RULE_IDS.has(f.rule as RuleId)) throw new HttpError(400, `${f.rule} 不是规范里的规则，记不成例外`);
  const where: { file?: string; page?: string; selector?: string } = {};
  if (f.file) where.file = f.file;
  if (c.kind !== "source") {
    // Only a real address has a page path: a prototype's target (`proto:<id>#scene=…`) parses as a URL too.
    if (c.target.startsWith("http://") || c.target.startsWith("https://")) {
      try {
        where.page = new URL(c.target).pathname;
      } catch {
        // Not an address after all: the selector alone.
      }
    }
    // A page or comparison finding names its node by the selector (ProbeNode.sel): the exception is for
    // that node, never for the whole page because the node could not be looked up.
    if (f.node) where.selector = f.node;
    else if (where.page) throw new HttpError(400, "这条问题没有指到页面上的元素，记成例外会放过整页：请在规范里手写范围");
  }
  if (!where.file && !where.page && !where.selector) throw new HttpError(400, "这条问题没有文件、页面或节点，记不成例外");
  // The day as people here read it (the configured time zone), not the UTC date.
  return { rule: f.rule as RuleId, ...where, reason, by, at: new Date().toLocaleDateString("sv-SE", { timeZone: app.config.timezone }) };
}

/**
 * Change findings' status (open / fixed / ignored, with a note). The finding's space must be readable
 * by the caller (`spaces`, null: all). `exception`: ignored and proposed to the spec as an exception
 * (needs a note: the reason); the proposal waits for someone with `uidesign.spec.edit`.
 */
export async function updateFindings(app: App, by: { userId: string; runId: string | null; conversationId: string | null }, spaces: string[] | null, updates: FindingUpdate[]): Promise<UpdateResult[]> {
  const at = now();
  const out: UpdateResult[] = [];
  const touched = new Set<string>();
  for (const u of updates) {
    const r = await one<FindingRow>(app.db, "select * from uidesign_findings where id = ?", u.id);
    if (!r || (spaces && !spaces.includes(r.space_id))) {
      out.push({ id: u.id, status: "open", error: "没有这条问题" });
      continue;
    }
    if (u.exception && u.status !== "ignored") {
      out.push({ id: u.id, status: r.status, error: "记成例外时 status 要是 ignored" });
      continue;
    }
    const note = u.note?.trim() || null;
    let proposal: string | undefined;
    if (u.exception) {
      if (!note) {
        out.push({ id: u.id, status: r.status, error: "记成例外要写 note：为什么这里可以不按规则" });
        continue;
      }
      try {
        const c = await getCheck(app, r.check_id);
        const value = exceptionOf(app, toFinding(r), c, note, by.userId);
        // The spec the check used, when it used one (a page check, a source check of one spec); a source
        // check over several (comma-joined) leaves it to the finding's file (spec-proposals.ts).
        // A spec the space no longer uses is left out too: then the default one, as before.
        const single = c.spec && !c.spec.includes(",") ? c.spec : undefined;
        const used = single && (await spaceSpecs(app, r.space_id)).some((s) => specChain(app, s.name).includes(single)) ? single : undefined;
        proposal = (await proposeSpecChange(app, { space: r.space_id, ...(used ? { spec: used } : {}), change: { kind: "exception", reason: note, evidence: [`uidesign-check:${c.id}`], value } }, by)).id;
      } catch (e) {
        out.push({ id: u.id, status: r.status, error: `没能提议例外：${(e as Error).message}` });
        continue;
      }
    }
    await run(app.db, "update uidesign_findings set status = ?, note = coalesce(?, note), status_by = ?, status_at = ?, updated_at = ? where id = ?", u.status, note, by.userId, at, at, u.id);
    touched.add(r.check_id);
    out.push({ id: u.id, status: u.status, ...(proposal ? { proposal } : {}) });
  }
  for (const id of touched) {
    // Keep the check's counts in step with what is still open.
    const c = await getCheck(app, id);
    const rows = await all<FindingRow>(app.db, "select * from uidesign_findings where check_id = ? limit 5000", id);
    const { files, nodes, note } = c.summary;
    const summary = summarize(rows.map((x) => ({ ...toFinding(x), id: x.finding_id })), { ...(files !== undefined ? { files } : {}), ...(nodes !== undefined ? { nodes } : {}), ...(note ? { note } : {}) });
    await run(app.db, "update uidesign_checks set summary = ? where id = ?", JSON.stringify(summary), id);
    await app.emit({ type: "changed", entity: "uidesign-check", id, spaceId: c.spaceId });
  }
  return out;
}

const WORD: Record<FindingLevel, string> = { error: "错", warn: "提醒", design: "规范" };
const OUTCOME_WORD: Record<CheckOutcome, string> = { clean: "没有问题", warned: "只有提醒", errors: "有错误", blocked: "有错误，任务没算完成", released: "有错误，连续挡了三次后放行", unchecked: "没有检查" };

/** A check in a few lines: counts, then the findings given (errors first; callers pass the open ones), at most `perRule` of a rule. */
export function checkText(c: UiCheck, findings: StoredFinding[], opts: { perRule?: number; max?: number } = {}): string {
  const perRule = opts.perRule ?? 5;
  const max = opts.max ?? 60;
  const s = c.summary;
  const head = `检查 ${c.id}（${c.kind === "source" ? "源码" : c.kind === "page" ? "页面" : "对照"}，${truncate(c.target, 120)}${c.scene ? `，场景 ${c.scene}` : ""}${c.baseline ? `，基准 ${truncate(c.baseline, 120)}` : ""}${c.spec ? `，规范 ${c.spec}` : ""}）：${OUTCOME_WORD[c.outcome]}。待处理：错误 ${s.error}，提醒 ${s.warn}${s.design ? `，规范要改 ${s.design}` : ""}${s.ignored ? `；已忽略 ${s.ignored}` : ""}。${s.note ? s.note : ""}`;
  const open = findings;
  if (!open.length) return head;
  const lines = [head, ""];
  const shown = new Map<string, number>();
  const hidden = new Map<string, number>();
  let n = 0;
  for (const f of open) {
    const k = shown.get(f.rule) ?? 0;
    if (k >= perRule || n >= max) {
      hidden.set(f.rule, (hidden.get(f.rule) ?? 0) + 1);
      continue;
    }
    shown.set(f.rule, k + 1);
    n++;
    const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : f.node ? `节点 ${f.node}` : "";
    lines.push(`- [${f.id}] ${WORD[f.level]} ${f.rule} ${where} ${f.actual ?? ""} → ${f.fix ?? f.expected ?? ""}${f.status !== "open" ? `（${f.status === "fixed" ? "已改" : "已忽略"}${f.note ? `：${f.note}` : ""}）` : ""}`.replace(/\s+$/, ""));
  }
  for (const [rule, k] of hidden) lines.push(`- 另有 ${k} 处 ${rule}`);
  return lines.join("\n");
}
