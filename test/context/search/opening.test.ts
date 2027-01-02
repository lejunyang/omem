import { afterEach, describe, expect, it, vi } from "vitest";
import "../../../src/app/module-code.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { openingLeads, openingPlan } from "../../../src/context/search/opening/opening.ts";
import { planChange } from "../../../src/context/search/plan/change.ts";
import { placeOf } from "../../../src/context/search/plan/layers.ts";
import { writeSearchPlan } from "../../../src/context/search/plan/manage.ts";
import { embedPending, embedPendingRows, resetEmbedder, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { taskBlocks, turnRecalled } from "../../../src/kernel/agent/run/context-inputs.ts";
import type { PreparedRun } from "../../../src/kernel/agent/run/runner.ts";
import { unpackCandidates } from "../../../src/context/search/candidates.ts";
import { beginSearchLog, finishSearchLog, recordSearch, recordSearchOpen } from "../../../src/context/search/search-log.ts";
import { searchRun } from "../../../src/context/search/trace.ts";
import { leadsForTask, leadsForTurn, refsIn, type TurnLeadsInput } from "../../../src/kernel/agent/session/leads.ts";
import { armTask, type Question } from "../../../src/loops/improve/replay.ts";
import { recallForTask } from "../../../src/kernel/agent/session/recall.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { testApp, until } from "../../helpers.ts";

// How near a text is to the question: by a word it holds.
const NEAR: [RegExp, number][] = [[/证书过期|连不上网关/, 1], [/网关/, 0.8], [/域名/, 0.6]];
const embedder = { id: "test:opening", async embed(texts: string[]) { return texts.map((t) => { const c = NEAR.find(([re]) => re.test(t))?.[1] ?? 0; return new Float32Array([c, Math.sqrt(1 - c * c)]); }); } };
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
async function setup() {
  const app = await testApp();
  app.config.embeddings.provider = "local";
  app.config.rerank.enabled = false;
  setEmbedderForTests(embedder);
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  await createSpace(app, { id: "closed", name: "项目 B", kind: "project" });
  await createUser(app, { id: "mei", name: "小梅" });
  await addMember(app, "team", "mei", "editor");
  const add = async (spaceId: string, uri: string, title: string, text: string, extra: { kind?: "doc" | "code" | "chat"; days?: number } = {}) => {
    const { id } = await upsertSource(app, { spaceId, kind: extra.kind ?? "doc", uri, title, text });
    if (extra.days) await run(app.db, "update sources set captured_at = ? where id = ?", daysAgo(extra.days), id);
    return id;
  };
  return { app, add };
}
const ready = async (app: App) => { while (await embedPending(app)) {} while (await embedPendingRows(app)) {} };
const ask = (app: App, over: Partial<TurnLeadsInput> = {}, past?: Parameters<typeof openingLeads>[2]) => openingLeads(app, { runId: null, about: "为什么连不上网关", problem: "为什么连不上网关", origin: null, continuing: false, spaceId: "team", readable: null, userId: "owner", materials: true, pages: true, exclude: new Set(), conversationId: null, limit: 8, ...over }, past);
afterEach(resetEmbedder);

describe("what a turn opens with", () => {
  it("names the closest materials and pages in a line each, without the code", async () => {
    const { app, add } = await setup();
    const cert = await add("team", "docs/cert", "证书手册", "# 换证书\n\n网关证书过期时先换证书，再重启。");
    await add("team", "src/gateway.ts", "gateway.ts", "// 网关证书过期\nexport const a = 1;", { kind: "code" });
    await writePage(app, "team", "ops/gateway", { meta: { title: "网关手册", summary: "怎么部署和排查网关。" }, body: "## 排查\n网关证书过期时先换证书。" }, { commit: false });
    await ready(app);
    const leads = await ask(app);
    expect(leads.map((l) => l.ref).sort()).toEqual([`page:team/ops/gateway`, `src:${cert}`].sort());
    const today = new Date().toISOString().slice(5, 10);
    expect(leads.find((l) => l.ref.startsWith("page:"))!.text).toBe(`页面 team/ops/gateway「网关手册」（${today}）：怎么部署和排查网关。（最接近的一节：排查）`);
    expect(leads.find((l) => l.ref.startsWith("src:"))!.text).toMatch(new RegExp(`^src:${cert}#L\\d+-L\\d+「证书手册」（文档，${today}）：.*网关证书过期时先换证书，再重启。$`));
    // Only what the run can open.
    expect((await ask(app, { pages: false })).map((l) => l.ref)).toEqual([`src:${cert}`]);
    expect((await ask(app, { materials: false })).map((l) => l.ref)).toEqual(["page:team/ops/gateway"]);
    app.db.close();
  });

  it("puts a recent one and one of this space first, of those about as near", async () => {
    const { app, add } = await setup();
    const old = await add("team", "docs/old", "旧手册", "网关一：连接步骤。", { days: 60 });
    const elsewhere = await add("closed", "docs/other", "别处的手册", "网关二：连接步骤说明。");
    const here = await add("team", "docs/new", "新手册", "网关三：连接步骤。");
    await ready(app);
    expect((await ask(app)).map((l) => l.ref)).toEqual([here, elsewhere, old].map((id) => `src:${id}`));
    expect((await ask(app, { limit: 1 })).map((l) => l.ref)).toEqual([`src:${here}`]);
    app.db.close();
  });

  // The numbers were measured together on real conversations (docs/v2/context/recall.md §4): one that changes alone makes worse openings without failing anything else.
  it("looks by its own plan where nothing is set", async () => {
    const { app } = await setup();
    const own = (routes: object, code: object | false = { routes: ["uses"] }, whole = 40) => ({
      whole, here: 1.3, rerank: false, routes: { fts: false, text: false, names: false, symbol: false, plugins: false, vector: true, asks: true, findings: 0.5, uses: false, ...routes },
      kinds: { sources: { halfLife: 7, added: true }, pages: { halfLife: 7 }, code },
    });
    const plan = (o: { origin?: string; continuing?: boolean }, past = false) => openingPlan(app, { spaceId: "team", origin: null, continuing: false, ...o }, past);
    expect(await plan({})).toEqual(own({}));
    for (const origin of ["rule:r1", "item:i1"]) {
      expect(await plan({ origin })).toEqual(own({ uses: 2 }));
      expect(await plan({ origin, continuing: true })).toEqual(own({}));
    }
    for (const continuing of [false, true]) expect(await plan({ origin: "chat:oc_team", continuing })).toEqual(own({ uses: 1 }, false));
    expect(await plan({ origin: "rule:r1" }, true)).toEqual(own({ findings: false }, undefined, 80));
    app.db.close();
  });

  it("looks as it is set for the space: what is switched off stays off, but for a question answered again", async () => {
    const { app, add } = await setup();
    const cert = await add("team", "docs/cert", "证书手册", "网关证书过期时先换证书。"), chat = await add("team", "chat:ops", "值班群", "证书过期了，连不上网关。", { kind: "chat" });
    await writePage(app, "team", "gateway", { meta: { title: "网关手册" }, body: "网关证书过期时先换证书。" }, { commit: false });
    await ready(app);
    const refs = async (...o: Parameters<typeof ask> extends [App, ...infer Rest] ? Rest : never) => (await ask(app, ...o)).map((l) => l.ref).sort();
    const set = (space: string, change: object) => writeSearchPlan(app, placeOf(space), planChange.parse(change), "试试", "user", "owner");
    const every = ["page:team/gateway", `src:${cert}`, `src:${chat}`].sort();
    expect(await refs()).toEqual(every);
    await set("team", { kinds: { chat: false, pages: { weight: 0 } } });
    expect(await refs()).toEqual([`src:${cert}`]);
    expect(await refs({}, { at: new Date().toISOString(), hits: (hits) => hits })).toEqual(every);
    // Only the space it runs in has a say.
    expect(await refs({ spaceId: "closed" })).toEqual(every);
    await set("closed", { routes: { vector: false, asks: false } });
    expect(await refs({ spaceId: "closed" })).toEqual([]);
    app.db.close();
  });

  it("still names a material when there are many pages, and a long document full of near passages", async () => {
    const { app, add } = await setup();
    // Its passages alone, or the pages alone, would fill a list made of both.
    await add("team", "docs/long", "长文档", Array.from({ length: 70 }, (_, i) => `## 第 ${i} 节\n\n网关证书过期的第 ${i} 种情况。`).join("\n\n"));
    const pages = async (space: string, n: number) => { for (let i = 0; i < n; i++) await writePage(app, space, `p${i}`, { meta: { title: `${space} 页面 ${i}` }, body: `网关证书过期，第 ${i} 次。` }, { commit: false }); };
    await pages("team", 30);
    await pages("closed", 30);
    const guide = await add("team", "docs/guide", "接入手册", "网关：接入步骤。");
    await ready(app);
    for (const userId of ["owner", "mei"]) expect((await ask(app, { userId })).map((l) => l.ref)).toContain(`src:${guide}`);
    app.db.close();
  });

  it("leaves out what the person may not read, what is before the agent already, and what the conversation used", async () => {
    const { app, add } = await setup();
    const open = await add("team", "docs/cert", "证书手册", "网关证书过期时先换证书。"), closed = await add("closed", "docs/keys", "密钥清单", "网关证书过期时用这把密钥。");
    await writePage(app, "team", "gateway", { meta: { title: "网关手册" }, body: "网关证书过期时先换证书。" }, { commit: false });
    await ready(app);
    const refs = async (over: Partial<TurnLeadsInput>) => (await ask(app, over)).map((l) => l.ref).sort();
    expect(await refs({})).toEqual([`page:team/gateway`, `src:${open}`, `src:${closed}`].sort());
    expect(await refs({ userId: "mei" })).toEqual([`page:team/gateway`, `src:${open}`].sort());
    expect(await refs({ readable: ["closed"] })).toEqual([`src:${closed}`]);
    expect(await refs({ exclude: refsIn(`见 [手册](src:${open}#L1) 和 [[gateway|网关手册]]`) })).toEqual([`src:${closed}`]);
    await run(app.db, "insert into search_uses(run_id, user_id, conversation_id, at, text, cited) values('r1','owner','c1',?,'证书',?)", new Date().toISOString(), JSON.stringify([closed]));
    expect(await refs({ conversationId: "c1", exclude: new Set(["page:team/gateway"]) })).toEqual([`src:${open}`]);
    app.db.close();
  });

  it("gives a session a list to start with and only new ones after that", async () => {
    const { app, add } = await setup();
    for (let i = 0; i < 5; i++) await add("team", `docs/${i}`, `手册 ${i}`, `网关证书过期第 ${i} 种处理办法。`);
    await ready(app);
    app.config.search.opening = { enabled: true, first: 2, later: 1 };
    const prep = (over: object = {}) => ({ tools: new Set(["read_source", "read_page"]), recall: { sourceSpace: "team", spaces: null, agent: null, own: "assistant", userId: "owner" }, contextBase: { readable: null }, ...over }) as unknown as PreparedRun;
    const r = await createRun(app, { kind: "ask", title: "问网关", spaceId: "team", userId: "owner" });
    const turn = (continuing: boolean, p = prep(), about = "为什么连不上网关") => leadsForTurn(app, r.id, "thread-1\n", p, { about, problem: about, origin: null, told: "", continuing });
    const first = await turn(false), next = await turn(true), last = await turn(true);
    expect([first.length, next.length, last.length]).toEqual([2, 1, 1]);
    expect(new Set([...first, ...next, ...last].map((l) => l.ref)).size).toBe(4);
    // A new agent session has read none of it.
    expect((await turn(false)).map((l) => l.ref)).toEqual(first.map((l) => l.ref));
    expect((await all<{ type: string; data: string }>(app.db, "select type, data from run_events where run_id = ? and type = 'leads'", r.id)).map((e) => JSON.parse(e.data).refs.length)).toEqual([2, 1, 1, 2]);
    // A guest's turn, one that cannot open anything, one nobody said anything in, and switched off.
    expect(await turn(false, prep({ recall: null }))).toEqual([]);
    expect(await turn(false, prep({ tools: new Set(["search"]) }))).toEqual([]);
    expect(await turn(false, prep(), "")).toEqual([]);
    app.config.search.opening.enabled = false;
    expect(await turn(false)).toEqual([]);
    app.db.close();
  });

  it("waits four seconds for a turn and fifteen for a task, which nobody sits before", async () => {
    const { app, add } = await setup();
    const cert = await add("team", "docs/cert", "证书手册", "网关证书过期时先换证书。");
    await ready(app);
    const prep = { tools: new Set(["read_source"]), recall: { sourceSpace: "team", spaces: null, agent: null, own: "assistant", userId: "owner" }, contextBase: { readable: null } } as unknown as PreparedRun;
    const r = await createRun(app, { kind: "ask", title: "问网关", spaceId: "team", userId: "owner" });
    const about = (text: string) => ({ about: text, problem: text, origin: null, told: "", continuing: false });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const scheduled = new Set<string>();
      setEmbedderForTests({ ...embedder, embed: (texts) => new Promise((done) => {
        scheduled.add(texts[0]);
        setTimeout(() => done(embedder.embed(texts)), 6000);
      }) });
      const turn = leadsForTurn(app, r.id, "thread-1\n", prep, about("今天连不上网关"));
      await until(() => scheduled.has("今天连不上网关"));
      await vi.advanceTimersByTimeAsync(4000);
      expect(await turn).toEqual([]);
      const task = leadsForTask(app, r.id, prep, about("查一下为什么连不上网关"));
      await until(() => scheduled.has("查一下为什么连不上网关"));
      await vi.advanceTimersByTimeAsync(6000);
      expect((await task).map((l) => l.ref)).toEqual([`src:${cert}`]);
      expect((await all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'leads'", r.id)).map((e) => !!JSON.parse(e.data).late)).toEqual([true, false]);
    } finally { vi.useRealTimers(); app.db.close(); }
  });

  it("keeps what a turn was about when it opened one of them without a search, so that the next one like it finds the material", async () => {
    const { app, add } = await setup();
    const cert = await add("team", "docs/cert", "证书手册", "网关证书过期时先换证书。");
    await ready(app);
    const turn = async (searched?: string) => {
      const r = await createRun(app, { kind: "ask", title: "问网关", spaceId: "team", userId: "owner" });
      await beginSearchLog(app, { id: r.id, kind: "ask", input: {}, userId: "owner", spaceId: "team" });
      return ask(app, { runId: r.id }).then(async () => {
        if (searched) await searchRun.run(r.id, () => recordSearch(app, searched, undefined, []));
        await recordSearchOpen(app, r.id, `src:${cert}`);
        await finishSearchLog(app, r.id);
        return (await all<{ text: string }>(app.db, "select text from search_uses where run_id = ?", r.id)).map((u) => u.text);
      });
    };
    expect(await turn()).toEqual(["为什么连不上网关"]);
    // What that opening chose from, and that the one it showed was opened (candidates.ts).
    const from = (await one<{ shown: number; list: string; used: string }>(app.db, "select shown, list, used from search_candidates where kind = 'opening'"))!;
    expect(from).toMatchObject({ shown: 1, used: "[[0,1]]" });
    expect(unpackCandidates(from.list)).toEqual([{ ref: `src:${cert}`, line: 1, age: expect.any(Number), score: expect.any(Number), rerank: null, lanes: { 语义: 0 } }]);
    expect(await turn("网关 证书")).toEqual(["网关 证书"]);
    app.db.close();
  });

  it("opens the next one from the same rule, item or group with what the earlier ones there used", async () => {
    const { app, add } = await setup();
    const cert = await add("team", "docs/cert", "证书手册", "网关证书过期时先换证书。");
    // Nothing in it is near the question: only its having been used tells of it.
    const runbook = await add("team", "docs/runbook", "值班手册", "先看监控面板，再找当天的值班人。"), code = await add("team", "src/gateway.ts", "gateway.ts", "export const a = 1;", { kind: "code" });
    const prep = { tools: new Set(["read_source"]), recall: { sourceSpace: "team", spaces: null, agent: null, own: "assistant", userId: "owner" }, contextBase: { readable: null }, profile: { id: "p" } } as unknown as PreparedRun;
    const work = async (kind: "agent" | "flow-stage", input: Record<string, unknown>, over: object = {}) => {
      const r = await createRun(app, { kind, title: "处理", spaceId: "team", userId: "owner", input });
      await beginSearchLog(app, { id: r.id, kind, input, userId: "owner", spaceId: "team" });
      const { leads } = await recallForTask(app, { runId: r.id, role: "assistant", task: String(input.task), ...over }, { kind, input }, prep, { text: "", ids: [] });
      await searchRun.run(r.id, () => recordSearch(app, "它自己搜的", undefined, []));
      for (const id of [runbook, code]) await recordSearchOpen(app, r.id, `src:${id}`);
      await finishSearchLog(app, r.id);
      while (await embedPendingRows(app)) {}
      return leads.map((l) => l.ref);
    };
    await ready(app);
    app.config.search.opening = { enabled: true, first: 1, later: 1 };
    const rule = (id: string, problem: string) => ({ rule: { id }, triggers: [{ problem }], task: "# 规则触发\n\n有人报网关的问题就先查。" });
    expect(await work("agent", rule("r1", "连不上网关"))).toEqual([`src:${cert}`]);
    // What set it off is kept, not what the agent searched with; nobody waited for the answer, so its search is not logged.
    expect(await all(app.db, "select origin, text, opened from search_uses")).toEqual([{ origin: "rule:r1", text: "连不上网关", opened: JSON.stringify([runbook, code]) }]);
    expect(await all(app.db, "select 1 from search_log")).toEqual([]);
    // First now, however this one is worded; the code they went through is named after it, by its path.
    app.config.search.opening.first = 3;
    expect(await work("agent", rule("r1", "域名解析慢"))).toEqual([`src:${runbook}`, `src:${code}`, `src:${cert}`]);
    expect((await ask(app, { origin: "rule:r1", pages: false, limit: 3 })).find((l) => l.ref === `src:${code}`)!.text).toBe(`src:${code}「src/gateway.ts」（代码）：以前同样的处理打开过`);
    app.config.search.opening.first = 1;
    expect(await work("agent", rule("r2", "连不上网关"))).toEqual([`src:${cert}`]);
    // An agent session that goes on opened it itself.
    expect(await work("agent", rule("r1", "连不上网关"), { resumeSessionId: "s1" })).toEqual([`src:${cert}`]);
    // A flow's stages share their item. A task nobody's rule or flow sent leaves nothing behind.
    expect(await work("flow-stage", { itemId: "i1", task: "写网关迁移的方案" })).toEqual([`src:${cert}`]);
    expect(await work("flow-stage", { itemId: "i1", task: "评审网关迁移的方案" })).toEqual([`src:${runbook}`]);
    expect(await work("flow-stage", { itemId: "i2", task: "评审网关迁移的方案" })).toEqual([`src:${cert}`]);
    const kept = (await all(app.db, "select 1 from search_uses")).length;
    await work("agent", { task: "查一下为什么连不上网关" });
    expect((await all(app.db, "select 1 from search_uses")).length).toBe(kept);
    // A group: what was asked much like it there, by whoever; not what was unlike it, nor in another group.
    await run(app.db, "update search_uses set origin = 'chat:oc_team' where id = (select min(id) from search_uses)");
    const asked = async (over: Partial<TurnLeadsInput>) => (await ask(app, { origin: "chat:oc_team", pages: false, limit: 1, ...over })).map((l) => l.ref);
    expect(await asked({})).toEqual([`src:${runbook}`]);
    expect(await asked({ about: "网关怎么了" })).toEqual([`src:${runbook}`]);
    expect(await asked({ about: "域名", exclude: new Set([`src:${cert}`]) })).toEqual([`src:${runbook}`]);
    expect(await asked({ origin: "chat:oc_other" })).toEqual([`src:${cert}`]);
    // …and there the code stays out: a group talks of all sorts.
    expect(await asked({ limit: 5 })).not.toContain(`src:${code}`);
    app.config.search.uses = false;
    expect(await asked({})).toEqual([`src:${cert}`]);
    app.db.close();
  });

  it("gives a task handed over a list to start from too, without those its text names; coding and upkeep look for themselves", async () => {
    const { app, add } = await setup();
    const named = await add("team", "docs/a", "证书手册", "网关证书过期时先换证书。"), other = await add("team", "docs/b", "排查手册", "网关证书过期后怎么排查。");
    await ready(app);
    const prep = { tools: new Set(["read_source"]), recall: { sourceSpace: "team", spaces: null, agent: null, own: "assistant", userId: "owner" }, contextBase: { readable: null }, profile: { id: "p" } } as unknown as PreparedRun;
    const task = `查一下为什么连不上网关，先看 [手册](src:${named}#L1)。`;
    const start = async (kind: string, over: object = {}) => {
      const r = await createRun(app, { kind: "agent", title: "查网关", spaceId: "team", userId: "owner" });
      const { leads } = await recallForTask(app, { runId: r.id, role: "assistant", task: `# 这项工作之前的经过\n\n还没有人看过。\n\n${task}`, ...over }, { kind, input: { task } }, prep, { text: "", ids: [] });
      return [leads.map((l) => l.ref), (await all(app.db, "select 1 from run_events where run_id = ? and type = 'leads'", r.id)).length];
    };
    expect(await start("agent")).toEqual([[`src:${other}`], 1]);
    // A comparison run starts from the same, and nothing is kept of it.
    expect(await start("agent", { shadow: true })).toEqual([[`src:${other}`], 0]);
    expect(await start("code")).toEqual([[], 0]);
    expect(await start("agent", { role: "distiller" })).toEqual([[], 0]);
    // Its answer looked over or sent back: nothing new to look for. A session that goes on gets what a later message gets.
    expect(await start("agent", { task: "你的回答里没有写网关为什么连不上，补上。" })).toEqual([[], 0]);
    app.config.search.opening.later = 0;
    expect(await start("agent", { resumeSessionId: "s1" })).toEqual([[], 0]);
    app.config.search.opening.later = 1;
    expect(await start("agent", { resumeSessionId: "s1" })).toEqual([[`src:${other}`], 1]);
    const base = { app, runId: null, beneficiary: "owner", spaceId: "team", readable: null, tools: new Set(["read_source"]), scene: [], localTools: true };
    const input = { task: "查网关", hits: [], canRecall: false, suggest: false, replay: false, skillHits: [], leads: [{ ref: "src:a", text: "src:a#L1-L3「证书手册」（文档，12-24）：先换证书。" }] };
    expect((await taskBlocks(base, input)).filter(Boolean)).toEqual([expect.stringMatching(/^## 可能用得上的材料和页面\n\n按这次任务的内容自动找到的[^]*\n- src:a#L1-L3「证书手册」（文档，12-24）：先换证书。$/)]);
    expect((await taskBlocks({ ...base, tools: new Set(["search"]) }, input)).filter(Boolean)).toEqual([]);
    app.db.close();
  });

  it("starts a question answered again from what the library held when it was asked, or without them to compare", async () => {
    const { app, add } = await setup();
    const kept = await add("team", "docs/a", "证书手册", "网关证书过期时先换证书。", { days: 10 }), changed = await add("team", "docs/b", "排查手册", "网关证书过期后怎么排查。", { days: 10 });
    await add("team", "docs/c", "后来写的手册", "网关证书过期的新办法。");
    await writePage(app, "team", "later", { meta: { title: "后来写的页面" }, body: "网关证书过期时先换证书。" }, { commit: false });
    await run(app.db, "update sources set updated_at = ? where id = ?", daysAgo(10), kept);
    await ready(app);
    const q = { run: { id: "r1" }, kind: "ask", spec: null, spaceId: "team", asOf: daysAgo(5), question: "为什么连不上网关", answer: "", context: "", conversationId: null, reaction: { emoji: [] } } as unknown as Question;
    const view = { asOf: q.asOf, cache: new Map<string, unknown>() }, collect = new Set<string>();
    const task = await armTask(app, q, view, null, null, undefined, undefined, { collect });
    expect(collect).toEqual(new Set(["search.opening"]));
    expect(task).toMatch(/## 可能用得上的材料和页面\n\n按这条消息和它的前文自动找到的/);
    const lines = task.split("\n").filter((l) => /^- (src:|页面)/.test(l)).sort();
    expect(lines).toEqual([expect.stringMatching(new RegExp(`^- src:${kept}#.*「证书手册」.*网关证书过期时先换证书。$`)), expect.stringMatching(new RegExp(`^- src:${changed}#.*「排查手册」.*：提问之后改过，打开看$`))].sort((a, b) => a.toString() < b.toString() ? -1 : 1));
    expect(await armTask(app, q, view, null, null, undefined, undefined, { omit: "search.opening" })).not.toContain("可能用得上的材料和页面");
    app.db.close();
  });

  it("is written into the turn between the memories and the skills, only for an agent that can open them", async () => {
    const app = await testApp();
    const base = { app, runId: null, beneficiary: "owner", spaceId: "personal", readable: null, tools: new Set(["read_source"]), scene: [], localTools: true };
    const input = { hits: [], skillSuggest: false, replay: false, text: "为什么连不上网关", skillHits: [], leads: [{ ref: "src:a", text: "src:a#L1-L3「证书手册」（文档，12-24）：先换证书。" }, { ref: "page:team/gateway", text: "页面 team/gateway「网关手册」（12-20）：怎么排查。" }] };
    const text = await turnRecalled(base, { ...input, withTools: true });
    expect(text).toMatch(/^## 可能用得上的材料和页面\n\n/);
    expect(text.split("\n").slice(-2)).toEqual(["- src:a#L1-L3「证书手册」（文档，12-24）：先换证书。", "- 页面 team/gateway「网关手册」（12-20）：怎么排查。"]);
    expect(await turnRecalled(base, { ...input, withTools: false })).toBe("");
    expect(await turnRecalled(base, { ...input, withTools: true, leads: [] })).toBe("");
    app.db.close();
  });
});
