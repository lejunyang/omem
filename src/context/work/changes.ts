import { seqFilter, seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { json, localStamp, truncate } from "../../core/util.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { capabilityAccess } from "../../kernel/identity/capabilities.ts";
import { can, isOwner } from "../../kernel/identity/permissions.ts";
import { readableSourceQuery, sourceVisible } from "../../kernel/identity/visibility.ts";
import { hiddenPrivate, privateFilter } from "../../kernel/identity/visibility/private.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { listCodeWorks } from "../../loops/coding/tasks/code-works.ts";
import { flaggedMetrics } from "../metrics/flagged.ts";
import { levelSql } from "../sources/intake/attention.ts";

/**
 * 一段时间里工作上变了什么，由宿主从各张表里直接算，不经模型（docs/v2/context/work-state.md“共用的变化清单”）。
 * 工作近况、每日简报、周报和巡检都从这里取：查询和口径共用，结果不共用，每次按为谁做、哪些空间现算。
 *
 * 按 (时间, 标识) 排，窗口 [since, until)。一页放不下时 `next` 是下一页的起点；同一毫秒的几条不会断在两页之间丢掉。
 */
export type WorkChangeKind =
  /** 事项新建、完成，状态、截止、负责人、在等谁变了，时间线上的新进展。 */
  | "item"
  /** 流程阶段完成、跳过、卡住、等本人同意。 */
  | "flow"
  /** 开了会；会后小结出来了。 */
  | "meeting"
  /** 指标越过门槛。 */
  | "metric"
  /** 编码交办和评审走到哪了，含合并。 */
  | "code"
  /** 文档、笔记、网页；聊天；其余材料（工作文件、动态等）。 */
  | "doc" | "chat" | "record";
export type Cursor = { at: string; id: string };
export type WorkChange = Cursor & {
  kind: WorkChangeKind;
  /** 说的是哪一个：事项、会议、指标、交办或材料的 id。 */
  about: string;
  title: string;
  /** 变了什么，一句话。 */
  text: string;
  /** 出处。 */
  refs: string[];
  /** 事项现在的种类和状态。 */
  state?: string;
  /** 记下它的那次运行：看过一遍的运行自己写的，下次不算新的变化。 */
  runId?: string | null;
  source?: { id: string; space_id: string; uri: string; title: string; kind: string; updated_at: string; hash: string };
};
export type ChangeQuery = {
  /** 为谁：只列这个人的事项和交办，材料、会议和指标按他能看到的来。 */
  userId: string;
  spaces: string[];
  since: string;
  /** 不给就到现在。 */
  until?: string;
  after?: Cursor;
  limit: number;
  kinds: readonly WorkChangeKind[];
  /** 只有本人自己看得到结果时才带“仅私下”的内容。 */
  alone: boolean;
  /** 多于 `limit` 时留最近的几条，不分页。 */
  newest?: boolean;
  /** 不算夜里从对应的知识库补读进来的旧页面。 */
  skipBacklog?: boolean;
  /** 只要和这几件事项有关的（事项自己的、流程、挂着的指标、为它做的编码），共同的线下面别人的事项也在内；哪些能看由调用方定好。 */
  items?: string[];
};

export const STAGE_WORDS: Record<string, string> = { pending: "未开始", gated: "等本人同意", doing: "进行中", blocked: "卡住", done: "完成", skipped: "跳过", stale: "要复核" };
export const changeKinds = { work: ["item", "flow", "meeting", "metric", "code"], materials: ["doc", "chat", "record"] } as const satisfies Record<string, readonly WorkChangeKind[]>;

const order = (a: Cursor, b: Cursor) => (a.at === b.at ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.at < b.at ? -1 : 1);
const until = (q: ChangeQuery) => q.until ?? "9999";

/** 这一页从哪一刻取起。同一刻里已经给过的，由 workChanges 按标识去掉。 */
const from = (q: ChangeQuery) => q.after?.at ?? q.since;

type ItemRow = { at: string; id: string; item_id: string; space_id: string; visibility: string; title: string; state: string; run_id?: string | null };
/** 哪些事项：点名的几件，否则是这个人自己的。 */
const whose = (q: ChangeQuery) => q.items ? { sql: `i.id in (${q.items.map(() => "?").join(",")})`, args: q.items } : { sql: "i.user_id = ?", args: [q.userId] };
/** 事项的变化里这个人能看的。自己的事项一直能看，不要求能看空间里别人的。 */
async function ownItems(app: App, q: ChangeQuery) {
  const own = (await capabilityAccess(app, q.userId)).range("items.view", true), spaces = new Set(own ? q.spaces.filter((s) => own.includes(s)) : q.spaces);
  const hidden = q.alone ? await hiddenPrivate(app, q.userId, "item") : null;
  return (r: ItemRow) => spaces.has(r.space_id) && (hidden ? !hidden.has(r.item_id) : r.visibility !== "private");
}

async function itemChanges(app: App, q: ChangeQuery): Promise<WorkChange[]> {
  type Row = ItemRow & { text: string; refs: string };
  const who = whose(q);
  return [
    ...await all<Row>(app.db, `select e.at, 'event:' || e.id id, e.item_id, i.space_id, i.visibility, i.title, i.kind || '/' || i.status state, e.text, e.source_refs refs, e.run_id from items i join item_events e on e.item_id = i.id
      where ${who.sql} and i.status != 'candidate' and e.kind in ('created','status','note','updated','stage','decision') and e.at >= ? and e.at < ?`, ...who.args, from(q), until(q)),
    // 流程阶段和指标另有自己的一类。
    ...await all<Row>(app.db, `select c.at, 'change:' || c.id id, c.item_id, i.space_id, i.visibility, i.title, i.kind || '/' || i.status state, c.summary text, c.refs, c.run_id from items i join item_changes c on c.item_id = i.id
      where ${who.sql} and i.status != 'candidate' and c.noise = 0 and c.origin not in ('flow','metric') and c.at >= ? and c.at < ?`, ...who.args, from(q), until(q)),
    // 改了却没记到时间线上的（换了上级、延长观察）。
    ...await all<Row>(app.db, `select i.updated_at at, 'item:' || i.id id, i.id item_id, i.space_id, i.visibility, i.title, i.kind || '/' || i.status state, '有更新' text, i.source_refs refs from items i
      where ${who.sql} and i.status != 'candidate' and i.updated_at >= ? and i.updated_at < ? and not exists (select 1 from item_events e where e.item_id = i.id and e.at >= ? and e.at < ?)
        and not exists (select 1 from item_changes c where c.item_id = i.id and c.at >= ? and c.at < ?)`, ...who.args, from(q), until(q), q.since, until(q), q.since, until(q)),
  ].filter(await ownItems(app, q)).map((r) => ({ at: r.at, id: r.id, kind: "item", about: r.item_id, title: r.title, text: r.text, refs: json<string[]>(r.refs, []), state: r.state, runId: r.run_id }));
}

async function flowChanges(app: App, q: ChangeQuery): Promise<WorkChange[]> {
  const who = whose(q);
  const rows = await all<ItemRow & { stage_id: string; to_state: string; note: string; refs: string; definition: string | null }>(app.db,
    `select l.at, 'stage:' || l.id id, l.item_id, i.space_id, i.visibility, i.title, i.kind || '/' || i.status state, l.stage_id, l.to_state, l.note, l.refs, l.run_id, f.definition
     from items i join item_stage_log l on l.item_id = i.id left join item_flows f on f.item_id = i.id
     where ${who.sql} and i.status != 'candidate' and l.to_state in ('done','skipped','blocked','gated') and l.at >= ? and l.at < ?`, ...who.args, from(q), until(q));
  return rows.filter(await ownItems(app, q)).map((r) => {
    const name = json<{ stages?: { id: string; name?: string }[] }>(r.definition ?? "{}", {}).stages?.find((s) => s.id === r.stage_id)?.name ?? r.stage_id;
    return { at: r.at, id: r.id, kind: "flow", about: r.item_id, title: r.title, state: r.state, refs: json<string[]>(r.refs, []), runId: r.run_id,
      text: `${name} ${STAGE_WORDS[r.to_state]}${r.to_state === "blocked" && r.note ? `（${truncate(r.note.replace(/\s+/g, " "), 60)}）` : ""}` };
  });
}

async function meetingChanges(app: App, q: ChangeQuery): Promise<WorkChange[]> {
  type Row = { at: string; id: string; meeting_id: string; topic: string; source_id: string | null; space_id: string | null; visibility: string | null; text: string };
  const rows = [
    ...await all<Row>(app.db, `select m.started_at at, 'meeting:' || m.meeting_id id, m.meeting_id, m.topic, m.source_id, s.space_id, s.visibility, '开了会' text
      from lark_meetings m left join sources s on s.id = m.source_id and s.deleted_at is null where m.started_at >= ? and m.started_at < ?`, from(q), until(q)),
    ...await all<Row>(app.db, `select r.finished_at at, 'summary:' || r.id id, m.meeting_id, m.topic, m.source_id, s.space_id, s.visibility, json_extract(r.output, '$.answer') text
      from lark_meetings m cross join runs r left join sources s on s.id = m.source_id and s.deleted_at is null
      where r.lane = 'meeting:' || m.meeting_id and m.started_at >= ? and r.status = 'done' and r.finished_at >= ? and r.finished_at < ?
        and json_extract(r.input, '$.meetingWindow') is null and json_extract(r.output, '$.answer') is not null`, new Date(Date.parse(q.since) - 7 * 86400_000).toISOString(), from(q), until(q)),
  ];
  // 会议是用本机主人的账号采来的：别人只看得到他能读的那几份记录。
  const mine = q.userId === (await hostAccount(app)).userId;
  return (await seqFilter(rows, async (r) => (q.alone || r.visibility !== "private") && (mine || !!r.space_id && q.spaces.includes(r.space_id) && await sourceVisible(app, q.userId, r.source_id!) === true)))
    .map((r) => ({ at: r.at, id: r.id, kind: "meeting", about: r.meeting_id, title: r.topic || "无标题", text: r.id.startsWith("summary:") ? `会后小结：${r.text}` : r.text, refs: r.source_id ? [`src:${r.source_id}`] : [] }));
}

const metricChanges = async (app: App, q: ChangeQuery): Promise<WorkChange[]> =>
  (await flaggedMetrics(app, q.since, { until: q.until, spaces: await seqFilter(q.spaces, (s) => can(app, q.userId, "metrics.view", s)) }))
    .filter((f) => !q.items || !!f.metric.itemId && q.items.includes(f.metric.itemId))
    .map((f) => ({ at: f.at, id: `metric:${f.metric.id}:${f.dims}`, kind: "metric", about: f.metric.id, title: f.metric.name, text: f.line.slice(2), refs: [] }));

/** 一件交办只算最近一次：再动了就挪到新的时间上。 */
const codeChanges = async (app: App, q: ChangeQuery): Promise<WorkChange[]> =>
  (await listCodeWorks(app, { forUserId: q.userId, ended: true, limit: 500, changedSince: q.since }))
    .filter((w) => w.updatedAt >= q.since && w.updatedAt < until(q) && (!w.spaceId || q.spaces.includes(w.spaceId)) && (!q.items || !!w.item && q.items.includes(w.item.id)))
    .map((w) => ({
      at: w.updatedAt, id: `work:${w.rootId}`, kind: "code", about: w.rootId, title: w.title, refs: [`run:${w.latestId}`],
      text: `${w.branchReview ? "（评审分支）" : ""}${w.repos.length ? ` ${w.repos.map((r) => `${r.space}${r.branch ? `@${r.branch}` : ""}`).join("、")}` : ""}：${w.stage.text}${w.now ? `，${truncate(w.now, 60)}` : ""}${w.item ? `；事项 ${w.item.id}` : ""}`,
    }));

const KIND_SQL = { chat: "s.kind = 'chat'", doc: "s.kind in ('doc','note','web')", record: "s.kind not in ('chat','doc','note','web','code','conversation')" };
async function materialChanges(app: App, q: ChangeQuery): Promise<WorkChange[]> {
  const kinds = changeKinds.materials.filter((k) => q.kinds.includes(k) && (k !== "chat" || contextActive("chats")));
  const spaces = await seqFilter(q.spaces, (s) => can(app, q.userId, "sources.view", s));
  if (!kinds.length || !spaces.length) return [];
  const own = q.alone ? await privateFilter(app, q.userId, "s") : { sql: "s.visibility <> 'private'", params: [] };
  const mine = await readableSourceQuery(app, q.userId);
  const old = `and not (s.captured_at > ? and coalesce(json_extract(s.meta, '$.wikiSpaceId'), '') in (select id from wiki_spaces where status = 'mapped' and discovered_at is not null))`;
  type Row = NonNullable<WorkChange["source"]> & { at: string; captured_at: string; level: string | null };
  // 材料多，只取这一页用得上的几行。同一毫秒的总是取全（`ms`），页尾由 workChanges 按标识切。
  const limit = q.limit + 1;
  const read = async (ms?: string) => all<Row>(app.db,
    `select s.updated_at at, s.id, s.space_id, s.uri, s.title, s.kind, s.updated_at, s.hash, s.captured_at, ${levelSql()} level from sources s
     where s.deleted_at is null and s.space_id in (${spaces.map(() => "?").join(",")}) and ${own.sql} and (? = 1 or s.id in (${mine.sql}))
       and (${kinds.map((k) => KIND_SQL[k]).join(" or ")}) ${q.skipBacklog ? old : ""}
       and ${ms ? "s.updated_at = ?" : `s.updated_at ${q.after ? ">" : ">="} ? and s.updated_at < ? order by at ${q.newest ? "desc" : "asc"} limit ?`}`,
    ...spaces, ...own.params, Number(await isOwner(app, q.userId)), ...mine.params, ...(q.skipBacklog ? [q.since] : []), ...(ms ? [ms] : [from(q), until(q), limit]));
  const got = await read(), edge = got.length === limit ? got[limit - 1].at : null;
  const rows = [...(q.after ? await read(q.after.at) : []), ...(edge === null ? got : [...got.filter((r) => r.at !== edge), ...await read(edge)])];
  return rows.map(({ at, captured_at, level, ...source }) => ({
    at, id: `src:${source.id}`, kind: kinds.find((k) => k === source.kind || (k === "doc" && ["doc", "note", "web"].includes(source.kind))) ?? "record", about: source.id, title: source.title,
    text: `${captured_at >= q.since ? "新增" : "更新"}${level === "focus" ? "，重点关注" : ""}`, refs: [`src:${source.id}`], source,
  }));
}

export async function workChanges(app: App, q: ChangeQuery): Promise<{ changes: WorkChange[]; next: Cursor | null }> {
  const has = (k: WorkChangeKind) => q.kinds.includes(k);
  const found = [
    ...(has("item") ? await itemChanges(app, q) : []), ...(has("flow") ? await flowChanges(app, q) : []), ...(has("meeting") ? await meetingChanges(app, q) : []),
    ...(has("metric") ? await metricChanges(app, q) : []), ...(has("code") ? await codeChanges(app, q) : []), ...await materialChanges(app, q),
  ].filter((c) => !q.after || order(c, q.after) > 0).sort(order);
  if (q.newest) return { changes: found.slice(-q.limit), next: null };
  const changes = found.slice(0, q.limit), last = changes.at(-1);
  return { changes, next: found.length > q.limit && last ? { at: last.at, id: last.id } : null };
}

/** 按说的是哪一个归到一起，最近变过的在前。 */
export function changesByAbout(changes: WorkChange[]) {
  const by = new Map<string, WorkChange[]>();
  for (const c of changes) by.set(c.about, [...(by.get(c.about) ?? []), c]);
  return [...by.values()].sort((a, b) => order(b.at(-1)!, a.at(-1)!));
}

const flat = (s: string, n: number) => truncate(s.replace(/\s+/g, " "), n);

const ended = (c: WorkChange) => /\/(done|cancelled|expired)$/.test(c.state!);
/** 有变化的事项一条一行，已结束的在前：现在的状态，最近几次变化。 */
export const itemLines = (changes: WorkChange[]) =>
  changesByAbout(changes.filter((c) => c.kind === "item")).sort((a, b) => Number(ended(b[0])) - Number(ended(a[0]))).map((of) => `- ${of[0].about} [${of[0].state}] ${truncate(of[0].title, 60)}：${itemTexts(of).join("；")}`);
/** 时间线和关键变化各留最近三条：同一刻两边都记时不会挤掉对方。 */
function itemTexts(of: WorkChange[]) {
  const key = (c: WorkChange) => c.id.startsWith("change:");
  const kept = new Set([...of.filter((c) => !key(c)).slice(-3), ...of.filter(key).slice(-3)]);
  return [...new Set(of.filter((c) => kept.has(c)).reverse().map((c) => flat(c.text, 80)))];
}

/** 流程动过的事项一条一行：这段时间走过的阶段，和现在在哪。 */
export async function flowLines(app: App, changes: WorkChange[]) {
  return seqMap(changesByAbout(changes.filter((c) => c.kind === "flow")), async (of) => {
    const id = of[0].about;
    const f = await one<{ flow_id: string; definition: string; ended_at: string | null }>(app.db, "select flow_id, definition, ended_at from item_flows where item_id = ?", id);
    const names = new Map((json<{ stages?: { id: string; name?: string }[] }>(f?.definition ?? "{}", {}).stages ?? []).map((s) => [s.id, s.name ?? s.id]));
    const nowAt = (await all<{ stage_id: string; state: string }>(app.db, "select stage_id, state from item_stages where item_id = ? and state in ('doing','gated','blocked')", id)).map((s) => `${names.get(s.stage_id) ?? s.stage_id} ${STAGE_WORDS[s.state]}`);
    return `- ${id}「${truncate(of[0].title, 50)}」${f ? `（流程 ${f.flow_id}${f.ended_at ? "，已结束" : ""}）` : ""}：${[...new Set(of.map((c) => c.text))].join("、")}${nowAt.length ? `；现在：${nowAt.join("、")}` : ""}`;
  });
}

/** 一场会一条，早的在前；有会后小结的带上。 */
export const meetingLines = (app: App, changes: WorkChange[]) =>
  changesByAbout(changes.filter((c) => c.kind === "meeting")).sort((a, b) => order(a[0], b[0])).map((of) => {
    const summary = of.findLast((c) => c.id.startsWith("summary:"));
    return `- ${localStamp(of[0].at, app.config.timezone, { short: true })}${summary === of[0] ? " 出了小结" : ""}「${truncate(of[0].title, 40)}」${of[0].refs.map((r) => ` ${r}`).join("")}${summary ? `\n  ${flat(summary.text, 405)}` : ""}`;
  });

export const codeLines = (changes: WorkChange[]) =>
  changes.filter((c) => c.kind === "code").reverse().map((c) => `- ${c.about}「${truncate(c.title, 50)}」${c.text}`);
export const metricLines = (changes: WorkChange[]) => changes.filter((c) => c.kind === "metric").map((c) => `- ${c.text}`);

/** 逐条列出，早的在前，带出处：交给处理这件事的运行，它照着用，不用再逐个去查。时间线和关键变化记了同一句的只列一次。 */
export function changeLines(app: App, changes: WorkChange[], limit = 40) {
  const seen = new Set<string>();
  const rows = changes.flatMap((c) => {
    const text = c.kind === "metric" ? c.text : `${c.about}「${truncate(c.title, 40)}」${c.kind === "code" ? c.text : `：${flat(c.text, 200)}`}`;
    if (seen.has(text)) return [];
    seen.add(text);
    return [`- ${localStamp(c.at, app.config.timezone, { short: true })} ${text}${c.refs.slice(0, 3).map((r) => ` ${r}`).join("")}`];
  });
  return [...(rows.length > limit ? [`（更早的 ${rows.length - limit} 条没有列）`] : []), ...rows.slice(-limit)].join("\n") || NO_CHANGE;
}

/** 没有变化的一段写明，读的人不用再查。 */
export const NO_CHANGE = "（没有变化，不用再查）";
