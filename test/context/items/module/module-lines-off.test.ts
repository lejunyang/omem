// N10b（docs/v2/restructure/context.md §3.3）：工作线做成可关的模块 lines（requires items）。全开时登记和行为同核心；
// 关掉后线的工具、工作页和线的页的接口、线的三种卡、巡检里共同的线和线的观察收尾、看线和收尾的运行都停，
// 父事项、事项的其他工具和接口、核心在 /api/work/ 下的接口照常；线的数据不动，再开原样。
// /api/work/ 这段和工作近况（work 模块）共用：两边单独关掉时各只关自己的。
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { callTool, toolList, type ToolContext } from "../../../../src/agents/tools.ts";
import { expandTools, TOOL_GROUPS, unknownGroups } from "../../../../src/agents/tool-help.ts";
import { registeredRoutes, startServer } from "../../../../src/app/http/server.ts";
import { all, one, run, dbTurn } from "../../../../src/core/db.ts";
import { linesModule } from "../../../../src/context/items/lines/module.ts";
import { sharedLinesDue } from "../../../../src/context/items/lines/heartbeat.ts";
import { consumers } from "../../../../src/context/items/consumers.ts";
import * as lifecycle from "../../../../src/context/items/changes/lifecycle.ts";
import * as sharedLines from "../../../../src/context/items/members/shared-lines.ts";
import { setParent } from "../../../../src/context/items/parent.ts";
import { getItem, upsertItem } from "../../../../src/context/items/store.ts";
import { buildToday } from "../../../../src/context/items/today.ts";
import { decideProposal, lineNextDue, submitLineState } from "../../../../src/context/items/work/lines.ts";
import { roleNames } from "../../../../src/kernel/agent/role-catalog.ts";
import { __testHandlers, createRun, listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import { answerAsk, createAsk, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { disabledAskModule } from "../../../../src/kernel/asks/handlers.ts";
import { ROUTE_RULES } from "../../../../src/kernel/identity/routes.ts";
import { contextConsumers, contextDeclaration } from "../../../../src/kernel/modules/context-registry.ts";
import { contextActive, contextState } from "../../../../src/kernel/modules/context-state.ts";
import { closedModuleRoute, moduleSwitch, setModulesForTests, syncModules } from "../../../../src/kernel/modules/host.ts";
import { moduleEnabled } from "../../../../src/kernel/modules/switch.ts";
import { disabledRunModule } from "../../../../src/kernel/runs/handlers.ts";
import { ensureDefaultSchedules, triggerSchedule } from "../../../../src/kernel/runs/scheduler.ts";
import { testApp, testHome, writeHomeConfig } from "../../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
type Server = Awaited<ReturnType<typeof startServer>>;
const DAY = 86_400_000;
const linesOff = { modules: { disabled: ["lines"] } };
const workOff = { modules: { disabled: ["work"] } };
const lineTools = ["submit_line_state", "line_people", "propose_lines", "read_line_overview", "propose_breakdown"];
// The items module's own tools and the three shared ones: there with the lines module off.
const itemTools = ["sync_assigned_item", "settle_items", "propose_item_update", "list_item_proposals", "resolve_item_proposal", "list_items", "read_item", "upsert_item"];
const lineCards = ["line-next", "line-propose", "line-end"];
/** The lines module's routes and their rules. */
const moved = {
  "GET /api/work": { cap: "work.view", at: "list" },
  "GET /api/work/activities": { cap: "work.view", at: "list" },
  "GET /api/work/:id": { cap: "work.view", at: "list" },
  "GET /api/work/lines/:id/overview": { cap: "work.view", at: "list" },
  "POST /api/work/:id/refresh": "self",
  "POST /api/work/:id/tentative": "self",
  "GET /api/work/ended": { cap: "work.view", at: "list" },
  "PUT /api/work/:id/phase": "self",
  "PUT /api/item-next/:id": "self",
  "POST /api/work/:id/next": "self",
  "POST /api/work/:id/people": { cap: "work.view", at: "list" },
  "PATCH /api/work/:id/people/:user": { cap: "work.view", at: "list" },
  "DELETE /api/work/:id/people/:user": { cap: "work.view", at: "list" },
  "PUT /api/work/:id/steward": { cap: "work.view", at: "list" },
  "PUT /api/work/:id/owner": "owner",
  "POST /api/line-joins/:id/undo": "self",
  "GET /api/work/today": "self",
};
/** What stays in the core of the same registrar (items/work/work-http.ts registerWorkCoreRoutes); two of them under /api/work/. */
const kept = {
  "GET /api/pending": "self",
  "PUT /api/items/:id/parent": { cap: "items.edit", at: "item:p.id" },
  "PUT /api/item-changes/:id/noise": "self",
  "GET /api/work/routine": "self",
  "PUT /api/work/routine": "owner",
  "GET /api/me/assist": "self",
  "PUT /api/me/assist": "self",
};
type Request = { method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; url: string; payload?: object };
/** Requests on a personal line. None writes: bodies that fail their check, ids that are not there. */
const lineRequests = (line: string): Request[] => [
  { method: "GET", url: "/api/work" },
  { method: "GET", url: "/api/work/activities" },
  { method: "GET", url: `/api/work/${line}` },
  { method: "POST", url: "/api/work/i_missing/refresh", payload: {} },
  { method: "POST", url: `/api/work/${line}/tentative`, payload: {} },
  { method: "GET", url: "/api/work/ended" },
  { method: "PUT", url: `/api/work/${line}/phase`, payload: {} },
  { method: "PUT", url: "/api/item-next/nx_missing", payload: { status: "done" } },
  { method: "POST", url: `/api/work/${line}/next`, payload: {} },
  { method: "POST", url: `/api/work/${line}/people`, payload: { bogus: true } },
  { method: "PATCH", url: `/api/work/${line}/people/sample-user`, payload: { bogus: true } },
  { method: "DELETE", url: `/api/work/${line}/people/sample-user` },
  { method: "PUT", url: `/api/work/${line}/steward`, payload: {} },
  { method: "PUT", url: `/api/work/${line}/owner`, payload: {} },
  { method: "POST", url: "/api/line-joins/lj_missing/undo", payload: {} },
  { method: "GET", url: "/api/work/today" },
];
/** The core's routes of that registrar, and the item page: they answer the same whichever of lines and work is off. None writes. */
const coreRequests = (item: string): Request[] => [
  { method: "GET", url: "/api/pending" },
  { method: "GET", url: "/api/work/routine" },
  { method: "PUT", url: "/api/work/routine", payload: {} },
  { method: "GET", url: "/api/me/assist" },
  { method: "GET", url: "/api/members/assist" },
  { method: "PUT", url: `/api/items/${item}/parent`, payload: { parent: "i_missing" } },
  { method: "PUT", url: "/api/item-changes/c_missing/noise", payload: { noise: true } },
  { method: "GET", url: `/api/items/${item}` },
  { method: "GET", url: "/api/items?space=personal" },
];
/** The core's answers with the lines kind off (R2, kernel/modules/context-state.ts): the item list leaves the lines out, the rest is the same. */
const withoutLines = (on: Awaited<ReturnType<typeof answers>>) => on.map(a => a.request.startsWith("GET /api/items?")
  ? { ...a, body: (a.body as { kind: string }[]).filter(i => i.kind !== "line") } : a);
const answers = async (http: Server, requests: Request[]) => {
  const out: { request: string; status: number; body: unknown }[] = [];
  for (const r of requests) {
    const res = await http.inject(r);
    out.push({ request: `${r.method} ${r.url}`, status: res.statusCode, body: res.json() });
  }
  return out;
};
/** Each rule key as a request reaching it: its method, the registered route, a path. */
const reach = (key: string) => {
  const [method, route] = key.split(" ");
  return [method, route, route.replace(/:(\w+)/g, "x_$1")] as const;
};
const serve = (app: App) => startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
const tool = (app: App): ToolContext => ({ app, userId: "owner", runId: null, actor: "agent", spaceId: "personal", spaces: null, tools: null });
/** UTC without quiet hours, so the cards do not depend on the machine's clock. */
function tune(app: App) {
  app.config.timezone = "UTC";
  app.config.notify.quietStart = app.config.notify.quietEnd = 0;
  return app;
}
// One instant for the whole file: computed per call, a run that crosses midnight UTC moved the last card's time
// past the step made for the next one, and the next card came out empty.
const LATE = (() => { const d = new Date(); d.setUTCHours(23, 30, 0, 0); return d.getTime(); })();
const late = () => new Date(LATE);
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

type Seeded = { l1: string; l2: string; c1: string; x: string; card: string; end: string; propose: string };
/**
 * Two lines and a top-level item. 项目 A 的发布: its work item done (so it went into 观察), a look's state with a
 * step that waits for the owner, everything three weeks old and its window past (the lifecycle would end it).
 * 项目 A 的回访: one work item open, one done, a pending line-end card. A line-next card, an old line-propose card,
 * and a later step for the next line-next card.
 */
async function seed(app: App): Promise<Seeded> {
  const l1 = await upsertItem(app, undefined, { kind: "line", title: "项目 A 的发布" }, "user");
  const r1 = await upsertItem(app, undefined, { title: "核对发布清单" }, "user");
  await setParent(app, r1.id, l1.id);
  await upsertItem(app, r1.id, { status: "done" }, "user");
  expect((await getItem(app, l1.id)).phase).toBe("watching");
  const look = await dbTurn(async () => {
    const look = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "看线", input: { lineState: l1.id } });
    await run(app.db, "update runs set status = 'running' where id = ?", look.id);
    return look;
  });
  await submitLineState(app, look.id, { now: "截至今天，发布清单已核对", next: [{ text: "改发布后的回执提示", why: "小王说回执看不懂", refs: [], kind: "code" }] });
  await run(app.db, "update runs set status = 'done' where id = ?", look.id);
  for (const id of [l1.id, r1.id]) {
    await run(app.db, "update items set created_at = ?, updated_at = ? where id = ?", ago(20), ago(20), id);
    await run(app.db, "update item_events set at = ? where item_id = ?", ago(20), id);
    await run(app.db, "update item_changes set at = ? where item_id = ?", ago(20), id);
    await run(app.db, "update item_next set created_at = ? where item_id = ?", ago(20), id);
  }
  await run(app.db, "update items set phase = 'watching', phase_since = ?, watch_until = ? where id = ?", ago(15), ago(1), l1.id);

  const l2 = await upsertItem(app, undefined, { kind: "line", title: "项目 A 的回访" }, "user");
  const c1 = await upsertItem(app, undefined, { title: "约小王回访" }, "user");
  const c2 = await upsertItem(app, undefined, { title: "整理回访提纲" }, "user");
  await setParent(app, c1.id, l2.id);
  await setParent(app, c2.id, l2.id);
  await upsertItem(app, c2.id, { status: "done" }, "user");
  const end = (await lifecycle.askLineEnd(app, await getItem(app, l2.id), "下面的事快做完了"))!;
  // Held for the morning card, as one asked at night is.
  await run(app.db, "update asks set context = json_set(context, '$.forToday', 1) where id = ?", end.id);
  const x = await upsertItem(app, undefined, { title: "项目 A 的上线检查" }, "user");

  app.config.notify.today = { enabled: false, at: "09:30" };
  const card = (await lineNextDue(app, late(), "owner"))!;
  expect(card.question).toContain("改发布后的回执提示");
  const propose = await createAsk(app, {
    runId: null, conversationId: null, userId: "owner", allowText: false, question: "要不要把这几件归成一条线", options: [],
    ui: { fields: [{ id: "p1", type: "choice", label: "项目 B", required: false, options: ["建", "不用"] }] },
    context: { handler: "line-propose", proposals: [{ key: "p1", name: "项目 B", goal: "", items: [], sources: [] }], lines: [] },
  });
  // A step made after that card, for the next one.
  const after = new Date(Date.parse((await one<{ value: string }>(app.db, "select value from kv where key = 'line_next_card_at'"))!.value) + 60_000).toISOString();
  await run(app.db, "insert into item_next(id,item_id,text,why,refs,kind,status,run_id,created_at,updated_at) values('nx_later',?,?,'','[]','code','open',null,?,?)", l2.id, "给回访加一条提醒", after, after);
  await run(app.db, "delete from kv where key = 'line_next_card_day'");
  app.config.notify.today = { enabled: true, at: "09:30" };
  return { l1: l1.id, l2: l2.id, c1: c1.id, x: x.id, card: card.id, end: end.id, propose: propose.id };
}
/** The lines' own data: the line rows and the top-level item, their events and changes, next steps, people, joins. */
const linesData = async (app: App, s: Seeded) => {
  const ids = JSON.stringify([s.l1, s.l2, s.x]);
  return {
    items: await all(app.db, "select * from items where id in (select value from json_each(?)) order by id", ids),
    events: await all(app.db, "select * from item_events where item_id in (select value from json_each(?)) order by id", ids),
    changes: await all(app.db, "select * from item_changes where item_id in (select value from json_each(?)) order by id", ids),
    next: await all(app.db, "select * from item_next order by id"),
    people: await all(app.db, "select * from item_people order by item_id, user_id"),
    joins: await all(app.db, "select * from line_joins order by id"),
  };
};
/** The patrol's own handler on a real scheduled heartbeat run. */
async function heartbeat(app: App) {
  await ensureDefaultSchedules(app);
  if (!(await listRuns(app, { kind: "heartbeat" })).length) expect(await triggerSchedule(app, "heartbeat")).toBe(true);
  const [job] = await listRuns(app, { kind: "heartbeat" });
  return __testHandlers.get("heartbeat")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
}

afterEach(async () => {
  vi.restoreAllMocks();
  setModulesForTests(); syncModules({}); registeredRoutes.clear();
  await new Promise<void>(r => setImmediate(r));
});

it("全开登记同核心；/api/work/ 下逐条：只关 work 时线和核心的接口照常，只关线时核心的照常、线的 404，事项关掉时线跟着关", async () => {
  const app = await testApp();
  const http = await serve(app);
  try {
    expect(linesModule).toMatchObject({ id: "lines", requires: ["items"], askHandlers: lineCards, runInputKeys: ["lineState"] });
    const tools = toolList();
    for (const name of lineTools) expect(tools.find(t => t.name === name)?.module, name).toBe("lines");
    for (const [key, rule] of Object.entries({ ...moved, ...kept })) expect(ROUTE_RULES[key], key).toEqual(rule);
    expect(linesModule.routes?.legacy).toEqual(Object.keys(moved));
    expect(TOOL_GROUPS.find(g => g.id === "lines")).toMatchObject({ capability: "items.edit", tools: ["line_people", "read_line_overview", "propose_breakdown"] });
    expect(expandTools(["group:lines"])).toEqual(["line_people", "read_line_overview", "propose_breakdown"]);
    expect(linesModule.consumers).toEqual(consumers.filter(c => c.id === "items.lines"));
    expect(contextConsumers().filter(c => c.consumer.id === "items.lines").map(c => c.owner)).toEqual(["lines"]);
    expect(contextDeclaration("lines")?.owner).toBe("lines");
    expect(contextDeclaration("items")?.owner).toBe("items");
    expect(contextState().off).toEqual([]);
    for (const handler of lineCards) expect(disabledAskModule(handler), handler).toBeUndefined();
    expect(await disabledRunModule({ kind: "agent", input: JSON.stringify({ lineState: "i_1" }) }, () => undefined)).toBeUndefined();

    const line = await upsertItem(app, undefined, { kind: "line", title: "项目 A 的发布" }, "user");
    const item = await upsertItem(app, undefined, { title: "核对项目 A 的回执" }, "user");
    const linesOn = await answers(http, lineRequests(line.id));
    const coreOn = await answers(http, coreRequests(item.id));
    for (const a of [...linesOn, ...coreOn]) expect((a.body as { error?: string }).error, a.request).not.toBe("模块已关闭");
    for (const a of [...linesOn, ...coreOn].filter(a => a.request.startsWith("GET "))) expect(a.status, a.request).toBe(200);
    for (const key of [...Object.keys(moved), ...Object.keys(kept)]) expect(closedModuleRoute(...reach(key)), key).toBe(false);

    // Only the work module off, on this server already up: nothing under /api/work/ closes, everything answers as before.
    syncModules(workOff);
    expect(moduleEnabled("work")).toBe(false);
    expect(roleNames.includes("work-state")).toBe(false);
    for (const key of [...Object.keys(moved), ...Object.keys(kept)]) expect(closedModuleRoute(...reach(key)), key).toBe(false);
    expect(await answers(http, lineRequests(line.id))).toEqual(linesOn);
    expect(await answers(http, coreRequests(item.id))).toEqual(coreOn);

    // Only the lines off: its routes close, the core's (two under /api/work/) and the work module stay.
    syncModules(linesOff);
    expect(moduleEnabled("work")).toBe(true);
    expect(roleNames.includes("work-state")).toBe(true);
    for (const key of Object.keys(moved)) expect(closedModuleRoute(...reach(key)), key).toBe(true);
    for (const key of Object.keys(kept)) expect(closedModuleRoute(...reach(key)), key).toBe(false);
    for (const r of [...lineRequests(line.id), { method: "GET" as const, url: `/api/work/lines/${line.id}/overview` }]) {
      const res = await http.inject(r);
      expect([res.statusCode, res.json().error], `${r.method} ${r.url}`).toEqual([404, "模块已关闭"]);
    }
    expect(await answers(http, coreRequests(item.id))).toEqual(withoutLines(coreOn));
    await ensureDefaultSchedules(app);
    const schedules = (await http.inject("/api/schedules")).json().schedules.map((s: { id: string }) => s.id);
    expect(schedules).toContain("work-state");

    // Both off: the core's under /api/work/ still answer.
    syncModules({ modules: { disabled: ["lines", "work"] } });
    for (const key of Object.keys(kept)) expect(closedModuleRoute(...reach(key)), key).toBe(false);
    expect(await answers(http, coreRequests(item.id))).toEqual(withoutLines(coreOn));

    // The items module off takes the lines with it.
    syncModules({ modules: { disabled: ["items"] } });
    expect(moduleSwitch().off).toContainEqual({ id: "lines", because: "items" });
    expect(contextState().off).toContainEqual({ id: "lines", owner: "lines", reason: "module" });
    for (const key of Object.keys(moved)) expect(closedModuleRoute(...reach(key)), key).toBe(true);

    syncModules({});
    expect(await answers(http, lineRequests(line.id))).toEqual(linesOn);
  } finally { await http.close(); app.db.close(); }
}, 120_000);

it("关掉后线的工具、接口、卡、巡检两项都停，父事项和事项的其他工具接口照常；再开原样", async () => {
  const home = await testHome();
  // --- all on: the data the off phase must leave alone.
  let app = tune(await testApp(home));
  const s = await seed(app);
  const todayOn = await buildToday(app, late(), "owner");
  expect(todayOn?.question).toContain("**我在跟的**");
  expect(todayOn?.fields.map(f => f.label)).toContain("「项目 A 的回访」看起来做完了，结束这条线吗");
  const before = await linesData(app, s);
  app.db.close();

  // --- off.
  writeHomeConfig(home, linesOff);
  app = tune(await testApp(home));
  let http = await serve(app);
  const told = vi.spyOn(sharedLines, "sharedLinesDue");
  const lifecycleDue = vi.spyOn(lifecycle, "lineLifecycleDue");
  try {
    expect([moduleEnabled("lines"), moduleEnabled("items"), moduleEnabled("work")]).toEqual([false, true, true]);
    expect(moduleSwitch().off).toEqual([{ id: "lines" }]);
    expect(contextState().off).toEqual([{ id: "lines", owner: "lines", reason: "module" }]);
    expect(contextActive("items")).toBe(true);
    expect(contextState().stopped).toContainEqual({ id: "items.lines", owner: "lines", reasons: ["module"] });

    // Tools: the lines' tools are gone, the items' own and the shared ones stay; the group is still a known name.
    const names = toolList().map(t => t.name);
    for (const name of lineTools) expect(names, name).not.toContain(name);
    for (const name of itemTools) expect(names, name).toContain(name);
    expect((await callTool(tool(app), "line_people", { line: s.l1, action: "list" })).isError).toBe(true);
    expect(TOOL_GROUPS.some(g => g.id === "lines")).toBe(false);
    expect(unknownGroups(["group:lines"])).toEqual([]);
    expect(expandTools(["group:lines"])).toEqual([]);
    const note = await callTool(tool(app), "upsert_item", { id: s.c1, note: "线关着时记的进展" });
    expect(note.isError, note.text).toBe(false);
    // The lines themselves are neither read nor listed through the items' tools and routes (R2); their items are.
    const line = await callTool(tool(app), "read_item", { item_id: s.l1 });
    expect([line.isError, line.text]).toEqual([true, expect.stringContaining("工作线（lines）已关闭：模块 lines 关着")]);
    expect((await callTool(tool(app), "read_item", { item_id: s.c1 })).isError).toBe(false);
    const listed = (await callTool(tool(app), "list_items", {})).text;
    expect(listed).toContain("约小王回访");
    expect(listed).not.toContain("项目 A 的回访");

    // Routes: the module's are 404, the parent items and the core's answer.
    for (const key of Object.keys(moved)) expect(ROUTE_RULES[key], key).toBeUndefined();
    for (const [key, rule] of Object.entries(kept)) expect(ROUTE_RULES[key], key).toEqual(rule);
    for (const r of lineRequests(s.l1)) expect((await http.inject(r)).statusCode, `${r.method} ${r.url}`).toBe(404);
    for (const a of await answers(http, coreRequests(s.l1))) expect((a.body as { error?: string }).error, a.request).not.toBe("模块已关闭");
    for (const id of [s.l1, s.l2]) expect((await http.inject(`/api/items/${id}`)).statusCode, id).toBe(409);
    expect((await http.inject(`/api/items/${s.c1}`)).statusCode).toBe(200);
    expect((await http.inject("/api/pending")).statusCode).toBe(200);
    expect((await http.inject("/api/work/routine")).statusCode).toBe(200);

    // 今天 without the lines' parts; no card of its own for the next steps; no wrap-up, no 观察, no line from an old card.
    const today = await buildToday(app, late(), "owner");
    expect(today?.question ?? "").not.toContain("我在跟的");
    expect((today?.fields ?? []).some(f => f.label?.includes("结束这条线吗"))).toBe(false);
    expect(await lineNextDue(app, late(), "owner")).toBeNull();
    expect(await one(app.db, "select value from kv where key = 'line_next_card_day'")).toBeUndefined();
    expect(await lifecycle.queueWrapUp(app, await getItem(app, s.l2))).toBeNull();
    expect(await lifecycle.flowCompleted(app, s.x)).toBeNull();
    expect(await decideProposal(app, { key: "p2", name: "项目 C", goal: "", items: [], sources: [] }, "建", [], "owner")).toBe("");
    expect(await one(app.db, "select id from items where title = '项目 C'")).toBeUndefined();

    // The cards: an answer lapses it; the patrol lapses the rest. Shared lines and the lifecycle do nothing.
    for (const handler of lineCards) expect(disabledAskModule(handler), handler).toBe("lines");
    expect(disabledAskModule("today")).toBeUndefined();
    await expect(answerAsk(app, s.card, { by: "owner", choice: 0 })).rejects.toThrow("模块 lines 已关闭");
    await heartbeat(app);
    expect(told).not.toHaveBeenCalled();
    expect(await sharedLinesDue(app)).toEqual({ joined: 0, told: 0 });
    // The patrol leaves the lines' chores out (R2); called anyway, the lifecycle does nothing.
    expect(lifecycleDue).not.toHaveBeenCalled();
    expect(await lifecycle.lineLifecycleDue(app)).toEqual({ watching: [], ended: [], extended: [], asked: [] });
    for (const id of [s.card, s.end, s.propose]) expect([(await getAsk(app, id)).status, (await getAsk(app, id)).lapsedAs], id).toEqual(["cancelled", "模块已关闭"]);
    expect((await listRuns(app, { kind: "agent" })).filter(r => r.input.lineState && r.status === "queued")).toEqual([]);

    // The lines' data as it was. A work item closing under a line still closes; the line does not go into 观察.
    expect(await linesData(app, s)).toEqual(before);
    await upsertItem(app, s.c1, { status: "done" }, "user");
    expect((await getItem(app, s.c1)).status).toBe("done");
    expect((await getItem(app, s.l2)).phase).toBeNull();
  } finally { await http.close(); app.db.close(); }
  const afterOff = await (async () => { const a = await testApp(home); try { return await linesData(a, s); } finally { a.db.close(); } })();

  // --- on again: nothing changed on the way back, and the paths run on the same data.
  writeHomeConfig(home, {});
  app = tune(await testApp(home));
  http = await serve(app);
  told.mockClear(); lifecycleDue.mockClear();
  try {
    expect(await linesData(app, s)).toEqual(afterOff);
    expect(afterOff.items.filter(r => (r as { id: string }).id !== s.l2)).toEqual(before.items.filter(r => (r as { id: string }).id !== s.l2));
    expect(afterOff.next).toEqual(before.next);
    expect(contextState().off).toEqual([]);
    expect(toolList().filter(t => lineTools.includes(t.name))).toHaveLength(lineTools.length);
    expect((await http.inject(`/api/work/${s.l1}`)).statusCode).toBe(200);
    expect((await http.inject("/api/work")).statusCode).toBe(200);
    // The lapsed cards stay lapsed; the next ones come.
    expect((await getAsk(app, s.card)).status).toBe("cancelled");
    app.config.notify.today = { enabled: false, at: "09:30" };
    expect((await lineNextDue(app, late(), "owner"))?.question).toContain("给回访加一条提醒");
    await heartbeat(app);
    expect(told).toHaveBeenCalledOnce();
    expect((await lifecycleDue.mock.results[0].value).ended).toContain(s.l1);
    expect((await getItem(app, s.l1)).status).toBe("done");
    expect((await listRuns(app, { kind: "agent" })).filter(r => r.input.lineState === s.l1 && r.input.lineWrapUp)).toHaveLength(1);
    expect((await lifecycle.flowCompleted(app, s.x))?.phase).toBe("watching");
  } finally { await http.close(); app.db.close(); }
}, 180_000);

it("关掉重启的 worker 取消排队的看线和收尾运行，写原因；下一步的运行不归线管；线留着", async () => {
  const home = await testHome();
  const app = await testApp(home);
  const line = await upsertItem(app, undefined, { kind: "line", title: "项目 A 的发布" }, "user");
  const look = await createRun(app, { kind: "agent", userId: "owner", spaceId: "personal", title: "看「项目 A 的发布」的现状", input: { spec: "assistant", task: "看线", lineState: line.id, listenAssist: "lc_sample" } });
  const wrap = await createRun(app, { kind: "agent", userId: "owner", spaceId: "personal", title: "收尾「项目 A 的发布」", input: { spec: "assistant", task: "收尾", lineState: line.id, lineWrapUp: true } });
  const items = await all(app.db, "select * from items order by id");
  app.db.close();
  writeHomeConfig(home, linesOff);
  const script = `
    import assert from "node:assert/strict";
    import "./src/main.ts";
    import { openHome } from "./test/helpers.ts";
    import { startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
    import { disabledRunModule } from "./src/kernel/runs/handlers.ts";
    const app = await openHome(${JSON.stringify(home)});
    try {
      // A next step's run is the items' too (a step from a notice card, an item the assistant made): not the lines'.
      assert.equal(await disabledRunModule({ kind: "agent", input: JSON.stringify({ lineNext: "nx_sample" }) }, () => undefined), undefined);
      await startWorker(app);
      for (const id of ${JSON.stringify([look.id, wrap.id])}) {
        const old = await waitForRun(app, id);
        assert.equal(old.status, "cancelled"); assert.equal(old.error, "模块 lines 已关闭");
      }
    } finally { stopWorker(); app.db.close(); }
  `;
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, encoding: "utf8", timeout: 90_000 });
  expect(worker.status, worker.error?.message ?? worker.stderr + worker.stdout).toBe(0);
  writeHomeConfig(home, {});
  const reopened = await testApp(home);
  try {
    expect(await all(reopened.db, "select * from items order by id")).toEqual(items);
    expect((await listRuns(reopened, { kind: "agent" })).map(r => r.status)).toEqual(["cancelled", "cancelled"]);
  } finally { reopened.db.close(); }
}, 120_000);

it("新文件都能单独原生加载", () => {
  for (const file of ["lines/module.ts", "lines/http.ts", "lines/heartbeat.ts", "tools/lines.ts"]) {
    const native = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(resolve("src/context/items", file)).href)})`],
      { windowsHide: true, encoding: "utf8", timeout: 120_000 });
    expect(native.status, `${file}: ${native.error?.message ?? native.stderr}`).toBe(0);
  }
}, 240_000);
