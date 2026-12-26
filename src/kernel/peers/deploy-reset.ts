import { existsSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { cancelAsk, createAsk, listAsks, registerAskHandler, setAskResult, type Ask } from "../asks/asks.ts";
import { hostAccount } from "../identity/space-jobs.ts";
import { restartSoon, sh } from "./maintenance.ts";
import { nodeId } from "./peers.ts";

/**
 * The checkout this device runs omem from can stop fast-forwarding for good: when origin's history was
 * rewritten (a clean-up followed by a force push), `git pull --ff-only` refuses every time. The host does
 * not reset by itself, since that drops whatever the checkout has that origin does not: it asks the owner
 * on a card. The card says how many local commits have a rewritten copy on origin (same author, author
 * date and subject: a rewrite keeps those) and names the ones that do not. Resetting first keeps the old
 * HEAD under `refs/omem/before-reset/<time>`, so nothing is lost for good.
 */

const HANDLER = "deploy-reset";
const SHOWN = 8;

export type Rewritten = {
  branch: string;
  head: string;
  remote: string;
  /** Local commits that have a rewritten copy on origin. */
  copied: number;
  /** Local commits with no copy on origin (`<short sha> <subject>`): a reset drops them from the branch. */
  own: string[];
  /** Tracked files with uncommitted changes (osdk.lock aside: upgrade.ts puts it back itself). */
  dirty: string[];
};

const lines = (s: string) => s.split("\n").filter(Boolean);

/**
 * Fetch the branch the checkout is on and tell whether origin's history was rewritten under it: HEAD and
 * origin diverged, and at least one local commit has a copy on origin. Null for everything else: a fetch
 * that failed, a checkout that can fast-forward or is ahead, or a plain divergence (local commits only),
 * which `git pull --ff-only` keeps reporting as before.
 */
export async function rewrittenUpstream(root: string): Promise<Rewritten | null> {
  const git = (args: string[], timeoutMs?: number) => sh("git", ["-C", root, ...args], root, timeoutMs);
  const branch = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim();
  if (!branch) return null;
  const fetched = await git(["fetch", "-q", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], 300_000);
  if (fetched.code !== 0) return null;
  const head = (await git(["rev-parse", "--verify", "--quiet", "HEAD"])).stdout.trim();
  const remote = (await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`])).stdout.trim();
  if (!head || !remote || head === remote) return null;
  if ((await git(["merge-base", "--is-ancestor", head, remote])).code === 0) return null;
  if ((await git(["merge-base", "--is-ancestor", remote, head])).code === 0) return null;
  const key = "%an%x1f%aI%x1f%s";
  const theirs = new Set(lines((await git(["log", `--format=${key}`, `${head}..${remote}`])).stdout));
  const mine = lines((await git(["log", `--format=%h%x1f${key}`, `${remote}..${head}`])).stdout);
  const own = mine.filter((l) => !theirs.has(l.slice(l.indexOf("\x1f") + 1))).map((l) => {
    const parts = l.split("\x1f");
    return `${parts[0]} ${parts[3] ?? ""}`.trim();
  });
  if (own.length === mine.length) return null;
  const status = await git(["status", "--porcelain", "--untracked-files=no"]);
  const dirty = lines(status.stdout).map((l) => l.slice(3)).filter((p) => p !== "osdk.lock");
  return { branch, head, remote, copied: mine.length - own.length, own, dirty };
}

type Upgrade = { global: boolean; restart: boolean; skipSandboxCheck?: boolean };

/** scripts/upgrade.ts (pull, install, build), then a restart when asked. */
export async function runUpgrade(app: App, root: string, opts: Upgrade) {
  const script = join(root, "scripts", "upgrade.ts");
  if (!existsSync(script)) throw new HttpError(400, "这台机器上的 omem 不是源码仓库（没有 scripts/upgrade.ts），不能远程更新");
  const r = await sh(process.execPath, [script, ...(opts.global ? [] : ["--no-global"]), ...(opts.skipSandboxCheck ? ["--no-sandbox-check"] : [])], root, 900_000);
  const tail = (r.stdout + r.stderr).split("\n").slice(-40).join("\n");
  if (r.code !== 0) return { ok: false as const, code: r.code, output: tail };
  if (opts.restart) restartSoon(app);
  return { ok: true as const, output: tail, restarting: opts.restart };
}

/** Ask the owner whether to reset the checkout to origin; `upgrade` carries on with the update after it. */
export async function askDeployReset(app: App, root: string, d: Rewritten, upgrade?: Upgrade): Promise<Ask> {
  const owner = (await hostAccount(app)).userId;
  for (const old of await listAsks(app, { status: "pending", userId: owner, limit: 200 })) {
    if (old.handler === HANDLER) await cancelAsk(app, old.id, "换成了新的确认卡片");
  }
  const target = `origin/${d.branch}`;
  const own = d.own.length
    ? `\n\n另有 ${d.own.length} 个提交只在本地，重置后不在 ${d.branch} 上了：\n${d.own.slice(0, SHOWN).map((s) => `- ${s}`).join("\n")}${d.own.length > SHOWN ? `\n- ……共 ${d.own.length} 个` : ""}`
    : "";
  const dirty = d.dirty.length ? `\n\n检出里有未提交的改动（${d.dirty.slice(0, SHOWN).join("、")}${d.dirty.length > SHOWN ? " 等" : ""}），要先处理掉，否则点了也不会重置。` : "";
  return createAsk(app, {
    userId: owner,
    runId: null,
    conversationId: null,
    question: `设备 ${nodeId(app)} 上 omem 的检出（${root}，分支 ${d.branch}）没法快进到 ${target}：origin 的历史被改写过（比如清理后强推）。本地有 ${d.copied} 个提交在 origin 上有改写后的对应提交。${own}${dirty}\n\n重置前会把现在的 HEAD（${d.head.slice(0, 9)}）留在 refs/omem/before-reset/ 下，需要时能找回。要把检出重置到 ${target}（${d.remote.slice(0, 9)}）${upgrade ? "，然后接着更新" : ""}吗？`,
    options: [{ label: upgrade ? `重置到 ${target} 并更新` : `重置到 ${target}` }, { label: "先不动", style: "default" }],
    allowText: false,
    context: { handler: HANDLER, root, head: d.head, ...(upgrade ? { upgrade } : {}) },
  });
}

/** Reset to origin, only if the checkout is still what the card showed and has nothing uncommitted. */
export async function resetToOrigin(root: string, expectedHead: string) {
  const d = await rewrittenUpstream(root);
  if (!d) throw new HttpError(409, "检出已经不需要重置了：能快进、已经一致，或者拉取失败");
  if (d.head !== expectedHead) throw new HttpError(409, `卡片发出后检出变了（HEAD 现在是 ${d.head.slice(0, 9)}），重新更新一次会再发卡片`);
  if (d.dirty.length) throw new HttpError(409, `检出里有未提交的改动：${d.dirty.slice(0, SHOWN).join("、")}`);
  const ref = `refs/omem/before-reset/${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const kept = await sh("git", ["-C", root, "update-ref", ref, d.head], root);
  if (kept.code !== 0) throw new HttpError(500, `保存原来的 HEAD 失败：${kept.stderr.trim().slice(0, 300)}`);
  const reset = await sh("git", ["-C", root, "reset", "-q", "--hard", d.remote], root);
  if (reset.code !== 0) throw new HttpError(500, `重置失败：${reset.stderr.trim().slice(0, 300)}`);
  return { ...d, ref };
}

registerAskHandler(HANDLER, async (app, ask, ctx) => {
  if (ask.choice !== 0) {
    await setAskResult(app, ask.id, "没有动这台设备的检出。");
    return;
  }
  const root = String(ctx.root);
  let done: Awaited<ReturnType<typeof resetToOrigin>>;
  try {
    done = await resetToOrigin(root, String(ctx.head));
  } catch (e) {
    await setAskResult(app, ask.id, `没有重置：${(e as Error).message}`);
    return;
  }
  const said = `已重置到 origin/${done.branch}（${done.remote.slice(0, 9)}），原来的 HEAD 在 ${done.ref}。`;
  const upgrade = ctx.upgrade as Upgrade | undefined;
  if (!upgrade) {
    await setAskResult(app, ask.id, said);
    return;
  }
  const r = await runUpgrade(app, root, upgrade).catch((e: Error) => ({ ok: false as const, output: e.message }));
  await setAskResult(app, ask.id, r.ok ? `${said}更新完成${upgrade.restart ? "，正在重启" : ""}。` : `${said}但更新失败：\n${r.output.slice(-1500)}`);
}, (_app, ask, _ctx, by) => {
  if (by !== ask.userId) throw new HttpError(403, "只有这台设备的主人能决定是否重置检出");
});
