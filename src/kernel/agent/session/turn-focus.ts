import { seqEach } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { accessibleSpaces } from "../../../core/users.ts";
import { localStamp, sha256, truncate } from "../../../core/util.ts";
import { playbookPath } from "../../../loops/intake/listen-cases.ts";
import { changeOf, describeChange, listMetrics, seriesPoints } from "../../../context/metrics/metrics.ts";
import { descendantIds } from "../../../context/items/tree.ts";
import { casesFocusText, declaredBudget, itemsFocusText, metricsFocusText, type InjectionBase } from "../run/context-inputs.ts";
import type { itemFocus } from "./turn-context.ts";
import { contextActive } from "../../modules/context-state.ts";
import { privateFilter } from "../../identity/visibility/private.ts";

type Focus = Awaited<ReturnType<typeof itemFocus>>;
type Change = { at: string; type: string; summary: string; status: string; due: string | null };
const changeStates: Record<string, string> = { dismissed: "已否决", split: "已另开事项", merged: "已采纳", noted: "已记录" };
const kinds: Record<string, string> = { scope: "范围", decision: "决定", deadline: "截止", blocker: "阻塞", info: "信息", stage: "阶段", result: "结果", owner: "负责人", resolved: "解决" };
const stageStates: Record<string, string> = { doing: "进行中", blocked: "卡住", gated: "待确认" };
const status: Record<string, string> = { open: "待办", waiting: "等待", snoozed: "先放着", done: "完成", expired: "已过期", cancelled: "取消", candidate: "助手先跟着" };
const compact = (text: string, n: number) => truncate(text.replace(/\s+/g, " ").trim(), n);

async function flaggedOnLine(app: App, ids: string[], spaces: string[] | null) {
  const metrics = await listMetrics(app, { itemIds: ids, spaces, activeOnly: true });
  const byId = new Map(metrics.map(m => [m.id, m]));
  // For each series use the latest value and the same seven-point baseline as metric_record.
  const series = await all<{ metric_id: string; dims: string; vals: string }>(app.db, `with recursive series(metric_id,dims) as (
    select value, (select min(dims) from metric_points where metric_id=keys.value) from json_each(?) keys
    union all select metric_id, (select min(p.dims) from metric_points p where p.metric_id=s.metric_id and p.dims>s.dims)
      from series s where s.dims is not null)
    select metric_id, dims, (select json_group_array(value) from
      (select value from metric_points p where p.metric_id=s.metric_id and p.dims=s.dims order by at desc limit 8)) vals
    from series s where dims is not null order by metric_id, dims`, JSON.stringify([...byId.keys()]));
  const flagged = new Map<string, string>();
  for (const s of series) {
    const m = byId.get(s.metric_id)!;
    const change = changeOf(m, m.changedBasis ? await seriesPoints(app, m, JSON.parse(s.dims), 8) : (JSON.parse(s.vals) as number[]).reverse().map(value => ({ value })));
    if (change?.flagged && !flagged.has(m.id)) flagged.set(m.id, describeChange(m, change) + (s.dims === "{}" ? "" : ` ${s.dims}`));
    if (flagged.size === 3) break;
  }
  return [...flagged.values()];
}

export async function focusBlock(app: App, focus: Focus, userId: string) {
  const { item, stage, listen, context } = focus;
  // The line part (its state, next steps, the family under it) only while lines are on (kernel/modules/context-state.ts).
  const line = contextActive("lines") ? focus.line : null;
  const date = (at: string) => localStamp(at, app.config.timezone).slice(0, 10);
  const head = "# 这一轮在说的事";
  const tail = `要更多就 read_item(${item.id})。${line ? "这一轮新建的相关事项、变化默认挂在这条线下。" : ""}`;
  const sections: { name: string; text: string; budget: number }[] = [];
  const block = (name: string, lines: string[], budget: number) => {
    if (lines.length) sections.push({ name, text: lines.join("\n"), budget });
  };
  const spaces = await accessibleSpaces(app, userId), own = await privateFilter(app, userId, "items");
  // The focus goes only into a person's own chat turn (sessions.ts personalTurn); its parts look at no tools.
  const base: InjectionBase = { app, runId: null, beneficiary: userId, spaceId: item.spaceId, readable: spaces, tools: new Set(), scene: ["chat"], localTools: false };
  if (line) {
    const phase = context.line?.phase;
    block("工作线", [`工作线《${compact(line.title, 70)}》 · ${phase === "ended" ? "已结束" : phase === "watching" ? "观察中" : "进行中"}`, ...(line.now ? [`现状（${date(line.now.at)}${line.now.quietSince ? "，之后没有变化" : ""}） ${compact(line.now.text, 180)}`] : [])], 300);
    const next = await all<{ text: string }>(app.db, "select text from item_next where item_id=? and status in ('open','doing') order by created_at,id limit 3", line.id);
    block("下一步", next.map(n => `下一步 · ${compact(n.text, 68)}`), 225);
  }
  if (item.id !== line?.id) {
    const parent = item.parentId && await one<{ title: string }>(app.db, `select title from items where id=? and user_id=? and (? is null or space_id in (select value from json_each(?))) and ${own.sql}`, item.parentId, userId, spaces && JSON.stringify(spaces), JSON.stringify(spaces), ...own.params);
    block("事项", [`事项《${item.title}》 · ${status[item.status]}${parent ? ` · 属于《${parent.title}》` : ""}${item.dueAt ? ` · 截止 ${item.dueAt.slice(0, 10)}` : ""}`], 175);
  }
  if (stage && context.stage) {
    const state = stageStates[stage.state] ?? stage.state;
    block("流程", [`流程 · ${context.stage.name}（${state}）${stage.waitingOn ? ` 等${stage.waitingOn}` : ""}${stage.state === "blocked" && stage.note ? ` · ${compact(stage.note, 90)}` : ""}`], 160);
  }
  const root = line?.id ?? item.id;
  const family = line ? [root, ...await descendantIds(app, root)] : [item.id];
  const ids = (await all<{ id: string }>(app.db, `select id from items where id in (select value from json_each(?)) and user_id=? and (? is null or space_id in (select value from json_each(?))) and ${own.sql}`, JSON.stringify(family), userId, spaces && JSON.stringify(spaces), JSON.stringify(spaces), ...own.params)).map(r => r.id);
  const changes = (asked: boolean) => all<Change>(app.db, `select at,type,summary,status,due from item_changes where item_id in (select value from json_each(?)) and noise=0
    and ${asked ? "status='asked'" : "status!='asked' and at>=?"} order by at desc,id desc limit ?`, JSON.stringify(ids), ...(asked ? [] : [new Date(Date.now() - 7 * 86400_000).toISOString()]), asked ? 3 : 5);
  for (const asked of [true, false]) {
    const label = asked ? "待定" : "近期变化";
    block(label, (await changes(asked)).map(c => {
      const state = c.type === "deadline" && c.due && c.status === "noted" ? "改期待定" : changeStates[c.status] ?? c.status;
      return `${asked ? label : `${label}（${state}）`} · ${date(c.at)} [${kinds[c.type] ?? c.type}] ${compact(c.summary, 65)}`;
    }), asked ? 260 : 400);
  }
  const metrics = await metricsFocusText(base, await flaggedOnLine(app, ids, spaces));
  if (metrics) sections.push({ name: "指标", text: metrics, budget: declaredBudget("metrics.focus") });
  // What the person already said yes or no to on this line (items/choices.ts): not proposed again.
  block("取舍", (context.choices ?? []).map(c => `本人取舍 · ${compact(c, 80)}`), 260);
  if (listen && (!spaces || (spaces.includes(listen.spaceId ?? item.spaceId)))) {
    const path = playbookPath(listen);
    const file = await one<{ id: string }>(app.db, "select id from sources where uri=? and space_id=? and deleted_at is null limit 1", `work/${path}`, listen.spaceId ?? item.spaceId);
    block("关注", [await casesFocusText(base, {
      name: listen.name, note: listen.note ?? "", valid: listen.brief?.valid ?? "", path, sourceId: file?.id ?? null,
    })], 200);
  }
  const compose = (n: number) => itemsFocusText(base, { title: head, detail: tail, sections: sections.slice(0, n) });
  const text = await compose(sections.length);
  // The run page lists what each part kept. The composition cuts each part to what is left after the earlier
  // ones, so adding one part at a time, the growth of the text is that part's share (nothing when it was left out).
  const blocks = [{ name: "标题", chars: head.length }];
  let before = (await compose(0)).length;
  await seqEach(sections, async (section, i) => {
    const after = i + 1 === sections.length ? text.length : (await compose(i + 1)).length;
    if (after > before) blocks.push({ name: section.name, chars: after - before - 1 });
    before = after;
  });
  blocks.push({ name: "详情", chars: tail.length });
  return { text, hash: sha256(text), blocks };
}
