import type { App } from "../../../core/app.ts";
import { asIdentity, branchName, defaultBaseRef, fetchBranchAsync, git, gitAsync, refreshDefaultBaseRef, type GitResult } from "../../../core/git.ts";
import { findSpace } from "../../../core/spaces.ts";
import { nameForOthers, userName } from "../../../core/users.ts";
import { HttpError, webLink } from "../../../core/util.ts";
import { loginLink } from "../../../kernel/agent/credentials/credentials.ts";
import { remoteAddress } from "../../../kernel/agent/git/git-host.ts";
import { personIdentity } from "../../../kernel/agent/git/member-git.ts";
import { gitLogin, type GitLogin } from "../../../kernel/agent/git/git-login.ts";
import type { PersonGitResult } from "../../../kernel/agent/git/person-git.ts";
import { addRunEvent, getRun, runUser } from "../../../kernel/agent/run/runs.ts";
import { audit, delegationInSandbox } from "../../../kernel/identity/permissions.ts";
import type { WorktreeRef } from "./worktree-index.ts";

/**
 * How a delegation reaches its repository's remote (docs/v2/kernel/multi-user.md “推送用谁的 Git”). One started with a
 * space role only (delegationInSandbox) goes there as the person who started it, on the Git login a credential plugin
 * gave them, and never on this machine's: without that login nothing is fetched or pushed. Any other: this machine's Git.
 */
export type Fetch = (root: string, name: string, timeoutMs?: number) => Promise<GitResult>;
/** `from`: what this machine's Git names on the command line, the branch or the commit itself. */
export type Push = { space: string; branch: string; commit: string; from?: string; lease: string[]; remote?: string; timeoutMs?: number };
export type Remote = {
  /** On the initiator's login. */
  own: boolean;
  fetch: Fetch;
  push(root: string, what: Push): Promise<GitResult>;
  /** The branch new work starts from. */
  defaultBase(root: string): Promise<string | null>;
};

export const hostRemote: Remote = {
  own: false, fetch: fetchBranchAsync, defaultBase: refreshDefaultBaseRef,
  push: (root, { branch, commit, from = commit, lease, remote = "origin", timeoutMs = 300_000 }) =>
    gitAsync(root, ["-c", `remote.${remote}.mirror=false`, "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", ...lease, remote, `${from}:refs/heads/${branch}`], { timeoutMs }),
};

export function remoteOf(app: App, runId: string): Remote {
  if (!delegationInSandbox(app, runId)) return hostRemote;
  const userId = runUser(app, runId), person = { app, userId, runId };
  // Loaded when used: the executor brings the tools and every module in with it.
  const executor = () => import("../../../kernel/agent/git/person-git.ts");
  /** Null when the remote is a path on this machine, which takes no login. */
  const reach = (root: string, remote: string, push: boolean): { address: string; login: GitLogin } | { refused: GitResult } | null => {
    const address = remoteAddress(root, remote, push), refused = (stderr: string) => ({ refused: { ok: false, stdout: "", stderr } });
    if (!address) return refused(`没有名为 ${remote} 的远端`);
    const login = gitLogin(app, userId, address);
    return !login ? null : login.state === "ready" ? { address, login } : refused(loginText(login, push));
  };
  return {
    own: true,
    async fetch(root, name, timeoutMs) {
      const to = reach(root, "origin", false);
      if (!to) return hostRemote.fetch(root, name, timeoutMs);
      return "refused" in to ? to.refused : explained(to.login, await (await executor()).fetchAs(person, root, to.address, name), false);
    },
    async push(root, what) {
      const { space, branch, commit, lease, remote = "origin" } = what;
      const to = reach(root, remote, true);
      if (!to) return hostRemote.push(root, what);
      if ("refused" in to) return to.refused;
      const { address, login } = to, detail = { runId, holder: userId, credential: login.kind, space, repository: address, branch, commit };
      const sent = await (await executor()).pushAs(person, root, address, commit, branch, lease);
      audit(app, userId, "code.push", runId, { ...detail, result: sent.ok ? "ok" : sent.reason ?? "failed" });
      if (!sent.ok) return explained(login, sent, true);
      addRunEvent(app, runId, "status", { ...detail, text: `用${userName(app, userId)}自己的 Git 推送 ${space} 的 ${branch}（${commit.slice(0, 8)}）` });
      // What `git push origin` leaves behind here.
      git(root, ["update-ref", `refs/remotes/${remote}/${branch}`, commit]);
      return sent;
    },
    // As this machine last knew it: worth no login of its own.
    defaultBase: async (root) => defaultBaseRef(root),
  };
}

/**
 * For where newer commits are only welcome (starting work, the look at origin before each round): a fetch that needs
 * the initiator's login and cannot have it is told, and the work goes on from what this machine has. This machine's own are as they were.
 */
export function gentle(remote: Remote, say: (text: string) => void): Remote {
  if (!remote.own) return remote;
  return { ...remote, fetch: async (root, name, timeoutMs) => {
    const r = await remote.fetch(root, name, timeoutMs);
    if (!r.ok) say(`没有从 origin 更新 ${branchName(name)}，按这台机器已有的版本继续：${r.stderr.trim().slice(0, 300)}`);
    return { ...r, ok: true };
  } };
}

/** What to do before this login can be used, for whoever started the delegation. `push`: they pressed the button for one. */
function loginText(login: GitLogin, push: boolean) {
  const on = `「${login.name}」（${login.host}）`;
  switch (login.state) {
    case "missing": return push ? `推送前要先登录 Git：到账号页登录${on}，登录好了再点一次就能推` : `要用你自己的 Git 登录，到账号页登录${on}`;
    case "renewing": return `你的 Git 登录${on}正在自动续签，稍后再试一次`;
    case "no-plugin": return `这台机器上还没有能让成员自己登录 ${login.host} 的插件，请 omem 的主人处理`;
    case "no-sandbox": return `这台机器现在起不了沙箱，用不了你的 Git 登录${on}，请 omem 的主人处理`;
    case "ready": return "";
  }
}

/** A refusal in the words of what to do about it; anything else keeps what Git said. */
function explained(login: GitLogin, r: PersonGitResult, push: boolean): GitResult {
  if (r.ok) return r;
  const said = (r.stderr || r.stdout).trim(), on = `「${login.name}」（${login.host}）`;
  const why = r.reason === "expired" || r.reason === "unauthenticated" ? `你的 Git 登录${on}过期了，到账号页重新登录${push ? "，再点一次就能推" : ""}`
    : r.reason === "denied" ? `${login.host} 拒绝了：你的账号没有这个仓库的${push ? "写" : "读"}权限${r.applyUrl ? `，可以到 ${r.applyUrl} 申请` : ""}`
      : r.notice;
  return { ...r, stderr: [why, said].filter(Boolean).join("\n") };
}

/** Where this delegation stands with its initiator's Git login, per repository it would push (`spaces`: of these); [] when it needs none. `by`: their name. */
export function pushLogins(app: App, runId: string, spaces?: string[]): ({ space: string; by: string; text: string } & GitLogin)[] {
  if (!delegationInSandbox(app, runId)) return [];
  const run = getRun(app, runId), userId = runUser(app, runId);
  const trees = (getRun(app, String(run.input.continueFrom ?? run.id)).output.worktrees ?? []) as WorktreeRef[];
  return trees.filter((wt) => wt.commits && (!spaces || spaces.includes(wt.space))).flatMap((wt) => {
    const root = findSpace(app, wt.space)?.rootPath, address = root ? remoteAddress(root, "origin", true) : null;
    const login = address && gitLogin(app, userId, address);
    return login ? [{ space: wt.space, by: userName(app, userId), ...login, text: loginText(login, true) }] : [];
  });
}

/** “用小王自己的 Git ” for texts about the push, empty when it goes out on this machine's. */
export function ownGit(app: App, runId: string) {
  const [login] = pushLogins(app, runId);
  return login ? `用${login.by}自己的 Git ` : "";
}

/** What a card that pushes says beforehand while the login is missing, with the way to it; "" when nothing stands in the way. */
export function pushHint(app: App, runId: string) {
  const wanting = pushLogins(app, runId).filter((l) => l.state !== "ready");
  return [...new Set(wanting.map((l) => `\n\n${l.text}${l.state === "missing" ? `（[去登录](${webLink(app, loginLink(l.kind!))})）` : ""}`))].join("");
}

/** Refuse a push that cannot go out, before anything of it is done: nothing is squashed, no other repository goes first, the card stays open. */
export function requirePushLogins(app: App, runId: string, spaces?: string[]) {
  const wanting = pushLogins(app, runId, spaces).filter((l) => l.state !== "ready");
  if (wanting.length) throw new HttpError(409, [...new Set(wanting.map((l) => l.text))].join("\n"));
}

/** Such a delegation is pushed by its initiator alone: the push is made in their name. */
export function requireOwnPush(app: App, actor: string, runId: string) {
  const by = runUser(app, runId);
  if (by === actor || !delegationInSandbox(app, runId)) return;
  const name = nameForOthers(app, by);
  throw new HttpError(403, `这次交办用${name}自己的 Git 登录推送，只能由${name}自己确认`);
}

/** The identity of commits the host makes for such a delegation outside its own worktree (core/git.ts treeArgs has those); [] for any other. */
export function commitAs(app: App, runId: string): string[] {
  const who = delegationInSandbox(app, runId) && personIdentity(app, runUser(app, runId));
  return who ? asIdentity(who) : [];
}
