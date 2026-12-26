import { seqEach, seqMap } from "../../../src/core/seq.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { addItemEvent, upsertItem } from "../../../src/context/items/store.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { changeKinds, NO_CHANGE, workChanges, type ChangeQuery, type Cursor, type WorkChange } from "../../../src/context/work/changes.ts";
import { runWorkState, workFacts, workFactsChanged, workFactsText } from "../../../src/context/work/work-state-job.ts";
import { __testHandlers, createRun } from "../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { commitFresh, freshPage } from "../../../src/loops/supervise/heartbeat-gate.ts";
import { weeklyTask } from "../../../src/loops/supervise/weekly-report.ts";
import { testApp } from "../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  await new Promise<void>(r => setImmediate(r));
});

const T = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();
const every = [...changeKinds.work, ...changeKinds.materials];
async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.timezone = "UTC";
  await createSpace(app, { id: "shop", name: "示例商城" });
  await createUser(app, { id: "member", name: "小林" });
  await addMember(app, "shop", "member", "editor");
  let n = 0;
  const item = async (userId: string, title: string, minute: number, spaceId = "shop") => {
    const i = await upsertItem(app, undefined, { userId, spaceId, kind: "todo", title }, "user");
    await run(app.db, "update item_events set at = ? where item_id = ?", T(minute), i.id);
    await run(app.db, "update items set created_at = ?, updated_at = ? where id = ?", T(minute), T(minute), i.id);
    return i.id;
  };
  const event = async (id: string, minute: number, text: string, kind = "updated") => {
    await addItemEvent(app, id, kind, text);
    await run(app.db, "update item_events set at = ? where id = (select max(id) from item_events)", T(minute));
  };
  const doc = async (title: string, minute: number, spaceId = "shop", kind: "doc" | "chat" = "doc") => {
    const id = (await upsertSource(app, { spaceId, kind, uri: `${title}.md`, title, text: `${title} 的正文` })).id;
    await run(app.db, "update sources set updated_at = ?, captured_at = ? where id = ?", T(minute), T(minute), id);
    return id;
  };
  const stage = (id: string, minute: number, to: string, note = "") =>
    run(app.db, "insert into item_stage_log(item_id,stage_id,at,from_state,to_state,actor,note) values(?,'开发',?,'doing',?,'agent',?)", id, T(minute), to, note);
  const meeting = async (topic: string, minute: number, source: string | null, answer = "") => {
    const id = `m${++n}`;
    await run(app.db, "insert into lark_meetings(meeting_id,topic,status,source_id,started_at,updated_at) values(?,?,'ended',?,?,?)", id, topic, source, T(minute), T(minute));
    if (answer) {
      const r = await createRun(app, { kind: "agent", userId: "owner", spaceId: "personal", title: topic });
      await run(app.db, "update runs set lane=?, status='done', output=?, finished_at=? where id=?", `meeting:${id}`, JSON.stringify({ answer }), T(minute + 1), r.id);
    }
  };
  const metric = async (spaceId: string, name: string, minute: number) => {
    const id = `mt${++n}`;
    await run(app.db, "insert into metrics(id,name,space_id,status,last_at,created_at,updated_at) values(?,?,?,'active',?,?,?)", id, name, spaceId, T(minute), T(0), T(0));
    await seqEach([100, 100, 100, 300], (value, i) => run(app.db, "insert into metric_points(metric_id,at,value,dims,created_at) values(?,?,?,'{}',?)", id, T(minute - 3 + i), value, T(minute - 3 + i)));
  };
  const code = async (userId: string, title: string, minute: number) => {
    const r = await createRun(app, { kind: "code", userId, spaceId: "shop", title });
    await run(app.db, "update runs set status='done', created_at=?, finished_at=? where id=?", T(minute), T(minute), r.id);
    return r.id;
  };
  const list = (q: Partial<ChangeQuery> = {}) => workChanges(app, { userId: "owner", spaces: ["personal", "shop"], since: T(0), kinds: every, limit: 100, alone: true, ...q });
  return { app, item, event, doc, stage, meeting, metric, code, list };
}
const said = (cs: WorkChange[]) => cs.map(c => `${c.kind} ${c.title}：${c.text}`);

describe("一段时间里变了什么", () => {
  it("列出事项、流程、会议、指标、编码和材料的变化，按时间排，各带出处", async () => {
    const { item, event, doc, stage, meeting, metric, code, list } = await setup();
    const id = await item("owner", "退款改造", 1);
    await event(id, 2, "状态：open → waiting；截止：无 → 2026-12-10");
    await stage(id, 3, "blocked", "等接口字段");
    const record = await doc("评审记录", 4);
    await meeting("退款评审", 5, record, "定了按行退款");
    await metric("shop", "退款成功率", 10);
    const work = await code("owner", "改退款接口", 11);
    const { changes, next } = await list();
    expect(next).toBeNull();
    expect(changes.map(c => c.kind)).toEqual(["item", "item", "flow", "doc", "meeting", "meeting", "metric", "code"]);
    expect(said(changes)).toEqual(expect.arrayContaining([
      "item 退款改造：状态：open → waiting；截止：无 → 2026-12-10", "flow 退款改造：开发 卡住（等接口字段）", "doc 评审记录：新增", "meeting 退款评审：会后小结：定了按行退款",
    ]));
    expect(changes.find(c => c.kind === "metric")!.text).toContain("退款成功率");
    expect(changes.find(c => c.kind === "meeting")!.refs).toEqual([`src:${record}`]);
    expect(changes.find(c => c.kind === "code")).toMatchObject({ about: work, refs: [`run:${work}`] });
    expect(changes.find(c => c.kind === "item")).toMatchObject({ about: id, state: "todo/open" });
    // The window is half open: what is at its start is in, what is at its end is the next one's.
    expect((await list({ since: T(3), until: T(4) })).changes.map(c => c.kind)).toEqual(["flow"]);
  });

  it("按人隔离：事项和交办只列自己的，材料、会议和指标只列看得到的，仅私下的只在单独给本人时带上", async () => {
    const { app, item, doc, meeting, metric, code, list } = await setup();
    await item("owner", "本人的事", 1); await item("owner", "私下的事", 1, "personal"); await item("member", "成员的事", 1);
    await code("owner", "本人的编码", 2); await code("member", "成员的编码", 2);
    const open = await doc("公开说明", 3), hidden = await doc("限制材料", 3);
    await setVisibility(app, hidden, "restricted");
    const own = await doc("个人笔记", 3, "personal");
    await meeting("公开会", 4, open); await meeting("限制会", 4, hidden); await meeting("私下的会", 4, own); await meeting("没有记录的会", 4, null);
    await metric("shop", "共同指标", 9); await metric("personal", "个人指标", 9);
    const titles = async (q: Partial<ChangeQuery>) => [...new Set((await list(q)).changes.map(c => c.title))].sort();
    expect(await titles({ userId: "member", spaces: ["shop", "personal", personalSpaceId("member")] })).toEqual(["公开会", "公开说明", "共同指标", "成员的事", "成员的编码"].sort());
    const everything = ["本人的事", "私下的事", "本人的编码", "公开说明", "限制材料", "个人笔记", "公开会", "限制会", "私下的会", "没有记录的会", "共同指标", "个人指标"].sort();
    expect(await titles({})).toEqual(everything);
    await run(app.db, "update sources set visibility = 'private' where title = '个人笔记'");
    await run(app.db, "update items set visibility = 'private' where title = '私下的事'");
    expect(await titles({ alone: false })).toEqual(everything.filter(t => !["私下的事", "个人笔记", "私下的会"].includes(t)));
    expect(await titles({})).toEqual(everything);
  });

  it("一页一页取不漏不重，同一时刻的多条跨页也不丢", async () => {
    const { item, event, doc, stage, list } = await setup();
    const id = await item("owner", "退款改造", 1);
    for (let i = 0; i < 7; i++) await event(id, 2, `进展 ${i}`, "note");
    for (let i = 0; i < 5; i++) await doc(`说明 ${i}`, 2);
    await stage(id, 2, "done"); await stage(id, 3, "gated");
    for (let i = 0; i < 4; i++) await doc(`后来 ${i}`, 4);
    const whole = (await list()).changes.map(c => `${c.at} ${c.id}`);
    expect(whole).toHaveLength(19);
    expect(whole).toEqual([...whole].sort());
    for (const limit of [1, 2, 3, 5]) {
      const got: string[] = [];
      let after: Cursor | undefined;
      do {
        const page = await list({ limit, after, until: T(60) });
        expect(page.changes.length).toBeLessThanOrEqual(limit);
        got.push(...page.changes.map(c => `${c.at} ${c.id}`));
        after = page.next ?? undefined;
      } while (after);
      expect(got).toEqual(whole);
    }
    expect((await list({ limit: 4, newest: true })).changes.map(c => c.title).sort()).toEqual(["后来 0", "后来 1", "后来 2", "后来 3"]);
  });
});

describe("四处从这份清单取", () => {
  async function week() {
    const w = await setup();
    const id = await w.item("owner", "退款改造", 1);
    await w.event(id, 2, "状态：open → waiting；等待：无 → 小王");
    await w.stage(id, 3, "blocked", "等接口字段");
    const record = await w.doc("评审记录", 4);
    await w.meeting("退款评审", 5, record, "定了按行退款");
    await w.metric("shop", "退款成功率", 10);
    const work = await w.code("owner", "改退款接口", 11);
    return { ...w, id, record, work };
  }
  // Everything the four used to work out on their own, on the same data.
  const parts = (w: Awaited<ReturnType<typeof week>>) => [w.id, "状态：open → waiting；等待：无 → 小王", "开发 卡住（等接口字段）", "退款评审", `src:${w.record}`, "定了按行退款", "退款成功率", w.work, "改退款接口"];

  it("周报：原来的每一项都在，没有变化的部分写明不用再查", async () => {
    const w = await week(), task = await weeklyTask(w.app, T(0), T(60), "2026-W49");
    for (const p of parts(w)) expect(task).toContain(p);
    expect(task).not.toContain(NO_CHANGE);
    const quiet = await weeklyTask(w.app, T(30), T(60), "2026-W49");
    for (const title of ["事项本周的变化（已结束的在前）", "流程进展", "编码交办和评审", "会议"]) expect(quiet).toContain(`## ${title}\n\n${NO_CHANGE}`);
  });

  it("工作近况：事实里有编码、会议和上次以来的变化；清单、本人发言和提问都没有新的就不起 AI", async () => {
    const w = await week(), text = workFactsText(w.app, await workFacts(w.app, { since: T(0) }));
    for (const p of parts(w)) expect(text).toContain(p);
    expect(workFactsText(w.app, await workFacts(w.app, { since: T(0), last: T(30) }))).toContain(`## 上次整理以来的变化（事项、流程、指标）\n${NO_CHANGE}`);
    expect(await workFactsChanged(w.app, T(0))).toBe(true);
    expect(await workFactsChanged(w.app, T(30))).toBe(false);
    // Somebody else's work is no reason to look.
    await w.item("member", "成员的事", 40);
    expect(await workFactsChanged(w.app, T(30))).toBe(false);
    await w.event(w.id, 41, "负责人改成小王");
    expect(await workFactsChanged(w.app, T(30))).toBe(true);
    const role = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "", profileId: "x" } as Awaited<ReturnType<typeof runner.runRole>>);
    await run(w.app.db, "insert into kv(key,value) values('work_state_at', ?)", new Date().toISOString());
    await writePage(w.app, "personal", "state/work", { meta: { title: "工作近况", kind: "topic" }, body: "## 摘要\n\n- 退款改造等接口字段" }, { actor: "user" });
    const job = await createRun(w.app, { kind: "work-state", userId: "owner", spaceId: "personal", title: "整理工作近况" });
    expect(await runWorkState({ app: w.app, run: job, signal: new AbortController().signal, event() {}, output() {} })).toMatchObject({ quiet: true });
    expect(role).not.toHaveBeenCalled();
  });

  it("每日简报：原来的材料和后台运行都在，另有事项、流程、会议、指标的变化；没有变化也照常写", async () => {
    const w = await week();
    const wiki = await createRun(w.app, { kind: "wiki-write", userId: "owner", spaceId: "shop", title: "写退款说明页" });
    await run(w.app.db, "update runs set status='done', finished_at=? where id=?", T(12), wiki.id);
    const chat = await w.doc("项目 A 群", 6, "shop", "chat");
    const tasks: string[] = [];
    vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => { tasks.push(input.task); return { text: "简报", profileId: "x", answer: "简报" } as unknown as Awaited<ReturnType<typeof runner.runRole>>; });
    const brief = async (since: string) => {
      await run(w.app.db, "insert into kv(key,value) values('brief_at', ?) on conflict(key) do update set value = excluded.value", since);
      const job = await createRun(w.app, { kind: "brief", userId: "owner", spaceId: "personal", title: "简报" });
      await __testHandlers.get("brief")!({ app: w.app, run: job, signal: new AbortController().signal, event() {}, output() {} });
      return tasks.at(-1)!;
    };
    const task = await brief(T(0));
    for (const p of [...parts(w), `- ${w.record} shop:评审记录.md「评审记录」(doc`, `- ${chat} shop:项目 A 群.md「项目 A 群」(chat`, `- ${wiki.id} [wiki-write/done] 写退款说明页`]) expect(task).toContain(p);
    const quiet = await brief(new Date(Date.now() + 1000).toISOString());
    expect(quiet.split(NO_CHANGE).length - 1).toBe(7);
    expect(quiet).toContain("进行中的事项（1）");
  });

  it("巡检：新材料按同一份清单一批批取，接着原来存的位置，同一毫秒的不丢", async () => {
    const { app, doc, item } = await setup();
    await item("owner", "盯着退款", 1);
    const ids = [...await seqMap(Array.from({ length: 5 }), (_, i) => doc(`说明 ${i}`, 2)), await doc("项目 A 群", 3, "shop", "chat")];
    await run(app.db, "update sources set kind = 'activity' where title = '说明 4'");
    const old = [...ids.slice(0, 4)].sort();
    // A place saved before: the bare source id.
    await run(app.db, "insert into kv(key,value) values('heartbeat_source_cursor', ?)", JSON.stringify({ since: T(0), until: T(30), last: { at: T(2), id: old[0] } }));
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      const page = await freshPage(app, "owner", T(0), T(30), 2);
      seen.push(...page.sources.map(s => s.id));
      expect(await commitFresh(app, page)).toBe("committed");
      if (!page.next.until) break;
    }
    expect(seen).toEqual([...old.slice(1), ids[5]]);
    expect(JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = 'heartbeat_source_cursor'"))!.value)).toEqual({ since: T(30) });
    expect(await all(app.db, "select 1 from sources")).toHaveLength(6);
  });
});
