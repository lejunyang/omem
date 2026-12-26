import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { branchName, gitAsync, importBranchAsync, type GitResult } from "../../../core/git.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { audit } from "../../identity/permissions.ts";
import { localAccount } from "../accounts/accounts.ts";
import { catalogProfile } from "../backends/catalog.ts";
import { collectedExecution } from "../commands/command-executor.ts";
import { decide, operationWho } from "../commands/operation-policy.ts";
import { credentialCommand, credentialOutcome } from "../credentials/credential-outcome.ts";
import { credentialMemberEnv, usableCredential } from "../credentials/credentials.ts";
import { collect } from "../credentials/process.ts";
import type { ToolContext } from "../../tools/context.ts";

/**
 * Git against a remote as one member, on the Git login a credential plugin gave them (docs/v2/kernel/credentials.md
 * “宿主替成员推送和拉取”): the declared `git push` / `git fetch` runs in the same executor as when their agent
 * types it, with their account's Git files and nothing of this machine's. The repository's own folder is never
 * shown to it: it works from an empty one that borrows the repository's objects, read-only.
 */
export type GitPerson = { app: App; userId: string; runId: string };

const FETCHED = "refs/omem/fetched";
const TIMEOUT_MS = 300_000;

/** On a failure, how the plugin read it (`why`: its own words). What the outcome tells an agent to do next is left out: a person reads this. */
export type PersonGitResult = GitResult & { reason?: string; applyUrl?: string | null; why?: string };

/** Push `commit` to `branch` of the remote at `address`; `lease` as `--force-with-lease` takes it. */
export function pushAs(person: GitPerson, dir: string, address: string, commit: string, branch: string, lease: string[]) {
  return run(person, dir, ["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", ...lease, address, `${commit}:refs/heads/${branch}`]);
}

/** Bring origin's `branch` up to date in the repository at `dir` (its remote-tracking ref), as core/git.ts fetchBranchAsync does on this machine's login. */
export function fetchAs(person: GitPerson, dir: string, address: string, branch: string) {
  const name = branchName(branch);
  return run(person, dir, ["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--refmap=", address, `+refs/heads/${name}:${FETCHED}`],
    (from) => importBranchAsync(dir, from, FETCHED, name));
}

async function run({ app, userId, runId }: GitPerson, dir: string, args: string[], receive?: (from: string) => Promise<GitResult>): Promise<PersonGitResult> {
  const { method, command } = credentialCommand("git", args)!;
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "omem-git-")));
  try {
    const objects = await borrow(dir, temp);
    // A fetch writes packs and its one ref; settings, hooks and the borrowed objects stay as made here, so what the
    // command leaves can be read by this machine's Git (upload-pack is made for repositories nobody vouches for).
    const workspace = { ro: [temp, objects], rw: receive ? [join(temp, "objects", "pack"), join(temp, "refs")] : [] };
    const account = { ...await localAccount(app, userId, method.kind), env: credentialMemberEnv(app, userId, method) };
    const profile = { ...catalogProfile({ id: method.kind, name: method.name, command: "git" }), ownAccount: account };
    const ctx: ToolContext = { app, runId, userId, commandHomeUser: userId, spaceId: "", spaces: [], tools: new Set(), actor: "agent", commandSandbox: { profile, workspace } };
    const signal = AbortSignal.any([method.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    const { child } = await collectedExecution(ctx, { command: "git", args, cwd: temp }, command, method, signal, async (cwd) => {
      if (!activeUser(await findUser(app, userId)) || !await usableCredential(app, userId, method.kind)) throw new Error("登录或账号刚刚变化了，再试一次");
      const { action } = decide(app, { kind: "command", executable: "git", argv: args, cwd }, await operationWho(ctx));
      if (action === "deny" || action === "unavailable") throw new Error(`操作规则不允许 git ${args[0]}`);
      await audit(app, userId, "command.execute", "git", { runId, argv: args, cwd, holder: userId });
    });
    child.stdin!.end();
    const { execution, output } = await collect(child, signal);
    const text = (b64: string) => Buffer.from(b64, "base64").toString();
    const result = { ok: execution.code === 0, stdout: text(execution.stdout), stderr: text(execution.stderr) };
    // Never reminds or starts a login: whoever pressed the button is told where to log in.
    const { reason, applyUrl, why } = await credentialOutcome(app, userId, runId, { command: "git", args, code: execution.code, output, cwd: temp }, false);
    if (!result.ok) return { ...result, reason, applyUrl, why };
    return receive ? await receive(temp) : result;
  } catch (e) {
    return { ok: false, stdout: "", stderr: (e as Error).message };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** An empty bare repository at `to` that reads the objects of the one at `dir` and tells the remote what it has. The objects' folder. */
async function borrow(dir: string, to: string) {
  const checked = async (cwd: string, args: string[]) => {
    const r = await gitAsync(cwd, args);
    if (!r.ok) throw new Error(r.stderr.trim());
    return r.stdout.trim();
  };
  const objects = join(realpathSync(await checked(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])), "objects");
  await checked(to, ["init", "-q", "--bare", "--template=", `--object-format=${await checked(dir, ["rev-parse", "--show-object-format"])}`]);
  // Every fetch arrives as a pack, however small, and nothing is repacked: only objects/pack is written.
  for (const [key, value] of [["fetch.unpackLimit", "1"], ["gc.auto", "0"]]) await checked(to, ["config", key, value]);
  writeFileSync(join(to, "objects", "info", "alternates"), objects + "\n");
  const tips = await checked(dir, ["for-each-ref", "--format=%(objectname)", "refs/heads", "refs/remotes"]);
  writeFileSync(join(to, "packed-refs"), [...new Set(tips.split("\n").filter(Boolean))].map((tip, i) => `${tip} refs/have/${i}\n`).join(""));
  return objects;
}
