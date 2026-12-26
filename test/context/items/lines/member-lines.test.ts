import { seqMap } from "../../../../src/core/seq.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { accountEntries, accountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { createAsk } from "../../../../src/kernel/asks/asks.ts";
import { getRun, listRuns, stopWorker } from "../../../../src/kernel/agent/run/runs.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { assistDue } from "../../../../src/loops/intake/listen-assist.ts";
import { one, run as sqlRun } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { addChange } from "../../../../src/context/items/changes/changes.ts";
import { defineMetric } from "../../../../src/context/metrics/metrics.ts";
import { lineRoutine } from "../../../../src/context/items/members/member-routine.ts";
import { getItem, upsertItem } from "../../../../src/context/items/store.ts";
import { queueWrapUp } from "../../../../src/context/items/changes/lifecycle.ts";
import { boot } from "../../../../src/main.ts";
import { readyHome } from "../../../helpers.ts";

/**
 * A member's and an observer's work page (docs/v2/kernel/multi-user.md “成员的线”): the lines they may read, whole
 * where they may read everything under them; their own lines; nothing of what they may not read, not
 * even in the numbers.
 */
describe("members' work lines", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-member-lines-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({}));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(async () => {
    setSandboxSupportForTests(undefined);
    await server.close();
    stopWorker();
    app.db.close();
    try { rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* Windows may still hold a file of the account folder. */ }
  });
  const base = app.baseUrl!;
  await createSpace(app, { id: "proj", name: "项目 A" });
  await createSpace(app, { id: "other", name: "项目 B" });
  await createUser(app, { id: "xw", name: "小王" });
  await createUser(app, { id: "yl", name: "小林" });
  await createUser(app, { id: "obs", name: "观察者", role: "observer" });
  await addMember(app, "proj", "xw", "contributor");
  await addMember(app, "proj", "yl", "contributor");
  await addMember(app, "proj", "obs", "reader");
  const tokens: Record<string, string> = Object.fromEntries(await seqMap(["xw", "yl", "obs"], async (u) => [u, await createApiToken(app, u, "test")]));
  const call = (user: string | null, path: string, init: RequestInit & { json?: unknown } = {}) =>
    fetch(base + path, {
      ...init, ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
      headers: { ...(user ? { authorization: `Bearer ${tokens[user]}` } : {}), ...(init.json !== undefined ? { "content-type": "application/json" } : {}) },
    });
  const get = async (user: string | null, path: string) => {
    const r = await call(user, path);
    expect(r.status, `${user} ${path}`).toBe(200);
    return r.json();
  };
  // 小王 may read the owner's lines in 项目 A (看工作线), not the items under them (no 看事项 on others' items).
  await call(null, "/api/members/xw/capabilities", { method: "PUT", json: { preset: "member", overrides: [{ capability: "work.view", scope_kind: "space", scope_id: "proj", effect: "allow" }] } });
  await call(null, "/api/members/yl/capabilities", { method: "PUT", json: { preset: "member", overrides: [{ capability: "work.view", scope_kind: "space", scope_id: "proj", effect: "allow" }] } });

  const item = (input: Record<string, unknown>) => upsertItem(app, undefined, input as never, "user");
  const under = (child: string, parent: string) => sqlRun(app.db, "update items set parent_id = ? where id = ?", parent, child);
  const now = (id: string, text: string) => sqlRun(app.db, "update items set now = ? where id = ?", JSON.stringify({ text, people: [{ name: "小周", role: "后端" }], weeks: [{ label: "本周", text }], at: new Date().toISOString(), runId: null }), id);
  // The owner's line in 项目 A with one item in 项目 B under it: partial for everyone but the owner.
  const mixed = await item({ spaceId: "proj", kind: "line", title: "退款改造" });
  const seen = await item({ spaceId: "proj", kind: "todo", title: "退款接口联调" });
  const away = await item({ spaceId: "other", kind: "todo", title: "隐藏的合同评审" });
  await under(seen.id, mixed.id); await under(away.id, mixed.id);
  await now(mixed.id, "截至今天合同评审卡住了");
  await addChange(app, { itemId: seen.id, type: "decision", summary: "接口按新版走", origin: "owner" });
  await addChange(app, { itemId: away.id, type: "blocker", summary: "隐藏变化：合同条款没谈拢", origin: "owner" });
  await sqlRun(app.db, "insert into item_next(id,item_id,text,why,refs,kind,status,created_at,updated_at) values('nx-mixed',?,?,?,'[]','ask','open',?,?)", mixed.id, "去问合同进度", "隐藏的理由", new Date().toISOString(), new Date().toISOString());
  // The owner's line in 项目 A with everything in 项目 A: whole for the observer.
  const whole = await item({ spaceId: "proj", kind: "line", title: "会员体系" });
  const wholeChild = await item({ spaceId: "proj", kind: "todo", title: "会员等级表" });
  await under(wholeChild.id, whole.id);
  await now(whole.id, "截至今天等级表定了");
  // The owner's line in the owner's personal space: nobody else's.
  const personal = await item({ spaceId: "personal", kind: "line", title: "本人自己的线" });
  // Another member's line in the same space.
  const ylLine = await item({ spaceId: "proj", kind: "line", title: "小林的线", userId: "yl" });

  it("gives the observer the lines of readable spaces, whole only where nothing under them is hidden", async () => {
    const work = await get("obs", "/api/work");
    const ids = work.lines.map((l: { id: string }) => l.id);
    expect(ids).toEqual(expect.arrayContaining([mixed.id, whole.id]));
    expect(ids).not.toContain(personal.id);
    expect(ids).not.toContain(ylLine.id);
    const m = work.lines.find((l: { id: string }) => l.id === mixed.id);
    expect(m.partial).toBe(true);
    expect(m.now).toBeNull();
    expect(m.next).toEqual([]);
    expect(m.children.map((c: { id: string }) => c.id)).toEqual([seen.id]);
    // Only the change on what they may read counts.
    expect(m.counts.changes).toBe(1);
    const w = work.lines.find((l: { id: string }) => l.id === whole.id);
    expect(w.partial).toBe(false);
    expect(w.now.text).toBe("截至今天等级表定了");
    expect(w.person.id).toBe("owner");
    const text = JSON.stringify(work);
    for (const secret of ["隐藏的合同评审", "隐藏变化", "合同评审卡住了", "隐藏的理由", "去问合同进度", away.id]) expect(text).not.toContain(secret);
    // Their own “等我的”: nothing waits for them.
    expect(work.waiting.total).toBe(0);
  });

  it("链路和指标只计算工作线上可见分支，直接请求隐藏子项也不可读", async () => {
    const line = await item({ spaceId: "proj", kind: "line", title: "联调验证" });
    const visible = await item({ spaceId: "proj", title: "可见工作" });
    const hidden = await item({ spaceId: "proj", title: "等本人处理", status: "waiting" });
    const nested = await item({ spaceId: "proj", title: "等待项的子项" });
    await under(visible.id, line.id);
    await under(hidden.id, line.id);
    await under(nested.id, hidden.id);
    for (const child of [visible, hidden, nested]) {
      await defineMetric(app, { itemId: child.id, spaceId: "proj", name: child.title, query: "日报" });
      await sqlRun(app.db, "insert into study_findings(id,item_id,kind,title,repro,trials,state,round,created_at,updated_at) values(?,?,'defect',?,'步骤','[]','new',1,?,?)",
        child.id, child.id, child.title, child.createdAt, child.createdAt);
    }
    const chain = await get("obs", `/api/items/${line.id}/chain`);
    expect(chain.groups.map((g: {item: {id: string}}) => g.item.id)).toEqual([visible.id]);
    expect(chain.counts.findings).toBe(1);
    expect((await get(null, `/api/items/${line.id}/chain`)).counts.findings).toBe(3);
    expect((await get("obs", `/api/metrics?item=${line.id}`)).map((m: {itemId: string}) => m.itemId)).toEqual([visible.id]);
    expect(await get(null, `/api/metrics?item=${line.id}`)).toHaveLength(3);
    for (const url of [`/api/items/${nested.id}/chain`, `/api/metrics?item=${nested.id}`]) {
      expect((await call("obs", url)).status).toBe(404);
    }
  });

  it("keeps a line's page to what the observer may read", async () => {
    const d = await get("obs", `/api/work/${mixed.id}`);
    expect(d.partial).toBe(true);
    expect(d.now).toBeNull();
    expect(d.item.now).toBeNull();
    expect(d.can).toEqual({ edit: false, operate: false });
    expect(d.children.map((c: { id: string }) => c.id)).toEqual([seen.id]);
    expect(d.timeline.map((c: { summary: string }) => c.summary)).toEqual(["接口按新版走"]);
    expect(d.chats).toEqual([]);
    const text = JSON.stringify(d);
    for (const secret of ["隐藏的合同评审", "隐藏变化", "合同评审卡住了", "隐藏的理由", away.id]) expect(text).not.toContain(secret);
    for (const id of [away.id, personal.id, ylLine.id]) expect((await call("obs", `/api/work/${id}`)).status).toBe(404);
    const full = await get("obs", `/api/work/${whole.id}`);
    expect(full.now.text).toBe("截至今天等级表定了");
    expect(full.children.map((c: { id: string }) => c.id)).toEqual([wholeChild.id]);
  });

  it("leaves hidden changes out of 按时间 and hidden summaries out of the ended lines", async () => {
    const acts = await get("obs", "/api/work/activities");
    expect(JSON.stringify(acts)).not.toContain("隐藏变化");
    expect(JSON.stringify(acts)).toContain("接口按新版走");
    expect((await call("obs", `/api/work/activities?line=${personal.id}`)).status).toBe(403);
    const ended = await item({ spaceId: "proj", kind: "line", title: "旧版下线" });
    const endedAway = await item({ spaceId: "other", kind: "todo", title: "隐藏的收尾" });
    await under(endedAway.id, ended.id);
    await sqlRun(app.db, "update items set status = 'done', closed_at = ?, now = ? where id = ?", new Date().toISOString(), JSON.stringify({ text: "x", people: [], weeks: [], at: new Date().toISOString(), runId: null, summary: "隐藏的小结" }), ended.id);
    const list = await get("obs", "/api/work/ended");
    const row = list.items.find((e: { id: string }) => e.id === ended.id);
    expect(row).toBeTruthy();
    expect(row.summary).toBeNull();
    expect(JSON.stringify(list)).not.toContain("隐藏的小结");
    // Nor can they find it by what its summary says.
    expect((await get("obs", "/api/work/ended?q=" + encodeURIComponent("隐藏的小结"))).items).toEqual([]);
  });

  it("gives a member with 看工作线 but not 看事项 the owner's lines without what is under them", async () => {
    const work = await get("xw", "/api/work");
    const w = work.lines.find((l: { id: string }) => l.id === whole.id);
    expect(w.partial).toBe(true);
    expect(w.now).toBeNull();
    expect(w.children).toEqual([]);
    expect(work.lines.map((l: { id: string }) => l.id)).not.toContain(ylLine.id);
    expect(JSON.stringify(work)).not.toContain("会员等级表");
    expect((await call("xw", `/api/work/${wholeChild.id}`)).status).toBe(404);
  });

  it("lets a member make their own line, hang their items under it and write its next steps", async () => {
    const made = await (await call("xw", "/api/items", { method: "POST", json: { kind: "line", space: "proj", title: "小王的导出改造" } })).json();
    expect(made.userId).toBe("xw");
    const todo = await (await call("xw", "/api/items", { method: "POST", json: { kind: "todo", space: "proj", title: "导出字段梳理" } })).json();
    expect((await call("xw", `/api/items/${todo.id}/parent`, { method: "PUT", json: { parent: made.id } })).status).toBe(200);
    const step = await call("xw", `/api/work/${made.id}/next`, { method: "POST", json: { text: "和小周对一遍字段", kind: "ask" } });
    expect(step.status).toBe(200);
    await now(made.id, "截至今天字段梳理了一半");
    const work = await get("xw", "/api/work");
    const mine = work.lines.find((l: { id: string }) => l.id === made.id);
    expect(mine).toMatchObject({ partial: false, mine: true });
    expect(mine.now.text).toBe("截至今天字段梳理了一半");
    expect(mine.next.map((n: { text: string }) => n.text)).toEqual(["和小周对一遍字段"]);
    expect(mine.children.map((c: { id: string }) => c.id)).toEqual([todo.id]);
    const d = await get("xw", `/api/work/${made.id}`);
    expect(d.can).toEqual({ edit: true, operate: true });
    // The owner's page stays the owner's: nobody else's line comes into it.
    const owner = await get(null, "/api/work");
    expect(owner.lines.map((l: { id: string }) => l.id)).not.toContain(made.id);
    // Not on anyone else's line, not even in the same space.
    expect((await call("yl", `/api/work/${made.id}/next`, { method: "POST", json: { text: "替他写" } })).status).toBe(403);
    expect((await call("yl", `/api/work/${made.id}`)).status).toBe(404);
    const ylTodo = await (await call("yl", "/api/items", { method: "POST", json: { kind: "todo", space: "proj", title: "小林的事" } })).json();
    expect((await call("yl", `/api/items/${ylTodo.id}/parent`, { method: "PUT", json: { parent: made.id } })).status).toBe(403);
  });

  it("refuses a member every change to the owner's lines", async () => {
    const own = await (await call("xw", "/api/items", { method: "POST", json: { kind: "todo", space: "proj", title: "我的待办" } })).json();
    const change = (await addChange(app, { itemId: whole.id, type: "info", summary: "本人的变化", origin: "owner" }))!;
    await sqlRun(app.db, "insert into item_next(id,item_id,text,why,refs,kind,status,created_at,updated_at) values('nx-whole',?,'本人的下一步','','[]','read','open',?,?)", whole.id, new Date().toISOString(), new Date().toISOString());
    for (const [method, path, json] of [
      ["POST", `/api/work/${whole.id}/next`, { text: "替本人写" }],
      ["PUT", `/api/work/${whole.id}/phase`, { phase: "watching" }],
      ["POST", `/api/work/${whole.id}/refresh`, undefined],
      ["PUT", `/api/items/${wholeChild.id}/parent`, { parent: null }],
      ["PUT", `/api/items/${own.id}/parent`, { parent: whole.id }],
      ["PUT", "/api/item-next/nx-whole", { status: "declined" }],
      ["PUT", `/api/item-changes/${change}/noise`, { noise: true }],
    ] as const) {
      for (const user of ["xw", "obs"]) expect((await call(user, path, { method, ...(json ? { json } : {}) })).status, `${user} ${method} ${path}`).toBeGreaterThanOrEqual(403);
    }
    expect((await call("obs", "/api/items", { method: "POST", json: { kind: "line", space: "proj", title: "观察者的线" } })).status).toBe(403);
    expect((await call("obs", "/api/work/routine", { method: "PUT", json: { on: true } })).status).toBe(403);
  });

  it("gives a member their own 等我的, the owner theirs, and 今天 as it reads for each", async () => {
    const mine = await item({ spaceId: "proj", kind: "todo", title: "小王的发布", userId: "xw" });
    const ownerItem = await item({ spaceId: "proj", kind: "todo", title: "本人的发布" });
    const at = new Date().toISOString();
    const def = JSON.stringify({ name: "发布", stages: [{ id: "ship", name: "上线" }] });
    for (const i of [mine, ownerItem]) {
      await sqlRun(app.db, "insert into item_flows(item_id,flow_id,definition,started_at,started_by,updated_at) values(?,?,?,?,?,?)", i.id, "flow", def, at, i.userId, at);
      await sqlRun(app.db, "insert into item_stages(item_id,stage_id,state,since,updated_at) values(?,'ship','gated',?,?)", i.id, at, at);
    }
    const theirs = await createAsk(app, { runId: null, conversationId: null, userId: "xw", question: "小王要回答的问题？" });
    const owners = await createAsk(app, { userId: "owner", runId: null, conversationId: null, question: "本人要回答的问题？" });
    const p = (await get("xw", "/api/pending")) as { id: string; href: string }[];
    const ids = p.map((x) => x.id);
    expect(ids).toEqual(expect.arrayContaining([`ask:${theirs.id}`, `stage:${mine.id}:ship`]));
    expect(ids).not.toContain(`ask:${owners.id}`);
    expect(ids).not.toContain(`stage:${ownerItem.id}:ship`);
    expect(p.find((x) => x.id === `stage:${mine.id}:ship`)!.href).toBe(`#/work/${encodeURIComponent(mine.id)}`);
    const o = ((await get(null, "/api/pending")) as { id: string }[]).map((x) => x.id);
    expect(o).toEqual(expect.arrayContaining([`ask:${owners.id}`, `stage:${ownerItem.id}:ship`]));
    expect(o).not.toContain(`ask:${theirs.id}`);
    expect(o).not.toContain(`stage:${mine.id}:ship`);
    expect((await get("obs", "/api/pending"))).toEqual([]);
    const today = (await get("xw", "/api/work/today")).text as string;
    expect(today).toContain("要你定的");
    expect(today).not.toContain("在下面选");
    expect(today).not.toContain("本人要回答的问题");
    expect(today).not.toContain("下面能选的选了再提交");
  });

  it("does not run the routine work on a member's line unless the owner turned it on and an allowed account source can take it", async () => {
    const line = await item({ spaceId: "proj", kind: "line", title: "小王要每天看的线", userId: "xw" });
    await saveContext(app, { kind: "item", itemId: line.id, name: line.title });
    const ownerLine = await item({ spaceId: "proj", kind: "line", title: "本人要每天看的线" });
    await saveContext(app, { kind: "item", itemId: ownerLine.id, name: ownerLine.title });
    const looks = (ids: string[]) => seqMap(ids, async (id) => (await getRun(app, id)).input.lineState);
    let ran = await looks(await assistDue(app));
    expect(ran).toContain(ownerLine.id);
    expect(ran).not.toContain(line.id);
    expect(await lineRoutine(app, "xw")).toMatchObject({ on: false, ready: false });
    // Only the owner turns it on (members.assist); a member may not, through either route.
    expect((await call("xw", "/api/work/routine", { method: "PUT", json: { on: true } })).status).toBe(403);
    expect((await call("xw", "/api/members/assist", { method: "PUT", json: { people: { xw: { routine: true } } } })).status).toBe(403);
    // Turned on with only their own account allowed, but none logged in: still nothing, and the page says why.
    expect((await call(null, "/api/members/assist", { method: "PUT", json: { people: { xw: { routine: true, uses: ["own"] } } } })).status).toBe(200);
    setSandboxSupportForTests({ ok: true } as never);
    ran = await looks(await assistDue(app));
    expect(ran).not.toContain(line.id);
    const routine = (await get("xw", "/api/work")).routine;
    expect(routine).toMatchObject({ on: true, ready: false });
    expect(routine.reason).toContain("登录");
    expect((await call("xw", `/api/work/${line.id}/refresh`, { method: "POST" })).status).toBe(409);
    // Logged in to an account of their own: the look runs, and only on that account.
    const backend = accountEntries(app)[0];
    expect(backend).toBeTruthy();
    mkdirSync(accountHome(app, "xw"), { recursive: true });
    await sqlRun(app.db, "insert into kv(key,value) values(?,?)", `agent_account:xw:${backend.id}`, JSON.stringify({ state: "logged-in" }));
    expect((await lineRoutine(app, "xw")).ready).toBe(true);
    const ids = await assistDue(app);
    const look = (await seqMap(ids, (id) => getRun(app, id))).find((r) => r.input.lineState === line.id)!;
    expect(look).toBeTruthy();
    expect((await one<{ u: string }>(app.db, "select user_id u from runs where id = ?", look.id))!.u).toBe("xw");
    expect(look.input).toMatchObject({ routine: true, accountUses: ["own"] });
    // Someone else may not switch it for them; the owner may.
    expect((await call("yl", "/api/work/routine", { method: "PUT", json: { on: false, user: "xw" } })).status).toBe(403);
    expect((await call(null, "/api/work/routine", { method: "PUT", json: { on: false, user: "xw" } })).status).toBe(200);
    expect((await lineRoutine(app, "xw")).on).toBe(false);
    // Nor the wrap-up after it ends.
    expect(await queueWrapUp(app, await getItem(app, line.id))).toBeNull();
    expect((await listRuns(app, { kind: "agent" })).filter((r) => r.input.lineState === line.id)).toHaveLength(1);
  });

  it("a member reads what the owner turned on for them and turns push or the daily card off; the owner's settings stay his", async () => {
    // The owner's view: defaults, overrides, and each member's effective values.
    expect((await call("xw", "/api/members/assist")).status).toBe(403);
    expect((await call("xw", "/api/members/yl/assist")).status).toBe(403);
    expect((await call(null, "/api/members/assist", { method: "PUT", json: { defaults: { push: true, today: true, todayAt: "08:30" }, people: { yl: { push: false } } } })).status).toBe(200);
    const all = await get(null, "/api/members/assist");
    expect(all.defaults).toMatchObject({ push: true, today: true, todayAt: "08:30", perDay: 12, uses: ["own", "shared"] });
    expect(all.members.find((m: { id: string }) => m.id === "yl")).toMatchObject({ override: { push: false }, push: { on: false, locked: true } });
    expect((await get(null, "/api/members/xw/assist")).effective).toMatchObject({ push: true, today: true });
    expect((await call(null, "/api/members/assist", { method: "PUT", json: { defaults: { uses: ["own", "own"] } } })).status).toBe(400);
    // The member's own page.
    const mine = await get("xw", "/api/me/assist");
    expect(mine).toMatchObject({ push: { on: true, locked: false }, today: { on: true, at: "08:30", lark: false } });
    expect(mine.routine).toBeTruthy();
    expect((await call("xw", "/api/me/assist", { method: "PUT", json: { push: false } })).status).toBe(200);
    expect((await get("xw", "/api/me/assist")).push.on).toBe(false);
    // Not the routine, the sources or the cap; and what the owner turned off for him stays off.
    expect((await call("xw", "/api/me/assist", { method: "PUT", json: { routine: true } })).status).toBe(400);
    expect((await call("yl", "/api/me/assist", { method: "PUT", json: { push: true } })).status).toBe(409);
    expect((await call("yl", "/api/me/assist", { method: "PUT", json: { today: false } })).status).toBe(200);
    expect((await get(null, "/api/members/yl/assist")).self).toEqual({ today: false });
    // The owner has no such page of his own: his switches are in 设置 → 通知.
    expect(await get(null, "/api/me/assist")).toEqual({ owner: true });
  });
});
