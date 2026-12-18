/** A's reference contract. No runtime adapter, clock, provider or storage is attached here. */
export type ModelPriority = "P0" | "P1" | "P2" | "P3";
export type ModelOrigin = "interactive" | "event" | "schedule";
export type ModelStage = "decision-request" | "utility-turn" | "agent-turn" | "relay-request";
type DegradeMode = "run" | "hold" | "skip";
type AuthorityStatus = "allowed" | "denied" | "unknown" | "disabled";

export type ModelTaskPolicy = {
  taskId: string;
  version: string;
  origins: readonly ModelOrigin[];
  priority: ModelPriority;
  onLightUnavailable: DegradeMode;
  onCapacityUnavailable: "hold" | "skip";
  fallbackStage?: "utility-turn" | "agent-turn";
};
/** Host-created, durable root. Do not reconstruct this from a child request or model reply. */
export type BudgetRoot = Readonly<{
  instanceId: string;
  rootId: string;
  taskId: string;
  forUserId: string;
  payerId: string;
  origin: ModelOrigin;
  deadline: number;
  protection?: { factId: string; until: number; privateTarget?: string };
}>;
export type ModelAdmissionRequest = {
  rootId: string;
  invocationId: string;
  attemptId: string;
  stage: ModelStage;
};
export type BudgetWindow = Readonly<{ id: string; from: number; until: number }>;
export type ModelRouteGrant = Readonly<{
  status: AuthorityStatus;
  /** Current grant for the actual model sender and resource scope. */
  grantStamp: string;
  policyVersion: string;
  senderId: string;
  payerId: string;
  /** Host-normalized account, not the caller's provider alias or a credential. */
  accountBucket: string;
  windows: Readonly<{ payer: BudgetWindow; account: BudgetWindow; instance: BudgetWindow }>;
  stages: readonly ModelStage[];
}>;
type DeliveryGrant = Readonly<{ status: AuthorityStatus; target: string; stamp: string; until: number }>;
/** Trusted snapshot selected by the host for this invocation, read again inside reservation/arm. */
export type AdmissionAuthority = Readonly<{
  root: BudgetRoot;
  /** Stable business invocation, not the ID of a physical retry. */
  invocationId: string;
  scope: Readonly<{ status: AuthorityStatus; stamp: string }>;
  model?: ModelRouteGrant;
  delivery?: Readonly<{ notice?: DeliveryGrant; pending?: DeliveryGrant }>;
}>;

type MinimumKind = "private-notice" | "pending";
export type ProtectionIntent = Readonly<{
  /** Private notice and pending are alternate ways to meet the same obligation. */
  obligationKey: string;
  actionKey: string;
  kind: MinimumKind;
  target: string;
  scopeStamp: string;
  deliveryStamp: string;
  until: number;
}>;
export type Readiness = "ready" | "light-unavailable" | "no-capacity";
export type ReservationPlan = Readonly<{
  next: "reserve";
  stage: ModelStage;
  priority: ModelPriority;
  origin: ModelOrigin;
  deadline: number;
  minimum: ProtectionIntent | null;
}>;
export type AdmissionPlan = ReservationPlan
  | { next: "deny"; reason: "unknown-root" | "unknown-task" | "policy" | "authority" | "stage"; minimum: ProtectionIntent | null }
  | { next: "hold" | "skip" | "expired"; reason: "deadline" | "light-unavailable" | "capacity" | "window"; minimum: ProtectionIntent | null };

export const budgetId = (value: string) => typeof value === "string" && value.trim() !== "";
export function beforeDeadline(now: number, deadline: number) {
  return Number.isSafeInteger(now) && Number.isSafeInteger(deadline) && now < deadline;
}
export function currentBudgetWindow(window: BudgetWindow | undefined, now: number) {
  return !!window && budgetId(window.id) && Number.isSafeInteger(window.from) && window.from <= now && beforeDeadline(now, window.until);
}
export function scopedInvocation(request: ModelAdmissionRequest, authority: AdmissionAuthority) {
  const { root, scope, invocationId } = authority;
  return scope.status === "allowed" && [root.instanceId, root.rootId, root.taskId, root.forUserId, scope.stamp, invocationId, request.attemptId].every(budgetId)
    && request.rootId === root.rootId && request.invocationId === invocationId;
}

function protectionRoute(authority: AdmissionAuthority, now: number, kind: MinimumKind): ProtectionIntent | null {
  const { root, scope, delivery } = authority;
  const fact = root.protection;
  if (scope.status !== "allowed" || ![root.instanceId, root.rootId, root.forUserId, scope.stamp].every(budgetId)
    || !fact || !budgetId(fact.factId) || !beforeDeadline(now, fact.until)) return null;
  const expectedTarget = kind === "private-notice" ? fact.privateTarget : root.forUserId;
  const grant = kind === "private-notice" ? delivery?.notice : delivery?.pending;
  if (!expectedTarget || grant?.status !== "allowed" || grant.target !== expectedTarget
    || !budgetId(grant.stamp) || !beforeDeadline(now, grant.until)) return null;
  // Identity of the minimum delivery is independent of model account, retries, and model deadline.
  const obligationKey = JSON.stringify([root.instanceId, root.rootId, root.forUserId, fact.factId]);
  return { kind, target: expectedTarget, obligationKey, actionKey: JSON.stringify([obligationKey, kind, expectedTarget]),
    scopeStamp: scope.stamp, deliveryStamp: grant.stamp, until: Math.min(grant.until, fact.until) };
}

export function minimumDelivery(authority: AdmissionAuthority, now: number): ProtectionIntent | null {
  return protectionRoute(authority, now, "private-notice") ?? protectionRoute(authority, now, "pending");
}

/** Recheck before delivery, using the target sealed in the root. An expired/revoked route cannot move groups. */
export function mayDeliverMinimum(intent: ProtectionIntent, authority: AdmissionAuthority, now: number): boolean {
  const current = protectionRoute(authority, now, intent.kind);
  return !!current && current.obligationKey === intent.obligationKey && current.actionKey === intent.actionKey && current.target === intent.target
    && current.scopeStamp === intent.scopeStamp && current.deliveryStamp === intent.deliveryStamp && beforeDeadline(now, intent.until);
}

export function usableModelRoute(authority: AdmissionAuthority, stage: ModelStage) {
  const model = authority.model;
  return model?.status === "allowed" && model.payerId === authority.root.payerId && model.stages.includes(stage)
    && [model.grantStamp, model.policyVersion, model.senderId, model.payerId, model.accountBucket].every(budgetId) ? model : null;
}
export const currentModelWindows = (route: ModelRouteGrant, now: number) =>
  [route.windows?.payer, route.windows?.account, route.windows?.instance].every(w => currentBudgetWindow(w, now));

/** Plans alone never permit I/O. Preserve the independent minimum intent even when a model step is approved. */
export function planModelAdmission(task: ModelTaskPolicy | undefined, request: ModelAdmissionRequest, authority: AdmissionAuthority,
  readiness: Readiness, now: number): AdmissionPlan {
  if (!scopedInvocation(request, authority)) return { next: "deny", reason: "unknown-root", minimum: null };
  const { root, model } = authority;
  const minimum = minimumDelivery(authority, now);
  if (!task || task.taskId !== root.taskId || !task.origins.includes(root.origin)) return { next: "deny", reason: "unknown-task", minimum };
  if (!beforeDeadline(now, root.deadline)) return { next: "expired", reason: "deadline", minimum };
  if (!model || model.status !== "allowed" || model.payerId !== root.payerId) return { next: "deny", reason: "authority", minimum };
  if (task.version !== model.policyVersion) return { next: "deny", reason: "policy", minimum };
  if (!usableModelRoute(authority, request.stage)) return { next: "deny", reason: "stage", minimum };

  const protectedSignal = !!root.protection && budgetId(root.protection.factId) && beforeDeadline(now, root.protection.until);
  const unavailable = (reason: "capacity" | "window"): AdmissionPlan =>
    ({ next: protectedSignal ? "hold" : task.onCapacityUnavailable, reason, minimum });
  if (!currentModelWindows(model, now)) return unavailable("window");
  if (readiness === "no-capacity") return unavailable("capacity");

  let stage = request.stage;
  if (readiness === "light-unavailable" && stage === "decision-request") {
    if (task.onLightUnavailable === "run" && task.fallbackStage && usableModelRoute(authority, task.fallbackStage)) stage = task.fallbackStage;
    else return { next: !protectedSignal && task.onLightUnavailable === "skip" ? "skip" : "hold", reason: "light-unavailable", minimum };
  }
  return { next: "reserve", stage, priority: task.priority, origin: root.origin, deadline: root.deadline, minimum };
}

export type AttemptCharge = "provider-request" | "agent-turn-start";
export function attemptCharge(stage: ModelStage): AttemptCharge {
  return stage === "decision-request" || stage === "relay-request" ? "provider-request" : "agent-turn-start";
}

/** Rich replies and the minimum delivery use the very same protection outbox record. */
export type ProtectionRepresentation = "minimum" | "result";
export type ProtectionReceipt =
  | { phase: "pending"; intent: ProtectionIntent; generation: number }
  | { phase: "may-have-delivered" | "delivered"; intent: ProtectionIntent; generation: number; representation: ProtectionRepresentation };

export function keepProtectionIntent(previous: ProtectionReceipt | undefined, intent: ProtectionIntent): ProtectionReceipt {
  if (!previous) return { phase: "pending", intent, generation: 0 };
  if (previous.phase !== "pending" || previous.intent.obligationKey !== intent.obligationKey) return previous;
  const old = previous.intent;
  if (old.actionKey === intent.actionKey && old.scopeStamp === intent.scopeStamp && old.deliveryStamp === intent.deliveryStamp && old.until === intent.until)
    return previous;
  return { ...previous, intent };
}

export type ProtectionEvent =
  | { kind: "arm"; authority: AdmissionAuthority; now: number; representation: ProtectionRepresentation }
  | { kind: "delivered" | "proved-not-delivered" | "completion-unknown"; actionKey: string; generation: number };

/** Only commit of a new arm before touching I/O permits delivery; unknown never clears it. */
export function transitionProtection(receipt: ProtectionReceipt, event: ProtectionEvent): ProtectionReceipt | null {
  if (event.kind === "arm") {
    const generation = receipt.generation + 1;
    if (receipt.phase !== "pending" || !Number.isSafeInteger(generation) || generation < 1
      || !mayDeliverMinimum(receipt.intent, event.authority, event.now)) return null;
    return { phase: "may-have-delivered", intent: receipt.intent, generation, representation: event.representation };
  }
  if (receipt.phase !== "may-have-delivered" || event.actionKey !== receipt.intent.actionKey || event.generation !== receipt.generation) return null;
  if (event.kind === "delivered") return { ...receipt, phase: "delivered" };
  if (event.kind === "proved-not-delivered") return { phase: "pending", intent: receipt.intent, generation: receipt.generation };
  return null; // A lost response or restart is not evidence that the recipient did not see it.
}
