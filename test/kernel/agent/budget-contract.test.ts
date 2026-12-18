import { describe, expect, it } from "vitest";
import {
  attemptCharge, planModelAdmission, reserveTogether, transitionBudgetReceipt,
  type AccountWindow, type AdmissionAuthority, type BudgetBalance, type BudgetDemand, type BudgetReceipt, type ModelAdmissionRequest,
  type ModelTaskPolicy, type ReceiptEvent, type ReservationPlan,
} from "../../../src/kernel/agent/ai/budget-contract.ts";

const NOW = 1000;
const actor = { taskId: "fixture.rule", rootId: "fixture-root", forUserId: "fixture-member", actorId: "fixture-actor",
  payerId: "fixture-payer", grantVersion: "fixture-scope-grant-v1", policyVersion: "fixture-policy-v1" };
const policy: ModelTaskPolicy = { taskId: actor.taskId, version: actor.policyVersion, origins: ["event", "interactive"], priority: "P2",
  onLightUnavailable: "run", onCapacityUnavailable: "hold", fallbackStage: "utility-turn" };
const request: ModelAdmissionRequest = { subject: actor, origin: "event", deadline: 1200, stage: "decision-request", protection: "none" };
const authority: AdmissionAuthority = { subject: actor, status: "allowed", stages: ["decision-request", "utility-turn", "agent-turn", "relay-request"],
  privateNotice: true, pending: true };

function permitted(step: ModelAdmissionRequest["stage"] = "decision-request", req = request, current = authority) {
  const plan = planModelAdmission(policy, { ...req, stage: step }, current, "ready", NOW);
  if (plan.next !== "reserve") throw new Error("fixture did not request a reservation");
  return plan;
}

describe("共同准入只产生意图，不直接调用", () => {
  it("只承认登记任务和已获准来源，不凭名字猜是否交互", () => {
    expect(planModelAdmission(undefined, request, authority, "ready", NOW)).toMatchObject({ next: "deny", reason: "unknown-task" });
    expect(planModelAdmission(policy, { ...request, origin: "schedule" }, authority, "ready", NOW)).toMatchObject({ next: "deny", reason: "unknown-task" });
    const interactive = { ...request, origin: "interactive" as const };
    expect(planModelAdmission({ ...policy, priority: "P0" }, interactive, authority, "ready", NOW)).toMatchObject({ next: "reserve", priority: "P0" });
    expect(planModelAdmission(policy, interactive, authority, "ready", NOW)).toMatchObject({ next: "reserve", priority: "P2", origin: "interactive" });
    expect(planModelAdmission({ ...policy, version: "new-policy" }, request, authority, "ready", NOW))
      .toEqual({ next: "deny", reason: "policy", minimum: "none" });
  });

  it.each(["rootId", "taskId", "forUserId", "actorId", "payerId", "grantVersion", "policyVersion"] as const)("排队后 %s 变化不沿用旧权限", field => {
    const moved = { ...authority, subject: { ...actor, [field]: "fixture-other" } };
    expect(planModelAdmission(policy, { ...request, protection: "verified" }, moved, "ready", NOW))
      .toEqual({ next: "deny", reason: "authority", minimum: "none" });
  });

  it.each(["disabled", "unknown", "denied"] as const)("授权是 %s 时，保护信号也不能发送", status => {
    expect(planModelAdmission(policy, { ...request, protection: "verified" }, { ...authority, status }, "ready", NOW))
      .toEqual({ next: "deny", reason: "authority", minimum: "none" });
  });

  it("run 只转到明定且有权的下一档，仍作新的预算申请", () => {
    expect(planModelAdmission(policy, request, authority, "light-unavailable", NOW))
      .toMatchObject({ next: "reserve", stage: "utility-turn", subject: actor, deadline: request.deadline });
    expect(planModelAdmission(policy, request, { ...authority, stages: ["decision-request"] }, "light-unavailable", NOW))
      .toEqual({ next: "hold", reason: "light-unavailable", minimum: "none" });
    expect(planModelAdmission(policy, { ...request, stage: "agent-turn" }, { ...authority, stages: ["decision-request"] }, "ready", NOW))
      .toEqual({ next: "deny", reason: "stage", minimum: "none" });
  });

  it("hold 保留待判，skip 不需要 Agent；它们都不是轻判的否定结论", () => {
    expect(planModelAdmission({ ...policy, onLightUnavailable: "hold" }, request, authority, "light-unavailable", NOW))
      .toEqual({ next: "hold", reason: "light-unavailable", minimum: "none" });
    expect(planModelAdmission({ ...policy, onLightUnavailable: "skip" }, request, authority, "light-unavailable", NOW))
      .toEqual({ next: "skip", reason: "light-unavailable", minimum: "none" });
    const disposable = { ...policy, priority: "P3" as const, onCapacityUnavailable: "skip" as const };
    expect(planModelAdmission(disposable, request, authority, "no-capacity", NOW))
      .toEqual({ next: "skip", reason: "capacity", minimum: "none" });
    expect(planModelAdmission(disposable, { ...request, protection: "verified" }, authority, "no-capacity", NOW))
      .toEqual({ next: "hold", reason: "capacity", minimum: "private-notice" });
  });

  it("保护信号没有预算也不放行 Agent，只提出已有授权的最低交付", () => {
    const urgent = { ...request, protection: "verified" as const };
    const skip = { ...policy, onLightUnavailable: "skip" as const };
    expect(planModelAdmission(skip, urgent, authority, "light-unavailable", NOW))
      .toEqual({ next: "hold", reason: "light-unavailable", minimum: "private-notice" });
    expect(planModelAdmission(policy, urgent, { ...authority, privateNotice: false }, "no-capacity", NOW))
      .toEqual({ next: "hold", reason: "capacity", minimum: "pending" });
    expect(planModelAdmission(policy, urgent, { ...authority, privateNotice: false, pending: false }, "no-capacity", NOW))
      .toEqual({ next: "hold", reason: "capacity", minimum: "none" });
  });

  it("手动接着查也不能越权或用过期预算；不补发旧提醒", () => {
    const interactive = { ...request, origin: "interactive" as const, protection: "verified" as const, stage: "agent-turn" as const };
    expect(planModelAdmission(policy, interactive, { ...authority, status: "denied" }, "ready", NOW)).toMatchObject({ next: "deny", minimum: "none" });
    expect(planModelAdmission(policy, interactive, authority, "ready", request.deadline))
      .toEqual({ next: "expired", reason: "deadline", minimum: "pending" });
    expect(planModelAdmission(policy, interactive, authority, "no-capacity", NOW))
      .toEqual({ next: "hold", reason: "capacity", minimum: "private-notice" });
  });

  it("按可见请求和 Agent 轮次分别计单位，不把无 run 的询问当令牌账单", () => {
    expect(attemptCharge("decision-request")).toBe("provider-request");
    expect(attemptCharge("relay-request")).toBe("provider-request");
    expect(attemptCharge("utility-turn")).toBe("agent-turn-start");
    expect(attemptCharge("agent-turn")).toBe("agent-turn-start");
  });
});

const account: AccountWindow = { accountBucket: "fixture-canonical-account", windowId: "fixture-window-1" };
type Stored = BudgetReceipt & { demand: readonly BudgetDemand[] };
type FixtureState = { revision: number; balances: BudgetBalance[]; receipts: Stored[] };

/** Fake serial commit, to exercise stale views and restart recovery; not a real database test. */
class Journal {
  state: FixtureState;
  constructor(state: FixtureState) { this.state = state; }
  reserve(view: number, attemptId: string, plan: ReservationPlan, demand: readonly BudgetDemand[], binding = account) {
    if (this.state.receipts.some(r => r.plan.subject.rootId === plan.subject.rootId && r.attemptId === attemptId)) return "known";
    if (view !== this.state.revision) return "stale";
    const next = reserveTogether(this.state.balances, demand);
    if (!next) return "full";
    this.state = { revision: view + 1, balances: next, receipts: [...this.state.receipts, { attemptId, plan, demand, account: binding, phase: "reserved" }] };
    return "committed";
  }
  update(view: number, attemptId: string, event: ReceiptEvent, rootId = actor.rootId) {
    if (view !== this.state.revision) return "stale";
    const found = this.state.receipts.find(r => r.plan.subject.rootId === rootId && r.attemptId === attemptId);
    if (!found) return "absent";
    const phase = transitionBudgetReceipt(found, event);
    if (!phase) return "no-op";
    const balances = phase === "released" ? this.state.balances.map(({ key, limit, used }) => ({
      key, limit, used: found.demand.filter(b => b.key === key).reduce((n, b) => n - b.amount, used),
    })) : this.state.balances;
    this.state = { revision: view + 1, receipts: this.state.receipts.map(r => r === found ? { ...r, phase } : r), balances };
    return phase;
  }
}
const caps = (root: number, payer: number, instance: number) => [
  { key: "root:fixture", limit: root, used: 0 }, { key: "payer:fixture:window-1", limit: payer, used: 0 }, { key: "instance:window-1", limit: instance, used: 0 },
];
const demand = caps(0, 0, 0).map(({ key }) => ({ key, amount: 1 }));
const arm = (now = NOW, fresh = authority): ReceiptEvent => ({ kind: "arm", authority: fresh, account, sendWindow: "allowed", now });
const startJournal = (limits = caps(2, 3, 4)) => new Journal({ balances: limits, receipts: [], revision: 0 });

describe("合成持久回放：预留、跨进程争用和重启边界", () => {
  it("同时扣根任务、付费人和实例；单项拒绝不部分扣账", () => {
    const balances = caps(5, 0, 8);
    const before = JSON.stringify(balances);
    expect(reserveTogether(balances, demand)).toBeNull();
    expect(JSON.stringify(balances)).toBe(before);
    expect(reserveTogether(caps(5, 1, 8), demand)?.map(b => b.used)).toEqual([1, 1, 1]);
  });

  it("缺桶、重复金额叠加超额、负数或溢出都拒绝", () => {
    expect(reserveTogether(caps(1, 1, 1), [...demand, { key: "fixture-missing", amount: 1 }])).toBeNull();
    expect(reserveTogether(caps(1, 1, 1), [...demand, demand[0]])).toBeNull();
    expect(reserveTogether(caps(1, 1, 1), [{ ...demand[0], amount: -1 }])).toBeNull();
    expect(reserveTogether(caps(Number.MAX_SAFE_INTEGER, 1, 1), [{ ...demand[0], amount: Number.MAX_SAFE_INTEGER }, demand[0]])).toBeNull();
  });

  it("两个读到最后一个额度的 worker 只允许一次原子预留，旧版本重读后额度耗尽", () => {
    const journal = startJournal(caps(1, 8, 8)), firstView = journal.state.revision, secondView = journal.state.revision;
    expect(journal.reserve(firstView, "first", permitted(), demand)).toBe("committed");
    expect(journal.reserve(secondView, "second", permitted(), demand)).toBe("stale");
    expect(journal.reserve(journal.state.revision, "second", permitted(), demand)).toBe("full");
    expect(journal.state.balances.map(b => b.used)).toEqual([1, 1, 1]);
  });

  it("重复任务接手不增加次数；只有一次成功的持久转换允许接触网络", () => {
    const journal = startJournal();
    expect(journal.reserve(0, "same", permitted(), demand)).toBe("committed");
    expect(journal.reserve(1, "same", permitted(), demand)).toBe("known");
    const armedInFirstProcess = journal.update(1, "same", arm());
    const armedInSecondProcess = journal.update(1, "same", arm());
    expect([armedInFirstProcess, armedInSecondProcess]).toEqual(["may-have-started", "stale"]);
    expect(journal.update(2, "same", arm())).toBe("no-op");
  });

  it("另一个根任务同名尝试既不会被吞，也不能操作旧根的收据", () => {
    const other = { ...actor, rootId: "fixture-root-b" };
    const otherAuthority = { ...authority, subject: other };
    const journal = startJournal([...caps(2, 3, 4), { key: "root:other", limit: 1, used: 0 }]);
    expect(journal.reserve(0, "same", permitted(), demand)).toBe("committed");
    expect(journal.reserve(1, "same", permitted("decision-request", { ...request, subject: other }, otherAuthority),
      [{ key: "root:other", amount: 1 }, ...demand.slice(1)])).toBe("committed");
    expect(journal.update(2, "same", arm(NOW, otherAuthority))).toBe("no-op");
    expect(journal.update(2, "same", arm(NOW, otherAuthority), other.rootId)).toBe("may-have-started");
    expect(journal.state.receipts.map(r => r.phase)).toEqual(["reserved", "may-have-started"]);
  });

  it("排队或预留期间熔断、容量未知时都不能武装出站", () => {
    const journal = startJournal();
    expect(journal.reserve(0, "pending-during-breaker", permitted(), demand)).toBe("committed");
    expect(journal.update(1, "pending-during-breaker", { kind: "arm", authority, account, sendWindow: "blocked", now: NOW })).toBe("no-op");
    expect(journal.update(1, "pending-during-breaker", { kind: "arm", authority, account, sendWindow: "unknown", now: NOW })).toBe("no-op");
    expect(journal.state.receipts[0].phase).toBe("reserved");
    expect(journal.update(1, "pending-during-breaker", arm())).toBe("may-have-started");
  });

  it("同一付费人换账户桶、换预算窗口或换策略都不得沿用旧预留", () => {
    const journal = startJournal();
    expect(journal.reserve(0, "bound-window", permitted(), demand)).toBe("committed");
    const send = { kind: "arm" as const, authority, account, sendWindow: "allowed" as const, now: NOW };
    for (const changed of [{ ...account, accountBucket: "another-account" }, { ...account, windowId: "new-window" }])
      expect(journal.update(1, "bound-window", { ...send, account: changed })).toBe("no-op");
    expect(journal.update(1, "bound-window", { ...send, authority: { ...authority, subject: { ...actor, policyVersion: "updated-policy" } } }))
      .toBe("no-op");
    expect(journal.update(1, "bound-window", send)).toBe("may-have-started");
  });

  it("逐后端/分钟重试重新占尝试额度但不能刷新根时限与根总额", () => {
    const journal = startJournal(caps(2, 8, 8));
    expect(journal.reserve(0, "try-a", permitted(), demand)).toBe("committed");
    expect(journal.update(1, "try-a", arm())).toBe("may-have-started");
    expect(journal.update(2, "try-a", { kind: "transport-started" })).toBe("started");
    // A rejected request was physically sent; switching endpoint/stage is not a refund.
    expect(journal.reserve(3, "try-b", permitted("utility-turn"), demand)).toBe("committed");
    expect(journal.reserve(4, "try-c", permitted("relay-request"), demand)).toBe("full");
    expect(journal.update(4, "try-b", arm(request.deadline))).toBe("no-op");
    expect(journal.state.receipts[1].plan.deadline).toBe(request.deadline);
  });

  it("已预留后撤权不发；仅尚未武装的取消安全释放一次", () => {
    const journal = startJournal();
    expect(journal.reserve(0, "queued", permitted(), demand)).toBe("committed");
    const changed = { ...authority, subject: { ...actor, grantVersion: "new-version" } };
    expect(journal.update(1, "queued", arm(NOW, changed))).toBe("no-op");
    expect(journal.update(1, "queued", { kind: "abandon-before-arm" })).toBe("released");
    expect(journal.update(2, "queued", { kind: "abandon-before-arm" })).toBe("no-op");
    expect(journal.state.balances.map(b => b.used)).toEqual([0, 0, 0]);
  });

  it("武装后崩溃，重启不能把未知当未发、释放或重发", () => {
    const journal = startJournal(caps(1, 8, 8));
    expect(journal.reserve(0, "crash", permitted(), demand)).toBe("committed");
    expect(journal.update(1, "crash", arm())).toBe("may-have-started");
    const recovered = new Journal(JSON.parse(JSON.stringify(journal.state)) as FixtureState);
    expect(recovered.update(2, "crash", { kind: "completion-unknown" })).toBe("no-op");
    expect(recovered.update(2, "crash", { kind: "abandon-before-arm" })).toBe("no-op");
    expect(recovered.update(2, "crash", arm())).toBe("no-op");
    expect(recovered.reserve(2, "crash", permitted(), demand)).toBe("known");
    expect(recovered.reserve(2, "retry", permitted(), demand)).toBe("full");
  });

  it("通道证明没有启动才能释放武装额度；已开始后不接受迟来的退款标记", () => {
    const journal = startJournal();
    expect(journal.reserve(0, "before-wire", permitted(), demand)).toBe("committed");
    expect(journal.update(1, "before-wire", arm())).toBe("may-have-started");
    expect(journal.update(2, "before-wire", { kind: "transport-proved-not-started" })).toBe("released");
    expect(journal.update(3, "before-wire", { kind: "transport-proved-not-started" })).toBe("no-op");
    expect(journal.state.balances.map(b => b.used)).toEqual([0, 0, 0]);
    expect(journal.reserve(3, "sent", permitted(), demand)).toBe("committed");
    expect(journal.update(4, "sent", arm())).toBe("may-have-started");
    expect(journal.update(5, "sent", { kind: "transport-started" })).toBe("started");
    expect(journal.update(6, "sent", { kind: "transport-proved-not-started" })).toBe("no-op");
    expect(journal.state.balances.map(b => b.used)).toEqual([1, 1, 1]);
  });
});
