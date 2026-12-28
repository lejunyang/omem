import { findUser } from "../../../core/users.ts";
import { getRun } from "../run/runs.ts";
import type { App } from "../../../core/app.ts";
import type { DescribedOperation } from "../commands/operation-facts.ts";
import { commandLine } from "../command-gate/policy.ts";
import { shownArgv } from "../commands/command-args.ts";
import { digest } from "../commands/operation-policy.ts";
import { dynamicReadPermission, knownAccess } from "./credential-access.ts";
import { confirmCredential } from "./credential-confirm.ts";
import type { Entry } from "./process.ts";

type Scope = { requester: string; runId: string; holder: string; args: string[] };
type Attempt = {
  signal: AbortSignal; eligible: () => boolean | Promise<boolean>; card?: boolean;
  // Someone else with an authorized login checked this private holder, who has not consented yet.
  preverified?: boolean;
  // Do not ask a new holder who never shared their login on an inconclusive result.
  askUnknown: boolean;
  // The owner already shares this login with the member and enabled read-only fallback.
  sharedFallback?: () => Promise<boolean>;
};
export async function authorizeDynamicRead(app: App, entry: Entry, operation: DescribedOperation, scope: Scope, attempt: Attempt): Promise<{ allowed: true; once: boolean; shared?: true } | { allowed: false; once: false; message: string }> {
  const eligible = async () => !attempt.signal.aborted && await attempt.eligible() &&
    (!operation.resource || (await knownAccess(app, entry.method.kind, operation.resource, scope.holder, true))?.allowed !== 0);
  const blocked = { allowed: false, once: false, message: "持有人无权读取这次查询的资源，或出借条件已变化，未借用登录。" } as const;
  if (!operation.dynamic || operation.effect !== "read" || operation.lendable === false || !await eligible()) return blocked;
  const first = attempt.preverified ? "granted" : await dynamicReadPermission(app, entry, operation, scope);
  if (first === "denied" || !await eligible()) return blocked;
  if (first === "granted" && !attempt.card) return { allowed: true, once: false };
  // Sharing is consent to try the query, never evidence of resource access or a command-rule approval.
  if (first === "unknown" && !attempt.card && attempt.askUnknown && operation.resource && await attempt.sharedFallback?.() &&
      (await findUser(app, scope.requester))?.kind === "person" && (await getRun(app, scope.runId)).kind !== "guest")
    return { allowed: true, once: false, shared: true };
  if (first === "unknown" && !attempt.askUnknown) return { allowed: false, once: false, message: "没有查到持有人有这次查询的权限，未借用登录。" };
  const { requester, holder, runId, args } = scope, name = entry.command.name;
  const yes = await confirmCredential(app, runId, requester, holder, entry.method.kind, operation.resource ?? "本次查询的资源",
    commandLine(name, shownArgv(args)), attempt.signal, undefined, eligible, { argsHash: digest([name, ...args]), unverified: first === "unknown" });
  if (yes !== true || !await eligible()) return { allowed: false, once: false, message: yes === "pending" ? "相同查询已在等持有人确认。" : "没有获得持有人对这次查询的同意，未借用登录。" };
  const latest = await dynamicReadPermission(app, entry, operation, scope);
  if (latest === "denied" || !await eligible()) return blocked;
  // If the evidence on the confirmed card has gone stale, do not reinterpret that yes as accepting unknown access.
  if (first === "granted" && latest !== "granted") return { allowed: false, once: false, message: "等待批准期间权限变为未知，这次查询未执行。" };
  return { allowed: true, once: true };
}
