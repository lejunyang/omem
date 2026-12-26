import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { sha256 } from "../../../core/util.ts";
import type { ToolContext } from "../../tools/context.ts";
import type { AgentSpec } from "../prompt/specs.ts";
import type { RoleRunInput } from "../run/runner.ts";
import type { RunClass } from "../run/run-classes.ts";
import type { MemberAccountUse } from "../accounts/accounts.ts";
import { environmentLoginPaths } from "../sandbox/mount-plan.ts";
import { accountOf, egressRequested, publicEnv, type WorkspaceMounts } from "../sandbox/sandbox.ts";

/** The tool grant can be renewed. A running process keeps its original HOME, network and mounts. */
export type HostAccess = { digest: string; member: boolean; use?: MemberAccountUse; space?: boolean; lent?: RunClass };
export type HeldInput = RoleRunInput & { userId: string; spec?: AgentSpec };

/** Reattaching a finished turn must survive changes to ordinary settings like timeouts. */
export function processAccessDigest(profile: AgentProfile, access: object) {
  const env = profile.env ?? {}, visible = publicEnv(env);
  const identity = Object.entries(env).filter(([k]) => !Object.hasOwn(visible, k) || /^(?:HOME|PATH|XDG_.+|(?:HTTPS?|ALL|NO)_PROXY)$/i.test(k))
    .sort(([a], [b]) => a.localeCompare(b));
  return sha256(JSON.stringify({
    access, command: profile.command, args: profile.args, source: profile.source, transport: profile.transport,
    key: profile.keyRef, identity, logins: environmentLoginPaths(env),
  }));
}

const sorted = (paths?: string[]) => [...new Set(paths)].sort();
function mounts(work?: WorkspaceMounts) {
  if (!work) return;
  return {
    ro: sorted(work.ro), rw: sorted(work.rw), ignored: sorted(work.ignored), tmp: work.privateTmp,
    links: work.links ?? [], pointers: work.pointers ?? [], dirs: work.runDirs,
  };
}

/** No login values, paths or raw grants are added to the host record. */
function accessDigest(ctx: ToolContext, profile: AgentProfile | undefined, source: object) {
  const scope = ctx.commandSandbox;
  const backend = scope?.profile ?? profile;
  const own = scope?.own, account = accountOf(backend);
  return sha256(JSON.stringify({
    version: 1, source, launch: ctx.processAccess, role: ctx.role, spec: ctx.spec, user: ctx.userId, homeUser: ctx.commandHomeUser, space: ctx.spaceId,
    spaces: ctx.spaces && sorted(ctx.spaces), writable: ctx.writable && sorted(ctx.writable),
    sandbox: scope ? (own ? "own" : "account") : "host", work: mounts(scope?.workspace),
    proxy: !!(scope && backend && egressRequested(ctx.app.config, backend, !!own)),
    own: own && {
      home: own.home, readOnly: own.readOnly, mounts: mounts(own.plan), hide: sorted(own.plan.hide),
      masked: sorted(own.masked), secretEnv: sorted(own.secretEnv), layered: !!own.homeStore, view: !!own.dataView,
    },
    account: account && {
      user: account.userId, backend: account.backend, home: account.home, hide: sorted(account.hide), ro: sorted(account.ro),
      masked: sorted(account.masked), state: sorted(account.backendState), borrowed: account.borrowed,
      // sandboxEnv applies the account's login paths and native token after profile.env.
      env: Object.keys(account.env).length ? Object.entries(account.env).sort(([a], [b]) => a.localeCompare(b)) : undefined,
    },
  }));
}

export async function hostAccess(app: App, token: string | undefined, profile?: AgentProfile): Promise<HostAccess | undefined> {
  if (!token) return;
  const { toolContextForToken } = await import("../../tools/tokens.ts");
  const ctx = await toolContextForToken(app, token);
  if (!ctx) throw new Error("托管进程的本轮授权已失效");
  const backend = ctx.commandSandbox?.profile ?? profile;
  const { isAiMember, selectedMemberAccount, lentFor } = await import("../accounts/member.ts");
  const { selectedCredential } = await import("../credentials/credentials.ts");
  const member = await isAiMember(app, ctx.userId);
  const choice = backend && selectedMemberAccount(backend);
  const lent = (backend as (AgentProfile & { [lentFor]?: RunClass }) | undefined)?.[lentFor];
  const source = { member, use: choice?.use, space: !member && !!choice, lent };
  const digest = accessDigest(ctx, profile, { ...source, holder: choice?.holder, credential: backend && selectedCredential(backend) });
  return { ...source, digest };
}

/** Recompute the original account choice. An automatic choice is not an explicit
 * loan, even when it happened to pick the owner's login. The digest checks the result. */
export async function restoreAccount(app: App, input: HeldInput, profile: AgentProfile, saved?: HostAccess, kind?: string) {
  const { userId } = input;
  const { isAiMember, memberAccountPlan, selectedMemberAccount, lentFor } = await import("../accounts/member.ts");
  const member = await isAiMember(app, userId);
  if (!saved || saved.member !== member) throw new Error("托管运行的身份无法核对，请检查上轮结果");
  if (saved.space) {
    const { planSpaceWork } = await import("../run/profiles.ts");
    const { payerCandidates } = await import("../accounts/space-payer.ts");
    const named = !!(input.execution || input.profileId || input.model || input.spec?.agent || input.spec?.model);
    const work = kind && await planSpaceWork(app, input, kind, named);
    if (work) {
      const { list } = await payerCandidates(app, work.payer, [profile], work.named);
      const same = list.find(p => selectedMemberAccount(p)?.use === saved.use);
      if (same) return same;
    }
    throw new Error("空间归属、读取范围或空间任务的 AI 授权已变化，无法接回");
  }
  if (!member) return profile;
  if (saved.lent) {
    const { runScope } = await import("../run/profiles.ts");
    const { getRun } = await import("../run/runs.ts");
    const { memberRunOrder } = await import("../accounts/member-run-ai.ts");
    const actor = input.spec ? { spec: input.spec } : { role: input.role };
    const scope = runScope(app, actor, input.reviewLead || input.reviewCheck ? "review" : kind, input.runId ? (await getRun(app, input.runId)).input : {});
    const candidates = scope?.lend && scope.classId === saved.lent ? await memberRunOrder(app, scope) : [];
    if (!candidates.some(c => c.use === saved.use && c.profile.id === profile.id && lentFor in c.profile))
      throw new Error("这类运行已不允许借用原来的 AI 账号");
    profile = { ...profile, [lentFor]: saved.lent } as AgentProfile;
  }
  const plan = await memberAccountPlan(app, userId, profile, false, false, saved.use);
  if (plan.kind !== "ready") throw new Error("托管运行原来的账号已不可用，请重新确认登录和授权");
  return plan.profile;
}
