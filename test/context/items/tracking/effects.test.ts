import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncTeamTarget } from "../../../../src/context/items/providers.ts";
import { addItemEvent } from "../../../../src/context/items/store.ts";
import { gradeItem, setTierByPerson } from "../../../../src/context/items/tracking/classify.ts";
import { reviewEffects } from "../../../../src/context/items/tracking/effects/propose.ts";
import type { Row } from "../../../../src/context/items/tracking/effects/rows.ts";
import { effectsView } from "../../../../src/context/items/tracking/effects/view.ts";
import type { PostState } from "../../../../src/context/items/tracking/push/posts.ts";
import type { PostKind } from "../../../../src/context/items/tracking/push/schema.ts";
import { saveTracking, trackingOf } from "../../../../src/context/items/tracking/settings.ts";
import { disputeSignal } from "../../../../src/context/items/tracking/signals/dispute.ts";
import { signalRound } from "../../../../src/context/items/tracking/signals/round.ts";
import type { Standard } from "../../../../src/context/items/tracking/signals/schema.ts";
import { saveSource } from "../../../../src/context/items/tracking/sources.ts";
import { BUILTIN_TIERS } from "../../../../src/context/items/tracking/tiers.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { decideProposal, readProposalDetail } from "../../../../src/kernel/proposals/service.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { installDemo, removeDemo, setStory, signIn, STORIES } from "../../../fixtures/demo-delivery.ts";
import { testApp } from "../../../helpers.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
let app: App;
const lin = { id: "xiaolin", name: "小林", email: "lin@example.com" };
/** 十二月某天北京时间几点；21 日是周一。负数、0 往十一月数。 */
const moment = (day: number, hour = 11, minute = 0) => new Date(Date.UTC(2026, 11, day, hour - 8, minute));
const at = (day: number, hour = 11, minute = 0) => vi.setSystemTime(moment(day, hour, minute));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); at(1);
  app = await testApp(); app.config.timezone = "Asia/Shanghai";
  await installDemo(app);
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  const read = ["space.read", "source.write", "memory.write", "items.view", "work.view"];
  await saveRole(app, { id: "teammate", name: "组员", scope: "space", permissions: read });
  await saveRole(app, { id: "leader", name: "组长", scope: "space", permissions: [...read, "space.manage", "tracking.manage"] });
  // 管得了这个空间，但看不了别人的事项。
  await saveRole(app, { id: "keeper", name: "管理员", scope: "space", permissions: ["space.read", "space.manage", "tracking.manage"] });
  for (const [id, name, role] of [["lead", "小周", "leader"], ["lin", "小林", "teammate"], ["wang", "小王", "teammate"], ["keep", "小赵", "keeper"]] as const) {
    await createUser(app, { id, name, email: id === "lin" ? "lin@example.com" : null });
    await addMember(app, "team", id, role);
  }
  await signIn(app, "lead");
});
afterEach(async () => {
  removeDemo(); vi.useRealTimers();
  await new Promise<void>(r => setImmediate(r));
  app.db.close(); closeVault(app.home);
});

const source = async () => { await syncTeamTarget(app, (await saveSource(app, "team", "lead", { provider: STORIES, target: "shop", readBy: "lead", enabled: true })).id); };
const round = async () => { await pollObjects(app, new Date()); await signalRound(app, new Date()); };
const itemOf = async (key: string) => (await one<{ id: string }>(app.db, "select item_id id from external_item_links where external_key=? and home_space='team'", key))!.id;
/** 事项都像是十一月建的，最近没有动静。 */
const quiet = async () => { await run(app.db, "update item_events set at='2026-11-01T00:00:00.000Z' where kind<>'tier'"); await run(app.db, "update item_changes set at='2026-11-01T00:00:00.000Z'"); };
let n = 0;
/** 直接写一条发过的（或者没发的）：发的那条路在 push.test.ts 里走。 */
async function post(kind: PostKind, when: Date, more: { state?: PostState; items?: { itemId: string; key: string }[]; edited?: boolean; outcome?: object; reason?: string; chat?: string } = {}) {
  const id = `tp_test_${++n}`, iso = when.toISOString(), state = more.state ?? "sent";
  await run(app.db, `insert into team_posts(id,space_id,kind,chat_id,chat_name,day,items,why,text,state,reason,node,ask_id,decided_by,edited,outcome,created_at,decided_at,sent_at,updated_at) values(?,'team',?,?,'产研群','',?,'',?,?,?,'n','a','owner',?,?,?,?,?,?)`,
    id, kind, more.chat ?? "oc_team", JSON.stringify((more.items ?? []).map(i => ({ ...i, text: "在吗", userId: "lin" }))), `第 ${n} 条`, state, more.reason ?? null, Number(!!more.edited), JSON.stringify(more.outcome ?? {}), iso, iso, state === "sent" ? iso : null, iso);
  return id;
}
const view = (user = "lead", days = 28) => effectsView(app, "team", user, days);
const count = (rows: Row[], tag: string) => rows.filter(r => r.tags.includes(tag)).length;
const pushes = async (kind: string, user = "owner") => (await view(user)).pushes.find(p => p.kind === kind)!.rows;
const proposals = (kind: string) => all<{ id: string; title: string; state: string; version: string }>(app.db, "select id,title,state,version from proposals where kind=? order by created_at,id", kind);
const waiting = async (kind: string) => (await proposals(kind)).filter(p => p.state === "pending");
const decide = async (kind: string, p: { id: string }, action: "adopt" | "reject" | "undo") => decideProposal(app, { userId: "lead", runId: null }, { kind, id: p.id }, { action, version: (await proposals(kind)).find(x => x.id === p.id)!.version, note: "" });
const detail = (kind: string, id: string) => readProposalDetail(app, { userId: "lead", runId: null }, { kind, id });
const stuck: Standard = { id: "stuck", name: "停太久", tone: "warn", who: "stage", when: { all: [{ field: "stayedDays", op: "gte", value: "3" }] }, ask: null };
const own = (...list: Standard[]) => saveTracking(app, "team", "lead", { standards: { own: list, off: [] } });

it("没有数据时三张表都是空的，不报错也不提议；不是管理者的打不开", async () => {
  at(21);
  expect(await view()).toMatchObject({ flows: [], signals: [], tiers: { rows: [], changes: [] }, pushes: [{ kind: "status", rows: [] }, { kind: "change", rows: [] }, { kind: "nudge", rows: [] }] });
  await reviewEffects(app);
  expect(await all(app.db, "select 1 from proposals")).toEqual([]);
});

describe("推送有没有用", () => {
  it("每种发了几条、改过字的、没发的、撤回的、负面表情；推进 2 个工作日内答了、群里回了或者有了新进展的算有回应", async () => {
    for (const key of ["S-1", "S-2", "S-3", "S-4"]) setStory(app, key, { title: key, assignee: lin, stages: [{ id: "fe", since: "2026-12-01", owners: [lin] }] });
    await source(); await quiet();
    const about = async (key: string) => ({ items: [{ itemId: await itemOf(key), key: "waiting:小林:" }] });
    // 周一问的：S-1 周三有了新进展，S-2 周四才有，S-3 在群里回了，S-4 没人理。
    for (const key of ["S-1", "S-2", "S-4"]) await post("nudge", moment(14), await about(key));
    await post("nudge", moment(14), { ...await about("S-3"), outcome: { reply: { by: "lin", at: moment(15).toISOString() } }, edited: true });
    await post("nudge", moment(18), await about("S-4"));
    await post("nudge", moment(15), { ...await about("S-1"), state: "dropped" }); await post("nudge", moment(15), { ...await about("S-1"), state: "lapsed", reason: "当天没处理" }); await post("nudge", moment(15), { ...await about("S-1"), state: "failed", reason: "他不在群里了" });
    await post("nudge", moment(15), { ...await about("S-1"), state: "waiting" });
    at(16); await addItemEvent(app, await itemOf("S-1"), "note", "接口给了", "user"); at(17); await addItemEvent(app, await itemOf("S-2"), "note", "接口给了", "user");
    await post("status", moment(14), { outcome: { recalled: moment(14).toISOString() } }); await post("status", moment(17), { outcome: { disliked: moment(17).toISOString() } }); await post("hello", moment(14));
    at(21);
    const nudge = await pushes("nudge");
    expect(["sent", "edited", "dropped", "lapsed", "failed", "heard", "due"].map(tag => count(nudge, tag))).toEqual([5, 1, 1, 1, 1, 2, 4]);
    // 点开看得到是哪几条：没回应的是 S-2、S-4 那两条，周五问的还没到时候。
    expect(nudge.filter(r => r.tags.includes("due") && !r.tags.includes("heard")).map(r => r.line!.at)).toEqual([moment(14).toISOString(), moment(14).toISOString()]);
    const status = await pushes("status");
    expect(["sent", "recalled", "disliked", "heard", "due"].map(tag => count(status, tag))).toEqual([2, 1, 1, 0, 2]);
    // 看不到那个群、也不归他确认的，只有数。
    expect((await pushes("nudge", "lead")).map(r => r.line)).toEqual(nudge.map(() => null));
    expect((await pushes("nudge", "owner"))[0].line).toMatchObject({ title: "产研群 · @ 小林", note: "第 5 条" });
    // 设成仅私下以后，说它的那几条不算了。
    await run(app.db, "update items set visibility='private' where id=?", await itemOf("S-4"));
    expect(count(await pushes("nudge"), "sent")).toBe(3);
  });

  /** 最近四周每周周二、周四各一条；到 21 日，17 日那条还不满两个工作日。 */
  const four = async (kind: PostKind, heard = 0) => { for (let w = 0; w < 4; w++) for (const d of [0, 2]) await post(kind, moment(21 - 7 * w - 6 + d), { outcome: w * 2 + d / 2 < heard ? { reply: { by: "lin", at: moment(21 - 7 * w - 6 + d, 12).toISOString() } } : {} }); };
  const open = async () => { at(-20); await saveTracking(app, "team", "owner", { report: { chatId: "oc_team" }, push: { status: { on: true }, nudge: { on: true } } }); };
  it("连着四周没人理：推进提议关掉，采纳就关、能撤回；没采纳的不再提", async () => {
    await open(); await four("nudge"); at(21);
    await reviewEffects(app);
    expect((await waiting("tracking-tune")).map(p => p.title)).toEqual(["关掉推进"]);
    expect([(await view()).pending, (await effectsView(app, "other", "lead", 28)).pending]).toEqual([1, 0]);
    const [p] = await waiting("tracking-tune"), { diff, actions } = await detail("tracking-tune", p.id);
    expect(actions).toContain("adopt");
    expect(diff).toEqual([{ label: "推进", before: "开着", after: "关掉" }, { label: "为什么", before: null, after: "最近四周在需求群里推进了 7 次，2 个工作日内有回应的 0 次。" }]);
    await decide("tracking-tune", p, "adopt");
    expect((await trackingOf(app, "team")).push.nudge.on).toBe(false);
    await decide("tracking-tune", p, "undo");
    expect((await trackingOf(app, "team")).push.nudge.on).toBe(true);
    at(22); await reviewEffects(app);
    expect(await waiting("tracking-tune")).toEqual([]);
  });
  it("整体状态先提议一周发一次；一成以上有人回、有一周没发、别的设备在发的都不提", async () => {
    await open(); await four("status"); await four("nudge", 1); at(21);
    await reviewEffects(app);
    expect((await waiting("tracking-tune")).map(p => p.title)).toEqual(["整体状态改成一周发一次"]);
    await decide("tracking-tune", (await waiting("tracking-tune"))[0], "adopt");
    expect((await trackingOf(app, "team")).push.status).toEqual({ on: true, days: ["mon"], at: "10:00" });
    // 刚改过，再看四周。
    at(22); await reviewEffects(app);
    expect(await waiting("tracking-tune")).toEqual([]);
    await run(app.db, "delete from proposals"); await run(app.db, "delete from team_posts where kind='status' and sent_at<?", moment(2, 0).toISOString());
    at(23); await reviewEffects(app);
    expect(await waiting("tracking-tune")).toEqual([]);
  });
  it("设置不是在这台设备上打开的，不由它提议", async () => {
    await open(); await four("nudge"); await run(app.db, "delete from kv where key like 'tracking_push_here:%'"); at(21);
    await reviewEffects(app);
    expect(await waiting("tracking-tune")).toEqual([]);
  });
});

describe("提醒准不准", () => {
  const five = ["S-1", "S-2", "S-3", "S-4", "S-5"];
  const stories = async () => { for (const key of five) setStory(app, key, { title: key, assignee: lin, stages: [{ id: "fe", since: "2026-12-01", owners: [lin] }] }); await source(); await quiet(); };
  it("出现几次、说不对几次、过几个工作日没有了、没有之前推没推过，逐条对得上；关掉标准才没有的不算没有了", async () => {
    await stories(); await own(stuck); at(4); await round(); await quiet();
    const since = (await one<{ signals: string }>(app.db, "select signals from item_signals where item_id=?", await itemOf("S-1")))!;
    expect(JSON.parse(since.signals)).toMatchObject([{ key: "team:stuck", seen: moment(4).toISOString() }]);
    await post("nudge", moment(7), { items: [{ itemId: await itemOf("S-1"), key: `signal:team:stuck@${moment(4).toISOString()}` }] });
    await post("change", moment(7), { items: [{ itemId: await itemOf("S-2"), key: `signal:${await itemOf("S-2")}:team:stuck::${moment(4).toISOString()}` }] });
    await post("nudge", moment(9), { items: [{ itemId: await itemOf("S-3"), key: `signal:team:stuck@${moment(4).toISOString()}` }] });
    await disputeSignal(app, "team", "wang", { itemId: await itemOf("S-4"), signal: "team:stuck" });
    // 周二两件换了阶段，提醒没有了；S-3 是后来才推的。
    at(8); for (const key of ["S-1", "S-3"]) setStory(app, key, { stages: [{ id: "qa", since: "2026-12-08", owners: [lin] }] });
    await round(); at(14); await own({ ...stuck, when: { all: [{ field: "stayedDays", op: "gte", value: "30" }] } }); await round(); at(21);
    const [k] = (await view()).signals;
    expect(k).toMatchObject({ key: "team:stuck", name: "停太久", source: "团队标准", off: false });
    expect(["gone", "pushed", "acted", "due"].map(tag => count(k.rows, tag))).toEqual([2, 2, 2, 5]);
    expect(k.rows).toHaveLength(5); expect(k.disputes.map(r => r.line!.title)).toEqual(["S-4"]);
    expect(k.rows.filter(r => r.tags.includes("gone")).map(r => [r.line!.title, r.days]).sort()).toEqual([["S-1", 2], ["S-3", 2]]);
    expect(k.rows.filter(r => r.tags.includes("pushed")).map(r => r.line!.title).sort()).toEqual(["S-1", "S-2"]);
    expect(k.rows.find(r => r.line!.title === "S-5")!.line!.note).toBe("关掉或者改过标准，没有再给");
    // 打不开那几件的只有数；仅私下的不算。
    expect((await view("keep")).signals[0].rows.map(r => [r.tags.includes("gone"), r.line])).toEqual(k.rows.map(r => [r.tags.includes("gone"), null]));
    await run(app.db, "update items set visibility='private' where id=?", await itemOf("S-1"));
    expect((await view()).signals[0].rows).toHaveLength(4);
  });
  it("出现五次一次都没人管，提议停用；采纳就去掉、能撤回，没采纳的不再提，改过标准重新数", async () => {
    await stories(); await own(stuck); at(4); await round(); await quiet();
    at(10); await reviewEffects(app);
    expect(await proposals("tracking-standard")).toEqual([]);
    at(14); await reviewEffects(app);
    expect((await waiting("tracking-standard")).map(p => p.title)).toEqual(["不再给「停太久」这种提醒"]);
    const [p] = await waiting("tracking-standard");
    expect((await detail("tracking-standard", p.id)).diff).toEqual([{ label: "标准", before: "在一个阶段停了至少 3 个工作日", after: "停用，不再提醒" }, { label: "为什么", before: null, after: "出现过 5 次，每次出现以后 5 个工作日里那件需求都没有动静，也没有人说它不对。" }]);
    await decide("tracking-standard", p, "adopt");
    expect((await trackingOf(app, "team")).standards.own).toEqual([]);
    await decide("tracking-standard", p, "undo");
    expect((await trackingOf(app, "team")).standards.own).toHaveLength(1);
    at(15); await reviewEffects(app);
    expect(await waiting("tracking-standard")).toEqual([]);
    await own({ ...stuck, when: { all: [{ field: "stayedDays", op: "gte", value: "4" }] } });
    at(16); await reviewEffects(app);
    expect(await waiting("tracking-standard")).toEqual([]);
  });
  it("有一件动过、或者有人说过不对的，不提议停用", async () => {
    await stories(); await own(stuck); at(4); await round(); await quiet();
    at(7); await addItemEvent(app, await itemOf("S-5"), "note", "接上了", "user"); at(14); await reviewEffects(app);
    expect(await proposals("tracking-standard")).toEqual([]);
    await quiet(); at(15); await disputeSignal(app, "team", "wang", { itemId: await itemOf("S-1"), signal: "team:stuck" }); await reviewEffects(app);
    expect(await proposals("tracking-standard")).toEqual([]);
  });
});

describe("定级准不准", () => {
  beforeEach(async () => { await saveFlow(app, "id: delivery\nname: 需求交付\nstages:\n  - { id: do, name: 做, by: owner }\n", "owner"); });
  const TYPE = (value: string) => ({ fields: [{ label: "类型", value }] });
  const auto = async (key: string, tier: string, label: string, by = "决策模型") => { await run(app.db, "update items set tier=?,tier_by='model',tier_at=? where id=?", tier, new Date().toISOString(), await itemOf(key)); await addItemEvent(app, await itemOf(key), "tier", `级别：未定 → ${label}（${by}）`, "host"); };
  const stories = async (types: Record<string, string>) => { for (const [key, type] of Object.entries(types)) setStory(app, key, { title: `需求 ${key}`, assignee: lin, ...(type ? TYPE(type) : {}) }); await source(); await pollObjects(app, new Date()); };
  it("自动定的有几件、改成了什么；同一种改法满三次，拿那几件当例子给改成的那一级加一句说明，能撤回", async () => {
    await stories({ "S-1": "", "S-2": "", "S-3": "", "S-4": "" });
    for (const key of ["S-1", "S-2", "S-3", "S-4"]) await auto(key, "tweak", "小改动");
    at(2); await setTierByPerson(app, await itemOf("S-1"), "normal", "lin", "user"); at(2, 12); await setTierByPerson(app, await itemOf("S-2"), "normal", "lin", "user"); await setTierByPerson(app, await itemOf("S-2"), "project", "lin", "user");
    const { tiers } = await view();
    expect([tiers.rows.length, count(tiers.rows, "changed")]).toEqual([4, 2]);
    expect(tiers.changes).toMatchObject([{ from: "小改动", to: "常规需求", rows: [{ line: { title: "需求 S-2" } }, { line: { title: "需求 S-1" } }] }]);
    expect((await view("keep")).tiers.changes[0].rows.map(r => r.line)).toEqual([null, null]);
    await reviewEffects(app);
    expect(await proposals("tracking-tune")).toEqual([]);
    at(3); await setTierByPerson(app, await itemOf("S-3"), "normal", "lin", "user"); await reviewEffects(app);
    const [p] = await waiting("tracking-tune");
    expect(p.title).toBe("「常规需求」这一级加一句说明");
    const { diff } = await detail("tracking-tune", p.id);
    expect(diff[1].after).toMatch(/^决策模型定成「小改动」的，有 3 件后来被人改成了「常规需求」。\n是这 3 件：(《需求 S-[123]》){3}$/);
    await decide("tracking-tune", p, "adopt");
    const { hint } = (await trackingOf(app, "team")).tiers!.find(x => x.id === "normal")!, old = `${BUILTIN_TIERS[1].hint}。`;
    expect(hint.startsWith(old)).toBe(true);
    expect(hint.slice(old.length)).toMatch(/^像(《需求 S-[123]》){3}这样的也算这一级$/);
    await decide("tracking-tune", p, "undo");
    expect((await trackingOf(app, "team")).tiers).toBeUndefined();
    at(4); await reviewEffects(app);
    expect(await waiting("tracking-tune")).toEqual([]);
  });
  it("这几件单子上有一个字段都一样、留在原来那一级的都不是这样：加成一条固定条件，照着就定对了", async () => {
    await stories({ "S-1": "活动页", "S-2": "活动页", "S-3": "活动页", "S-4": "文案", "S-5": "文案", "S-6": "配置", "S-7": "活动页" });
    for (const key of ["S-1", "S-2", "S-3", "S-4", "S-5", "S-6"]) await auto(key, "tweak", "小改动");
    at(2); for (const key of ["S-1", "S-2", "S-3"]) await setTierByPerson(app, await itemOf(key), "normal", "lin", "user");
    await reviewEffects(app);
    const [p] = await waiting("tracking-tune");
    expect(p.title).toBe("「常规需求」这一级加一条固定条件");
    await decide("tracking-tune", p, "adopt");
    expect(await gradeItem(app, await itemOf("S-7"), true)).toBe("set");
    expect(await one(app.db, "select tier,tier_by from items where id=?", await itemOf("S-7"))).toEqual({ tier: "normal", tier_by: "rule" });
    // 真的自动定出来的那一句也数得到。
    expect((await view()).tiers.rows.map(r => r.line!.note)).toContain("固定条件定成「常规需求」");
  });
  it("固定条件定错的：那几件从原来那条条件里去掉", async () => {
    await saveTracking(app, "team", "lead", { tiers: BUILTIN_TIERS.map(t => (t.id === "tweak" ? { ...t, when: { field: "title" as const, op: "contains" as const, value: "需求" } } : t)) });
    await stories({ "S-1": "活动页", "S-2": "活动页", "S-3": "活动页", "S-4": "文案", "S-5": "文案", "S-6": "配置" });
    for (const key of ["S-1", "S-2", "S-3", "S-4", "S-5", "S-6"]) await gradeItem(app, await itemOf(key), true);
    at(2); for (const key of ["S-1", "S-2", "S-3"]) await setTierByPerson(app, await itemOf(key), "normal", "lin", "user");
    await reviewEffects(app);
    await decide("tracking-tune", (await waiting("tracking-tune"))[0], "adopt");
    await gradeItem(app, await itemOf("S-1"), true); await gradeItem(app, await itemOf("S-4"), true);
    expect([(await one<{ tier: string }>(app.db, "select tier from items where id=?", await itemOf("S-1")))!.tier, (await one<{ tier: string }>(app.db, "select tier from items where id=?", await itemOf("S-4")))!.tier]).toEqual(["normal", "tweak"]);
  });
});
