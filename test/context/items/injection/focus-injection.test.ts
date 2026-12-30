import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { getItem, upsertItem } from "../../../../src/context/items/store.ts";
import { addChange } from "../../../../src/context/items/changes/changes.ts";
import { defineMetric } from "../../../../src/context/metrics/metrics.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { composeFocus, registerItemsFocusInjection, type ItemsFocusTurnInput } from "../../../../src/context/items/injection.ts";
import { registerMetricsFocusInjection, renderMetricsFocus, type MetricsFocusTurnInput } from "../../../../src/context/metrics/focus-injection.ts";
import { registerCasesFocusInjection } from "../../../../src/loops/intake/focus-injection.ts";
import { registerCaseInjections } from "../../../../src/loops/intake/injection.ts";
import { registerWorkSummaryInjections } from "../../../../src/context/work/injection.ts";
import { registerPeopleContextInjections } from "../../../../src/context/sources/injection.ts";
import { contextDeclarations as work } from "../../../../src/context/work/context.ts";
import { contextDeclarations as sources } from "../../../../src/context/sources/context.ts";
import { contextDeclarations as items } from "../../../../src/context/items/context.ts";
import { contextDeclarations as metrics } from "../../../../src/context/metrics/context.ts";
import { contextDeclarations as cases } from "../../../../src/loops/intake/context.ts";
import { contextDeclarations as memory } from "../../../../src/context/memory/context.ts";
import { contextDeclarations as skills } from "../../../../src/context/skills/context.ts";
import { contextDeclarations as agents } from "../../../../src/kernel/agent/prompt/context.ts";
import type { ContextDeclaration, InjectionInput } from "../../../../src/kernel/modules/context-types.ts";
import { clearContextRegistryForTests, contextInjection, contextPredicate, registerContext, registerContextInjection, registerContextPredicate, registerObjectReader, sealContextBindings } from "../../../../src/kernel/modules/context-registry.ts";
import { focusBlock } from "../../../../src/kernel/agent/session/turn-focus.ts";
import { itemFocus } from "../../../../src/kernel/agent/session/turn-context.ts";

// 保留 W0 开始前的旧 focusBlock 作字节对照；不经新 renderer 生成期望值。
import type { App } from "../../../../src/core/app.ts";
import { all, one } from "../../../../src/core/db.ts";
import { accessibleSpaces } from "../../../../src/core/users.ts";
import { localStamp, sha256, truncate } from "../../../../src/core/util.ts";
import { playbookPath } from "../../../../src/loops/intake/listen-cases.ts";
import { changeOf, describeChange, listMetrics } from "../../../../src/context/metrics/metrics.ts";
import { descendantIds } from "../../../../src/context/items/tree.ts";

type Focus = Awaited<ReturnType<typeof itemFocus>>;
type Change = { at: string; type: string; summary: string; status: string; due: string | null };
const changeStates: Record<string, string> = { dismissed: "已否决", split: "已另开事项", merged: "已采纳", noted: "已记录" };
const kinds: Record<string, string> = { scope: "范围", decision: "决定", deadline: "截止", blocker: "阻塞", info: "信息", stage: "阶段", result: "结果", owner: "负责人", resolved: "解决" };
const stageStates: Record<string, string> = { doing: "进行中", blocked: "卡住", gated: "待确认" };
const status: Record<string, string> = { open: "待办", waiting: "等待", snoozed: "先放着", done: "完成", expired: "已过期", cancelled: "取消", candidate: "助手先跟着" };
const compact = (text: string, n: number) => truncate(text.replace(/\s+/g, " ").trim(), n);

async function legacyFlaggedOnLine(app: App, ids: string[], spaces: string[] | null) {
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
    const values = JSON.parse(s.vals) as number[];
    const change = changeOf(m, values.reverse().map(value => ({ value })));
    if (change?.flagged && !flagged.has(m.id)) flagged.set(m.id, describeChange(m, change) + (s.dims === "{}" ? "" : ` ${s.dims}`));
    if (flagged.size === 3) break;
  }
  return [...flagged.values()];
}

async function legacyFocusBlock(app: App, focus: Focus, userId: string) {
  const { item, line, stage, listen, context } = focus;
  const date = (at: string) => localStamp(at, app.config.timezone).slice(0, 10);
  const head = "# 这一轮在说的事";
  const tail = `要更多就 read_item(${item.id})。${line ? "这一轮新建的相关事项、变化默认挂在这条线下。" : ""}`;
  const parts = [{ name: "标题", text: head }];
  let remaining = app.config.sessions.turnContextChars - head.length - tail.length - 1;
  const block = (name: string, lines: string[], budget: number) => {
    if (!lines.length || remaining < 12) return;
    const text = truncate(lines.join("\n"), Math.min(remaining - 1, budget));
    parts.push({ name, text });
    remaining -= text.length + 1;
  };
  const spaces = await accessibleSpaces(app, userId);
  if (line) {
    const phase = context.line?.phase;
    block("工作线", [`工作线《${compact(line.title, 70)}》 · ${phase === "ended" ? "已结束" : phase === "watching" ? "观察中" : "进行中"}`, ...(line.now ? [`现状（${date(line.now.at)}） ${compact(line.now.text, 180)}`] : [])], 300);
    const next = await all<{ text: string }>(app.db, "select text from item_next where item_id=? and status in ('open','doing') order by created_at,id limit 3", line.id);
    block("下一步", next.map(n => `下一步 · ${compact(n.text, 68)}`), 225);
  }
  if (item.id !== line?.id) {
    const parent = item.parentId && await one<{ title: string }>(app.db, `select title from items where id=? and user_id=? and (? is null or space_id in (select value from json_each(?)))`, item.parentId, userId, spaces && JSON.stringify(spaces), JSON.stringify(spaces));
    block("事项", [`事项《${item.title}》 · ${status[item.status]}${parent ? ` · 属于《${parent.title}》` : ""}${item.dueAt ? ` · 截止 ${item.dueAt.slice(0, 10)}` : ""}`], 175);
  }
  if (stage && context.stage) {
    const state = stageStates[stage.state] ?? stage.state;
    block("流程", [`流程 · ${context.stage.name}（${state}）${stage.waitingOn ? ` 等${stage.waitingOn}` : ""}${stage.state === "blocked" && stage.note ? ` · ${compact(stage.note, 90)}` : ""}`], 160);
  }
  const root = line?.id ?? item.id;
  const family = line ? [root, ...await descendantIds(app, root)] : [item.id];
  const ids = (await all<{ id: string }>(app.db, `select id from items where id in (select value from json_each(?)) and user_id=? and (? is null or space_id in (select value from json_each(?)))`, JSON.stringify(family), userId, spaces && JSON.stringify(spaces), JSON.stringify(spaces))).map(r => r.id);
  const changes = (asked: boolean) => all<Change>(app.db, `select at,type,summary,status,due from item_changes where item_id in (select value from json_each(?)) and noise=0
    and ${asked ? "status='asked'" : "status!='asked' and at>=?"} order by at desc,id desc limit ?`, JSON.stringify(ids), ...(asked ? [] : [new Date(Date.now() - 7 * 86400_000).toISOString()]), asked ? 3 : 5);
  for (const asked of [true, false]) {
    const label = asked ? "待定" : "近期变化";
    block(label, (await changes(asked)).map(c => {
      const state = c.type === "deadline" && c.due && c.status === "noted" ? "改期待定" : changeStates[c.status] ?? c.status;
      return `${asked ? label : `${label}（${state}）`} · ${date(c.at)} [${kinds[c.type] ?? c.type}] ${compact(c.summary, 65)}`;
    }), asked ? 260 : 400);
  }
  block("指标", (await legacyFlaggedOnLine(app, ids, spaces)).map(s => `越过门槛 · ${compact(s, 70)}`), 235);
  // What the person already said yes or no to on this line (items/choices.ts): not proposed again.
  block("取舍", (context.choices ?? []).map(c => `本人取舍 · ${compact(c, 80)}`), 260);
  if (listen && (!spaces || (spaces.includes(listen.spaceId ?? item.spaceId)))) {
    const path = playbookPath(listen);
    const file = await one<{ id: string }>(app.db, "select id from sources where uri=? and space_id=? and deleted_at is null limit 1", `work/${path}`, listen.spaceId ?? item.spaceId);
    block("关注", [`关注《${compact(listen.name, 40)}》 ${compact(listen.note || listen.brief?.valid || "", 60)}`.trim(), ...(file ? [`经验文件 ${path}，要细节用 read_file 读，或 read_source(src:${file.id})。`] : [])], 200);
  }
  parts.push({ name: "详情", text: tail });
  const text = parts.map(p => p.text).join("\n");
  return { text, hash: sha256(text), blocks: parts.map(p => ({ name: p.name, chars: p.text.length })) };
}

let restore = () => {};
afterEach(() => { restore(); vi.restoreAllMocks(); });

async function fixture(userId = "owner", spaceId = "personal") {
  const app = await testApp();
  const at = "2026-12-13T02:00:00.000Z";
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(at));
  if (userId !== "owner") {
    await createUser(app, { id: userId, name: "示例成员" });
    await createSpace(app, { id: spaceId, name: "项目 A" });
    await addMember(app, spaceId, userId, "reader");
  }
  const line = await upsertItem(app, undefined, { title: "项目 A 配送验收", kind: "line", userId, spaceId });
  await run(app.db, "update items set now=? where id=?", JSON.stringify({ text: "已完成联调。".repeat(50), at, people: [], weeks: [] }), line.id);
  const item = await upsertItem(app, undefined, { title: "核对配送时限", dueAt: "2026-12-15", userId, spaceId });
  await run(app.db, "update items set parent_id=? where id=?", line.id, item.id);
  await run(app.db, "insert into item_next(id,item_id,text,created_at,updated_at) values(?,?,?,?,?)", "next-demo", line.id, "核对验收口径", at, at);
  const asked = await addChange(app, { itemId: item.id, summary: "验收要补哪些场景", type: "scope", origin: "owner" });
  await run(app.db, "update item_changes set status='asked',at=? where id=?", at, asked);
  const changed = await addChange(app, { itemId: item.id, summary: "已完成配送回归", type: "result", origin: "owner" });
  await run(app.db, "update item_changes set at=? where id=?", at, changed);
  const metric = await defineMetric(app, { name: "配送耗时", itemId: line.id, spaceId, baseline: 10, query: "配送记录" });
  await run(app.db, "insert into metric_points(metric_id,at,value,created_at) values(?,?,?,?)", metric.id, at, 20, at);
  const focus = await itemFocus(app, await getItem(app, item.id), "explicit", null);
  focus.context.choices = ["保留逐单核验"];
  focus.context.stage = { id: "verify", name: "逐项验收", state: "blocked" };
  focus.stage = { id: "verify", state: "blocked", waitingOn: "验收结果", note: "还有两项待处理" } as NonNullable<Focus["stage"]>;
  const path = "关注/配送验收/经验.md";
  focus.listen = { id: "listen-demo", name: "配送验收", note: "核对时限", spaceId, userId, kind: "item" } as NonNullable<Exclude<Focus["listen"], false>>;
  const source = await upsertSource(app, { spaceId, kind: "work", uri: `work/${path}`, title: "配送经验", text: "配送要逐单核验。" });
  return { app, focus, source, at };
}

it.each([1800, 512, 256, 80])("旧 focusBlock 的 text/hash/blocks 字节一致：总预算 %i", async maxChars => {
  const { app, focus } = await fixture();
  app.config.sessions.turnContextChars = maxChars;
  const expected = await legacyFocusBlock(app, focus, "owner");
  const actual = await focusBlock(app, focus, "owner");
  expect(Buffer.from(actual.text)).toEqual(Buffer.from(expected.text));
  expect(actual.hash).toBe(expected.hash);
  expect(actual.blocks).toEqual(expected.blocks);
  if (maxChars === 1800) expect(actual.blocks.map(b => b.name)).toEqual(["标题", "工作线", "下一步", "事项", "流程", "待定", "近期变化", "指标", "取舍", "关注", "详情"]);
  expect(actual.text.length).toBeLessThanOrEqual(maxChars);
});

it("仅有部分子段、空指标/关注与只剩标题详情时仍保持旧返回值", async () => {
  const app = await testApp();
  const item = await upsertItem(app, undefined, { title: "单独的配送事项", userId: "owner" });
  const focus = await itemFocus(app, item, "explicit", null);
  const actual = await focusBlock(app, focus, "owner");
  expect(actual).toEqual(await legacyFocusBlock(app, focus, "owner"));
  expect(actual.blocks.map(b => b.name)).toEqual(["标题", "事项", "详情"]);
  const input = { title: "# 这一轮在说的事", detail: `要更多就 read_item(${item.id})。`, sections: [] };
  expect(composeFocus(input, 1800)).toEqual({ text: `${input.title}\n${input.detail}`, hash: sha256(`${input.title}\n${input.detail}`), blocks: [{ name: "标题", chars: input.title.length }, { name: "详情", chars: input.detail.length }] });
});

it("成员视角沿旧 ids/spaces 过滤，关注与经验引用只在可见空间组合一次", async () => {
  const { app, focus, at } = await fixture("member-demo", "project-a");
  const foreign = await upsertItem(app, undefined, { title: "其他人的事项", userId: "owner", spaceId: "personal" });
  await run(app.db, "update items set parent_id=? where id=?", focus.line!.id, foreign.id);
  const hidden = await addChange(app, { itemId: foreign.id, summary: "个人空间里的变化", type: "info", origin: "owner" });
  await run(app.db, "update item_changes set at=? where id=?", at, hidden);
  const actual = await focusBlock(app, focus, "member-demo");
  expect(actual).toEqual(await legacyFocusBlock(app, focus, "member-demo"));
  expect(actual.text).not.toContain("个人空间里的变化");
  expect(actual.text.match(/关注《配送验收》/g)).toHaveLength(1);
  expect(actual.text.match(/经验文件/g)).toHaveLength(1);
  focus.listen = { ...focus.listen!, spaceId: "personal" };
  expect(await focusBlock(app, focus, "member-demo")).toEqual(await legacyFocusBlock(app, focus, "member-demo"));
  expect((await focusBlock(app, focus, "member-demo")).blocks.map(b => b.name)).not.toContain("关注");
});

it("组合保留剩余额规则，指标按 235 字预算进入一次而不平摊", async () => {
  const app = await testApp();
  restore = clearContextRegistryForTests();
  registerItemsFocusInjection();
  registerMetricsFocusInjection();
  const common = { app, slot: "turn" as const, runId: null, beneficiary: "owner", spaceId: "personal", readable: null, tools: new Set<string>(), scene: ["chat"] };
  const metric: MetricsFocusTurnInput = { ...common, flagged: ["配送耗时  20".repeat(30), "失败次数 10", "重试次数 15"] };
  const metricText = contextInjection<"turn", MetricsFocusTurnInput>("metrics.focus", "turn")!.value.render(metric) as string;
  const oldMetricText = truncate(metric.flagged.map(s => `越过门槛 · ${compact(s, 70)}`).join("\n"), 235);
  expect(Buffer.from(metricText)).toEqual(Buffer.from(oldMetricText));
  expect(renderMetricsFocus({ flagged: [] })).toBe("");
  const input: ItemsFocusTurnInput = { ...common, title: "# 这一轮在说的事", detail: "要更多就 read_item(demo)。", sections: [{ name: "工作线", text: "进展".repeat(250), budget: 300 }, { name: "指标", text: metricText, budget: 235 }, { name: "关注", text: "关注文字", budget: 200 }] };
  app.config.sessions.turnContextChars = 400;
  const result = composeFocus(input, 400);
  expect(result.blocks[1]).toEqual({ name: "工作线", chars: 300 });
  expect(result.blocks[2].chars).toBeLessThan(235);
  expect(result.blocks.map(b => b.name)).not.toContain("关注");
  expect(await contextInjection<"turn", ItemsFocusTurnInput>("items.focus", "turn")!.value.render(input)).toBe(result.text);
  expect(await contextPredicate<"turn", ItemsFocusTurnInput>("items.focus", "turn")!.value(input)).toBe(true);
});

it("清空表、登记五类提供方及其他首批声明的最小假绑定后，七槽 seal 成功", () => {
  restore = clearContextRegistryForTests();
  const providers = [work, sources, items, metrics, cases];
  const other = [...memory, ...skills, ...agents];
  for (const declarations of providers) {
    registerContext("W0", declarations);
    for (const d of declarations) if (d.object) registerObjectReader("W0", d.id, { read: async () => ({ status: "unavailable", records: [] }) });
  }
  registerContext("other", other);
  const existing = new Set([...providers.flat(), ...other].map(d => d.id));
  const required = new Set([...providers.flat(), ...other].flatMap(d => d.requires ?? []));
  for (const id of required) if (!existing.has(id)) registerContext("fixture", [{ id, label: id, switchable: false, scopes: [], storage: {}, read: { search: false, injections: [] }, write: { tools: [] }, origin: { refs: [], reader: "fixture" }, version: [], maintenance: [], promotion: [] } satisfies ContextDeclaration]);
  for (const declaration of other) for (const injection of declaration.read.injections) for (const slot of injection.slots) {
    registerContextInjection("fixture", injection.id, slot, injection.inputs[slot]!, { mode: "sync", render: (_: InjectionInput) => "" });
    if (injection.condition?.predicate) registerContextPredicate("fixture", injection.condition.predicate, slot, injection.inputs[slot]!, (_: InjectionInput) => true);
  }
  registerWorkSummaryInjections();
  registerPeopleContextInjections();
  registerItemsFocusInjection();
  registerMetricsFocusInjection();
  registerCasesFocusInjection();
  registerCaseInjections();
  expect(() => sealContextBindings()).not.toThrow();
  const names = [
    ["work.summary", "cold", "WorkSummaryColdInput"], ["work.summary", "turn", "WorkSummaryTurnInput"],
    ["people.context", "task", "PeopleContextTaskInput"], ["people.context", "cold", "PeopleContextColdInput"],
    ["items.focus", "turn", "ItemsFocusTurnInput"], ["metrics.focus", "turn", "MetricsFocusTurnInput"], ["cases.focus", "turn", "CasesFocusTurnInput"],
  ] as const;
  for (const [id, slot, name] of names) {
    expect(contextInjection(id, slot)!.inputName).toBe(name);
    expect(contextInjection(id, slot)!.value.mode).toBe("sync");
  }
});
