export type CredentialCallFacts = {
  caller: "inactive" | "guest" | "owner" | "member";
  readOnly: boolean;
  lendable: boolean;
  resource: string;
  hasPrecheck: boolean;
  declaredRead: boolean;
  pluginActive: boolean;
  ownerSaid: boolean;
  borrowedAi: boolean;
  reportsOutcomes: boolean;
  deniedWrite: boolean;
  ownerApproval: "unchecked" | "missing" | "granted";
  fallbackContext: boolean;
  ownerFallbackEnabled: boolean;
  lending: "off" | "confirm" | "auto";
  ownLogin: "unchecked" | "available" | "missing";
  knownDenied: boolean;
  retryDenied: boolean;
  retryUnknown: boolean;
  executor: boolean;
  hasSandbox: boolean;
};

export type Route =
  | { kind: "unhandled" }
  | { kind: "retry-unknown" }
  | { kind: "deny"; reason: "lending-changed" | "no-loan" }
  | { kind: "take-owner-approval" }
  | { kind: "owner-write"; approved: boolean }
  | { kind: "check-login"; accessResource: string }
  | { kind: "lend-denied"; resource: string }
  | { kind: "owner-fallback" }
  | { kind: "requester-executor" }
  | { kind: "requester-login" }
  | { kind: "lend-missing"; resource: string }
  | { kind: "ask-for-login" };

// 无有效运行或发起人 → 不处理
// 要求重查未识别的失败 → 取上次结果，重新核对能否用本人登录重跑
// 没权限后的重试，且资源不可借、本人已授权本轮或出借关闭 → 拒绝（条件已变化）
// 成员曾被拒，插件允许出借且设置允许本人兜底，尚未取批准 → 消费闸门的一次性批准后继续判定
// 同一前提下，已尝试取批准，且调用非只读或已取得批准 → 走本人批准的执行流程
// 非只读且 AI 没借本人的登录 → 不处理
// 尚未检查自己的登录 → 查登录，有可借资源且能报告结局或借了 AI 登录、本人未授权本轮时也查权限记录
// 查到自己无权，且出借打开 → 按已知无权尝试借用
// 没权限后的重试仍未匹配借用 → 拒绝（未借用）
// 只读、插件允许出借，且本人兜底可用或本人已授权本轮 → 本人兜底
// 借了 AI 登录，自己的命令登录可用且调用来自沙箱执行器 → 交回执行器用自己的登录
// 借了 AI 登录，自己的命令登录可用 → 宿主用发起人的登录执行
// 缺登录，只读且有具体资源和插件预检，插件允许且设置打开出借，能报告结局或借了 AI 登录 → 按缺登录尝试借用
// 借了 AI 登录且未匹配前面的出路 → 提醒发起人登录并拒绝
// 其余 → 不处理
export function routeCredentialCall(facts: CredentialCallFacts): Route {
  const { caller, readOnly, lendable, ownerSaid, retryDenied, lending } = facts;
  if (caller === "inactive") return { kind: "unhandled" };
  if (facts.retryUnknown) return { kind: "retry-unknown" };

  const resource = readOnly && lendable && facts.hasPrecheck ? facts.resource : "";
  const lendResource = facts.pluginActive && facts.declaredRead ? resource : "";
  if (retryDenied && (!lendResource || ownerSaid || lending === "off"))
    return { kind: "deny", reason: "lending-changed" };

  const canFallback = caller === "member" && facts.fallbackContext;
  const automaticFallback = facts.ownerFallbackEnabled && lending === "auto";
  if (lendable && canFallback && automaticFallback && facts.deniedWrite) {
    if (facts.ownerApproval === "unchecked") return { kind: "take-owner-approval" };
    if (!readOnly || facts.ownerApproval === "granted") return { kind: "owner-write", approved: facts.ownerApproval === "granted" };
  }

  const borrowed = caller === "member" && facts.borrowedAi;
  if (!readOnly && !borrowed) return { kind: "unhandled" };
  const canLend = borrowed || caller !== "guest" && facts.reportsOutcomes;
  const accessResource = canLend && !ownerSaid ? lendResource : "";
  if (facts.ownLogin === "unchecked") return { kind: "check-login", accessResource };
  if (accessResource && facts.knownDenied && lending !== "off") return { kind: "lend-denied", resource: accessResource };
  if (retryDenied) return { kind: "deny", reason: "no-loan" };
  if (readOnly && lendable && canFallback && (automaticFallback || ownerSaid)) return { kind: "owner-fallback" };
  if (borrowed && facts.ownLogin === "available")
    return { kind: facts.executor && facts.hasSandbox ? "requester-executor" : "requester-login" };
  if (resource && facts.ownLogin === "missing" && canLend && lending !== "off") return { kind: "lend-missing", resource };
  return { kind: borrowed ? "ask-for-login" : "unhandled" };
}
