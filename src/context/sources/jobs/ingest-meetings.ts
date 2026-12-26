import { seqFilter, seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, run, tx } from "../../../core/db.ts";
import { localStamp, truncate } from "../../../core/util.ts";
import { getRun, ResumeRunAt, runUser, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { runWrites } from "../../../kernel/agent/run/run-writes.ts";
import { classify } from "../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { endedMeetings, type EndedMeeting } from "../run-context.ts";
import { getSource, sourceText, type Source } from "../store.ts";
import { noteNotRead } from "../intake/ingest-result.ts";
import type { Reading } from "./ingest-follow.ts";
import { narrowRun, partOf, putBack, queuedIngest } from "./ingest-queue.ts";
import { appendedText, type IngestInput } from "./ingest-schedule.ts";

/**
 * 一场会只整理一次。会后那轮（lark-meetings.ts startAgent、补到妙记那轮）读过会议记录、记下了结果；同一场会的记录、妙记、纪要和转发到
 * 群里的内容再进精读时，把已经记下的列给它，只补没记到的。会后那轮还没做完时，会议自己的记录先等它。
 */
const MINUTE = 60_000, RECENT = 7 * 86400_000, CHAT_AFTER = 86400_000;
/** 会后那轮多久看一次做完没有，以及最多等多久。 */
const AGAIN = 3 * MINUTE, WAIT = 60 * MINUTE;
const LINES = 12;

const recentMeetings = (app: App) => endedMeetings(app, Date.now() - RECENT);
/** 替这个人做的会后整理，会中旁听的不算。 */
const rounds = (app: App, m: EndedMeeting, userId: string) => all<{ id: string; status: string; created_at: string }>(app.db,
  "select id, status, created_at from runs where lane = ? and kind = 'agent' and user_id = ? and json_extract(input, '$.meetingWindow') is null order by created_at", `meeting:${m.meeting_id}`, userId);

/** 会议自己的那份记录，或它的妙记。 */
const ownRecord = (m: EndedMeeting, s: Source) => s.id === m.source_id || !!m.minutes_token && s.uri === `lark:minutes:${m.minutes_token}`;
/** 开会的群里当天的话、转发的卡片和提到这场会的纪要也算。 */
async function about(app: App, m: EndedMeeting, s: Source, r: Reading, only?: number[]) {
  if (ownRecord(m, s)) return true;
  if (s.kind === "chat" && m.chat_id && s.uri.startsWith(`lark:${m.chat_id}`) && s.updatedAt >= m.started_at && Date.now() - Date.parse(m.ended_at) < CHAT_AFTER) return true;
  const text = s.kind === "chat" ? await appendedText(app, s.id, r.to - r.from + 1, only) : `${s.title}\n${(await sourceText(app, s.id)).slice(0, 2000)}`;
  return [m.minutes_token, m.topic.trim().length >= 4 && m.topic.trim()].some((x) => x && text.includes(x));
}

const CHANGE: Record<string, string> = { decision: "决定", todo: "待办", question: "没定的", deadline: "截止时间" };
/** 这几轮记下的：事项的变化、记忆、事项和页面，只列这次能读的空间里的。 */
async function recorded(app: App, runs: string[], spaces: string[]): Promise<string[]> {
  const changes = !contextActive("items") ? [] : (await all<{ type: string; summary: string; id: string; title: string; kind: string }>(app.db,
    `select c.type, c.summary, i.id, i.title, i.kind from item_changes c join items i on i.id = c.item_id where c.status != 'dismissed'
      and c.run_id in (select value from json_each(?)) and i.space_id in (select value from json_each(?)) order by c.at`, JSON.stringify(runs), JSON.stringify(spaces)))
    .filter((c) => !classify("items", c).length);
  const noted = new Set(changes.map((c) => c.id));
  const writes = (await seqFlatMap(runs, async (id) => runWrites(app, await getRun(app, id)))).flatMap((w) => {
    const t = w.target;
    if (!t || !w.space || !spaces.includes(w.space)) return [];
    if (t.kind === "memory" && contextActive("memory")) return `记忆 mem:${t.id}：${w.label}`;
    if (t.kind === "item" && contextActive("items") && !noted.has(t.id)) return `事项 ${t.id}「${w.label}」`;
    return t.kind === "page" && contextActive("pages") ? `页面 [[${t.slug}]]` : [];
  });
  return [...changes.map((c) => `${CHANGE[c.type] ?? "进展"}：${truncate(c.summary, 120)}（记在事项 ${c.id}「${truncate(c.title, 40)}」）`), ...writes];
}

/** 写进精读任务的一段：这批材料里哪几份说的是已经整理过的会，记下了什么。没有就是空的。 */
export async function meetingsDone(app: App, reading: Reading[], userId: string, spaces: string[], copyLines?: Record<string, number[]>): Promise<string> {
  const sources = await seqMap(reading, async (r) => ({ r, s: await getSource(app, r.sourceId) }));
  const parts = await seqFlatMap(await recentMeetings(app), async (m) => {
    const runs = (await rounds(app, m, userId)).filter((x) => x.status === "done").map((x) => x.id);
    const ids = runs.length ? (await seqFilter(sources, ({ r, s }) => about(app, m, s, r, copyLines?.[s.id]))).map(({ s }) => s.id) : [];
    if (!ids.length) return [];
    const kept = await recorded(app, runs, spaces);
    return [`- 会议「${m.topic || "无标题"}」（${localStamp(m.started_at, app.config.timezone, { short: true })}），见材料 ${ids.join("、")}：${kept.length ? "已经记下" : "整理过，没有记下什么"}`,
      ...kept.slice(0, LINES).map((x) => `  - ${x}`), ...(kept.length > LINES ? [`  - 另有 ${kept.length - LINES} 条`] : [])];
  });
  return parts.length ? `\n\n下面的会结束后已经整理过一遍。这批里它们的记录、妙记、纪要和转发的内容，先对照已经记下的，只补没记到的，不重复记，也不为它们 notify；和会无关的内容照常处理。\n${parts.join("\n")}` : "";
}

/** 会后那轮还没做完时，会议自己的记录先不读，别的照常。整批都是、又没有别的批次等着时，由这次运行接着等。 */
export async function waitForMeetings(ctx: RunContext) {
  const { app, run: job } = ctx, at = Date.now(), userId = await runUser(app, job.id);
  const input = (await getRun(app, job.id)).input as IngestInput;
  const busy = await seqFilter(await recentMeetings(app), async (m) => (await rounds(app, m, userId)).some((r) => ["queued", "running"].includes(r.status) && at - Date.parse(r.created_at) < WAIT));
  if (!busy.length) return false;
  const ids = await seqFilter(input.sourceIds, async (id) => { try { const s = await getSource(app, id); return busy.some((m) => ownRecord(m, s)); } catch { return false; } });
  if (!ids.length) return false;
  const all_ = ids.length === input.sourceIds.length;
  const again = await tx(app.db, async () => {
    await noteNotRead(app, job, ids, "merged");
    if (all_ && !await queuedIngest(app, job.spaceId!, userId)) return !!await run(app.db, "update runs set started_at = null where id = ?", job.id);
    await putBack(app, { id: job.id, spaceId: job.spaceId!, userId }, partOf(input, ids), new Date(at + AGAIN).toISOString());
    if (!all_) await narrowRun(app, job.id, partOf(input, input.sourceIds.filter((id) => !ids.includes(id))));
    return false;
  });
  ctx.event("status", { text: `${ids.length} 份会议记录等会后整理做完再读，免得同一场会记两遍` });
  if (again) throw new ResumeRunAt(at + AGAIN);
  return all_;
}
