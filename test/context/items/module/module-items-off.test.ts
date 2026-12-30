// N10a（docs/v2/restructure/context.md §3.3）：事项做成可关模块。全开时登记和行为同核心；关掉后事项自己的工具、
// 接口、收尾和临期预查的运行、清点和外部同步两个定时、提醒和晨间卡片都停，共用的 list_items / read_item /
// upsert_item、需求、外部条目的回写和 item-sweep 里编码的收尾照常，流程在种类快照里跟着关；数据都留着。
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { callTool, toolList, type ToolContext } from "../../../../src/agents/tools.ts";
import { registeredRoutes, startServer } from "../../../../src/app/http/server.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { itemsModule } from "../../../../src/context/items/module.ts";
import { consumers } from "../../../../src/context/items/consumers.ts";
import { digestFor } from "../../../../src/context/items/changes/expiry.ts";
import { queueDeadlineCheck } from "../../../../src/context/items/changes/deadline-check.ts";
import { configureTarget, providerState, syncItemProviders, syncTarget } from "../../../../src/context/items/providers.ts";
import { deliverDueReminders } from "../../../../src/context/items/reminders.ts";
import { getItem, upsertItem } from "../../../../src/context/items/store.ts";
import { morningDue } from "../../../../src/context/items/today.ts";
import { sendItemDigests, sweepItems } from "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, createRun, listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import { answerAsk } from "../../../../src/kernel/asks/asks.ts";
import { disabledAskModule } from "../../../../src/kernel/asks/handlers.ts";
import { ROUTE_RULES } from "../../../../src/kernel/identity/routes.ts";
import { contextConsumers, contextDeclaration } from "../../../../src/kernel/modules/context-registry.ts";
import { contextActive, contextState } from "../../../../src/kernel/modules/context-state.ts";
import { moduleSwitch, setModulesForTests, syncModules } from "../../../../src/kernel/modules/host.ts";
import { moduleEnabled } from "../../../../src/kernel/modules/switch.ts";
import { manifestSchema } from "../../../../src/kernel/modules/plugins/registry.ts";
import { registerProcessHooks } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import type { ExternalItem, ItemProvider } from "../../../../src/kernel/modules/plugins/types.ts";
import { defaultSchedule, ensureDefaultSchedules, scheduleLabels, triggerSchedule } from "../../../../src/kernel/runs/scheduler.ts";
import * as codeBranch from "../../../../src/loops/coding/branch/code-branch.ts";
import { testApp, testHome, writeHomeConfig } from "../../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
const HOUR = 3600_000, DAY = 24 * HOUR;
const closed = { modules: { disabled: ["items"] } };
const own = ["sync_assigned_item", "settle_items", "inspect_item_notification", "read_item_repair", "propose_item_update", "list_item_proposals", "resolve_item_proposal", "repair_item_association"];
const shared = ["list_items", "read_item", "upsert_item"];
const requirementTools = ["req_tree", "req_read", "save_requirements"];
const moved = {
  "GET /api/item-sync": { g: "connector.use" },
  "PUT /api/item-sync": { g: "connector.use" },
  "POST /api/item-sync/:id/pull": { g: "connector.use" },
  "GET /api/items": { cap: "items.view", at: "own-list" },
  "POST /api/items": { cap: "items.edit", at: "item-new" },
  "GET /api/items/:id": { cap: "items.view", at: "item:p.id" },
  "GET /api/items/:id/chain": { cap: "items.view", at: "item:p.id" },
  "PATCH /api/items/:id": { cap: "items.edit", at: "item-update" },
  "POST /api/items/:id/keep": { cap: "items.operate", at: "item:p.id" },
  "POST /api/items/:id/candidate": { cap: "items.operate", at: "item:p.id" },
  "POST /api/items/:id/materials": { cap: "items.edit", at: "item:p.id" },
  "DELETE /api/items/:id/materials/:mid": { cap: "items.edit", at: "item:p.id" },
  "GET /api/items-expiry": "self",
  "POST /api/items-expiry/backlog": { g: "agents.manage" },
  "POST /api/items-expiry/sweep": { g: "agents.manage" },
};
const ownConsumers = ["items-notice-send", "item-settle", "item-deadline-check", "items.sweep", "items.digest", "items.provider-sync"];
type Request = { method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; url: string; payload?: object };
/** The module's own fifteen routes, filled in. */
const ownRequests = (id: string): Request[] => Object.keys(moved).map(key => {
  const [method, path] = key.split(" ") as [Request["method"], string];
  return { method, url: path.replace(":id", id).replace(":mid", "m1"), ...(method === "GET" ? {} : { payload: {} }) };
});
/**
 * Routes independent of the items module that share the /api/items/:id/ prefix (run progress, platform objects, parent,
 * write-back and coding’s split requirements): they answer the same with the module on or off. None of these requests writes.
 */
const coreRequests = (id: string): Request[] => [
  { method: "GET", url: `/api/items/${id}/progress` },
  { method: "GET", url: `/api/items/${id}/objects` },
  { method: "PUT", url: `/api/items/${id}/parent`, payload: { parent: "i_missing" } },
  { method: "POST", url: `/api/items/${id}/writeback`, payload: { writeId: "w_missing", confirm: false } },
  { method: "POST", url: `/api/items/${id}/split-requirements`, payload: { space: "missing" } },
];
const answers = async (http: Awaited<ReturnType<typeof startServer>>, requests: Request[]) => {
  const out: { request: string; status: number; body: unknown }[] = [];
  for (const r of requests) {
    const res = await http.inject(r);
    out.push({ request: `${r.method} ${r.url}`, status: res.statusCode, body: res.json() });
  }
  return out;
};
const serve = (app: App) => startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
const tool = (app: App): ToolContext => ({ app, userId: "owner", runId: null, actor: "agent", spaceId: "personal", spaces: null, tools: null });
/** UTC without quiet hours, so the deadline check, the reminders and 今天 do not depend on the machine's clock. */
function tune(app: App) {
  app.config.timezone = "UTC";
  app.config.notify.quietStart = app.config.notify.quietEnd = 0;
  return app;
}
// One instant for the whole file, so a run that crosses midnight UTC sees the same day throughout.
const LATE = (() => { const d = new Date(); d.setUTCHours(23, 30, 0, 0); return d.getTime(); })();
const late = () => new Date(LATE);
const snapshot = async (app: App) => ({
  items: await all(app.db, "select * from items order by id"),
  events: await all(app.db, "select * from item_events order by id"),
  links: await all(app.db, "select * from external_item_links order by item_id"),
  schedules: await all(app.db, "select * from schedules where id in ('item-digest','item-provider-sync') order by id"),
  notifications: await all(app.db, "select id, title from notifications order by id"),
});

// A provider of external items, as a plugin would register it (process-wide).
const ext = { key: "a", url: "https://example.org/items/a", title: "核对项目 A 的库存", status: "open", revision: "1", updatedAt: "2026-11-01T00:00:00Z" };
let external: ExternalItem[] = [{ ...ext }];
const pull = vi.fn<ItemProvider["pull"]>(async () => ({ items: external, cursor: "page1", done: true }));
const setStatus = vi.fn<NonNullable<ItemProvider["setStatus"]>>(async (_ctx, req) => ({ status: req.status, revision: "2" }));
const undo: (() => void)[] = [];
registerProcessHooks(manifestSchema.parse({ id: "demo", name: "示例", connectors: [{ provider: "demo-account" }], permissions: { itemProvider: true, write: true } }), undo)
  .itemProvider({ id: "issues", label: "示例条目", statuses: { open: "active", closed: "done" }, pull, setStatus });

afterEach(async () => {
  vi.restoreAllMocks();
  setModulesForTests(); syncModules({}); registeredRoutes.clear();
  await new Promise<void>(r => setImmediate(r));
});

it("全开：清单接管的工具、运行种类、定时、接口规则、消费者和提问处理都在，需求以核心提供方登记", async () => {
  const app = await testApp();
  const http = await serve(app);
  try {
    expect(itemsModule.adopts).toEqual({ runKinds: ["item-settle", "item-deadline-check"], schedules: ["item-digest", "item-provider-sync"] });
    expect(itemsModule.askHandlers).toEqual(["items-notice-join", "today", "item-deadline-check"]);
    const tools = toolList();
    for (const name of own) expect(tools.find(t => t.name === name)?.module, name).toBe("items");
    for (const name of [...shared, ...requirementTools]) expect(tools.find(t => t.name === name)?.module, name).toBeUndefined();
    expect(tools.find(t => t.name === "split_requirements")?.module).toBe("coding");
    for (const kind of ["items-notice-send", "item-settle", "item-deadline-check"]) expect(__testHandlers.has(kind), kind).toBe(true);
    await ensureDefaultSchedules(app);
    expect(defaultSchedule("item-digest")).toMatchObject({ kind: "item-digest", cron: "30 9 * * *", enabled: true });
    expect(defaultSchedule("item-provider-sync")).toMatchObject({ kind: "item-provider-sync", cron: "8-59/10 * * * *", enabled: true });
    expect(scheduleLabels["item-provider-sync"]).toBe("同步订阅的外部事项和已授权的状态回写");
    expect(defaultSchedule("item-sweep")).toMatchObject({ kind: "item-sweep", enabled: true });
    for (const [key, rule] of Object.entries(moved)) expect(ROUTE_RULES[key], key).toEqual(rule);
    expect(ROUTE_RULES["POST /api/items/:id/writeback"]).toEqual({ g: "connector.use" });
    expect(itemsModule.consumers).toEqual(consumers.filter(c => c.id !== "items.lines"));
    for (const id of ownConsumers) expect(contextConsumers().filter(c => c.consumer.id === id).map(c => c.owner), id).toEqual(["items"]);
    expect(contextConsumers().filter(c => c.consumer.id === "items.lines").map(c => c.owner)).toEqual(["lines"]);
    expect(contextDeclaration("items")?.owner).toBe("items");
    expect(contextDeclaration("lines")?.owner).toBe("lines");
    expect(contextDeclaration("requirements")?.owner).toBe("requirements");
    expect(contextState().off).toEqual([]);
    for (const handler of ["items-notice-join", "today", "item-deadline-check", "item-provider-write"]) expect(disabledAskModule(handler), handler).toBeUndefined();
    const item = await upsertItem(app, undefined, { title: "核对项目 A 的验收单" }, "user");
    expect((await http.inject("/api/items?space=personal")).json().map((i: { id: string }) => i.id)).toContain(item.id);
    expect((await http.inject(`/api/items/${item.id}`)).statusCode).toBe(200);
    expect((await http.inject("/api/items-expiry")).statusCode).toBe(200);
    expect((await http.inject("/api/item-sync")).statusCode).toBe(200);
    // Switched off with this server already up: its own registered routes close, the core's under its prefix stay.
    const core = await answers(http, coreRequests(item.id));
    expect((await http.inject(`/api/items/${item.id}/flow`)).statusCode).toBe(200);
    syncModules(closed);
    for (const r of ownRequests(item.id)) {
      const res = await http.inject(r);
      expect([res.statusCode, res.json().error], `${r.method} ${r.url}`).toEqual([404, "模块已关闭"]);
    }
    expect((await http.inject(`/api/items/${item.id}/flow`)).statusCode).toBe(404);
    expect(await answers(http, coreRequests(item.id))).toEqual(core);
  } finally { await http.close(); app.db.close(); }
}, 90_000);

it("关掉后事项自己的入口都停，共用工具、需求、外部回写和编码收尾照常，流程跟着关；再开恢复，数据原样", async () => {
  const home = await testHome();
  // --- all on: the data the off phase must leave alone.
  let app = tune(await testApp(home));
  await ensureDefaultSchedules(app);
  await run(app.db, "update schedules set cron='9 9 * * *', enabled=0, last_run_at='2026-12-10T09:30:00.000Z' where id='item-digest'");
  // Expiry has started on this library: an item untouched for 20 days is due now.
  await run(app.db, "insert into kv(key,value) values('item_expiry_backlog',?)", new Date(Date.now() - 30 * DAY).toISOString());
  const stale = await upsertItem(app, undefined, { title: "补齐项目 A 的报销单" }, "user");
  await run(app.db, "update items set created_at=?, updated_at=? where id=?", new Date(Date.now() - 20 * DAY).toISOString(), new Date(Date.now() - 20 * DAY).toISOString(), stale.id);
  await run(app.db, "update item_events set at=? where item_id=?", new Date(Date.now() - 20 * DAY).toISOString(), stale.id);
  const reminder = await upsertItem(app, undefined, { title: "给小王回复排期", kind: "reminder", remindAt: new Date(Date.now() - HOUR).toISOString() }, "user");
  const deadline = await upsertItem(app, undefined, { title: "核对项目 A 的材料", dueAt: new Date(Date.now() + 30 * HOUR).toISOString() }, "user");
  await run(app.db, "update items set created_at=? where id=?", new Date(Date.now() - 48 * HOUR).toISOString(), deadline.id);
  await run(app.db, "update item_events set at=? where item_id=?", new Date(Date.now() - 48 * HOUR).toISOString(), deadline.id);
  const noted = await upsertItem(app, undefined, { title: "跟进项目 A 的发布" }, "user");
  const closedByItself = await upsertItem(app, undefined, { title: "关注项目 A 的报警", kind: "watch" }, "user");
  await upsertItem(app, closedByItself.id, { status: "expired", note: "自动过期：7 天没有新进展" }, "agent");
  const target = await configureTarget(app, "owner", { provider: "demo:issues", target: "repo", spaceId: "personal", importMode: "direct" });
  await syncTarget(app, "owner", target.id);
  const linked = (await one<{ item_id: string }>(app.db, "select item_id from external_item_links"))!.item_id;
  pull.mockClear();
  const onHttp = await serve(app);
  const coreOn = await answers(onHttp, coreRequests(stale.id)).finally(() => onHttp.close());
  expect(coreOn.filter(a => a.request.startsWith("GET ")).map(a => a.status)).toEqual([200, 200]);
  const before = await snapshot(app);
  app.db.close();

  // --- off.
  writeHomeConfig(home, closed);
  app = tune(await testApp(home));
  let http = await serve(app);
  const sweep = vi.spyOn(codeBranch, "settleCodeWorks");
  try {
    await ensureDefaultSchedules(app);
    expect(moduleEnabled("items")).toBe(false);
    expect(moduleSwitch().off).toContainEqual({ id: "items" });
    // flows now owns its context kind; the module switch records which dependency closed it.
    expect(moduleSwitch().off).toContainEqual({ id: "flows", because: "items" });
    expect(contextState().off).toEqual([
      { id: "items", owner: "items", reason: "module" },
      { id: "lines", owner: "lines", reason: "module" },
      { id: "flows", owner: "flows", reason: "module" },
    ]);
    expect(contextActive("requirements")).toBe(true);
    for (const id of ownConsumers) expect(contextState().stopped).toContainEqual({ id, owner: "items", reasons: ["module"] });

    // Tools: its own are gone, the shared three and the requirement tools stay.
    const names = toolList().map(t => t.name);
    for (const name of own) expect(names, name).not.toContain(name);
    for (const name of [...shared, ...requirementTools, "split_requirements"]) expect(names, name).toContain(name);
    expect((await callTool(tool(app), "settle_items", { verdicts: [] })).isError).toBe(true);
    const progress = await callTool(tool(app), "upsert_item", { id: noted.id, note: "关着时记的进展" });
    expect(progress.isError, progress.text).toBe(false);
    expect((await callTool(tool(app), "read_item", { item_id: noted.id })).text).toContain("关着时记的进展");
    expect((await callTool(tool(app), "list_items", {})).text).toContain("跟进项目 A 的发布");
    expect((await callTool(tool(app), "req_tree", { space: "personal" })).isError).toBe(false);

    // Runs, schedules, cards.
    for (const kind of ["items-notice-send", "item-settle", "item-deadline-check"]) expect(__testHandlers.has(kind), kind).toBe(false);
    const schedules = (await http.inject("/api/schedules")).json().schedules.map((s: { id: string }) => s.id);
    expect(schedules).not.toContain("item-digest");
    expect(schedules).not.toContain("item-provider-sync");
    expect(schedules).toContain("item-sweep");
    expect(defaultSchedule("item-digest")).toBeUndefined();
    expect(await triggerSchedule(app, "item-digest")).toBe(false);
    expect(await triggerSchedule(app, "item-provider-sync")).toBe(false);
    for (const handler of ["items-notice-join", "today", "item-deadline-check"]) expect(disabledAskModule(handler), handler).toBe("items");
    expect(disabledAskModule("item-provider-write")).toBeUndefined();

    // Routes: the module's own fifteen are 404; the core's under /api/items/:id/ answer as with it on;
    // the pending list and the requirements stay.
    for (const key of Object.keys(moved)) expect(ROUTE_RULES[key], key).toBeUndefined();
    for (const r of ownRequests(stale.id)) expect((await http.inject(r)).statusCode, `${r.method} ${r.url}`).toBe(404);
    const coreOff = await answers(http, coreRequests(stale.id));
    expect(coreOff).toEqual(coreOn);
    for (const a of coreOff) expect((a.body as { error?: string }).error, a.request).not.toBe("模块已关闭");
    expect((await http.inject("/api/pending")).statusCode).toBe(200);
    expect((await http.inject("/api/requirements?space=personal")).statusCode).toBe(200);

    // No reminder, no deadline check, no digest, no morning card; nothing written.
    const quiet = await snapshot(app);
    expect(await deliverDueReminders(app)).toEqual([]);
    expect(await queueDeadlineCheck(app)).toBeNull();
    expect(await digestFor(app, "owner")).toBeNull();
    expect(await sendItemDigests(app)).toEqual([]);
    expect(await morningDue(app, late())).toBeNull();
    expect(await one(app.db, "select value from kv where key='today_card_day'")).toBeUndefined();
    // item-sweep: the coding part runs, the item part does nothing.
    expect(await sweepItems(app)).toEqual({ expired: [], settle: null });
    expect(await triggerSchedule(app, "item-sweep")).toBe(true);
    await expect.poll(() => sweep.mock.calls.length).toBe(1);
    await syncItemProviders(app);
    expect(pull).not.toHaveBeenCalled();
    expect(await snapshot(app)).toEqual(quiet);
    expect((await getItem(app, stale.id)).status).toBe("open");
    expect((await getItem(app, reminder.id)).remindAt).not.toBeNull();
    expect(await listRuns(app, { kind: "item-settle" })).toEqual([]);
    expect(await listRuns(app, { kind: "item-deadline-check" })).toEqual([]);

    // A status change of an external item still asks to write it back, and the answer writes it.
    await upsertItem(app, linked, { status: "done" }, "user");
    const write = (await providerState(app, "owner", linked))!.write!;
    expect(write.ask_id).toBeTruthy();
    await answerAsk(app, write.ask_id!, { by: "owner", choice: 0 });
    expect(setStatus).toHaveBeenCalledOnce();
    expect(setStatus.mock.calls[0][1]).toEqual({ key: "a", expectedRevision: "1", status: "closed" });
  } finally { await http.close(); app.db.close(); }

  // --- on again: the stored values come back, and the paths run on the same data.
  writeHomeConfig(home, {});
  app = tune(await testApp(home));
  http = await serve(app);
  try {
    await ensureDefaultSchedules(app);
    const after = await snapshot(app);
    expect(after.schedules).toEqual(before.schedules);
    // Only the two the off phase wrote to changed: a note through upsert_item, a status written back.
    for (const row of before.items as { id: string }[]) if (row.id !== linked && row.id !== noted.id) expect(after.items).toContainEqual(row);
    expect(after.events.slice(0, before.events.length)).toEqual(before.events);
    const schedule = (await http.inject("/api/schedules")).json().schedules.find((s: { id: string }) => s.id === "item-digest");
    expect(schedule).toMatchObject({ cron: "9 9 * * *", enabled: false });
    expect((await http.inject(`/api/items/${stale.id}`)).statusCode).toBe(200);
    expect(toolList().filter(t => own.includes(t.name))).toHaveLength(own.length);
    expect(contextState().off).toEqual([]);
    expect((await deliverDueReminders(app)).map(i => i.id)).toEqual([reminder.id]);
    expect((await queueDeadlineCheck(app))?.input).toMatchObject({ itemId: deadline.id });
    expect((await digestFor(app, "owner"))?.closed.map(c => c.id)).toEqual([closedByItself.id]);
    await morningDue(app, late());
    expect(await one(app.db, "select value from kv where key='today_card_day'")).toBeTruthy();
    await syncItemProviders(app);
    expect(pull).toHaveBeenCalled();
    expect((await sweepItems(app)).expired).toContain(stale.id);
  } finally { await http.close(); app.db.close(); }
}, 180_000);

it("关掉重启的 worker 取消排队的收尾和临期预查，写原因，事项留着", async () => {
  const home = await testHome();
  const app = await testApp(home);
  const item = await upsertItem(app, undefined, { title: "核对项目 A 的回执" }, "user");
  const settle = await createRun(app, { kind: "item-settle", userId: "owner", spaceId: "personal", title: "到期前看一眼（1）", input: { expiring: [item.id], task: "" } });
  const check = await createRun(app, { kind: "item-deadline-check", userId: "owner", spaceId: "personal", title: "临期预查", input: { itemId: item.id, deadline: new Date(Date.now() + DAY).toISOString() } });
  const items = await all(app.db, "select * from items order by id");
  app.db.close();
  writeHomeConfig(home, closed);
  const script = `
    import assert from "node:assert/strict";
    import "./src/main.ts";
    import { openHome } from "./test/helpers.ts";
    import { createRun, startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
    const app = await openHome(${JSON.stringify(home)});
    try {
      await startWorker(app);
      for (const id of ${JSON.stringify([settle.id, check.id])}) {
        const old = await waitForRun(app, id);
        assert.equal(old.status, "cancelled"); assert.equal(old.error, "模块 items 已关闭");
      }
      const next = await createRun(app, { kind: "item-settle", userId: "owner", spaceId: "personal", title: "关着时排的收尾", input: { expiring: [], task: "" } });
      const cancelled = await waitForRun(app, next.id);
      assert.equal(cancelled.status, "cancelled"); assert.equal(cancelled.error, "模块 items 已关闭");
    } finally { stopWorker(); app.db.close(); }
  `;
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, encoding: "utf8", timeout: 90_000 });
  expect(worker.status, worker.error?.message ?? worker.stderr + worker.stdout).toBe(0);
  writeHomeConfig(home, {});
  const reopened = await testApp(home);
  try {
    expect(await all(reopened.db, "select * from items order by id")).toEqual(items);
    expect((await listRuns(reopened, { kind: "item-settle" })).map(r => r.status)).toEqual(["cancelled", "cancelled"]);
  } finally { reopened.db.close(); }
}, 120_000);

it("命令行关着时拒绝 omem items 和 omem todo，再开照常；新文件都能单独原生加载", async () => {
  const home = await testHome(closed);
  const env = { ...process.env, OMEM_URL: "", OMEM_TOKEN: "", OMEM_HOME: home };
  const cli = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", ...args], { env, windowsHide: true, encoding: "utf8", timeout: 120_000 });
  for (const args of [["items"], ["todo", "核对项目", "A"]]) {
    const denied = cli(...args);
    expect(denied.status, args.join(" ")).toBe(1);
    expect(denied.stderr).toContain("模块 items 已关闭");
  }
  writeHomeConfig(home, {});
  const made = cli("todo", "核对项目", "A");
  expect(made.status, made.stderr).toBe(0);
  const listed = cli("items");
  expect(listed.status, listed.stderr).toBe(0);
  expect(listed.stdout).toContain("核对项目 A");
  for (const file of ["module.ts", "module/data.ts", "module/http.ts", "module/bound.ts", "tools/manage.ts", "tools/proposals.ts"]) {
    const native = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(resolve("src/context/items", file)).href)})`],
      { windowsHide: true, encoding: "utf8", timeout: 120_000 });
    expect(native.status, `${file}: ${native.error?.message ?? native.stderr}`).toBe(0);
  }
}, 240_000);
