import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, run } from "../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { decide, resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { applyVerdicts, healthReport } from "../../../src/kernel/base/diagnostics/health.ts";
import { judgePolicy, judgeQuiet, judgeSources, judgeWaiting } from "../../../src/kernel/base/diagnostics/policy-health.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const HOUR = 3600_000, DAY = 24 * HOUR, T0 = Math.floor(Date.now() / DAY) * DAY + 3 * HOUR; // 离零点都远：天数按时区里的日期算
beforeEach(async () => { app = await testApp(); await createUser(app, { id: "lin", name: "小林" }); vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { setDecisionFetchForTests(null); resetDecisionCooldownForTests(); vi.useRealTimers(); vi.restoreAllMocks(); app.db.close(); });
const iso = (t: number) => new Date(t).toISOString();
const told = async (userId: string) => (await listNotifications(app, userId)).map((n) => n.title);
/** 像服务每小时那样判一次。 */
const check = async () => applyVerdicts(app, await judgePolicy(app), 1, { repeatDaily: true, onceADay: true });

it("平时天天有的材料断了两天就说，只说一遍，成员的同时告诉他；有新内容就好了", async () => {
  const { id } = await upsertSource(app, { spaceId: personalSpaceId("lin"), kind: "chat", uri: "lark:oc_a", title: "项目 A", text: "一行" });
  const at = async (t: number) => { await run(app.db, "update sources set updated_at = ? where id = ?", iso(t), id); return judgeSources(app, t + HOUR); };
  for (let d = 0; d < 8; d++) expect((await at(T0 + d * DAY)).bad).toBe(false);
  const last = T0 + 7 * DAY;
  expect((await judgeSources(app, last + DAY)).bad).toBe(false);
  const v = await judgeSources(app, last + 2 * DAY + HOUR);
  expect(v.bad).toBe(true);
  expect(v.body).toMatch(/- 聊天：最近一次有新内容是 .+，已经 2 天；平时最多隔 1 天。/);
  expect(v.body).toContain("- 小林的聊天：");
  expect(await told("lin")).toEqual(["你的材料好几天没有新内容了"]);
  await run(app.db, "update notifications set at = ?", iso(T0 - 2 * DAY));
  // 还断着：说的仍是断的那天，成员不再收到。
  expect((await judgeSources(app, last + 5 * DAY)).at).toBe(v.at);
  expect(await told("lin")).toHaveLength(1);
  expect((await at(last + 6 * DAY)).bad).toBe(false);
});

it("决策模型两个小时一次都没答上才说，同一天再犯改同一张卡，答上就清", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  app.config.ai.providers = [{ id: "a", name: "甲", kind: "openai" as never, backends: [] }];
  app.config.ai.decision = { provider: "a", model: "m-a", fallback: "none", gatekeeper: true };
  setKey(app.home, "a", "k-a");
  let up = false;
  setDecisionFetchForTests((async () => up ? new Response(JSON.stringify({ answers: [{ type: "predicate", name: "q", probability: 0.9 }] })) : new Response("{}", { status: 500 })) as unknown as typeof fetch);
  const ask = () => decide(app, "材料", { type: "yesno", instructions: "要不要看" }, { task: "decision-test" }).catch(() => null);
  const mine = async () => (await listNotifications(app, "owner")).filter((n) => n.title.includes("好几个小时没答上来"));
  const down = async () => { up = false; for (let i = 0; i < 5; i++) { await ask(); vi.setSystemTime(Date.now() + 30 * 60_000); } };
  await ask(); await ask(); await ask(); await check();
  expect(await mine()).toHaveLength(0);
  await down(); await check();
  expect(await mine()).toMatchObject([{ tone: "warning", body: expect.stringContaining("都没有答案") }]);
  expect((await healthReport(app)).alerts.map((a) => a.kind)).toEqual(["decision"]);
  up = true; await ask(); await check();
  expect(await mine()).toMatchObject([{ tone: "done", title: expect.stringMatching(/^已恢复/) }]);
  await down(); await check();
  expect(await mine()).toMatchObject([{ tone: "warning", title: expect.stringContaining("第 2 次") }]);
  // 从头到尾是同一张卡。
  expect(await all(app.db, "select id from notifications where title like '%好几个小时没答上来%' and json_extract(context,'$.replaces') is null")).toHaveLength(1);
});

it("排了六小时还没开始的任务和等着判的材料一起说，都是一个成员的就同时告诉他；编码和还没到点的不算", async () => {
  const queued = async (kind: Parameters<typeof createRun>[1]["kind"], input: object, x: { notBefore?: string } = {}) => {
    const r = await createRun(app, { kind, userId: "lin", spaceId: personalSpaceId("lin"), title: "整理", input: input as never, ...x });
    await run(app.db, "update runs set created_at = ? where id = ?", iso(T0 - 8 * HOUR), r.id);
  };
  await queued("code", {}, { notBefore: iso(T0 - 7 * HOUR) });
  await queued("ingest", { sourceIds: ["s1"] }, { notBefore: iso(T0 + HOUR) });
  expect((await judgeWaiting(app, T0)).bad).toBe(false);
  await queued("ingest", { sourceIds: ["s2"], appendWindow: { ends: {}, deadlines: {}, held: { s2: { since: T0 - 7 * HOUR, until: T0 + HOUR } } } }, { notBefore: iso(T0 + HOUR) });
  await queued("dream", {}, { notBefore: iso(T0 - 7 * HOUR) });
  const v = await judgeWaiting(app, T0);
  expect(v.bad).toBe(true);
  expect(v.body).toContain("1 件后台任务排了很久还没开始，最早的等了 7 小时");
  expect(v.body).toContain("1 份材料等决策模型判要不要细读，最早的等了 7 小时");
  await judgeWaiting(app, T0);
  expect(await told("lin")).toEqual(["替你整理的材料等了很久还没处理"]);
});

it("“不用管”的比例比前两周突然高出一截才说，按人算", async () => {
  const runs = Object.fromEntries(await seqMap(["owner", "lin"], async (u) => [u, (await createRun(app, { kind: "mention", userId: u, spaceId: personalSpaceId(u), title: "判断", input: {} })).id]));
  let i = 0;
  const judged = async (who: string, at: number, quiet: number, notify: number) => {
    for (let k = 0; k < quiet + notify; k++) await run(app.db, "insert into handled_messages(channel,message_id,rule,run_id,at,actor,verdict) values('handled:mention:verdict:x',?,'',?,?,'mention',?)",
      `om_${i++}`, runs[who], iso(at), k < quiet ? "quiet" : "notify");
  };
  for (let d = 2; d < 12; d++) for (const who of ["owner", "lin"]) await judged(who, T0 - d * DAY, 7, 3);
  await judged("owner", T0 - HOUR, 30, 12); await judged("lin", T0 - HOUR, 25, 5);
  expect((await judgeQuiet(app, T0)).bad).toBe(false);
  await judged("lin", T0 - HOUR, 60, 0);
  const v = await judgeQuiet(app, T0);
  expect(v).toMatchObject({ bad: true, body: expect.stringContaining("- 小林：最近一天判过 90 条消息，94% 判成“不用管”；之前两周是 70%。") });
  expect(v.body).not.toContain("- 最近一天");
  expect(await told("lin")).toEqual(["你的消息突然大多判成了“不用管”"]);
});
