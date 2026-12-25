import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { App } from "../../../core/app.ts";
import { defaultBaseRefAsync, gitAsync, resolveRefAsync } from "../../../core/git.ts";
import { findSpace } from "../../../core/spaces.ts";
import { conversationOfRun } from "../../../kernel/asks/asks.ts";
import { capabilityAccess } from "../../../kernel/identity/capabilities.ts";
import { codeIndexState, type CodeIndexState } from "./code-baseline.ts";
import { codeVersion, syncPending } from "./code-index.ts";

/**
 * The sentence an answer copies to say what code it rests on (docs/v2/kernel/answer-style.md §4): whether
 * an index is the main branch's latest is decided here, from what this machine already knows (no network).
 */

type Caller = { app: App; userId: string; runId: string | null };

const branchName = (ref: string) => ref.replace(/^refs\/(heads|remotes)\//, "").replace(/^origin\//, "");

/** MM-DD in the instance's timezone, with the year when it is not this one. */
function day(app: App, iso: string) {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: app.config.timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  const text = format.format(new Date(iso));
  return text.slice(0, 4) === format.format(new Date()).slice(0, 4) ? text.slice(5) : text;
}

/** Whether the remote was asked within a day: by omem (a baseline's fetch) or by anyone's `git fetch`. */
async function fetchedLately(root: string, st: CodeIndexState) {
  const file = resolve(root, (await gitAsync(root, ["rev-parse", "--git-path", "FETCH_HEAD"])).stdout.trim());
  const byGit = existsSync(file) ? statSync(file).mtimeMs : 0;
  const byOmem = st.mode === "baseline" && st.fetchedAt ? Date.parse(st.fetchedAt) : 0;
  return Date.now() - Math.max(byGit, byOmem) <= 86400_000;
}

/** A conversation that reads an index behind the local repository queues the space's sync, unless one is pending or was asked for within the hour (it failed, then). */
async function syncBehind(caller: Caller, spaceId: string) {
  const { app, userId } = caller;
  const asked = (await findSpace(app, spaceId))!.settings.syncRequestedAt;
  if (typeof asked === "string" && Date.now() - Date.parse(asked) < 3600_000) return;
  if (!await conversationOfRun(app, caller.runId) || await syncPending(app, spaceId) || !(await capabilityAccess(app, userId)).source("sources.edit", spaceId)) return;
  const { scheduleSpaceSync } = await import("../../../kernel/agent/jobs.ts");
  await scheduleSpaceSync(app, spaceId, userId);
}

/** Null when there is no Git commit to speak of (not code, a directory without Git, a delegation's worktree). */
async function codeBasis(caller: Caller, spaceId: string): Promise<string | null> {
  const { app } = caller;
  const s = (await findSpace(app, spaceId))!;
  if (s.kind === "worktree") {
    const st = s.settings as { runId?: string; branch?: string; committedAt?: string };
    return !st.runId && st.branch && st.committedAt ? `分支 ${st.branch}（${day(app, st.committedAt)}）` : null;
  }
  const st = codeIndexState(s);
  const root = s.rootPath;
  if (!st?.commit || !st.committedAt || !root || !existsSync(root)) return null;
  const main = await defaultBaseRefAsync(root);
  const tip = main ? (await resolveRefAsync(root, main))?.commit : undefined;
  // What a sync would read now: the baseline's ref, or what the directory has checked out.
  const local = (await resolveRefAsync(root, st.mode === "baseline" ? st.ref! : "HEAD"))?.commit;
  if (local && local !== st.commit) await syncBehind(caller, spaceId);
  const at = day(app, st.committedAt);
  if (st.ref && (!main || branchName(st.ref) !== branchName(main))) return `分支 ${branchName(st.ref)}（${at}）`;
  if (tip && tip !== st.commit) return `${at} 的代码，还没更新到最新`;
  const latest = !!tip && local === st.commit && !st.dirty && (!main!.startsWith("origin/") || await fetchedLately(root, st));
  return latest ? `最新代码（${at}）` : `${at} 的代码`;
}

/** codeVersion with how an answer names it: here rather than in the standing instructions, so only a run that read code is told. */
export async function codeOrigin(caller: Caller, spaceId: string) {
  const version = await codeVersion(caller.app, spaceId);
  if (!version) return null;
  const basis = await codeBasis(caller, spaceId);
  if (!basis) return version;
  return `${version}；依据写法：回答末尾单独一行“依据：${basis}”，${basis.startsWith("分支 ") ? "正文说明是这个分支的代码，可能和线上不同" : "正文不写分支"}，提交号问到才给`;
}

/** The provenance lines for the code spaces among `spaceIds` (search results), one per space. */
export async function codeOrigins(caller: Caller, spaceIds: Iterable<string>) {
  const out: string[] = [];
  for (const id of new Set(spaceIds)) {
    const v = await codeOrigin(caller, id);
    if (v) out.push(`- ${id}：${v}`);
  }
  return out;
}
