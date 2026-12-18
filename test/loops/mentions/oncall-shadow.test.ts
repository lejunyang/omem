import { describe, expect, it } from "vitest";
import {
  classifyOncallShadow, ONCALL_SHADOW_RULESET, type OncallShadowInput, type OncallShadowPlan,
  type ShadowCase, type ShadowClaim, type ShadowEvent, type ShadowGrant, type ShadowScope,
} from "../../../src/loops/mentions/oncall-shadow.ts";

const NOW = 10_000;
const scope: ShadowScope = { member: "synthetic-member", room: "synthetic-one-room", topic: "synthetic-topic", spaces: ["synthetic-red", "synthetic-blue"] };
const reversed = { ...scope, spaces: [...scope.spaces].reverse() };
const stamp = { scope, accessVersion: "acl-1", policyVersion: "policy-1" };
const allowed: ShadowGrant = { ...stamp, active: true, authorization: "allowed", validUntil: NOW + 1 };
const key = { object: "synthetic-case-7", round: "round-1" };
const bound = { ...key, kind: "bound" as const, via: "reply-chain" as const };
const status = { space: "synthetic-red", ref: "synthetic-status", version: "s1" };
const oldRef = { space: "synthetic-red", ref: "synthetic-log", version: "e1" };
const newRef = { ...oldRef, version: "e2" };
const evidence = (ref: typeof oldRef): ShadowEvent["evidence"][number] => ({ kind: "verified", evidence: ref });
const snapshot: ShadowCase = { ...stamp, ...key, phase: "open", observedAt: NOW - 1, state: { ref: status, validUntil: NOW + 1 }, knownEvidence: [oldRef] };
const baseEvent: ShadowEvent = { scope, accessVersion: stamp.accessVersion, id: "synthetic-event", version: "v1", binding: bound, mention: "none",
  request: "none", progress: "none", ack: "none", evidence: [], changes: [] };
const claim: ShadowClaim = { ...stamp, event: { id: baseEvent.id, version: baseEvent.version, binding: baseEvent.binding }, phase: "done", from: NOW - 1, validUntil: NOW + 1 };
const explicit = { request: "verified" as const };
const ack = { ack: "verified" as const };
const first = { binding: { kind: "unbound" as const }, mention: "direct" as const, request: "unknown" as const };
const progress = { progress: "verified" as const };
const make = (event: Partial<ShadowEvent> = {}, rest: Partial<Omit<OncallShadowInput, "event">> = {}): OncallShadowInput =>
  ({ at: NOW, grant: allowed, caseSnapshot: snapshot, ...rest, event: { ...baseEvent, ...event } });

type Row = [string, OncallShadowInput, OncallShadowPlan];
const gateChecks: Row[] = [
  ["已撤权时有效认领和恶化也不能继续", make({ ...explicit, changes: ["deterioration"] }, { grant: { ...allowed, authorization: "denied" }, claim }), { action: "blocked", reason: "not-authorized" }],
  ["授权查不明先停", make(explicit, { grant: { ...allowed, authorization: "unknown" } }), { action: "blocked", reason: "not-authorized" }],
  ["模块或任务暂停不消费旧队列", make(explicit, { grant: { ...allowed, active: false }, claim }), { action: "blocked", reason: "not-authorized" }],
  ["快照授权到界即过期", make(explicit, { grant: { ...allowed, validUntil: NOW }, claim }), { action: "blocked", reason: "not-authorized" }],
  ["旧入队权限版本不能被新授权隐式恢复", make(explicit, { grant: { ...allowed, accessVersion: "acl-2" }, claim }), { action: "blocked", reason: "stale-access" }],
  ["空授权空间不视作通配", make({ ...explicit, scope: { ...scope, spaces: [] } }, { grant: { ...allowed, scope: { ...scope, spaces: [] } }, claim }), { action: "blocked", reason: "outside-scope" }],
  ["不同成员的直 @ 不在本人的影子回放", make({ ...explicit, scope: { ...scope, member: "synthetic-other-member" } }, { claim }), { action: "blocked", reason: "outside-scope" }],
  ["同一话题标识换群不复用", make({ ...explicit, scope: { ...scope, room: "synthetic-other-room" } }, { claim }), { action: "blocked", reason: "outside-scope" }],
  ["同群不同话题不复用", make({ ...explicit, scope: { ...scope, topic: "synthetic-next-topic" } }, { claim }), { action: "blocked", reason: "outside-scope" }],
  ["群顶层不是话题内的授权", make({ ...explicit, scope: { ...scope, topic: null } }, { claim }), { action: "blocked", reason: "outside-scope" }],
  ["空间只部分重合不复用", make({ ...explicit, scope: { ...scope, spaces: ["synthetic-red"] } }, { claim }), { action: "blocked", reason: "outside-scope" }],
];

const claims: Row[] = [
  ["同一空间集合不同序不误判，已处理的当前事件静默", make({ ...explicit, scope: reversed }, { claim }), { action: "quiet", reason: "handled-current-event" }],
  ["同版本在途只等待，不把它记作已处理", make(explicit, { claim: { ...claim, phase: "pending" } }), { action: "wait", reason: "claimed-current-event" }],
  ["两个入口看到的两条事件不是同一认领", make({ ...explicit, id: "synthetic-other-event" }, { claim }), { action: "deep", reason: "explicit-request" }],
  ["消息编辑产生新版不能被旧认领静默", make({ ...explicit, version: "v2" }, { claim }), { action: "deep", reason: "explicit-request" }],
  ["绑定到新一轮不能复用旧认领", make({ ...explicit, binding: { ...bound, round: "round-2" } }, { claim }), { action: "deep", reason: "explicit-request" }],
  ["绑定目标变化不能复用旧认领", make({ ...explicit, binding: { ...bound, object: "synthetic-other-case" } }, { claim }), { action: "deep", reason: "explicit-request" }],
  ["可信工单和回复链指向同一对象与轮次时仍去重", make({ ...explicit, binding: { ...bound, via: "ticket" } }, { claim }), { action: "quiet", reason: "handled-current-event" }],
  ["权限重算后旧认领不复用", make({ ...explicit, accessVersion: "acl-2" }, { claim, grant: { ...allowed, accessVersion: "acl-2" } }), { action: "deep", reason: "explicit-request" }],
  ["规则版本变更不复用旧认领", make(explicit, { claim, grant: { ...allowed, policyVersion: "policy-2" } }), { action: "deep", reason: "explicit-request" }],
  ["旧认领来自别的成员", make(explicit, { claim: { ...claim, scope: { ...scope, member: "synthetic-other-member" } } }), { action: "deep", reason: "explicit-request" }],
  ["旧认领来自别的群", make(explicit, { claim: { ...claim, scope: { ...scope, room: "synthetic-other-room" } } }), { action: "deep", reason: "explicit-request" }],
  ["旧认领来自别的话题", make(explicit, { claim: { ...claim, scope: { ...scope, topic: "synthetic-other-topic" } } }), { action: "deep", reason: "explicit-request" }],
  ["旧认领的空间比当前多一个，仍不得复用", make(explicit, { claim: { ...claim, scope: { ...scope, spaces: [...scope.spaces, "synthetic-extra"] } } }), { action: "deep", reason: "explicit-request" }],
  ["认领到期不影响首次直 @", make(first, { claim: { ...claim, event: { ...claim.event, binding: first.binding }, validUntil: NOW } }), { action: "deep", reason: "unresolved-direct-mention" }],
  ["不能用未来认领静默过去的求助", make(explicit, { claim: { ...claim, from: NOW + 1, validUntil: NOW + 2 } }), { action: "deep", reason: "explicit-request" }],
  ["未经版本确认的事件不能自动去重", make({ ...explicit, version: "" }, { claim }), { action: "review", reason: "unverified-signal" }],
];

const signalChecks: Row[] = [
  ["首次可信分派", make({ ...first, ...explicit }), { action: "deep", reason: "explicit-request" }],
  ["首次直 @ 但尚未识别请求", make(first), { action: "deep", reason: "unresolved-direct-mention" }],
  ["首次不明直 @ 即使伴随 ACK 也不静默", make({ ...first, ...ack }), { action: "deep", reason: "unresolved-direct-mention" }],
  ["只有经过确认的 ACK 可静默", make(ack), { action: "quiet", reason: "ack-only" }],
  ["直接点名但明确只有 ACK", make({ ...first, ...ack, request: "none" }), { action: "quiet", reason: "ack-only" }],
  ["可信本人接手，无其他动作", make({ ack: "self-handled" }), { action: "quiet", reason: "self-handled" }],
  ["ACK 加明确交办仍深查", make({ ...ack, ...explicit }), { action: "deep", reason: "explicit-request" }],
  ["重复材料／重复附件只对已核实版本静默", make({ evidence: [evidence(oldRef)] }), { action: "quiet", reason: "same-evidence-version" }],
  ["ACK 和新版本日志，补查一次不静默", make({ ...ack, evidence: [evidence(oldRef), evidence(newRef), evidence(newRef)] }), { action: "delta", reason: "new-verified-evidence", evidence: [newRef] }],
  ["补材料又催进度，同时保留状态和增量", make({ ...progress, evidence: [evidence(newRef)] }), { action: "delta", reason: "new-verified-evidence", evidence: [newRef], status }],
  ["重复材料但在询问进度，先提供已有状态", make({ ...progress, evidence: [evidence(oldRef)] }), { action: "status", reason: "known-current-state", status }],
  ["只有询问，使用可信新鲜状态", make(progress), { action: "status", reason: "known-current-state", status }],
  ["旧状态过期，标成需要核实，不猜", make(progress, { caseSnapshot: { ...snapshot, state: { ref: status, validUntil: NOW } } }), { action: "check-status", reason: "missing-or-stale-state" }],
  ["未来状态不能回写到过去的回放", make(progress, { caseSnapshot: { ...snapshot, observedAt: NOW + 1 } }), { action: "check-status", reason: "missing-or-stale-state" }],
  ["相似主题只有候选不产生状态或静默", make({ ...ack, ...progress, binding: { kind: "ambiguous" } }), { action: "review", reason: "ambiguous-binding" }],
  ["历史任务换轮后，同日志也不算已知", make({ evidence: [evidence(oldRef)], binding: { ...bound, round: "round-2" } }), { action: "review", reason: "case-not-open" }],
  ["关掉的旧任务只有明确进度询问可看最后状态", make(progress, { caseSnapshot: { ...snapshot, phase: "closed" } }), { action: "status", reason: "known-current-state", status }],
  ["关掉的旧任务有新证据须人判断，不自动重开", make({ evidence: [evidence(newRef)] }, { caseSnapshot: { ...snapshot, phase: "closed" } }), { action: "review", reason: "case-not-open" }],
  ["经明确核实重开走深查，不返回旧轮状态", make({ ...progress, ...ack, changes: ["reopen"] }, { caseSnapshot: { ...snapshot, phase: "closed" } }), { action: "deep", reason: "verified-reopen" }],
  ["纯 ACK 混合新截止，截止优先且保留状态", make({ ...ack, ...progress, changes: ["deadline"] }), { action: "deep", reason: "deadline-change", status }],
  ["旧附件和 ACK 混合恶化，保留恶化调查", make({ ...ack, evidence: [evidence(oldRef)], changes: ["deterioration"] }), { action: "deep", reason: "deterioration" }],
  ["混合只有疑似变化不能静默", make({ ...ack, changes: ["unknown"] }), { action: "review", reason: "unverified-signal" }],
  ["无法验证的状态询问与证据不冒充可靠 ACK", make({ ...ack, progress: "unknown", evidence: [{ kind: "unknown" }] }), { action: "review", reason: "unverified-signal" }],
  ["其他空间的证据不作为增量输出", make({ ...ack, evidence: [evidence({ ...newRef, space: "synthetic-private" })] }), { action: "review", reason: "unverified-signal" }],
  ["不同成员的旧状态不暴露给当前成员", make(progress, { caseSnapshot: { ...snapshot, scope: { ...scope, member: "synthetic-other-member" } } }), { action: "check-status", reason: "missing-or-stale-state" }],
  ["状态本身在不可读空间，即使事项已知也不展示", make(progress, { caseSnapshot: { ...snapshot, state: { ref: { ...status, space: "synthetic-private" }, validUntil: NOW + 1 } } }), { action: "check-status", reason: "missing-or-stale-state" }],
  ["裸词、表情和草稿未点等无结构证据不做负判", make(), { action: "review", reason: "no-verified-intent" }],
];

describe("单个合成值班群：逐事件回放", () => {
  it.each([...gateChecks, ...claims, ...signalChecks])("%s", (_, value, expected) => {
    expect(classifyOncallShadow(value)).toEqual(expected);
  });

  it("同一轮完整回放：首次保护、重复投递、补证据、进度、恶化、撤权各自隔离", () => {
    const firstClaim: ShadowClaim = { ...claim, event: { ...claim.event, binding: first.binding } };
    const replay: OncallShadowInput[] = [
      make(first, { caseSnapshot: undefined }),
      make(first, { caseSnapshot: undefined, claim: { ...firstClaim, phase: "pending" } }),
      make(first, { caseSnapshot: undefined, claim: firstClaim }),
      make({ ...ack, id: "synthetic-ack" }),
      make({ ...progress, id: "synthetic-delta", evidence: [evidence(newRef)] }),
      make({ id: "synthetic-repeat", evidence: [evidence(newRef)] }, { caseSnapshot: { ...snapshot, knownEvidence: [oldRef, newRef] } }),
      make({ ...progress, id: "synthetic-progress" }),
      make({ ...ack, id: "synthetic-worse", changes: ["deterioration"] }),
      make({ ...ack, id: "synthetic-revoked", changes: ["deadline"] }, { grant: { ...allowed, authorization: "denied" } }),
    ];
    const before = JSON.stringify(replay);
    const result = replay.map(classifyOncallShadow);
    expect(result.map(x => x.action)).toEqual(["deep", "wait", "quiet", "quiet", "delta", "quiet", "status", "deep", "blocked"]);
    expect(JSON.stringify(replay)).toBe(before);
    expect(ONCALL_SHADOW_RULESET).toBe("oncall-shadow-v1");
  });
});
