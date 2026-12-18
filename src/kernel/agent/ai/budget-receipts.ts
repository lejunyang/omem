import {
  beforeDeadline, budgetId, currentModelWindows, minimumDelivery, planModelAdmission, scopedInvocation, usableModelRoute,
  type AdmissionAuthority, type AdmissionPlan, type ModelAdmissionRequest, type ModelRouteGrant, type ModelStage,
  type ModelTaskPolicy, type ProtectionIntent, type Readiness,
} from "./budget-contract.ts";

/** The application will apply these pure transitions inside one durable transaction. */
export type BudgetBalance = { key: string; limit: number; used: number };
export type ReceiptPhase = "reserved" | "may-have-started" | "started" | "finished" | "failed-retryable" | "released" | "released-retryable";
export type BudgetReceipt = Readonly<{
  instanceId: string;
  request: ModelAdmissionRequest;
  stage: ModelStage;
  phase: ReceiptPhase;
  /** Includes original canonical account, window, sender and attempt; proofs must use this binding. */
  binding: string;
  rootStamp: string;
  keys: readonly string[];
}>;
export type BudgetBook = { balances: readonly BudgetBalance[]; receipts: readonly BudgetReceipt[] };
const wireKey = (...parts: string[]) => JSON.stringify(parts);
const rootStamp = (authority: AdmissionAuthority) => {
  const { root } = authority;
  return JSON.stringify([root.instanceId, root.rootId, root.taskId, root.forUserId, root.payerId, root.origin, root.deadline,
    root.protection?.factId ?? null, root.protection?.until ?? null, root.protection?.privateTarget ?? null]);
};

/** Fixed required dimensions derived from the authoritative route, never a subset supplied with a request. */
export function requiredBudgetKeys(authority: AdmissionAuthority, route: ModelRouteGrant) {
  const { instanceId, rootId, payerId } = authority.root;
  return [
    wireKey("root", instanceId, rootId),
    wireKey("payer", instanceId, payerId, route.windows.payer.id),
    wireKey("account", instanceId, route.accountBucket, route.windows.account.id),
    wireKey("instance", instanceId, route.windows.instance.id),
  ];
}
function receiptBinding(request: ModelAdmissionRequest, stage: ModelStage, authority: AdmissionAuthority, route: ModelRouteGrant) {
  return wireKey(authority.root.instanceId, request.rootId, request.invocationId, request.attemptId, stage, rootStamp(authority),
    authority.scope.stamp, route.senderId, route.grantStamp, route.policyVersion, ...requiredBudgetKeys(authority, route),
    JSON.stringify([route.windows.payer, route.windows.account, route.windows.instance].map(w => [w.from, w.until])));
}
function changeBalances(balances: readonly BudgetBalance[], keys: readonly string[], delta: 1 | -1) {
  if (new Set(balances.map(b => b.key)).size !== balances.length || keys.some(key => !balances.some(b => b.key === key))) return null;
  const selected = new Set(keys);
  const next: BudgetBalance[] = [];
  for (const b of balances) {
    const used = b.used + (selected.has(b.key) ? delta : 0);
    if (!Number.isSafeInteger(b.limit) || b.limit < 0 || !Number.isSafeInteger(b.used) || b.used < 0
      || !Number.isSafeInteger(used) || used < 0 || delta === 1 && selected.has(b.key) && used > b.limit) return null;
    next.push({ key: b.key, limit: b.limit, used });
  }
  return next;
}

type ReservationResult =
  | { state: "planned"; plan: AdmissionPlan }
  | { state: "known" | "invocation-not-retryable"; minimum: ProtectionIntent | null }
  | { state: "reserved"; book: BudgetBook; receipt: BudgetReceipt; minimum: ProtectionIntent | null };


/** Only the current book + authoritative root/route may create a receipt; no caller-supplied cost or plan. */
export function reserveModelAttempt(book: BudgetBook, task: ModelTaskPolicy | undefined, request: ModelAdmissionRequest,
  authority: AdmissionAuthority, readiness: Readiness, now: number): ReservationResult {
  const plan = planModelAdmission(task, request, authority, readiness, now);
  if (plan.next !== "reserve") return { state: "planned", plan };
  const rootReceipts = book.receipts.filter(r => r.instanceId === authority.root.instanceId && r.request.rootId === request.rootId);
  if (rootReceipts.some(r => r.rootStamp !== rootStamp(authority)))
    return { state: "planned", plan: { next: "deny", reason: "unknown-root", minimum: null } };
  const lineage = rootReceipts.filter(r => r.request.invocationId === request.invocationId);
  if (lineage.some(r => r.request.attemptId === request.attemptId)) return { state: "known", minimum: plan.minimum };
  // Missing transport outcome is not a retryable failure; a new attempt ID cannot bypass this.
  if (lineage.some(r => r.phase !== "failed-retryable" && r.phase !== "released-retryable"))
    return { state: "invocation-not-retryable", minimum: plan.minimum };

  const route = usableModelRoute(authority, plan.stage);
  if (!route) return { state: "planned", plan: { next: "deny", reason: "stage", minimum: plan.minimum } };
  const keys = requiredBudgetKeys(authority, route);
  const balances = changeBalances(book.balances, keys, 1);
  if (!balances) return { state: "planned", plan: planModelAdmission(task, request, authority, "no-capacity", now) };
  const receipt: BudgetReceipt = { instanceId: authority.root.instanceId, request: { rootId: request.rootId, invocationId: request.invocationId,
    attemptId: request.attemptId, stage: request.stage }, stage: plan.stage, phase: "reserved",
    binding: receiptBinding(request, plan.stage, authority, route), rootStamp: rootStamp(authority), keys };
  return { state: "reserved", receipt, book: { balances, receipts: [...book.receipts, receipt] }, minimum: plan.minimum };
}

export type ReceiptEvent =
  | { kind: "arm"; authority: AdmissionAuthority; sendWindow: "allowed" | "blocked" | "unknown"; now: number }
  | { kind: "transport-started" | "completed" | "confirmed-retryable-failure" | "completion-unknown"; binding: string }
  | { kind: "release-before-arm" | "transport-proved-not-started"; binding: string; retryable: boolean };

function arm(receipt: BudgetReceipt, event: Extract<ReceiptEvent, { kind: "arm" }>) {
  const { authority, now, sendWindow } = event;
  const matches = scopedInvocation(receipt.request, authority) && rootStamp(authority) === receipt.rootStamp;
  const minimum = matches ? minimumDelivery(authority, now) : null;
  const route = matches ? usableModelRoute(authority, receipt.stage) : null;
  const phase: ReceiptPhase | null = receipt.phase === "reserved" && sendWindow === "allowed" && route
    && currentModelWindows(route, now) && beforeDeadline(now, authority.root.deadline)
    && receiptBinding(receipt.request, receipt.stage, authority, route) === receipt.binding ? "may-have-started" : null;
  return { phase, minimum };
}

/** A non-null book still requires an atomic commit. Only a committed reserved → may-have-started can launch. */
export function updateBudgetReceipt(book: BudgetBook, binding: string, event: ReceiptEvent): {
  book: BudgetBook | null; phase: ReceiptPhase | null; minimum: ProtectionIntent | null;
} {
  const receipt = budgetId(binding) ? book.receipts.find(r => r.binding === binding) : undefined;
  if (!receipt) return { book: null, phase: null, minimum: null };
  let phase: ReceiptPhase | null = null, minimum: ProtectionIntent | null = null;
  if (event.kind === "arm") ({ phase, minimum } = arm(receipt, event));
  else if (event.binding === binding) {
    const armed = receipt.phase === "may-have-started", began = armed || receipt.phase === "started";
    if (event.kind === "release-before-arm" && receipt.phase === "reserved") phase = event.retryable ? "released-retryable" : "released";
    else if (event.kind === "transport-started" && armed) phase = "started";
    else if (event.kind === "completed" && began) phase = "finished";
    else if (event.kind === "confirmed-retryable-failure" && began) phase = "failed-retryable";
    else if (event.kind === "transport-proved-not-started" && armed) phase = event.retryable ? "released-retryable" : "released";
    // Unknown completion, timeouts without proof, and duplicate receipts are not refunds or retries.
  }
  if (!phase) return { book: null, phase, minimum };
  const balances = phase === "released" || phase === "released-retryable" ? changeBalances(book.balances, receipt.keys, -1) : book.balances;
  if (!balances) return { book: null, phase: null, minimum };
  return { book: { balances, receipts: book.receipts.map(r => r === receipt ? { ...r, phase } : r) }, phase, minimum };
}
