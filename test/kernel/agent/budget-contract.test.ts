import { describe, expect, it } from "vitest";
import {
  attemptCharge, keepProtectionIntent, mayDeliverMinimum, minimumDelivery, planModelAdmission, transitionProtection,
  type AdmissionAuthority, type BudgetRoot, type ModelAdmissionRequest, type ModelTaskPolicy, type ProtectionEvent, type ProtectionIntent, type ProtectionReceipt, type ProtectionRepresentation,
} from "../../../src/kernel/agent/ai/budget-contract.ts";
import {
  requiredBudgetKeys, reserveModelAttempt, updateBudgetReceipt, type BudgetBook, type BudgetReceipt, type ReceiptEvent,
} from "../../../src/kernel/agent/ai/budget-receipts.ts";

const NOW = 1000;
const root: BudgetRoot = { instanceId: "test-instance", rootId: "fixture-root", forUserId: "fixture-member", payerId: "fixture-payer", taskId: "fixture.rule",
  origin: "event", deadline: 1100 };
const protectedRoot: BudgetRoot = { ...root, protection: { factId: "fixture-verified", until: 1300, privateTarget: "fixture-private" } };
const policy: ModelTaskPolicy = { taskId: root.taskId, version: "v1", origins: ["event", "interactive"], priority: "P2",
  onLightUnavailable: "run", onCapacityUnavailable: "hold", fallbackStage: "utility-turn" };
const request: ModelAdmissionRequest = { rootId: root.rootId, invocationId: "fixture-invocation", attemptId: "first", stage: "decision-request" };
const model: NonNullable<AdmissionAuthority["model"]> = { status: "allowed", grantStamp: "fixture-model-grant", policyVersion: policy.version,
  senderId: "fixture-actual-sender", payerId: "fixture-payer", accountBucket: "fixture-canonical",
  windows: { payer: { id: "payer-day1", from: 900, until: 1050 }, account: { id: "account-day1", from: 900, until: 1050 },
    instance: { id: "instance-day1", from: 900, until: 1050 } },
  stages: ["decision-request", "utility-turn", "agent-turn", "relay-request"] };
const authority: AdmissionAuthority = { root, invocationId: request.invocationId, scope: { status: "allowed", stamp: "scope-v1" }, model,
  delivery: { notice: { status: "allowed", target: "fixture-private", stamp: "notice-1", until: 1200 },
    pending: { status: "allowed", target: root.forUserId, stamp: "pending-1", until: 1275 } } };
const urgent: AdmissionAuthority = { ...authority, root: protectedRoot };
const arm = (fresh = authority, now = NOW, sendWindow: "allowed" | "blocked" | "unknown" = "allowed"): ReceiptEvent =>
  ({ kind: "arm", authority: fresh, now, sendWindow });
const fixtureKeys = requiredBudgetKeys(authority, model);
const caps = (limits = [3, 3, 3, 3], keys = fixtureKeys) => keys.map((key, i) => ({ key, limit: limits[i] ?? 3, used: 0 }));

describe("当前可信根，而不是调用方报出的任务信息", () => {
  it("请求额外带 origin、deadline、protection、sender 或成本都不能改可信根", () => {
    const forged = { ...request, origin: "interactive", deadline: 5000, protection: "verified", senderId: "forged-sender", demand: [] };
    expect(planModelAdmission(policy, forged, authority, "ready", NOW)).toEqual(
      { next: "reserve", stage: "decision-request", origin: "event", deadline: 1100, priority: "P2", minimum: null });
    expect(planModelAdmission(policy, forged, authority, "ready", 1100)).toEqual({ next: "expired", reason: "deadline", minimum: null });
    expect(planModelAdmission(policy, forged, authority, "no-capacity", NOW)).toEqual({ next: "hold", reason: "capacity", minimum: null });
    expect(planModelAdmission({ ...policy, origins: ["interactive"] }, forged, authority, "ready", NOW))
      .toEqual({ next: "deny", reason: "unknown-task", minimum: null });
  });

  it.each(["rootId", "invocationId", "attemptId"] as const)("请求的 %s 对不上持久记录时拒绝且不泄漏动作意图", field => {
    const value = field === "attemptId" ? "" : "fixture-other";
    expect(planModelAdmission(policy, { ...request, [field]: value }, urgent, "ready", NOW))
      .toEqual({ next: "deny", reason: "unknown-root", minimum: null });
  });

  it.each(["disabled", "unknown", "denied"] as const)("源范围 %s 时不再产出任何私发/待办", status => {
    const closed = { ...urgent, scope: { ...urgent.scope, status } };
    expect(planModelAdmission(policy, request, closed, "ready", NOW)).toEqual({ next: "deny", reason: "unknown-root", minimum: null });
    expect(minimumDelivery(closed, NOW)).toBeNull();
  });

  it("保护不依赖获准调用模型，模型授权或阶段被拒时仍可私送", () => {
    const notice = minimumDelivery(urgent, NOW);
    expect(notice).toMatchObject({ kind: "private-notice", target: "fixture-private" });
    expect(planModelAdmission(policy, request, { ...urgent, model: undefined }, "ready", NOW))
      .toEqual({ next: "deny", reason: "authority", minimum: notice });
    expect(planModelAdmission(policy, request, { ...urgent, model: { ...model, stages: ["agent-turn"] } }, "ready", NOW))
      .toEqual({ next: "deny", reason: "stage", minimum: notice });
  });

  it("模型窗口或模型时限失效不缩短已批准的保护交付期", () => {
    expect(planModelAdmission(policy, request, urgent, "ready", 1050)).toMatchObject({ next: "hold", reason: "window", minimum: { kind: "private-notice" } });
    expect(planModelAdmission(policy, request, urgent, "ready", 1100)).toMatchObject({ next: "expired", reason: "deadline", minimum: { kind: "private-notice" } });
    expect(minimumDelivery(urgent, 1200)).toMatchObject({ kind: "pending", target: root.forUserId });
    expect(minimumDelivery(urgent, 1300)).toBeNull();
  });

  it("私有路径撤权或目标移走只可走尚获准的待办，绝不换目标补发", () => {
    const notice = minimumDelivery(urgent, NOW)!;
    const changed = { ...urgent, delivery: { ...urgent.delivery, notice: { ...urgent.delivery!.notice!, target: "unrelated" } } };
    expect(minimumDelivery(changed, NOW)).toMatchObject({ kind: "pending", target: root.forUserId });
    expect(mayDeliverMinimum(notice, changed, NOW)).toBe(false);
    const revoked = { ...changed, delivery: {} };
    expect(minimumDelivery(revoked, NOW)).toBeNull();
    expect(mayDeliverMinimum(notice, revoked, NOW)).toBe(false);
    expect(mayDeliverMinimum(notice, { ...urgent, scope: { ...urgent.scope, status: "denied" } }, NOW)).toBe(false);
  });

  it("run 只申请合格的下一档，hold/skip 都不是模型否定结论", () => {
    expect(planModelAdmission(policy, request, authority, "light-unavailable", NOW)).toMatchObject({ next: "reserve", stage: "utility-turn" });
    expect(planModelAdmission(policy, request, { ...authority, model: { ...model, stages: ["decision-request"] } }, "light-unavailable", NOW))
      .toMatchObject({ next: "hold", reason: "light-unavailable" });
    expect(planModelAdmission({ ...policy, onLightUnavailable: "hold" }, request, authority, "light-unavailable", NOW)).toMatchObject({ next: "hold" });
    expect(planModelAdmission({ ...policy, onLightUnavailable: "skip" }, request, authority, "light-unavailable", NOW)).toMatchObject({ next: "skip" });
    const disposable = { ...policy, priority: "P3" as const, onCapacityUnavailable: "skip" as const };
    expect(planModelAdmission(disposable, request, authority, "no-capacity", NOW)).toMatchObject({ next: "skip", minimum: null });
    expect(planModelAdmission(disposable, request, urgent, "no-capacity", NOW)).toMatchObject({ next: "hold", minimum: { kind: "private-notice" } });
  });

  it("手动续查、旧策略、受保护与否都不绕过帐号和容量准入", () => {
    const clicked = { ...urgent, root: { ...protectedRoot, origin: "interactive" as const } };
    expect(planModelAdmission(policy, request, clicked, "no-capacity", NOW)).toMatchObject({ next: "hold", minimum: { kind: "private-notice" } });
    expect(planModelAdmission(policy, request, { ...clicked, model: { ...model, policyVersion: "other" } }, "ready", NOW))
      .toMatchObject({ next: "deny", reason: "policy", minimum: { kind: "private-notice" } });
    expect(attemptCharge("decision-request")).toBe("provider-request");
    expect(attemptCharge("relay-request")).toBe("provider-request");
    expect(attemptCharge("utility-turn")).toBe("agent-turn-start");
    expect(attemptCharge("agent-turn")).toBe("agent-turn-start");
  });
});

type State = { version: number; book: BudgetBook; outbox: ProtectionReceipt[] };
/** One serialized fake commit per version. Reopening it simulates durable records, not database locking. */
class Journal {
  state: State;
  constructor(state: State) { this.state = state; }
  private commit(book: BudgetBook, minimum: ProtectionIntent | null) {
    let outbox = this.state.outbox;
    if (minimum) {
      const previous = outbox.find(row => row.intent.obligationKey === minimum.obligationKey);
      const next = keepProtectionIntent(previous, minimum);
      if (!previous) outbox = [...outbox, next];
      else if (next !== previous) outbox = outbox.map(row => row === previous ? next : row);
    }
    if (book !== this.state.book || outbox !== this.state.outbox) this.state = { version: this.state.version + 1, book, outbox };
  }
  request(view: number, req = request, auth = authority, now = NOW) {
    if (view !== this.state.version) return "conflict";
    const next = reserveModelAttempt(this.state.book, policy, req, auth, "ready", now);
    this.commit(next.state === "reserved" ? next.book : this.state.book, next.state === "planned" ? next.plan.minimum : next.minimum);
    return next.state === "planned" ? next.plan.next : next.state;
  }
  apply(view: number, receipt: BudgetReceipt, event: ReceiptEvent) {
    if (view !== this.state.version) return "conflict";
    const result = updateBudgetReceipt(this.state.book, receipt.binding, event);
    this.commit(result.book ?? this.state.book, result.minimum);
    return result.phase;
  }
  recover() { return new Journal(JSON.parse(JSON.stringify(this.state)) as State); }
  refreshProtection(authority: AdmissionAuthority, now = NOW) { this.commit(this.state.book, minimumDelivery(authority, now)); }
  protect(view: number, obligation: string, event: ProtectionEvent) {
    if (view !== this.state.version) return "conflict";
    const row = this.state.outbox.find(x => x.intent.obligationKey === obligation);
    const next = row && transitionProtection(row, event);
    if (!next) return null;
    this.state = { ...this.state, version: this.state.version + 1, outbox: this.state.outbox.map(x => x === row ? next : x) };
    return next;
  }
  deliver(authority: AdmissionAuthority, now = NOW, representation: ProtectionRepresentation = "minimum") {
    const pending = this.state.outbox.find(x => x.phase === "pending" && mayDeliverMinimum(x.intent, authority, now));
    if (!pending) return null;
    const { intent } = pending;
    const armed = this.protect(this.state.version, intent.obligationKey, { kind: "arm", authority, now, representation });
    if (!armed || armed === "conflict") return null;
    this.protect(this.state.version, intent.obligationKey, { kind: "delivered", actionKey: intent.actionKey, generation: armed.generation });
    return intent.target;
  }
}
const journal = (balances = caps()) => new Journal({ version: 0, book: { balances, receipts: [] }, outbox: [] });
const follow = (attemptId: string, stage = request.stage) => ({ ...request, attemptId, stage });

describe("合成事务：由同一可信视图扣全部桶，恢复后区分逻辑调用与物理尝试", () => {
  it.each([1, 2, 3])("即使根有余量，第 %s 个必扣桶满都拒绝；伪造 root-only demand 也无效", index => {
    const limits = [9, 9, 9, 9]; limits[index] = 0;
    const j = journal(caps(limits));
    const forged = { ...request, demand: [{ key: fixtureKeys[0], amount: 1 }], payerId: "forged", accountBucket: "forged" };
    expect(j.request(0, forged, urgent)).toBe("hold");
    expect(j.state.book.balances.map(b => b.used)).toEqual([0, 0, 0, 0]);
    expect(j.state.book.receipts).toEqual([]);
    expect(j.deliver(urgent)).toBe("fixture-private");
    expect(j.recover().deliver(urgent)).toBeNull();
  });

  it("同一规范账号换配置别名不创额度桶，预留仍使用原账户上限", () => {
    const alias = { ...authority, model: { ...model, senderId: "another-approved-sender-same-canonical" } };
    const j = journal(caps([4, 4, 0, 4]));
    expect(requiredBudgetKeys(alias, alias.model)).toEqual(fixtureKeys);
    expect(j.request(0, request, alias)).toBe("hold");
    expect(j.state.book.balances.map(b => b.used)).toEqual([0, 0, 0, 0]);
  });

  it("模型阶段被拒且无预算收据时，独立保护义务仍可重启送达", () => {
    const denied = { ...urgent, model: { ...model, stages: ["agent-turn" as const] } };
    const j = journal(caps([0, 0, 0, 0]));
    expect(j.request(0, request, denied)).toBe("deny");
    expect(j.state.book.receipts).toEqual([]);
    expect(j.state.book.balances.map(b => b.used)).toEqual([0, 0, 0, 0]);
    const recovered = j.recover();
    expect(recovered.deliver(denied)).toBe("fixture-private");
    const pendingOnly = { ...denied, delivery: { pending: denied.delivery?.pending } };
    recovered.refreshProtection(pendingOnly);
    expect(recovered.deliver(pendingOnly)).toBeNull(); // The same obligation was already met by the private notice.
  });

  it("尚未送达的私有模板失权后，独立恢复只留仍获准的待办", () => {
    const j = journal(caps([0, 0, 0, 0]));
    expect(j.request(0, request, urgent)).toBe("hold");
    const old = j.state.outbox[0].intent;
    const recovered = j.recover();
    const pendingOnly = { ...urgent, delivery: { pending: urgent.delivery?.pending } };
    expect(recovered.deliver(pendingOnly)).toBeNull(); // Do not redirect the queued old notice.
    recovered.refreshProtection(pendingOnly);
    const next = recovered.state.outbox[0].intent;
    expect(next).toMatchObject({ kind: "pending", target: root.forUserId, obligationKey: old.obligationKey });
    expect(next.actionKey).not.toBe(old.actionKey);
    expect(recovered.deliver(pendingOnly)).toBe(root.forUserId);
    recovered.refreshProtection(urgent);
    expect(recovered.deliver(urgent)).toBeNull();
  });

  it("丰富结论占同一义务：武装后结果未知，额度还有、授权仍在，重启不得重发或换待办", () => {
    const j = journal(caps([3, 3, 3, 3]));
    expect(j.request(0, request, urgent)).toBe("reserved");
    const { intent } = j.state.outbox[0];
    const event = { kind: "arm" as const, authority: urgent, now: NOW, representation: "result" as const };
    expect(j.protect(1, intent.obligationKey, event)).toMatchObject({ phase: "may-have-delivered", generation: 1, representation: "result" });
    expect(j.protect(1, intent.obligationKey, event)).toBe("conflict");
    const recovered = j.recover();
    recovered.refreshProtection(urgent);
    expect(recovered.deliver(urgent)).toBeNull();
    const pendingOnly = { ...urgent, delivery: { pending: urgent.delivery?.pending } };
    recovered.refreshProtection(pendingOnly);
    expect(recovered.deliver(pendingOnly)).toBeNull();
    expect(recovered.state.outbox).toEqual(j.state.outbox);
    expect(recovered.state.book.balances.map(b => b.used)).toEqual([1, 1, 1, 1]);
    expect(recovered.protect(2, intent.obligationKey, { kind: "completion-unknown", actionKey: intent.actionKey, generation: 1 })).toBeNull();
  });

  it("确认旧私信未送才重验并改走仍获准的待办；迟到回执不污染新武装", () => {
    const j = journal(caps([2, 2, 2, 2]));
    expect(j.request(0, request, urgent)).toBe("reserved");
    const old = j.state.outbox[0].intent;
    const armOld = { kind: "arm" as const, authority: urgent, now: NOW, representation: "minimum" as const };
    expect(j.protect(1, old.obligationKey, armOld)).toMatchObject({ phase: "may-have-delivered", generation: 1 });
    const recovered = j.recover();
    expect(recovered.protect(2, old.obligationKey, { kind: "proved-not-delivered", actionKey: "wrong-target", generation: 1 })).toBeNull();
    expect(recovered.protect(2, old.obligationKey, { kind: "proved-not-delivered", actionKey: old.actionKey, generation: 1 }))
      .toMatchObject({ phase: "pending", generation: 1 });
    const pendingOnly = { ...urgent, delivery: { pending: urgent.delivery?.pending } };
    expect(recovered.protect(3, old.obligationKey, { ...armOld, authority: pendingOnly })).toBeNull();
    expect(recovered.protect(3, old.obligationKey, { ...armOld, now: 1200 })).toBeNull();
    recovered.refreshProtection(pendingOnly);
    const next = recovered.state.outbox[0].intent;
    expect(next).toMatchObject({ kind: "pending", obligationKey: old.obligationKey });
    expect(recovered.protect(4, old.obligationKey, { ...armOld, authority: pendingOnly })).toMatchObject({ phase: "may-have-delivered", generation: 2 });
    expect(recovered.protect(5, old.obligationKey, { kind: "delivered", actionKey: old.actionKey, generation: 1 })).toBeNull();
    expect(recovered.protect(5, old.obligationKey, { kind: "delivered", actionKey: next.actionKey, generation: 2 })).toMatchObject({ phase: "delivered" });
    expect(recovered.deliver(pendingOnly)).toBeNull();
  });

  it("重试同一目标也换武装代次，之前未送或送达的回执不能释放新尝试", () => {
    const j = journal();
    expect(j.request(0, request, urgent)).toBe("reserved");
    const { intent } = j.state.outbox[0];
    const armNotice = { kind: "arm" as const, authority: urgent, now: NOW, representation: "minimum" as const };
    expect(j.protect(1, intent.obligationKey, armNotice)).toMatchObject({ generation: 1 });
    const oldProof = { kind: "proved-not-delivered" as const, actionKey: intent.actionKey, generation: 1 };
    expect(j.protect(2, intent.obligationKey, oldProof)).toMatchObject({ phase: "pending" });
    expect(j.protect(3, intent.obligationKey, armNotice)).toMatchObject({ generation: 2 });
    expect(j.protect(4, intent.obligationKey, oldProof)).toBeNull();
    expect(j.protect(4, intent.obligationKey, { ...oldProof, kind: "delivered" })).toBeNull();
    expect(j.state.outbox[0]).toMatchObject({ phase: "may-have-delivered", generation: 2 });
  });

  it("账本缺桶而不是调用方少报：拒绝预留，不产生部分写", () => {
    const j = journal(caps().slice(0, 3));
    expect(j.request(0)).toBe("hold");
    expect(j.state.book.balances.map(b => b.used)).toEqual([0, 0, 0]);
  });

  it("两个读到最后一次额度的执行者只有一个能预留；同一物理尝试只武装一次", () => {
    const j = journal(caps([1, 8, 8, 8]));
    expect(j.request(0)).toBe("reserved");
    const [receipt] = j.state.book.receipts;
    const other = { ...authority, invocationId: "other-logical" };
    expect(j.request(0, { ...request, invocationId: other.invocationId }, other)).toBe("conflict");
    expect(j.request(1, { ...request, invocationId: other.invocationId }, other)).toBe("hold");
    expect(j.state.book.balances.map(b => b.used)).toEqual([1, 1, 1, 1]);
    expect(j.apply(1, receipt, arm())).toBe("may-have-started");
    expect(j.apply(1, receipt, arm())).toBe("conflict");
    expect(j.apply(2, receipt, arm())).toBeNull();
  });

  it("崩溃且未知是否出站时，即使多个桶还各有两次额度，新尝试 ID 也不能重发原逻辑调用", () => {
    const j = journal(caps([3, 3, 3, 3]));
    expect(j.request(0, request, urgent)).toBe("reserved");
    const [receipt] = j.state.book.receipts;
    expect(j.apply(1, receipt, arm(urgent))).toBe("may-have-started");
    const reopened = j.recover();
    expect(reopened.apply(2, receipt, { kind: "completion-unknown", binding: receipt.binding })).toBeNull();
    expect(reopened.request(2, request, urgent)).toBe("known");
    expect(reopened.request(2, follow("retry-after-restart"), urgent)).toBe("invocation-not-retryable");
    // The caller cannot simply substitute a freshly minted logical ID.
    expect(reopened.request(2, { ...follow("retry-after-restart"), invocationId: "fake-fresh" }, urgent)).toBe("deny");
    expect(reopened.state.book.balances.map(b => b.used)).toEqual([1, 1, 1, 1]);
    expect(reopened.deliver(urgent)).toBe("fixture-private");
    const other = { ...urgent, invocationId: "verified-other-business-invocation" };
    expect(reopened.request(reopened.state.version, { ...request, invocationId: other.invocationId }, other)).toBe("reserved");
  });

  it("可信终局失败才可跨后端重试，根与付款人继续记账，新账号及窗口也扣", () => {
    const routeB = { ...model, accountBucket: "fixture-other-account",
      windows: { ...model.windows, account: { id: "account-day2", from: 1050, until: 1200 },
        payer: { id: "payer-day2", from: 1050, until: 1200 }, instance: { id: "instance-day2", from: 1050, until: 1200 } } };
    const fresh = { ...authority, model: routeB };
    const otherKeys = requiredBudgetKeys(fresh, routeB).filter(key => !fixtureKeys.includes(key));
    const j = journal([...caps(), ...caps([3, 3, 3], otherKeys)]);
    expect(j.request(0)).toBe("reserved");
    const [receipt] = j.state.book.receipts;
    expect(j.apply(1, receipt, arm())).toBe("may-have-started");
    expect(j.apply(2, receipt, { kind: "confirmed-retryable-failure", binding: receipt.binding })).toBe("failed-retryable");
    expect(j.request(3, follow("fallback", "utility-turn"), fresh, 1060)).toBe("reserved");
    const [, fallback] = j.state.book.receipts;
    expect(fallback.keys).toEqual(requiredBudgetKeys(fresh, routeB));
    expect(fallback.keys[0]).toEqual(receipt.keys[0]); // Same root cap/deadline, old windows not refunded.
    expect(j.state.book.balances.map(b => b.used)).toEqual([2, 1, 1, 1, 1, 1, 1]);
    expect(j.apply(4, fallback, arm(fresh, 1100))).toBeNull();
  });

  it("可信终局失败后，候选后端即使显示已授权也不能暗换根任务付费人", () => {
    const fallback = { ...model, payerId: "another-payer", accountBucket: "another-account" };
    const alternateKeys = [JSON.stringify(["payer", root.instanceId, fallback.payerId, fallback.windows.payer.id]),
      JSON.stringify(["account", root.instanceId, fallback.accountBucket, fallback.windows.account.id])];
    const j = journal([...caps([3, 3, 3, 3]), ...caps([3, 3], alternateKeys)]);
    expect(j.request(0, request, urgent)).toBe("reserved");
    const [receipt] = j.state.book.receipts;
    expect(j.apply(1, receipt, arm(urgent))).toBe("may-have-started");
    expect(j.apply(2, receipt, { kind: "confirmed-retryable-failure", binding: receipt.binding })).toBe("failed-retryable");
    const changed = { ...urgent, model: fallback };
    expect(j.request(3, follow("another-payer", "utility-turn"), changed)).toBe("deny");
    expect(j.request(3, follow("rewritten-root", "utility-turn"), { ...changed, root: { ...urgent.root, payerId: fallback.payerId } })).toBe("deny");
    expect(j.state.book.balances.map(b => b.used)).toEqual([1, 1, 1, 1, 0, 0]);
    expect(j.deliver(changed)).toBe("fixture-private");
  });

  it("旧账号、旧窗口、旧 sender、旧策略和熔断都不能武装，但保持独立最低交付", () => {
    const j = journal();
    expect(j.request(0, request, urgent)).toBe("reserved");
    const [receipt] = j.state.book.receipts;
    const wrongAccount = { ...urgent, model: { ...model, accountBucket: "other-account" } };
    const wrongSender = { ...urgent, model: { ...model, senderId: "other-sender" } };
    const wrongPolicy = { ...urgent, model: { ...model, policyVersion: "other-policy" } };
    const wrongPayer = { ...urgent, model: { ...model, payerId: "other-payer" } };
    const sameWindowIdButDifferentBounds = { ...urgent, model: { ...model, windows: { ...model.windows, account: { ...model.windows.account, until: 1070 } } } };
    for (const event of [arm(wrongAccount), arm(wrongSender), arm(wrongPolicy), arm(wrongPayer), arm(sameWindowIdButDifferentBounds), arm(urgent, 1050), arm(urgent, NOW, "blocked"),
      arm(urgent, NOW, "unknown"), arm({ ...urgent, model: { ...model, stages: [] } })]) {
      expect(updateBudgetReceipt(j.state.book, receipt.binding, event)).toEqual({ book: null, phase: null, minimum: minimumDelivery(urgent, NOW) });
    }
    const changedScope = { ...urgent, scope: { status: "allowed" as const, stamp: "scope-v2" } };
    expect(updateBudgetReceipt(j.state.book, receipt.binding, arm(changedScope)))
      .toEqual({ book: null, phase: null, minimum: minimumDelivery(changedScope, NOW) });
    const revoked = { ...urgent, scope: { ...urgent.scope, status: "denied" as const } };
    expect(updateBudgetReceipt(j.state.book, receipt.binding, arm(revoked))).toEqual({ book: null, phase: null, minimum: null });
    expect(j.recover().deliver(revoked)).toBeNull();
    expect(j.recover().deliver(urgent)).toBe("fixture-private");
  });

  it("证明未发必须来自原收据；只退原桶一次，后续可以按授权再尝试", () => {
    const expanded = [...caps(), { key: "future-unrelated-window", limit: 3, used: 1 }];
    const j = journal(expanded);
    expect(j.request(0)).toBe("reserved");
    const [receipt] = j.state.book.receipts;
    expect(j.apply(1, receipt, arm())).toBe("may-have-started");
    expect(j.apply(2, receipt, { kind: "transport-proved-not-started", binding: "other-account/window", retryable: true })).toBeNull();
    const proof = { kind: "transport-proved-not-started" as const, binding: receipt.binding, retryable: true };
    expect(j.apply(2, receipt, proof)).toBe("released-retryable");
    expect(j.apply(3, receipt, proof)).toBeNull();
    expect(j.state.book.balances.map(b => b.used)).toEqual([0, 0, 0, 0, 1]);
    expect(j.request(3, follow("recovered"))).toBe("reserved");
  });

  it("尚未武装就换预算窗，明确未发的旧预留退原窗，新尝试扣新窗且根不重置", () => {
    const nextModel = { ...model, windows: { ...model.windows, account: { id: "account-day2", from: 1050, until: 1200 },
      payer: { id: "payer-day2", from: 1050, until: 1200 }, instance: { id: "instance-day2", from: 1050, until: 1200 } } };
    const next = { ...authority, model: nextModel };
    const nextKeys = requiredBudgetKeys(next, nextModel).slice(1);
    const j = journal([...caps([1, 4, 4, 4]), ...caps([4, 4, 4], nextKeys)]);
    expect(j.request(0)).toBe("reserved");
    const [receipt] = j.state.book.receipts;
    expect(j.apply(1, receipt, arm(next, 1050))).toBeNull();
    expect(j.apply(1, receipt, { kind: "release-before-arm", binding: receipt.binding, retryable: true })).toBe("released-retryable");
    expect(j.state.book.balances.map(b => b.used)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(j.request(2, follow("new-window"), next, 1050)).toBe("reserved");
    expect(j.state.book.balances.map(b => b.used)).toEqual([1, 0, 0, 0, 1, 1, 1]);
  });

  it("已经启动但没终局、或已确认完成，不因新物理尝试重发", () => {
    const j = journal();
    expect(j.request(0)).toBe("reserved");
    const [receipt] = j.state.book.receipts;
    expect(j.apply(1, receipt, arm())).toBe("may-have-started");
    expect(j.apply(2, receipt, { kind: "transport-started", binding: receipt.binding })).toBe("started");
    expect(j.request(3, follow("racing"))).toBe("invocation-not-retryable");
    expect(j.apply(3, receipt, { kind: "completed", binding: receipt.binding })).toBe("finished");
    expect(j.request(4, follow("duplicate-success"))).toBe("invocation-not-retryable");
    expect(j.apply(4, receipt, { kind: "transport-proved-not-started", binding: receipt.binding, retryable: true })).toBeNull();
  });

  it("已预留但尚未武装的取消安全释放，并阻止同一逻辑任务自动重新执行", () => {
    const j = journal();
    expect(j.request(0)).toBe("reserved");
    const [receipt] = j.state.book.receipts;
    expect(j.apply(1, receipt, { kind: "release-before-arm", binding: receipt.binding, retryable: false })).toBe("released");
    expect(j.apply(2, receipt, arm())).toBeNull();
    expect(j.request(2, follow("automatic-again"))).toBe("invocation-not-retryable");
    expect(j.state.book.balances.map(b => b.used)).toEqual([0, 0, 0, 0]);
  });
});
