/** A's reference contract. No runtime adapter, clock, provider or storage is attached here. */
export type ModelPriority = "P0" | "P1" | "P2" | "P3";
export type ModelOrigin = "interactive" | "event" | "schedule";
export type ModelStage = "decision-request" | "utility-turn" | "agent-turn" | "relay-request";
export type DegradeMode = "run" | "hold" | "skip";
type MinimumDelivery = "none" | "private-notice" | "pending";

export type ModelTaskPolicy = {
  taskId: string;
  version: string;
  origins: readonly ModelOrigin[];
  priority: ModelPriority;
  onLightUnavailable: DegradeMode;
  onCapacityUnavailable: "hold" | "skip";
  /** Next non-light stage approved by the task declaration, not an account fallback. */
  fallbackStage?: "utility-turn" | "agent-turn";
};

export type BudgetSubject = Readonly<{
  taskId: string;
  rootId: string;
  forUserId: string;
  actorId: string;
  payerId: string;
  /** Scope-bound grant stamp: actual subject, resource scope, actor and rights, not a global revision number. */
  grantVersion: string;
  policyVersion: string;
}>;
export type ModelAdmissionRequest = {
  subject: BudgetSubject;
  /** Trusted cause of the root, inherited by children and retries. */
  origin: ModelOrigin;
  deadline: number;
  stage: ModelStage;
  protection: "none" | "verified";
};
export type AdmissionAuthority = {
  subject: BudgetSubject;
  status: "allowed" | "denied" | "unknown" | "disabled";
  stages: readonly ModelStage[];
  privateNotice: boolean;
  pending: boolean;
};
type Readiness = "ready" | "light-unavailable" | "no-capacity";
export type ReservationPlan = Readonly<{
  next: "reserve";
  subject: BudgetSubject;
  stage: ModelStage;
  priority: ModelPriority;
  origin: ModelOrigin;
  deadline: number;
}>;
export type AdmissionPlan = ReservationPlan
  | { next: "deny"; reason: "unknown-task" | "policy" | "authority" | "stage"; minimum: "none" }
  | { next: "hold" | "skip" | "expired"; reason: "deadline" | "light-unavailable" | "capacity"; minimum: MinimumDelivery };

function validId(value: string) { return typeof value === "string" && value.trim() !== ""; }
function subjectReady(s: BudgetSubject) {
  return [s.taskId, s.rootId, s.forUserId, s.actorId, s.payerId, s.grantVersion, s.policyVersion].every(validId);
}
function sameSubject(a: BudgetSubject, b: BudgetSubject) {
  return a.taskId === b.taskId && a.rootId === b.rootId && a.forUserId === b.forUserId
    && a.actorId === b.actorId && a.payerId === b.payerId && a.grantVersion === b.grantVersion && a.policyVersion === b.policyVersion;
}
function withinDeadline(now: number, deadline: number) {
  return Number.isSafeInteger(now) && Number.isSafeInteger(deadline) && now < deadline;
}
function allowed(subject: BudgetSubject, authority: AdmissionAuthority) {
  return authority.status === "allowed" && subjectReady(subject) && sameSubject(subject, authority.subject);
}

/** "reserve" alone never permits I/O. Handle rejections from the eventual store as no-capacity. */
export function planModelAdmission(
  task: ModelTaskPolicy | undefined,
  request: ModelAdmissionRequest,
  authority: AdmissionAuthority,
  readiness: Readiness,
  now: number,
): AdmissionPlan {
  if (!task || task.taskId !== request.subject.taskId || !task.origins.includes(request.origin))
    return { next: "deny", reason: "unknown-task", minimum: "none" };
  if (task.version !== request.subject.policyVersion) return { next: "deny", reason: "policy", minimum: "none" };
  if (!allowed(request.subject, authority)) return { next: "deny", reason: "authority", minimum: "none" };
  if (!authority.stages.includes(request.stage)) return { next: "deny", reason: "stage", minimum: "none" };

  const protectedSignal = request.protection === "verified";
  const minimum: MinimumDelivery = !protectedSignal ? "none"
    : authority.privateNotice ? "private-notice" : authority.pending ? "pending" : "none";
  if (!withinDeadline(now, request.deadline))
    return { next: "expired", reason: "deadline", minimum: protectedSignal && authority.pending ? "pending" : "none" };
  if (readiness === "no-capacity") return { next: protectedSignal ? "hold" : task.onCapacityUnavailable, reason: "capacity", minimum };

  let stage = request.stage;
  if (readiness === "light-unavailable" && stage === "decision-request") {
    if (task.onLightUnavailable === "run" && task.fallbackStage && authority.stages.includes(task.fallbackStage))
      stage = task.fallbackStage;
    else return { next: !protectedSignal && task.onLightUnavailable === "skip" ? "skip" : "hold", reason: "light-unavailable", minimum };
  }
  return { next: "reserve", stage, priority: task.priority, origin: request.origin, deadline: request.deadline,
    subject: { taskId: request.subject.taskId, rootId: request.subject.rootId, forUserId: request.subject.forUserId,
      actorId: request.subject.actorId, payerId: request.subject.payerId, grantVersion: request.subject.grantVersion, policyVersion: request.subject.policyVersion } };
}

export type AttemptCharge = "provider-request" | "agent-turn-start";
export function attemptCharge(stage: ModelStage): AttemptCharge {
  return stage === "decision-request" || stage === "relay-request" ? "provider-request" : "agent-turn-start";
}

/** Pure all-or-none reference for one durable reservation transaction. Not a storage engine. */
export type BudgetBalance = { key: string; limit: number; used: number };
export type BudgetDemand = { key: string; amount: number };
export function reserveTogether(balances: readonly BudgetBalance[], demand: readonly BudgetDemand[]): BudgetBalance[] | null {
  if (!demand.length || new Set(balances.map(b => b.key)).size !== balances.length) return null;
  const held = new Map<string, number>();
  for (const { key, amount } of demand) {
    if (!validId(key) || !Number.isSafeInteger(amount) || amount <= 0) return null;
    const next = (held.get(key) ?? 0) + amount;
    if (!Number.isSafeInteger(next)) return null;
    held.set(key, next);
  }
  if ([...held.keys()].some(key => !balances.some(b => b.key === key))) return null;
  const nextBalances: BudgetBalance[] = [];
  for (const { key, limit, used } of balances) {
    if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(used) || used < 0) return null;
    const next = used + (held.get(key) ?? 0);
    if (!Number.isSafeInteger(next) || held.has(key) && next > limit) return null;
    nextBalances.push({ key, limit, used: next });
  }
  return nextBalances;
}

export type ReceiptPhase = "reserved" | "may-have-started" | "started" | "released";
export type AccountWindow = Readonly<{ accountBucket: string; windowId: string }>;
export type BudgetReceipt = {
  /** Canonical attempt under the root, not a task/run total or a provider name. */
  attemptId: string;
  plan: ReservationPlan;
  account: AccountWindow;
  phase: ReceiptPhase;
};
export type ReceiptEvent =
  | { kind: "arm"; authority: AdmissionAuthority; account: AccountWindow; sendWindow: "allowed" | "blocked" | "unknown"; now: number }
  | { kind: "abandon-before-arm" }
  | { kind: "transport-started" }
  | { kind: "transport-proved-not-started" }
  | { kind: "completion-unknown" };

/** Null means no transition and no permission to send. A non-null transition still needs an atomic commit. */
export function transitionBudgetReceipt(receipt: BudgetReceipt, event: ReceiptEvent): ReceiptPhase | null {
  switch (event.kind) {
    case "arm":
      return receipt.phase === "reserved" && event.sendWindow === "allowed" && allowed(receipt.plan.subject, event.authority)
        && validId(receipt.account.accountBucket) && validId(receipt.account.windowId)
        && receipt.account.accountBucket === event.account.accountBucket && receipt.account.windowId === event.account.windowId
        && event.authority.stages.includes(receipt.plan.stage) && withinDeadline(event.now, receipt.plan.deadline) ? "may-have-started" : null;
    case "abandon-before-arm":
      return receipt.phase === "reserved" ? "released" : null;
    case "transport-started":
      return receipt.phase === "may-have-started" ? "started" : null;
    case "transport-proved-not-started":
      return receipt.phase === "may-have-started" ? "released" : null;
    case "completion-unknown":
      return null; // Keep the reservation; neither absent receipts nor an expired lease prove no send.
  }
}
