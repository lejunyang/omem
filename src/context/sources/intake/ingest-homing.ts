import type { App } from "../../../core/app.ts";
import { fileSource } from "../filter/share.ts";
import { all, one, run } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { userName } from "../../../core/users.ts";
import { addRunEvent, getRun, runUser } from "../../../kernel/agent/run/runs.ts";
import { canFile, ingestJudges, moveSource, prepareArchive, queueArchive, sourceRoute } from "./archive.ts";
import { archiveEvidenceFor, noteJudged, previousJudgement, visibleEvidence, type Evidence } from "./homing.ts";
import { runSpaceLimit } from "../../../kernel/identity/run-subjects.ts";
import { chatOfSource } from "./chat-copies.ts";
import { memberOfSpace, shareableNote, teamSpacesFor } from "./member-homing.ts";
import { getSource, sourceText } from "../store.ts";

/**
 * Where new material belongs is judged by the 整理 that reads it, in the same reading
 * (docs/v2/loops/archive-routing.md, “整理时一起判断归属”). Material settings and archive rules do not place
 * waits in the batch of the space it landed in; the run is told which ones and the host's evidence
 * for them, and judges each with classify_source before writing anything about it. What it keeps is
 * read on as usual; what it files into another space is not written about here — the host hands it
 * to that space's 整理 with the reasons given.
 *
 * The host holds the order at the tool layer (judgingGate): a write that cites a source still waiting
 * is refused, and so is one that cites a source this run filed elsewhere. What the run did not judge
 * (it failed, was cancelled, or ended without judging) goes to the 归属判断 run and is read here
 * once judged, from the same line; a restart puts the run back with its batch and judges again what
 * is still waiting. A source is never judged by a 归属判断 run and a 整理 both: one waiting in a
 * 归属判断 run is left to it.
 */

export type Judged = { id: string; hash: string; title: string; evidence?: Partial<Evidence>; again?: string; shareable?: true; member?: string; stay?: string; allowed?: string[] };

const inArchiveRun = (app: App, id: string) =>
  !!one(app.db, "select 1 from runs where kind='archive' and status in ('queued','running') and exists(select 1 from json_each(runs.input,'$.sourceIds') where value=?)", id);

/** The 整理 run whose judgement moved this source last: a restart puts that run back with the source still in its batch. */
function movedBy(app: App, id: string): string | undefined {
  const m = one<{ detail: string }>(app.db, "select detail from source_moves where source_id = ? order by id desc limit 1", id);
  return json<{ run?: string }>(m?.detail, {}).run;
}

/** Left to the 归属判断 run, then read by 整理 from `start` (the archive run schedules it, agents/jobs.ts). */
export function deferToArchive(app: App, id: string, start?: number) {
  run(app.db, "update source_routes set ingest=1 where source_id=?", id);
  queueArchive(app, id, start === undefined ? {} : { start });
}

/** Handed to the 整理 of the space it went to, from the line this run would have read it from. */
async function handOver(app: App, runId: string, id: string, start: number, note: string) {
  // The group-copy ledger (sources/chat-copies.ts) took these lines as read by this run: they are the other run's now.
  run(app.db, "update chat_reads set run_id = null where source_id = ? and run_id = ?", id, runId);
  const { scheduleIngest } = await import("../../../kernel/agent/jobs.ts");
  scheduleIngest(app, getSource(app, id).spaceId, [id], note, { from: { [id]: start } });
}

/** What the run is told per source: the parts that say where it belongs, a few of each (the chat's profile is in the task already). */
function compact(e: Evidence): Partial<Evidence> {
  const out: Partial<Evidence> = { ...e };
  delete out.chatProfile;
  if (out.siblings) out.siblings = out.siblings.slice(0, 3);
  if (out.citedBy) out.citedBy = out.citedBy.slice(0, 3).map((c) => ({ ...c, ...(c.pages ? { pages: c.pages.slice(0, 3) } : {}), ...(c.items ? { items: c.items.slice(0, 3) } : {}) }));
  if (out.linkedIn) out.linkedIn = out.linkedIn.slice(0, 3);
  return out;
}

/** The task's part on what waits to be judged, bounded: past the limit a source is listed without its evidence. */
const SECTION_LIMIT = 6000;
export function judgeSection(list: Judged[]) {
  if (!list.length) return "";
  let used = 0;
  const lines = list.map((c) => {
    let line = JSON.stringify(c);
    if (used + line.length > SECTION_LIMIT && c.evidence) line = JSON.stringify({ ...c, evidence: undefined, more: "旁证略，需要时自己 search / read_source" });
    used += line.length;
    return line;
  });
  return `\n\n归属待判断（${list.length} 份）：这几份还没定放在哪个空间。为它写任何东西之前，先按“判断材料归哪个空间”调用 classify_source（留下也要调用）；判到别的空间的，这次不再为它写，宿主交给那个空间的整理，reason 会带过去。evidence 是宿主查到的旁证，聊天的用途和在谈的事见上面的群资料；带 member 的是这位成员个人空间里的文档，只能归到 allowed 里的空间，留下时 space 填 stay${shareableNote(list)}。\n${lines.join("\n")}`;
}

/**
 * At the start of a 整理 run, over the sources it reads: which wait to be judged here. Settings and
 * rules are applied again first (they may have changed since capture, and they win); a source a
 * 归属判断 run already holds is left to it, as is everything when the role in use cannot judge.
 * Records the run's `judge` list (what judgingGate holds writes to) and returns what this run reads.
 */
export async function startJudging(app: App, runId: string, spaceId: string, sourceIds: string[], starts: Record<string, number | undefined>) {
  const keep: string[] = [];
  const candidates: Judged[] = [];
  const filedHere: string[] = [];
  const said: string[] = [];
  const filing = canFile(app);
  const userId = runUser(app, runId);
  for (const id of sourceIds) {
    let s;
    try { s = getSource(app, id); } catch { keep.push(id); continue; }
    // Filed elsewhere by this very run before a restart put it back in the queue: read there, not here.
    if (s.spaceId !== spaceId && movedBy(app, id) === runId) { filedHere.push(id); continue; }
    const route = sourceRoute(app, id);
    if (!route?.pending || s.deletedAt || !filing) { keep.push(id); continue; }
    const start = starts[id] ?? 1;
    try {
      if (inArchiveRun(app, id)) {
        deferToArchive(app, id, start);
        said.push(`材料 ${id} 已在“判断材料归属”里，判断完再整理`);
        continue;
      }
      // Settings may have changed since collection. Deterministic rules still win.
      const p = prepareArchive(app, { ...s, text: sourceText(app, id), archive: true });
      if (p && p.mode !== "fallback") {
        const filed = await fileSource(app, id, p.input.spaceId, p.reason, p.mode, p.ruleId);
        if (p.input.spaceId === spaceId) keep.push(id);
        else {
          await handOver(app, runId, filed.id, start, p.reason);
          said.push(`材料 ${id} 按${p.reason}放到 ${p.input.spaceId}，由那边整理`);
        }
        continue;
      }
      // The same conversation was already judged to stay here.
      if (p?.decided) {
        run(app.db, "update source_routes set pending=0, decision_hash=? where source_id=?", s.hash, id);
        keep.push(id);
        continue;
      }
      if (!ingestJudges(app, spaceId, userId)) {
        deferToArchive(app, id, start);
        said.push(`材料 ${id} 交给“判断材料归属”（这次的整理角色判断不了归属）`);
        continue;
      }
    } catch (e) {
      said.push(`材料 ${id} 暂未判断归属：${(e as Error).message}`);
      keep.push(id);
      continue;
    }
    const again = previousJudgement(app, id);
    // A member's document (sources/member-homing.ts): only into a team space that member may capture into, else it stays.
    const member = memberOfSpace(app, s.spaceId);
    candidates.push({ id, hash: s.hash, title: s.title, ...(again ? { again } : {}), ...(s.meta.captureScope === "shared" ? { shareable: true as const } : {}), ...(member ? { member: userName(app, member), stay: s.spaceId, allowed: teamSpacesFor(app, member) } : {}) });
    keep.push(id);
  }
  if (candidates.length) {
    // The facts the host has on where they belong (sources/homing.ts), for the whole batch at once.
    const spaces = runSpaceLimit(app, runId);
    const evidence = archiveEvidenceFor(app, candidates.map((c) => c.id), { userId, scope: spaces });
    for (const c of candidates) {
      const e = evidence.get(c.id)!;
      if (spaces && c.allowed) c.allowed = c.allowed.filter(space => spaces.includes(space));
      const shown = compact(visibleEvidence(e, spaces));
      if (Object.keys(shown).length) c.evidence = shown;
      noteJudged(app, c.id, e);
    }
  }
  const judge = [...candidates.map((c) => c.id), ...filedHere];
  run(app.db, "update runs set input = json_set(input, '$.judge', json(?)) where id = ?", JSON.stringify(judge), runId);
  if (said.length) addRunEvent(app, runId, "status", { text: said.join("；") });
  if (candidates.length) addRunEvent(app, runId, "status", { text: `${candidates.length} 份材料还没定放在哪个空间，这次整理先判断归属再写` });
  return { keep, candidates, section: judgeSection(candidates) };
}

/** After classify_source filed a source of this 整理 run elsewhere: that space's 整理 reads it, told why. */
export async function judgedAway(app: App, runId: string, id: string, from: string, reason: string, filed: string) {
  const starts = getRun(app, runId).input.sourceStarts as Record<string, number> | undefined;
  // A processed copy has the same lines.
  await handOver(app, runId, filed, starts?.[id] ?? 1, `从 ${from} 归到这里（整理读它时的判断）：${reason}`);
  addRunEvent(app, runId, "status", { text: `材料 ${id} 归到 ${getSource(app, filed).spaceId}，交给那个空间的整理` });
}

/**
 * When a 整理 run ends however it ends: what it judged away was read elsewhere, what it did not judge
 * goes to the 归属判断 run and comes back to 整理 from the same line. Returns the sources this run did
 * not read for (left out of what it records as read).
 */
export function finishJudging(app: App, runId: string, spaceId: string, starts: Record<string, number | undefined>) {
  const judge = json<{ judge?: string[] }>(one<{ input: string }>(app.db, "select input from runs where id = ?", runId)?.input, {}).judge ?? [];
  const notHere = new Set<string>();
  const left: string[] = [];
  for (const id of judge) {
    let s;
    try { s = getSource(app, id); } catch { continue; }
    if (s.deletedAt) continue;
    if (s.spaceId !== spaceId) { notHere.add(id); continue; }
    if (!sourceRoute(app, id)?.pending) continue;
    notHere.add(id);
    run(app.db, "update chat_reads set run_id = null where source_id = ? and run_id = ?", id, runId);
    try {
      deferToArchive(app, id, starts[id] ?? 1);
      left.push(id);
    } catch (e) {
      console.warn(`[omem] 材料 ${id} 没能交给归属判断：${(e as Error).message}`);
    }
  }
  if (left.length) addRunEvent(app, runId, "status", { text: `没判断归属的 ${left.join("、")} 交给“判断材料归属”，判断完再整理` });
  return notHere;
}

/** Sources a call's arguments name: `src:` citations, ids given as they are, and the chats of chat sources (`chat:<id>`, chat_id). */
function named(app: App, args: unknown, judge: string[], byChatId: boolean) {
  const chats = new Map<string, string>();
  for (const r of all<{ id: string; chat: string | null }>(app.db,
    `select id, json_extract(meta, '$.chatId') chat from sources where kind = 'chat' and id in (${judge.map(() => "?").join(",")})`, ...judge)) {
    const chat = r.chat ?? (byChatId && chatOfSource(app, r.id));
    if (chat) chats.set(chat, r.id);
  }
  const out = new Set<string>();
  const visit = (v: unknown) => {
    if (typeof v === "string") {
      for (const m of v.matchAll(/src:([A-Za-z0-9_-]+)/g)) out.add(m[1]);
      if (judge.includes(v)) out.add(v);
      for (const [chat, id] of chats) if (v.includes(chat)) out.add(id);
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === "object") Object.values(v).forEach(visit);
  };
  visit(args);
  return [...out].filter((id) => judge.includes(id));
}

/**
 * Before a write of a 整理 run: refused when it is about a source of the batch still waiting to be
 * judged, or one this run filed into another space. Null when the call may go on.
 */
export function judgingGate(app: App, runId: string, spaceId: string, tool: string, args: unknown): string | null {
  const judge = json<{ judge?: string[] }>(one<{ input: string }>(app.db, "select input from runs where id = ?", runId)?.input, {}).judge;
  if (!judge?.length) return null;
  for (const id of named(app, args, judge, tool === "set_reading_pace")) {
    const s = one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", id);
    if (!s) continue;
    if (s.space_id !== spaceId)
      return `材料 ${id} 已归到空间 ${s.space_id}，由那个空间的整理读它；这次不为它写记忆、事项、整理结果、画像、页面或标注。去掉对它的引用再写其他材料的。`;
    if (sourceRoute(app, id)?.pending)
      return `材料 ${id} 还没判断归属：先用 classify_source 判断它放在哪个空间（留下也要调用），再为它调用 ${tool}。`;
  }
  return null;
}
