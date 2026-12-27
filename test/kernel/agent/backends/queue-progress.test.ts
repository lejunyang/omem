import { afterAll, afterEach, expect, it, vi } from "vitest";
import { testApp, rested } from "../../../helpers.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { queueStatusOf } from "../../../../src/kernel/agent/acp/updates.ts";
import { watchPrompt } from "../../../../src/kernel/agent/acp/watch.ts";
import { loadAvoid, quotaAvoid, quotaPressure, quotaView } from "../../../../src/kernel/agent/accounts/quota.ts";
import { ensureAccountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { memberAccountPlan } from "../../../../src/kernel/agent/accounts/member.ts";
import { memberOrderCandidates, selectMemberRunAccount } from "../../../../src/kernel/agent/accounts/member-run-ai.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import * as capacity from "../../../../src/kernel/agent/backends/capacity.ts";
import { acquire, excluded, queueReport, queueUnavailableReason, trackQueue } from "../../../../src/kernel/agent/backends/capacity.ts";

const p = agentProfileSchema.parse({ id: "traex", command: process.execPath, transport: "acp", model: "Sample" });
const member = (home: string) => ({ ...p, ownAccount: { userId: "ann", backend: p.id, home, env: {}, hide: [], ro: [] } });
const app = await testApp();
app.config.timezone = "UTC";
afterAll(() => { app.db.close(); });
afterEach(async () => {
  vi.useRealTimers();
  await run(app.db, "delete from kv where key in ('agent_quota', 'agent_queue_abandoned')");
});
async function reading(percent: number | null, used: number | null, owner = true) {
  const snapshot = {
    at: new Date().toISOString(), loadReadAt: new Date().toISOString(), via: "command",
    windows: used === null ? [] : [{ name: "sample", usedPercent: used, model: "sample", models: ["sample"] }],
    loads: [{ model: "sample", loadPercent: percent ?? undefined }, { model: "sample-preview", loadPercent: 180 }],
  };
  await run(app.db, "insert into kv(key,value) values('agent_quota',?)", JSON.stringify({ [owner ? "traex" : "traex@acct:ann"]: snapshot }));
}

// The kept windows are from when the daily usage was read: they say nothing now.
it.each([
  [null, 100, false], [150, 100, false], [190, null, false], [200, 100, false], [201, null, true], [201, 100, true],
] as const)("负载 %s，以前读到的已用 %s，避让 %s", async (percent, used, avoid) => {
  await reading(percent, used);
  expect(!!await quotaAvoid(app, p)).toBe(avoid);
  expect(!!(await quotaPressure(app, p)).reason).toBe(avoid);
  expect(await quotaPressure(app, p)).toMatchObject({ known: true, plan: null });
  expect(await quotaView(app, p)).toMatchObject({ loadOnly: true, soft: false, windows: [] });
  expect(!!await loadAvoid(app, { ...p, model: "sample-preview" })).toBe(false);
  expect(!!await loadAvoid(app, member(app.home))).toBe(false);
  expect(await excluded(app, p)).toBe(percent !== null && percent > 200);
  expect(await loadAvoid(app, p, Date.now() + 180_000)).toBeNull();
});

it("真正超过 200% 时，最后一个候选也跳过，读数过期后恢复", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await reading(200.1, null);
  expect(await queueUnavailableReason(app, p)).toContain("200.1%");
  await expect(acquire(app, [p], { runId: null })).rejects.toThrow("超过 200%");
  vi.setSystemTime(Date.now() + 180_000);
  expect(await queueUnavailableReason(app, p)).toBeNull();
});

it("队列位置变化和 pending 仍在排队，ready 退出", () => {
  expect(queueStatusOf({ sessionUpdate: "queue_update", position: 8 })).toMatchObject({ queued: true, position: 8 });
  const update = (state: string) => queueStatusOf({ _meta: { trae: { queueStatus: { state } } } });
  expect(update("pending")?.queued).toBe(true);
  expect(update("ready")?.queued).toBe(false);
});

it("同一天只从本账号本模型的排队记录估计，队列下降快就继续等，下降太慢才提前切换", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-02T11:00:00Z"));
  const mine = member(app.home);
  const messages: string[] = [];
  const fail = vi.fn();
  const watch = () => watchPrompt(mine, { cwd: ".", app, queueTimeoutMs: 60_000 }, {},
    () => ({ gotOutput: false, inTool: null, inToolSince: 0 }), e => { if (e.type === "status") messages.push(e.text); }, fail, () => {}, () => {});
  for (let i = 0; i < 2; i++) {
    const w = watch();
    await w.queue.enter();
    await vi.advanceTimersByTimeAsync(2000);
    await w.queue.enter(40);
    await vi.advanceTimersByTimeAsync(20_000);
    w.queue.exit();
    w.stop();
    await rested();
  }
  expect(await queueReport(app, mine)).toMatchObject([{ completedToday: 2, waitedMs: 44000, positionsPerMinute: 120, speedSamples: 2 }]);
  expect(await queueReport(app)).toEqual([]);
  expect(await queueReport(app, { ...mine, model: "other" })).toEqual([]);
  const fast = watch();
  await fast.queue.enter(400);
  await vi.advanceTimersByTimeAsync(16_000);
  await fast.queue.enter(80);
  expect(messages.at(-1)).toContain("预计还需 4 秒");
  expect(fail).not.toHaveBeenCalled();
  fast.stop();
  // What was waited today is read alongside: only with it known can a queue be too slow.
  const tracked = vi.spyOn(capacity, "trackQueue");
  const slow = watch();
  await slow.queue.enter(400);
  await tracked.mock.results[0]!.value.known;
  tracked.mockRestore();
  await vi.advanceTimersByTimeAsync(14_000);
  await slow.queue.enter(396);
  expect(fail).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  await slow.queue.enter(396);
  expect(fail).toHaveBeenCalledOnce();
  expect(messages.at(-2)).toContain("超过剩余等待时间");
  slow.stop();
  expect(await queueReport(app, mine)).toMatchObject([{ abandonedToday: 1, abandonedMs: 16000, positionsPerMinute: 120 }]);
  vi.setSystemTime(new Date("2026-01-03T00:00:00Z"));
  expect(await queueReport(app, mine)).toEqual([]);
  expect(trackQueue(app, mine, Date.now()).update(400, 60_000)).toBeUndefined();
});

it("成员顺序只按负载跳过；不报额度的后端照设置借用本人的登录", async () => {
  setSandboxSupportForTests({ ok: true });
  try {
    await createUser(app, { id: "ann", name: "小王" });
    await ensureAccountHome(app, "ann");
    await run(app.db, "insert into kv(key,value) values('agent_account:ann:traex',?)", JSON.stringify({ state: "logged-in" }));
    const order = [p, { ...p, model: "sample-preview" }].map(profile => ({ profile, use: "own" as const }));
    for (const [load, expected] of [[200, ["Sample", "sample-preview"]], [201, ["sample-preview"]]] as const) {
      await run(app.db, "delete from kv where key = 'agent_quota'");
      await reading(load, 100, false);
      expect((await memberOrderCandidates(app, "ann", order)).map(x => x.model)).toEqual(expected);
      for (const quiet of [false, true])
        expect((await selectMemberRunAccount(app, p, { userId: "ann", runId: null, quiet, order })).model).toBe(expected[0]);
    }
    // The owner lends this login (`accounts`): no quota reading is not an unknown quota.
    app.config.agents.accounts = { traex: "owner" };
    expect(await memberAccountPlan(app, "ann", { ...p, model: "other" }, false, false, "owner")).toMatchObject({ kind: "ready", reason: expect.stringContaining("不报额度") });
  } finally { setSandboxSupportForTests(undefined); }
});
