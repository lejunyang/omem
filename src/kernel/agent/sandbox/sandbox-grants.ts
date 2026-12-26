/**
 * Folders the owner once decided a sandbox may mount (a "sandbox grant"), kept as scoped data instead
 * of code changes or per-machine settings. A run blocked on a path asks the owner once (command-trouble.ts
 * `blockedPath`); the answer lands here and the next run of the same user or space mounts the folder.
 *
 * Every grant is re-checked against the current login/credential layout when a mount plan is built
 * (`applyGrants`): a folder declared as a login after the grant was given loses to the login mask.
 */
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import { audit } from "../../identity/permissions.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { HttpError, json, newId, now, truncate } from "../../../core/util.ts";
import { OWNER } from "../../../core/users.ts";
import { createAsk, registerAskHandler, type AskOption } from "../../asks/asks.ts";
import { credentialStatePaths } from "../credentials/credentials.ts";
import { canonical, defaultLoginPaths, normalizeSandbox, shortPath, under } from "./own-sandbox.ts";
import { inExternalHomeStore } from "./mount-plan.ts";
import { addRunEvent } from "../run/runs.ts";

export type GrantScopeKind = "user" | "space" | "all";
export type GrantAccess = "ro" | "rw";

export type SandboxGrant = {
  id: string;
  scopeKind: GrantScopeKind;
  scopeId: string | null;
  path: string;
  access: GrantAccess;
  by: string;
  askId: string | null;
  runId: string | null;
  reason: string;
  createdAt: string;
  revokedAt: string | null;
  hits: number;
  lastHitAt: string | null;
};

type Row = {
  id: string; scope_kind: GrantScopeKind; scope_id: string | null; path: string; access: GrantAccess;
  by: string; ask_id: string | null; run_id: string | null; reason: string;
  created_at: string; revoked_at: string | null; hits: number; last_hit_at: string | null;
};

const toGrant = (r: Row): SandboxGrant => ({
  id: r.id, scopeKind: r.scope_kind, scopeId: r.scope_id, path: r.path, access: r.access,
  by: r.by, askId: r.ask_id, runId: r.run_id, reason: r.reason,
  createdAt: r.created_at, revokedAt: r.revoked_at, hits: r.hits, lastHitAt: r.last_hit_at,
});

/** Active grants that apply to one run: an `all` grant, the user's own, or the space's. */
export async function grantsFor(app: App, opts: { userId: string; spaceId?: string | null }): Promise<SandboxGrant[]> {
  return (await all<Row>(app.db, "select * from sandbox_grants where revoked_at is null order by created_at"))
    .map(toGrant)
    .filter(g => g.scopeKind === "all"
      || (g.scopeKind === "user" && g.scopeId === opts.userId)
      || (g.scopeKind === "space" && !!opts.spaceId && g.scopeId === opts.spaceId));
}

export type GrantDecision = { ok: true; path: string; target: "file" | "directory" | "missing" } | { ok: false; reason: string };

// A failed write may describe the temporary sibling used for an atomic rename.
// Check the original target *before* any caller considers opening its parent.
export function credentialWrite(text: string) {
  return /(?:refresh|renew|save|write|更新|刷新|保存|写入).{0,24}(?:token|credential|凭据|令牌|登录态)|(?:token|credential|凭据|令牌|登录态).{0,24}(?:refresh|renew|刷新|续期)/i.test(text);
}

export function credentialPath(path: string) {
  return path.split("/").some(p => /^\.?(?:credentials?|secrets?|(?:access[-_]?|refresh[-_]?)?tokens?)(?:[.-]|$)|^\.auth$|^auth\.json(?:[.-]|$)/i.test(p));
}

export function grantProblem(path: string, reason = "") {
  if (inExternalHomeStore(posix.normalize(path))) return "沙箱身份层的存储目录不能授权。";
  if (credentialWrite(reason) || credentialPath(path))
    return "凭据文件和刷新凭据的写入由凭据插件管理，不能授权该路径或改为开放上级目录。";
  if (path.split("/").some(p => /\.(?:tmp|temp|part|partial|swp)(?:[.-][a-z0-9_-]+)?$|^(?:tmp|temp)[.-][a-z0-9_-]{6,}$|.~$/i.test(p)))
    return "临时文件不能长期授权，也不要改为开放上级目录。请在本轮私有的 /tmp 或可写工作目录里创建临时文件。";
}

/**
 * Whether a path may be opened to a sandbox at all, independent of who answers the card. Pure apart from
 * reading the current config and filesystem: callers run it before asking, again when the answer lands,
 * and again before each mount. The path is canonicalized first, so a symlink into a login folder is
 * judged by where it leads.
 *
 * `home` is the sandbox HOME the decision is for (the owner's HOME or a member's account HOME);
 * `masked` lists login paths the run already masks (the account profile's or the own sandbox's).
 */
export async function canGrantPath(
  app: App,
  input: { rawPath: string; access: GrantAccess; home: string; masked?: readonly string[] },
): Promise<GrantDecision> {
  const { rawPath, access } = input;
  let path: string, home: string;
  try {
    home = canonical(input.home);
    const expanded = rawPath === "~" || rawPath.startsWith("~/") ? posix.join(home, rawPath.slice(1)) : rawPath;
    if (!posix.isAbsolute(expanded) || /[\x00-\x1f]/.test(expanded)) return { ok: false, reason: "路径需要是绝对路径或 ~/ 开头的路径" };
    const resolved = posix.resolve(expanded);
    path = inExternalHomeStore(resolved) ? resolved : canonical(resolved);
  } catch (e) {
    return { ok: false, reason: "路径无法规范化：" + (e as Error).message };
  }
  const problem = grantProblem(rawPath) ?? grantProblem(path);
  if (problem) return { ok: false, reason: problem };
  if (path.length > 1024) return { ok: false, reason: "规范化后的路径过长" };
  if (path === "/") return { ok: false, reason: "不能授权整个根目录" };
  if (path === home) return { ok: false, reason: "不能授权 HOME 根目录" };
  if (["/proc", "/sys", "/dev"].some(dir => under(path, dir))) return { ok: false, reason: "系统目录不能授权" };
  // The whole data folder, including every member's account folder underneath accounts/. What a run may
  // legitimately read there already comes through the read-only data view and needs no grant.
  const data = canonical(app.home);
  if (under(path, data)) return { ok: false, reason: "omem 的数据目录不接受挂载授权：该开放的部分已由资料视图开放" };
  // Login and credential locations, and their parents or children: granting either side would expose them.
  const ownerHome = canonical(homedir());
  const protectedPaths = new Set<string>();
  const protect = (p?: string | null) => {
    if (!p) return;
    try { protectedPaths.add(canonical(p)); } catch { /* unreadable parent: leave it out rather than fail the grant */ }
  };
  for (const base of [ownerHome, home]) {
    for (const entry of defaultLoginPaths) {
      if (entry.startsWith("~/")) protect(posix.join(base, entry.slice(2)));
      else protect(entry);
    }
  }
  for (const p of await credentialStatePaths(app)) protect(p);
  const settings = app.config.agents.ownSandbox;
  for (const p of settings.hidden ?? []) protect(p);
  for (const p of settings.loginPaths ?? []) protect(p.startsWith("~/") ? posix.join(ownerHome, p.slice(2)) : p);
  for (const p of input.masked ?? []) protect(p);
  for (const protectedPath of protectedPaths) {
    if (under(path, protectedPath) || under(protectedPath, path))
      return { ok: false, reason: "这是登录或凭据所在的位置（或它的上级、下级目录），有意藏起来，不能授权" };
  }
  // The sandbox's /tmp is always the run's own private folder; the host's /tmp must not be mounted.
  // Checked after the login paths so a HOME kept under /tmp in tests and CI still reports the login reason.
  if (under(path, "/tmp")) return { ok: false, reason: "/tmp 是每轮运行私有的，不能授权主机的 /tmp" };
  if (access === "rw") {
    // Reuse the writable-folder rules of the own sandbox (system folders, /tmp, parents of HOME…).
    try {
      normalizeSandbox({ mode: "off", writable: [path], hidden: [] }, home, data);
    } catch (e) {
      return { ok: false, reason: "可写授权不接受这个目录：" + (e as Error).message };
    }
  }
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isFile() && !stat.isDirectory()) return { ok: false, reason: "只能授权普通文件或目录" };
    return { ok: true, path, target: !stat ? "missing" : stat.isFile() ? "file" : "directory" };
  } catch { return { ok: false, reason: "无法核对授权路径" }; }
}

export type AppliedGrant = { id: string; path: string; access: GrantAccess };
export type AppliedGrants = { ro: string[]; rw: string[]; missing: string[]; grants: AppliedGrant[]; skipped: { path: string; reason: string }[] };

/**
 * The mounts a run should gain from its applicable grants. Each grant passes `canGrantPath` again
 * (a login declared after the grant was made wins), and paths missing on this machine are skipped,
 * not bound: bubblewrap's `--bind` on a missing path would fail the whole launch.
 */
export async function applyGrants(
  app: App,
  opts: { userId: string; spaceId?: string | null; runId?: string | null; home: string; masked?: readonly string[] },
): Promise<AppliedGrants> {
  const out: AppliedGrants = { ro: [], rw: [], missing: [], grants: [], skipped: [] };
  // Same path from several grants: writable wins over read-only.
  const chosen = new Map<string, AppliedGrant>();
  for (const grant of await grantsFor(app, opts)) {
    const prev = chosen.get(grant.path);
    if (!prev || (prev.access === "ro" && grant.access === "rw")) chosen.set(grant.path, { id: grant.id, path: grant.path, access: grant.access });
  }
  const hitIds: string[] = [];
  for (const grant of chosen.values()) {
    const decision = await canGrantPath(app, { rawPath: grant.path, access: grant.access, home: opts.home, masked: opts.masked });
    if (!decision.ok) { out.skipped.push({ path: grant.path, reason: decision.reason }); continue; }
    if (decision.path !== grant.path) { out.skipped.push({ path: grant.path, reason: "授权路径的实际指向已改变" }); continue; }
    if (decision.target === "missing") { out.missing.push(decision.path); continue; }
    out.grants.push(grant);
    (grant.access === "rw" ? out.rw : out.ro).push(decision.path);
    hitIds.push(grant.id);
  }
  await touchGrantHits(app, opts.runId ?? null, hitIds);
  return out;
}

/** One hit per run per grant; the run id stays in memory only for this process. */
const hitRuns = new Map<string, Set<string>>();
export async function touchGrantHits(app: App, runId: string | null, ids: string[]) {
  if (!runId || !ids.length) return;
  const seen = hitRuns.get(runId);
  const fresh = seen ? ids.filter(id => !seen.has(id)) : ids;
  if (!fresh.length) return;
  const set = seen ?? new Set<string>();
  fresh.forEach(id => set.add(id));
  hitRuns.set(runId, set);
  if (hitRuns.size > 500) hitRuns.delete(hitRuns.keys().next().value ?? "");
  const at = now();
  for (const id of fresh) await run(app.db, "update sandbox_grants set hits = hits + 1, last_hit_at = ? where id = ?", at, id);
}

/** Owner-only. An active grant on the same scope and path is upgraded instead of duplicated. */
export async function addGrant(
  app: App,
  actor: string,
  b: { scopeKind: GrantScopeKind; scopeId?: string | null; path: string; access: GrantAccess; home: string; masked?: readonly string[]; askId?: string | null; runId?: string | null; reason?: string },
): Promise<SandboxGrant> {
  if (actor !== OWNER) throw new HttpError(403, "只有本人能登记沙箱挂载授权");
  const scopeId = b.scopeKind === "all" ? null : (b.scopeId ?? null);
  if (b.scopeKind !== "all" && !scopeId) throw new HttpError(400, "这个授权范围缺少对象");
  const problem = grantProblem(b.path, b.reason);
  if (problem) throw new HttpError(400, problem);
  const decision = await canGrantPath(app, { rawPath: b.path, access: b.access, home: b.home, masked: b.masked });
  if (!decision.ok) throw new HttpError(400, decision.reason);
  const path = decision.path;
  const existing = (await all<Row>(app.db, "select * from sandbox_grants where revoked_at is null")).map(toGrant)
    .find(g => g.scopeKind === b.scopeKind && g.scopeId === scopeId && g.path === path);
  if (existing) {
    if (existing.access !== b.access)
      await run(app.db, "update sandbox_grants set access = ?, ask_id = ?, run_id = ?, reason = ? where id = ?",
        b.access, b.askId ?? existing.askId, b.runId ?? existing.runId, truncate(b.reason ?? existing.reason, 600), existing.id);
    const grant = (await getGrant(app, existing.id))!;
    await audit(app, actor, "sandbox.grant", path, { scopeKind: grant.scopeKind, scopeId: grant.scopeId, access: grant.access, askId: b.askId ?? null, runId: b.runId ?? null, upgraded: true });
    return grant;
  }
  const grant: SandboxGrant = {
    id: newId("grant"), scopeKind: b.scopeKind, scopeId, path, access: b.access, by: actor,
    askId: b.askId ?? null, runId: b.runId ?? null, reason: truncate(b.reason ?? "", 600),
    createdAt: now(), revokedAt: null, hits: 0, lastHitAt: null,
  };
  await run(app.db, `insert into sandbox_grants(id, scope_kind, scope_id, path, access, "by", ask_id, run_id, reason, created_at, revoked_at, hits, last_hit_at)
     values(?,?,?,?,?,?,?,?,?,?,?,0,null)`,
    grant.id, grant.scopeKind, grant.scopeId, grant.path, grant.access, grant.by, grant.askId, grant.runId, grant.reason, grant.createdAt, null);
  await audit(app, actor, "sandbox.grant", path, { scopeKind: grant.scopeKind, scopeId: grant.scopeId, access: grant.access, askId: grant.askId, runId: grant.runId });
  return grant;
}

async function getGrant(app: App, id: string): Promise<SandboxGrant | undefined> {
  const r = await one<Row>(app.db, "select * from sandbox_grants where id = ?", id);
  return r ? toGrant(r) : undefined;
}

export async function revokeGrant(app: App, actor: string, id: string): Promise<SandboxGrant> {
  if (actor !== OWNER) throw new HttpError(403, "只有本人能撤销沙箱挂载授权");
  const grant = await getGrant(app, id);
  if (!grant) throw new HttpError(404, "没有这条沙箱挂载授权");
  if (!grant.revokedAt) {
    await run(app.db, "update sandbox_grants set revoked_at = ? where id = ?", now(), id);
    await audit(app, actor, "sandbox.grant.revoke", grant.path, { scopeKind: grant.scopeKind, scopeId: grant.scopeId, access: grant.access });
  }
  return (await getGrant(app, id))!;
}

/** Every active grant and the 50 most recently revoked ones. */
export async function listGrants(app: App): Promise<SandboxGrant[]> {
  const active = (await all<Row>(app.db, "select * from sandbox_grants where revoked_at is null order by created_at desc")).map(toGrant);
  const revoked = (await all<Row>(app.db, "select * from sandbox_grants where revoked_at is not null order by revoked_at desc limit 50")).map(toGrant);
  return [...active, ...revoked];
}

export async function grantCount(app: App): Promise<number> {
  return (await one<{ n: number }>(app.db, "select count(*) n from sandbox_grants where revoked_at is null"))?.n ?? 0;
}

// ------------------------------------------------------------------ the card

const GRANT_HANDLER = "sandbox-grant";
const REFUSE_DAYS = 7;
type GrantChoice = "user-ro" | "user-rw" | "space-ro";

type GrantCardInput = {
  runId: string;
  profileId?: string;
  /** Whose run was blocked: the owner or a member. */
  subject: string;
  spaceId?: string | null;
  path: string;
  need: "read" | "write";
  program: string;
  why: string;
  home: string;
  masked?: readonly string[];
};

/**
 * Ask the owner whether to turn a blocked path into a grant. Returns why no card went out:
 * "again" (the same subject+path question is still pending), "refused" (the owner said no within
 * seven days), "unavailable" (the path cannot be granted now).
 */
export async function offerSandboxGrant(app: App, b: GrantCardInput): Promise<"asked" | "again" | "refused" | "unavailable"> {
  if (grantProblem(b.path, b.why)) return "unavailable";
  const decision = await canGrantPath(app, { rawPath: b.path, access: b.need === "write" ? "rw" : "ro", home: b.home, masked: b.masked });
  if (!decision.ok) return "unavailable";
  const path = decision.path;
  const key = `grant:${b.subject}:${path}`;
  // Earlier cards about the same subject and path: one still waiting, or one the owner refused recently.
  const earlier = (await all<{ status: string; context: string | null; answered_at: string | null }>(app.db,
    "select status, context, answered_at from asks where user_id = ? and status in ('pending', 'answered') and context like ?", OWNER, `%"handler"%"${GRANT_HANDLER}"%`))
    .map(r => ({ ...r, context: json<{ handler?: string; key?: string; refusedAt?: string }>(r.context, {}) }))
    .filter(r => r.context?.handler === GRANT_HANDLER && r.context.key === key);
  if (earlier.some(r => r.status === "pending")) return "again";
  if (earlier.some(r => r.status === "answered" && r.context.refusedAt && !!r.answered_at && Date.now() - Date.parse(r.answered_at) < REFUSE_DAYS * 86_400_000)) return "refused";
  const own = b.subject === OWNER;
  const choices: GrantChoice[] = ["user-ro"];
  const options: AskOption[] = [{ label: own ? "让我的运行可以读" : "让他的运行可以读" }];
  if (b.need === "write") {
    choices.push("user-rw");
    options.push({ label: own ? "我的运行可以读写" : "让他的运行可以读写" });
  }
  if (b.spaceId) {
    choices.push("space-ro");
    options.push({ label: "这个空间的运行都可以读" });
  }
  const refuseIndex = options.length;
  options.push({ label: "不行", style: "default" });
  const target = decision.target === "directory" ? "这个目录" : decision.target === "file" ? "这个文件" : "这个目前不存在的路径";
  const question = `${own ? "你的" : "成员的"}运行里的 ${b.program} 要${b.need === "write" ? "写" : "读"} ${shortPath(path, b.home)}（${path}）。要把${target}长期开放给沙箱吗？同意后从下一轮运行起生效，在 设置 → 安全 里可以撤销。\nAgent 给出的原因：${truncate(b.why, 200)}`;
  await createAsk(app, {
    runId: b.runId, conversationId: null, userId: OWNER, question, options, allowText: false,
    context: { handler: GRANT_HANDLER, key, subject: b.subject, spaceId: b.spaceId ?? null, path, home: b.home,
      masked: [...(b.masked ?? [])], program: b.program, choices, refuseIndex, reason: b.why, target: decision.target, profileId: b.profileId },
  });
  return "asked";
}

registerAskHandler(GRANT_HANDLER, async (app, ask, context) => {
  const refuseIndex = Number(context.refuseIndex ?? -1);
  if (ask.choice === null || ask.choice === refuseIndex) {
    await run(app.db, "update asks set context = ?, result = ? where id = ?",
      JSON.stringify({ ...context, refusedAt: now() }), "没有开放这个路径。七天内不会再为同一路径发问", ask.id);
    return;
  }
  const choices = (context.choices as GrantChoice[] | undefined) ?? [];
  const picked = ask.choice === null ? undefined : choices[ask.choice];
  if (!picked) return;
  const subject = String(context.subject), path = String(context.path);
  const spaceId = (context.spaceId as string | null) ?? null;
  const masked = Array.isArray(context.masked) ? (context.masked as string[]) : [];
  const home = String(context.home);
  const access: GrantAccess = picked === "user-rw" ? "rw" : "ro";
  const scopeKind: GrantScopeKind = picked === "space-ro" ? "space" : "user";
  const scopeId = scopeKind === "space" ? spaceId : subject;
  const reason = typeof context.reason === "string" ? context.reason : "";
  const decision = await canGrantPath(app, { rawPath: path, access, home, masked });
  const issue = !decision.ok ? decision.reason : decision.path !== path || context.target && decision.target !== context.target
    ? "路径的类型或实际指向已改变" : grantProblem(path, reason);
  if (issue) {
    await run(app.db, "update asks set result = ? where id = ?", "没有开放该路径。" + issue, ask.id);
    return;
  }
  const grant = await addGrant(app, OWNER, {
    scopeKind, scopeId, path, access, home, masked, askId: ask.id, runId: ask.runId, reason,
  });
  const scopeText = scopeKind === "space" ? `空间 ${scopeId} 里的运行` : subject === OWNER ? "本人的运行" : `${subject} 的运行`;
  const checked = await import("./sandbox-check.ts").then(m => m.checkGrantChange(app, { askId: ask.id, runId: ask.runId })).catch(() => "failed");
  const result = `已授权${scopeText}${access === "rw" ? "读写" : "只读"} ${path}。` + (decision.ok && decision.target === "missing" ?
    "这个路径目前不存在，启动时会跳过，等它出现后再检查。" : checked === "ok" ? "沙箱预检通过，下一轮起挂载。" :
    checked === "failed" ? "沙箱预检失败，下一轮会尝试去掉附加挂载。请检查设置 → 安全 → 运行的沙箱。" : "下一轮运行启动时检查挂载。");
  await run(app.db, "update asks set result = ? where id = ?", result, ask.id);
  if (ask.runId)
    await addRunEvent(app, ask.runId, "status", { text: `本人同意沙箱挂载授权：${path}（${access === "rw" ? "读写" : "只读"}，${scopeText}），下一轮起生效`, sandboxGrant: grant.id });
});
