import { afterEach, describe, expect, it, vi } from "vitest";
import { getRun, listRuns, runUser } from "../../../src/kernel/agent/run/runs.ts";
import { mayStayQuiet } from "../../../src/loops/chat/quiet.ts";
import { one, run } from "../../../src/core/db.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { assistDue } from "../../../src/loops/intake/listen-assist.ts";
import { defineMetric } from "../../../src/context/metrics/metrics.ts";
import { setParent } from "../../../src/context/items/parent.ts";
import { addItemEvent, getItem, upsertItem } from "../../../src/context/items/store.ts";
import { addPerson } from "../../../src/context/items/members/people.ts";
import { submitLineState } from "../../../src/context/items/work/lines.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { setAssist } from "../../../src/kernel/identity/member-assist.ts";
import * as memberRunAi from "../../../src/kernel/agent/accounts/member-run-ai.ts";
import { testApp } from "../../helpers.ts";

describe("where a line stands (item 关注 assist)", () => {
  it("looks at a live matter about once a day, hands in its state instead of notifying, and never codes or posts", async () => {
    const app = testApp();
    const item = upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "新版消息中心", dueAt: new Date(Date.now() + 2 * 86400_000).toISOString() } as never, "user");
    const c = saveContext(app, { kind: "item", itemId: item.id, name: "新版消息中心" });
    expect(c.knobs.assist).toBe("act");
    saveContext(app, { id: c.id, kind: "item", knobs: { assist: "suggest" } });
    defineMetric(app, { name: "消息中心报错", query: "前端监控：/message 的 JS 报错", itemId: item.id });
    const ids = await assistDue(app);
    expect(ids).toHaveLength(1);
    const r = getRun(app, ids[0]);
    expect(r.input.lineState).toBe(item.id);
    const task = String(r.input.task);
    expect(task).toContain("新版消息中心");
    expect(task).toContain("消息中心报错");
    expect(task).toContain("还没有观测计划");
    expect(task).toContain("submit_line_state");
    expect(task).toContain("只看不动手");
    expect(task).not.toContain("用 notify 发");
    const deny = (r.input.assistantScope as { denyTools: string[] }).denyTools;
    for (const t of ["delegate_code", "lark_send", "save_rule", "metric_define", "notify"]) expect(deny).toContain(t);
    expect(mayStayQuiet(app, r)).toBe(true);
    // Not again within the day, even once its run is done.
    run(app.db, "update runs set status = 'done' where id = ?", r.id);
    expect(await assistDue(app)).toHaveLength(0);
  });

  it("上次看过以后没有变化就不起，沿用上次的现状并写明从几号起；有变化时把变化列进任务", async () => {
    const app = testApp();
    const line = upsertItem(app, undefined, { spaceId: "personal", kind: "line", title: "项目 A 上线" }, "user");
    const child = upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "接口联调" }, "user");
    setParent(app, child.id, line.id);
    saveContext(app, { kind: "item", itemId: line.id });
    const DAY = 86400_000, first = (await assistDue(app))[0];
    expect(String(getRun(app, first).input.task)).toContain("读这条线和下面的工作项");
    run(app.db, "update runs set status = 'running' where id = ?", first);
    submitLineState(app, first, { now: "截至今天，接口联调了一半", people: [], weeks: [], next: [] });
    // 这次看的时候自己挂的材料不算新的变化。
    await new Promise(r => setTimeout(r, 5));
    addItemEvent(app, child.id, "note", "挂上了接口文档", "agent", [], first);
    run(app.db, "update runs set status = 'done' where id = ?", first);
    const looked = one<{ value: string }>(app.db, "select value from kv where key = ?", `listen_assist:${line.id}`)!.value;
    expect(await assistDue(app, Date.now() + DAY)).toEqual([]);
    expect(getItem(app, line.id).now).toMatchObject({ text: "截至今天，接口联调了一半", quietSince: looked });
    expect(listRuns(app, { kind: "agent" })).toHaveLength(1);

    addItemEvent(app, child.id, "note", "小王说接口周四才能给", "agent", ["src:s1#L3"]);
    const next = await assistDue(app, Date.now() + DAY);
    expect(next).toHaveLength(1);
    const task = String(getRun(app, next[0]).input.task);
    expect(task).toContain("上次看过以后的变化");
    expect(task).toMatch(new RegExp(`${child.id}「接口联调」：小王说接口周四才能给 src:s1#L3`));
    expect(task.split("上次看过以后的变化")[1].split("## 数据")[0]).not.toContain("挂上了接口文档");
    expect(task).toContain("不用逐个工作项去查");
    expect(getItem(app, line.id).now!.quietSince).toBeUndefined();
    // 这次没看成：下次照样要看，不当成看过。
    run(app.db, "update runs set status = 'failed' where id = ?", next[0]);
    expect(await assistDue(app, Date.now() + DAY)).toHaveLength(1);
  });

  it("线下面的事项快到期、到期各看一次，不会每天重复看", async () => {
    const app = testApp(), DAY = 86400_000, start = Date.now();
    const line = upsertItem(app, undefined, { spaceId: "personal", kind: "line", title: "项目 A 上线" }, "user");
    const child = upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "压测", dueAt: new Date(start + 5 * DAY).toISOString() }, "user");
    setParent(app, child.id, line.id);
    saveContext(app, { kind: "item", itemId: line.id });
    const look = async (days: number) => {
      const at = start + days * DAY + 1000, ids = await assistDue(app, at);
      for (const id of ids) run(app.db, "update runs set status = 'done' where id = ?", id);
      if (ids.length) run(app.db, "update kv set value = ? where key = ?", new Date(at).toISOString(), `listen_assist:${line.id}`);
      return ids.map(id => getRun(app, id).input.why);
    };
    expect(await look(0)).toEqual(["有新变化"]);
    expect(await look(1)).toEqual([]);
    expect(await look(2)).toEqual(["截止时间近了"]);
    expect(await look(3)).toEqual([]);
    expect(await look(4)).toEqual([]);
    expect(await look(5)).toEqual(["截止时间近了"]);
    expect(await look(6)).toEqual([]);
  });

  it("does the read-only part itself when set to act, and leaves closed, quiet or child matters alone", async () => {
    const app = testApp();
    const live = upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "旧平台迁移" } as never, "user");
    const done = upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "做完的" } as never, "user");
    run(app.db, "update items set status = 'done' where id = ?", done.id);
    saveContext(app, { kind: "item", itemId: live.id, knobs: { assist: "act" } });
    saveContext(app, { kind: "item", itemId: done.id });
    const off = upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "不推进的" } as never, "user");
    saveContext(app, { kind: "item", itemId: off.id, knobs: { assist: "off" } });
    // A work item under a line has no look of its own (its 关注 folded into the line's, which is off here).
    const line = upsertItem(app, undefined, { spaceId: "personal", kind: "line", title: "项目 A" } as never, "user");
    const child = upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "项目 A 的接口" } as never, "user");
    saveContext(app, { kind: "item", itemId: line.id, knobs: { assist: "off" } });
    saveContext(app, { kind: "item", itemId: child.id });
    setParent(app, child.id, line.id);
    const ids = await assistDue(app);
    expect(ids).toHaveLength(1);
    const r = getRun(app, ids[0]);
    expect(String(r.input.task)).toContain("能只读完成的先做");
    // A look at a line records numbers for the metrics it has; it does not make new ones.
    expect((r.input.assistantScope as { denyTools: string[] }).denyTools).toContain("metric_define");
    expect((r.input.assistantScope as { denyTools: string[] }).denyTools).not.toContain("metric_record");
    expect(listRuns(app, { kind: "agent" }).every((x) => x.input.listenAssist)).toBe(true);
  });
});

describe("共同的线不用有关注也每天看一眼", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const DAY = 86400_000;
  /** 项目 A 里 `owner` 的一条线，小林也在跟；没有关注。 */
  function team(owner: string) {
    const app = testApp();
    createSpace(app, { id: "proj", name: "项目 A" });
    for (const [id, name] of [["xw", "小王"], ["xl", "小林"]]) {
      createUser(app, { id, name });
      addMember(app, "proj", id, "contributor");
      run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,'work.view','space','proj','allow','0','owner','0')", id);
    }
    const line = upsertItem(app, undefined, { userId: owner, spaceId: "proj", kind: "line", title: "项目 A 上线" }, "user");
    addPerson(app, line.id, "xl", {}, owner);
    return { app, line };
  }
  const finish = (app: ReturnType<typeof testApp>, id: string) => run(app.db, "update runs set status = 'done' where id = ?", id);

  it("只看不动手，也不替它建关注；一天一次，没变化不看，快到期再看，当天满 8 条就停", async () => {
    const { app, line } = team("owner");
    upsertItem(app, undefined, { spaceId: "proj", kind: "line", title: "只有自己的线" }, "user");
    const ids = await assistDue(app);
    expect(ids).toHaveLength(1);
    const r = getRun(app, ids[0]);
    expect(r.input).toMatchObject({ lineState: line.id, assistantScope: { spaces: ["proj"], userId: "owner" } });
    expect(String(r.input.task)).toContain("只看不动手");
    expect(mayStayQuiet(app, r)).toBe(true);
    expect(listRuns(app, { kind: "agent" })).toHaveLength(1);
    // 交回的下一步都等人定，宿主不自己开始。
    run(app.db, "update runs set status = 'running' where id = ?", r.id);
    submitLineState(app, r.id, { now: "截至今天接口联调完", people: [], weeks: [], next: [{ text: "核对回归清单", why: "周五上线", refs: [], kind: "read" }], for_people: [] } as never);
    expect(listRuns(app, { kind: "agent" })).toHaveLength(1);
    finish(app, r.id);
    expect(await assistDue(app)).toEqual([]);
    // 之后没动过就不看，三天内到期再看。
    const later = Date.now() + 2 * DAY;
    run(app.db, "update items set updated_at = '2026-01-01T00:00:00.000Z' where id = ?", line.id);
    expect(await assistDue(app, later)).toEqual([]);
    run(app.db, "update items set due_at = ? where id = ?", new Date(later + DAY).toISOString(), line.id);
    const again = await assistDue(app, later);
    expect(again.map(id => getRun(app, id).input.why)).toEqual(["截止时间近了"]);
    finish(app, again[0]);
    for (let i = 0; i < 8; i++) addPerson(app, upsertItem(app, undefined, { spaceId: "proj", kind: "line", title: `需求 ${i}` }, "user").id, "xl", {}, "owner");
    expect(await assistDue(app)).toHaveLength(6);
  });

  it("关注里把主动推进关掉的不看；有关注的按关注里设的来，只看一次", async () => {
    const { app, line } = team("owner");
    const c = saveContext(app, { kind: "item", itemId: line.id, knobs: { assist: "off" } });
    expect(await assistDue(app)).toEqual([]);
    saveContext(app, { id: c.id, kind: "item", knobs: { assist: "act" } });
    const ids = await assistDue(app);
    expect(ids).toHaveLength(1);
    expect(String(getRun(app, ids[0]).input.task)).toContain("能只读完成的先做");
  });

  it("主人是成员：没开例行推进也没有共享后端时不看；看线的角色有共享后端时用它看，不退回他自己的账号，每天的次数照旧", async () => {
    const { app, line } = team("xw");
    expect(await assistDue(app)).toEqual([]);
    const shared = vi.spyOn(memberRunAi, "backgroundShared").mockReturnValue({ id: "team", profile: { id: "team" } as never });
    // 他自己的线照旧要例行推进开着。
    const own = upsertItem(app, undefined, { userId: "xw", spaceId: "proj", kind: "line", title: "小王自己的线" }, "user");
    saveContext(app, { kind: "item", itemId: own.id });
    const ids = await assistDue(app);
    expect(ids.map(id => getRun(app, id).input.lineState)).toEqual([line.id]);
    expect(runUser(app, ids[0])).toBe("xw");
    expect(getRun(app, ids[0]).input).toMatchObject({ sharedLine: true, routine: true, accountUses: ["shared"] });
    finish(app, ids[0]);
    setAssist(app, { people: { xw: { perDay: 1 } } });
    const other = upsertItem(app, undefined, { userId: "xw", spaceId: "proj", kind: "line", title: "项目 A 二期" }, "user");
    addPerson(app, other.id, "xl", {}, "xw");
    expect(await assistDue(app)).toEqual([]);
    setAssist(app, { people: { xw: { perDay: 5 } } });
    run(app.db, "update users set disabled_at = '2026-12-01' where id = 'xw'");
    expect(await assistDue(app)).toEqual([]);
    run(app.db, "update users set disabled_at = null where id = 'xw'");
    shared.mockReturnValue({ id: "team", why: "并发已满" });
    expect(await assistDue(app)).toEqual([]);
  });
});
