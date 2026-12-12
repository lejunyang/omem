import { expect, it } from "vitest";
import { routeCredentialCall, type CredentialCallFacts, type Route } from "../../../../src/kernel/agent/credentials/credential-route.ts";

const base: CredentialCallFacts = {
  caller: "member",
  readOnly: true,
  lendable: true,
  resource: "project:sample",
  hasPrecheck: true,
  declaredRead: true,
  pluginActive: true,
  ownerSaid: false,
  borrowedAi: false,
  reportsOutcomes: true,
  deniedWrite: false,
  ownerApproval: "missing",
  fallbackContext: true,
  ownerFallbackEnabled: false,
  lending: "auto",
  ownLogin: "available",
  knownDenied: false,
  retryDenied: false,
  retryUnknown: false,
  executor: false,
  hasSandbox: false,
};

const cases: [string, Partial<CredentialCallFacts>, Route][] = [
  ["普通调用回闸门", {}, { kind: "unhandled" }],
  ["无有效运行优先", { caller: "inactive", retryUnknown: true }, { kind: "unhandled" }],
  ["先取上一次未识别的结果", { retryUnknown: true, retryDenied: true, lending: "off" }, { kind: "retry-unknown" }],
  ["关掉出借后拒绝无权重试", { retryDenied: true, lending: "off" }, { kind: "deny", reason: "lending-changed" }],
  ["没有资源权限记录时拒绝无权重试", { retryDenied: true }, { kind: "deny", reason: "no-loan" }],
  ["预先消耗闸门批准", { deniedWrite: true, ownerFallbackEnabled: true, ownerApproval: "unchecked" }, { kind: "take-owner-approval" }],
  ["已取得批准的只读调用", { deniedWrite: true, ownerFallbackEnabled: true, ownerApproval: "granted" }, { kind: "owner-write", approved: true }],
  ["曾被拒的写调用还需要本人批准", { readOnly: false, deniedWrite: true, ownerFallbackEnabled: true }, { kind: "owner-write", approved: false }],
  ["先查登录和资源权限", { ownLogin: "unchecked" }, { kind: "check-login", accessResource: "project:sample" }],
  ["没有可借资源时只查登录", { ownLogin: "unchecked", pluginActive: false }, { kind: "check-login", accessResource: "" }],
  ["已知无权优先于自动兜底", { knownDenied: true, ownerFallbackEnabled: true }, { kind: "lend-denied", resource: "project:sample" }],
  ["本人已为本轮放行", { ownerSaid: true, knownDenied: true, lending: "off" }, { kind: "owner-fallback" }],
  ["有可用登录的流式调用交给执行器", { borrowedAi: true, executor: true, hasSandbox: true }, { kind: "requester-executor" }],
  ["宿主用发起人的登录代跑", { borrowedAi: true, readOnly: false }, { kind: "requester-login" }],
  ["没有登录时逐命令借用", { ownLogin: "missing" }, { kind: "lend-missing", resource: "project:sample" }],
  ["缺登录的写调用提醒发起人授权", { ownLogin: "missing", readOnly: false, borrowedAi: true }, { kind: "ask-for-login" }],
];
it.each(cases)("%s", (_name, facts, expected) => {
  expect(routeCredentialCall({ ...base, ...facts })).toEqual(expected);
});

type Change = { [K in keyof CredentialCallFacts]: [K, CredentialCallFacts[K]] }[keyof CredentialCallFacts];
const denied = { knownDenied: true };
const writeApproval = { deniedWrite: true, ownerFallbackEnabled: true, ownerApproval: "granted" } as const;
const executor = { borrowedAi: true, executor: true, hasSandbox: true };
const changes: [Partial<CredentialCallFacts>, Change, Route["kind"], Route["kind"]][] = [
  [writeApproval, ["caller", "owner"], "owner-write", "unhandled"],
  [denied, ["readOnly", false], "lend-denied", "unhandled"],
  [denied, ["lendable", false], "lend-denied", "unhandled"],
  [denied, ["resource", ""], "lend-denied", "unhandled"],
  [denied, ["hasPrecheck", false], "lend-denied", "unhandled"],
  [denied, ["declaredRead", false], "lend-denied", "unhandled"],
  [denied, ["pluginActive", false], "lend-denied", "unhandled"],
  [denied, ["ownerSaid", true], "lend-denied", "owner-fallback"],
  [{}, ["borrowedAi", true], "unhandled", "requester-login"],
  [denied, ["reportsOutcomes", false], "lend-denied", "unhandled"],
  [writeApproval, ["deniedWrite", false], "owner-write", "owner-fallback"],
  [writeApproval, ["ownerApproval", "missing"], "owner-write", "owner-fallback"],
  [writeApproval, ["fallbackContext", false], "owner-write", "unhandled"],
  [writeApproval, ["ownerFallbackEnabled", false], "owner-write", "unhandled"],
  [denied, ["lending", "off"], "lend-denied", "unhandled"],
  [{}, ["ownLogin", "missing"], "unhandled", "lend-missing"],
  [{}, ["knownDenied", true], "unhandled", "lend-denied"],
  [{}, ["retryDenied", true], "unhandled", "deny"],
  [{}, ["retryUnknown", true], "unhandled", "retry-unknown"],
  [executor, ["executor", false], "requester-executor", "requester-login"],
  [executor, ["hasSandbox", false], "requester-executor", "requester-login"],
];
it.each(changes)("单改 %j 的 %j 可改变出路", (facts, [field, value], before, after) => {
  const original = { ...base, ...facts };
  expect(routeCredentialCall(original).kind).toBe(before);
  expect(routeCredentialCall({ ...original, [field]: value }).kind).toBe(after);
});
it("每个事实都有单变量用例", () => {
  expect(new Set(changes.map(([, [field]]) => field))).toEqual(new Set(Object.keys(base)));
});

it("枚举 4608 种主要事实组合并核对执行边界", () => {
  const callers = ["inactive", "guest", "owner", "member"] as const;
  const lendingModes = ["off", "confirm", "auto"] as const;
  const approvals = ["unchecked", "missing", "granted"] as const;
  const others = new Set<Route["kind"]>(["lend-denied", "lend-missing", "owner-fallback"]);
  let checked = 0;
  for (const caller of callers) for (const lending of lendingModes) for (const ownerApproval of approvals) {
    for (let mask = 0; mask < 128; mask++) {
      const bit = (n: number) => !!(mask & (1 << n));
      const facts: CredentialCallFacts = {
        ...base, caller, lending, ownerApproval,
        readOnly: bit(0), lendable: bit(1), borrowedAi: caller === "member" && bit(2),
        deniedWrite: bit(3), ownerFallbackEnabled: bit(3), ownerSaid: bit(4),
        ownLogin: bit(5) ? "missing" : "available", knownDenied: !bit(5),
        retryUnknown: bit(6), retryDenied: !bit(6) && bit(4),
        reportsOutcomes: caller === "owner" || caller === "member" && !bit(2),
      };
      const route = routeCredentialCall(facts);
      checked++;
      expect(cases.map(([, , example]) => example.kind)).toContain(route.kind);
      if (!facts.readOnly || !facts.lendable) expect(others.has(route.kind)).toBe(false);
      if (route.kind === "owner-write") {
        expect(facts.lendable).toBe(true);
        // Without a prior approval this route still has to obtain one before execution.
        expect(route.approved).toBe(ownerApproval === "granted");
      }
      if (caller === "inactive") expect(route.kind).toBe("unhandled");
      if (caller === "guest" && !facts.retryUnknown) expect(["check-login", "deny", "unhandled"]).toContain(route.kind);
      if (lending === "off") expect(["lend-denied", "lend-missing"]).not.toContain(route.kind);
    }
  }
  expect(checked).toBe(4608);
});

it("沿用未识别失败的入口，具体重跑条件由执行阶段复查", () => {
  expect(routeCredentialCall({ ...base, lendable: false, retryUnknown: true })).toEqual({ kind: "retry-unknown" });
  expect(routeCredentialCall({ ...base, caller: "guest", retryUnknown: true })).toEqual({ kind: "retry-unknown" });
});
