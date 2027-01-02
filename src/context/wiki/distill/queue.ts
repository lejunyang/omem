import type { App } from "../../../core/app.ts";
import { all, run, withinTx } from "../../../core/db.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { spaceJobUser } from "../../../kernel/identity/space-jobs.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { wikiWritesItself } from "../auto-writing.ts";
import { PAGE_WAITS, pagesWait } from "../outline/state.ts";
import { questionsAsked } from "./demand.ts";
import { acceptsDefinitions } from "../../metrics/accepts.ts";
import { dataEnabled, DATA_REVIEW } from "./data.ts";
import { heldNominations } from "./held.ts";
import type { NominationKind, NominationRow } from "./nominations.ts";
import { slowNominations } from "./page-sources.ts";

export const WAIT_MS = 2 * 86400_000;
const groupOf = (kind: NominationKind) => kind === "case" || kind === "knowledge" ? "page" : kind;
export const isPages = (rs: NominationRow[]) => groupOf(rs[0].kind) === "page";
export const due = (rs: NominationRow[], at: number) => rs.length >= 3 || (rs.length > 0 && at - Date.parse(rs[0].created_at) >= WAIT_MS);

export const queueStates = {
  held: "按设置暂缓", outline: "等提纲或样张", limited: "来源限额已满", collecting: "等凑批",
  blocked: "缺少写作权限", ready: "可排队", running: "处理中",
} as const;
type State = keyof typeof queueStates;
export type QueueRow = { n: NominationRow; state: State; why: string; since?: string };

export async function waitingGroups(app: App, at: number, scope?: { spaces: string[] | null; readable?: string[] | null }) {
  const rows = (await all<NominationRow>(app.db,
    "select * from distill_nominations where status = 'pending' order by created_at")).filter(n =>
      (!scope?.spaces || scope.spaces.includes(n.space_id)) && (!scope?.readable || !n.origin_space || scope.readable.includes(n.origin_space)));
  const waiting = rows.filter(r => !r.batch_run && !r.write_run);
  const pages = waiting.filter(r => groupOf(r.kind) === "page"), questions = pages.length ? await questionsAsked(app, at) : [];
  const held = await heldNominations(app, pages, at, questions);
  const groups = new Map<string, NominationRow[]>();
  for (const r of waiting) {
    if (held.has(r.id)) continue;
    const key = `${r.space_id}\u0000${groupOf(r.kind)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  return { rows, groups, questions, held };
}

/** 调度和数据页共用同一轮判定。按账号和空间竞争写作名额之前，先看哪些提名已具备排队条件。 */
export async function eligibleGroups(app: App, at: number, waiting: Awaited<ReturnType<typeof waitingGroups>>, report = false) {
  const { rows, groups, held } = waiting;
  const states = new Map<string, QueueRow>();
  const mark = (n: NominationRow, state: State, why: string = queueStates[state]) => {
    const since = state === "ready" && n.ready_since && n.ready_since >= n.updated_at && Date.parse(n.ready_since) <= at ? n.ready_since : undefined;
    states.set(n.id, { n, state, why, since });
  };
  for (const n of rows) {
    if (n.batch_run || n.write_run) mark(n, "running");
    else if (held.has(n.id)) mark(n, "held", held.get(n.id));
  }
  const slow = await slowNominations(app, [...groups.values()].filter(isPages).flat(), at);
  const ready: { key: string; rs: NominationRow[]; userId: string }[] = [];
  for (const [key, group] of groups) {
    const space = group[0].space_id, pages = isPages(group);
    if (group[0].kind === "data" && (!dataEnabled() || !acceptsDefinitions(app, space))) {
      for (const n of group) mark(n, "held", !dataEnabled() ? "口径未启用" : DATA_REVIEW);
      continue;
    }
    if (pages && (report || due(group, at))) {
      const wait = await pagesWait(app, space);
      if (wait) {
        for (const n of group) mark(n, "outline", PAGE_WAITS[wait]);
        continue;
      }
    }
    const rs = group.filter(n => !slow.wait.has(n.id));
    for (const n of group) if (slow.wait.has(n.id)) mark(n, "limited");
    if (!due(rs, at)) {
      for (const n of rs) mark(n, "collecting", "同空间同组满三条，或最早一条等满两天");
      continue;
    }
    const userId = await spaceJobUser(app, space);
    if (!userId || !await can(app, userId, pages ? "wiki.write" : "space.read", space)) {
      for (const n of rs) mark(n, "blocked");
      continue;
    }
    for (const n of rs) mark(n, "ready");
    ready.push({ key, rs, userId });
  }
  return { ready, slow, states };
}

/** 只由巡检写入。计时从第一次观察到可排队开始，搁置、转空间或重新排队后重新计时。 */
export async function observeReady(app: App, at: number, states: Map<string, QueueRow>) {
  const changed = [...states.values()].filter(r => r.state === "ready" ? !r.since : r.n.ready_since);
  if (!changed.length) return;
  await withinTx(app.db, async () => {
    const stamp = new Date(at).toISOString();
    for (const { n, state } of changed) {
      await run(app.db, "update distill_nominations set ready_since = ? where id = ? and status = 'pending' and updated_at = ? and batch_run is null and write_run is null",
        state === "ready" ? stamp : null, n.id, n.updated_at);
    }
  });
}

export async function writingQueue(app: App, scope: { spaces: string[] | null; readable?: string[] | null }, at = Date.now()) {
  if (!moduleEnabled("wiki")) return [];
  const waiting = await waitingGroups(app, at, scope);
  if (!wikiWritesItself(app) || !app.config.wiki.distill.writing.runsPerDay)
    return waiting.rows.map((n): QueueRow => n.batch_run || n.write_run ? { n, state: "running", why: queueStates.running }
      : { n, state: "held", why: !wikiWritesItself(app) ? "已关自动写作" : "每日写作批数为零" });
  const { states } = await eligibleGroups(app, at, waiting, true);
  return waiting.rows.map(n => states.get(n.id)!);
}
