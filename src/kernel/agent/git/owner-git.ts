// Settings → 安全 → 成员没登录 Git 时用本人的 (`credentials.ownerGit`, docs/v2/kernel/multi-user.md “推送用谁的 Git”):
// a member who never set up a Git login still clones, fetches and hands work over, on the owner's SSH key, with the
// commits in the member's own name. The key stays with the host. The member's `git` runs in their own executor as
// ever and only its SSH connection is made here, for reading, to hosts whose login a plugin would otherwise ask
// them for. Pushing goes through a delegation (loops/coding/branch/delegation-remote.ts), never through this.
import { dbTurn } from "../../../core/db.ts";
import { seqEvery, seqFilter } from "../../../core/seq.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { App } from "../../../core/app.ts";
import { git, gitAsync } from "../../../core/git.ts";
import { activeUser, findUser, nameForOthers, OWNER } from "../../../core/users.ts";
import { audit } from "../../identity/permissions.ts";
import { credentialMethods } from "../credentials/credential-registry.ts";
import { credentialHold, usableCredential } from "../credentials/credentials.ts";
import { addRunEvent } from "../run/runs.ts";
import { remoteGit } from "./git-command.ts";
import { hostCovered, reachesHost } from "./git-host.ts";
import { personIdentity } from "./member-git.ts";

const gitMethods = () => credentialMethods().filter(m => m.provides.commands.some(c => c.name === "git"));

/** Whether this member's Git may go out on the owner's login: the setting, and the same limits as lending any other login of the owner's. */
export async function lendsGit(app: App, userId: string) {
  const { ownerGit, lending } = app.config.credentials, user = await findUser(app, userId);
  if (!ownerGit || lending !== "auto" || userId === OWNER || !activeUser(user) || user.kind !== "person" ||
      app.config.agents.accountIsolation === "require" || app.config.security.egress.mode === "all-sandboxed") return false;
  return seqEvery(gitMethods(), async m => {
    const { scope, members } = (await credentialHold(app, OWNER, m.kind)).sharing;
    return scope === "all" || scope === "members" && members.includes(userId);
  });
}

/** The hosts a member's own `git` reads from on the owner's key: the ones a plugin's Git login names, while they have none that works. */
export async function lentGitHosts(app: App, userId: string): Promise<string[]> {
  if (!await lendsGit(app, userId)) return [];
  const hosts = async (own: boolean) => (await seqFilter(gitMethods(), async m => await usableCredential(app, userId, m.kind) === own))
    .flatMap(m => m.provides.commands.filter(c => c.name === "git").flatMap(c => c.hosts ?? []));
  const own = await hosts(true);
  return [...new Set(await hosts(false))].filter(host => !own.includes(host));
}

/** Whether this call would be answered on the owner's key: it reads from a remote, on such a host or one its address does not say. */
export async function readsOnOwnerGit(app: App, userId: string, args: string[]) {
  if (!remoteGit(args) || args.includes("push")) return false;
  const hosts = await lentGitHosts(app, userId);
  return hosts.length > 0 && reachesHost(hosts, args);
}

/** Who commits are by in what a member's run starts, whoever's HOME it has: their Git login's name, else their omem account. Empty when no email is known. */
export async function memberGitEnv(app: App, userId: string): Promise<Record<string, string>> {
  const who = userId === OWNER ? null : await personIdentity(app, userId);
  return who ? { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email } : {};
}

const addresses = new Map<string, { at: number; prefix: string | null }>();
/** How the owner's own Git reaches this host by SSH when given its HTTPS address (`git@git.example.com:`); null when it does not. */
function sshPrefix(host: string) {
  const known = addresses.get(host);
  if (known && Date.now() - known.at < 600_000) return known.prefix;
  const probe = "omem/address";
  const said = git(homedir(), ["ls-remote", "--get-url", `https://${host}/${probe}`]).stdout.trim();
  const prefix = /^(?:ssh:\/\/|[\w.-]+@[^/:]+:)/.test(said) && said.endsWith(probe) ? said.slice(0, -probe.length) : null;
  addresses.set(host, { at: Date.now(), prefix });
  return prefix;
}

/** What the member's `git` sends for one connection (git-ssh-client.ts). */
type Asked = { target: string; command: string; protocol?: string };
export const CLIENT_PATH = "/tmp/.omem-git-ssh.mjs", SOCKET_PATH = "/tmp/.omem-git.sock";
/** Frames back to it: a kind, a length, the bytes. `GO`: omem makes this connection, git may write. `OWN`: not omem's, left to the ssh the executor has. */
const OUT = 1, ERR = 2, EXIT = 3, OWN = 4, GO = 5;
const frame = (kind: number, body: Buffer) => { const head = Buffer.alloc(5); head[0] = kind; head.writeUInt32BE(body.length, 1); return Buffer.concat([head, body]); };

/** One line of JSON, then git's own bytes. */
async function readAsked(conn: Socket): Promise<Asked> {
  let seen = Buffer.alloc(0);
  const signal = AbortSignal.timeout(10_000);
  for (;;) {
    const chunk = conn.read() as Buffer | null;
    if (!chunk) { await once(conn, "readable", { signal }); continue; }
    seen = Buffer.concat([seen, chunk]);
    const end = seen.indexOf(10);
    if (end >= 0) {
      if (end + 1 < seen.length) conn.unshift(seen.subarray(end + 1));
      return JSON.parse(seen.subarray(0, end).toString()) as Asked;
    }
    if (seen.length > 8192) throw new Error("请求过长");
  }
}

/** The program and options the owner's own Git connects with (`core.sshCommand`, run by a shell as Git runs it). */
async function ownerSsh(args: string[]): Promise<[string, string[]]> {
  const set = (await gitAsync(homedir(), ["config", "--global", "--get", "core.sshCommand"])).stdout.trim();
  return set ? ["/bin/sh", ["-c", set + ' "$@"', "ssh", ...args]] : ["ssh", args];
}

const told = new Set<string>();
async function serve(app: App, userId: string, runId: string | null, conn: Socket, children: Set<ChildProcess>) {
  const { target, command, protocol } = await readAsked(conn);
  const finish = (code: number, text = "") => conn.end(Buffer.concat([...(text ? [frame(ERR, Buffer.from(text + "\n"))] : []), frame(EXIT, Buffer.from([code]))]));
  const to = /^(?:([a-z0-9][\w.-]*)@)?([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)$/i.exec(String(target));
  const asked = /^(git-upload-pack|git-upload-archive|git-receive-pack) '(\/?[\w.~+-][\w.~+/-]*)'$/.exec(String(command));
  // Asked again here: the setting, the member and their own login may have changed since the command started.
  if (!to || !asked || !hostCovered(await lentGitHosts(app, userId), to[2]!)) { conn.end(frame(OWN, Buffer.alloc(0))); return; }
  const [, user, host] = to, [, service, path] = asked, owner = await nameForOthers(app, OWNER);
  if (user && user !== "git" && !sshPrefix(host!)?.includes(user + "@")) { conn.end(frame(OWN, Buffer.alloc(0))); return; }
  const repository = `${host}/${path!.replace(/^\//, "").replace(/\.git$/, "")}`;
  // Reads as the refusal of a host that does not know them, so the plugin still offers their own login.
  if (service === "git-receive-pack")
    return finish(255, `[omem] 用${owner}的 Git 只能拉取；要推送，用编码交办来改和推，或者登录你自己的 Git\n${target}: Permission denied (publickey).`);
  await audit(app, userId, "credentials.git", repository, { runId, holder: OWNER, service });
  if (runId && !told.has(runId + repository)) {
    if (told.size > 5000) told.clear();
    told.add(runId + repository);
    await addRunEvent(app, runId, "status", { holder: OWNER, repository, text: `用${owner}的 Git 拉取 ${repository}（没有自己的 Git 登录）。` });
  }
  const [file, args] = await ownerSsh(["-T", ...["BatchMode=yes", "ForwardAgent=no", "ForwardX11=no", "ClearAllForwardings=yes", "PermitLocalCommand=no", "ConnectTimeout=30",
    ...(protocol ? ["SendEnv=GIT_PROTOCOL"] : [])].flatMap(o => ["-o", o]), target, command]);
  const ssh = spawn(file, args, { cwd: homedir(), stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...(protocol && /^[\w=:.-]{1,200}$/.test(protocol) ? { GIT_PROTOCOL: protocol } : {}) } });
  children.add(ssh);
  const gone = () => ssh.kill();
  conn.once("close", gone);
  ssh.stdin.on("error", () => {});
  const forward = async (from: NodeJS.ReadableStream, kind: number) => {
    for await (const chunk of from) if (!conn.write(frame(kind, chunk as Buffer)) && !conn.destroyed) await Promise.race([once(conn, "drain"), once(conn, "close")]);
  };
  conn.write(frame(GO, Buffer.alloc(0)));
  conn.pipe(ssh.stdin);
  try {
    const [[code]] = await Promise.all([once(ssh, "close"), forward(ssh.stdout, OUT), forward(ssh.stderr, ERR)]);
    finish(typeof code === "number" ? code : 255);
  } finally { conn.off("close", gone); children.delete(ssh); }
}

export type LentGit = { env: Record<string, string>; mounts: { source: string; path: string }[]; close(): void };

/**
 * For one remote Git command of a member's: a socket their executor's `git` connects through instead of ssh, open
 * while that command runs, or null when nothing of it goes out on the owner's key. HTTPS addresses of those hosts
 * are taken to SSH as the owner's own Git takes them.
 */
export async function lentGit(app: App, userId: string, runId: string | null): Promise<LentGit | null> {
  const hosts = await lentGitHosts(app, userId);
  if (!hosts.length) return null;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omem-git-ssh-")));
  const children = new Set<ChildProcess>();
  const server = createServer({ allowHalfOpen: true }, conn => {
    conn.on("error", () => {});
    void dbTurn(() => serve(app, userId, runId, conn, children)).catch(() => conn.destroy());
  });
  const close = () => {
    server.close();
    for (const child of children) child.kill();
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    server.listen(join(dir, "ssh"));
    await once(server, "listening");
  } catch (error) { close(); throw error; }
  server.unref();
  const rewrites = hosts.filter(h => !h.startsWith("*.")).flatMap(host => { const to = sshPrefix(host); return to ? [[`url.${to}.insteadOf`, `https://${host}/`]] : []; });
  const client = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./git-ssh-client.ts" : "./git-ssh-client.js", import.meta.url));
  return {
    env: { GIT_SSH_COMMAND: "node " + CLIENT_PATH, GIT_SSH_VARIANT: "ssh",
      ...(rewrites.length ? { GIT_CONFIG_COUNT: String(rewrites.length) } : {}),
      ...Object.fromEntries(rewrites.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key!], [`GIT_CONFIG_VALUE_${i}`, value!]])) },
    mounts: [{ source: realpathSync(client), path: CLIENT_PATH }, { source: join(dir, "ssh"), path: SOCKET_PATH }],
    close,
  };
}
