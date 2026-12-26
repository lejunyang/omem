import { join, isAbsolute, basename } from "node:path";
import { existsSync, mkdirSync, copyFileSync } from "node:fs";
import type { ToolContext } from "./context.ts";
import { HttpError } from "../../core/util.ts";
import { OWNER } from "../../core/users.ts";
import { getRun } from "../agent/run/runs.ts";

/**
 * An artifact address (/api/artifacts/<id>.<key>/<file>, what make_qr and other tools return) as the file
 * on this machine, when the artifact is this run's own or its delegation's; null when `path` is no such
 * address. Someone else's artifact is refused even with its key: a run sends and shows only what it made.
 */
export async function runArtifactFile(ctx: ToolContext, path: string): Promise<string | null> {
  const m = /^(?:https?:\/\/[^/]+)?\/api\/artifacts\/([a-z0-9]+\.[\w-]+)\/([^?#\s]+)$/.exec(path.trim());
  if (!m) return null;
  const art = await import("../agent/run/artifacts.ts");
  const found = ctx.runId ? await art.artifactFile(ctx.app, m[1], m[2]) : null;
  const workId = found && ctx.runId ? await art.workOf(ctx.app, ctx.runId) : null;
  if (!found || (found.artifact.runId !== ctx.runId && !(workId && found.artifact.workId === workId))) throw new HttpError(404, `找不到这次运行的产物 ${path}`);
  return found.file;
}

/**
 * The host file lark_send_file's `path` names, as this run sees it. A run in a sandbox, or one for someone
 * other than the owner, reaches only what it can see: its work's folders and $OMEM_ARTIFACTS
 * (artifactRoots), its workspace, its private /tmp (a sandboxed /tmp/... is a folder of this run on the
 * host, agents/sandbox-tmp.ts) and stored files (/api/files/...) its user may read. Links are resolved
 * before the check. The owner's own runs outside a sandbox read this machine as before.
 */
export async function runSendFile(ctx: ToolContext, path: string): Promise<string> {
  const artifact = await runArtifactFile(ctx, path);
  if (artifact) return artifact;
  const box = ctx.commandSandbox;
  const user = ctx.userId;
  if (!box && user === OWNER) return path;
  const { realpathSync, statSync } = await import("node:fs");
  const { posix, relative, resolve: resolvePath } = await import("node:path");
  const { under } = await import("../agent/sandbox/own-sandbox.ts");
  const real = (p: string) => { try { return realpathSync(p); } catch { return null; } };
  const places = "本轮 /tmp、工作区、$OMEM_ARTIFACTS 里的文件，或 /api/files/ 下你能读的文件";
  const stored = /^\/api\/files\/([a-f0-9]{16}\.[a-z0-9]+)$/.exec(path.trim());
  if (stored) {
    const { storedFileReadable } = await import("../identity/stored-files.ts");
    const { storedName } = await import("../db/stored-files.ts");
    const actual = (await storedFileReadable(ctx.app, user, stored[1])) ? await storedName(ctx.app, stored[1]) : null;
    if (!actual) throw new HttpError(404, `找不到文件 ${path}`);
    return join(ctx.app.filesDir, actual);
  }
  const tmp = box?.workspace?.privateTmp ?? box?.own?.plan.privateTmp;
  const roots = [...(ctx.runId ? await artifactRoots(ctx) : []), ...(box?.workspace?.rw ?? []), ...(box?.workspace?.ro ?? [])];
  const at = (p: string) => roots.filter(root => under(p, root));
  // A relative path is read against the first folder that has it.
  const named = isAbsolute(path) ? posix.normalize(path) : roots.map(root => resolvePath(root, path)).find(p => real(p)) ?? "";
  const inRoots = !!named && at(named).length > 0;
  const inTmp = !inRoots && !!tmp && !!named && under(named, "/tmp");
  if (!inRoots && !inTmp) throw new HttpError(403, `${path} 不在这次运行能发的位置：只能发${places}`);
  const file = real(inTmp ? join(tmp!, relative("/tmp", named)) : named);
  if (!file || !statSync(file).isFile()) throw new HttpError(400, `找不到文件 ${path}`);
  const bases = (inTmp ? [tmp!] : at(named)).map(real);
  if (!bases.some(base => !!base && under(file, base))) throw new HttpError(403, `${path} 是指向这次运行能发的位置以外的链接，不能发：只能发${places}`);
  return file;
}

/**
 * The file a tool's `path` names (an image to show, the numbers of a chart), as this run sees it: the work's folders and $OMEM_ARTIFACTS
 * (artifactRoots), the folders it may write, and its private /tmp (a sandboxed command's /tmp is a folder
 * of this run on the host, agents/sandbox-tmp.ts). Links are resolved first; nothing outside those.
 */
export async function runFile(ctx: ToolContext, path: string, what: string): Promise<string> {
  const artifact = await runArtifactFile(ctx, path);
  if (artifact) return artifact;
  const { realpathSync, statSync } = await import("node:fs");
  const { posix, relative, resolve: resolvePath, sep } = await import("node:path");
  const real = (p: string) => { try { return realpathSync(p); } catch { return null; } };
  const box = ctx.commandSandbox;
  const tmp = box?.workspace?.privateTmp ?? box?.own?.plan.privateTmp;
  const roots = [...(ctx.runId ? await artifactRoots(ctx) : []), ...(box?.workspace?.rw ?? []), ...(tmp ? [tmp] : [])];
  const bases = roots.map(real).filter((r): r is string => !!r);
  const inTmp = isAbsolute(path) && (posix.normalize(path) === "/tmp" || posix.normalize(path).startsWith("/tmp/"));
  const candidates = inTmp ? (tmp ? [join(tmp, relative("/tmp", posix.normalize(path)))] : []) : isAbsolute(path) ? [path] : roots.map((r) => resolvePath(r, path));
  const found = candidates.map(real).find((p): p is string => !!p && bases.some((b) => p.startsWith(b + sep)));
  if (!found || !statSync(found).isFile())
    throw new HttpError(400, `找不到${what} ${path}：给工作区里的相对路径，或 $OMEM_ARTIFACTS、/tmp 下的文件${inTmp && !tmp ? "（这一轮没有沙箱里的 /tmp：把文件放进 $OMEM_ARTIFACTS）" : ""}`);
  return found;
}

/**
 * A stored file the run can open with its own tools. A member's sandbox sees omem's files only
 * through a view fixed at launch, so a file stored during the run is copied into the run's scratch
 * folder (writable and visible in every sandbox). A copy, not a link: the agent may write there.
 */
export function runVisibleFile(ctx: ToolContext, path: string, name = basename(path)) {
  if (!ctx.runId || !existsSync(path)) return path;
  try {
    const dir = join(ctx.app.runsDir, ctx.runId, "scratch", "files");
    mkdirSync(dir, { recursive: true });
    const target = join(dir, name.replace(/[\\/:*?"<>|]/g, "_"));
    if (!existsSync(target)) copyFileSync(path, target);
    return target;
  } catch {
    return path;
  }
}

/**
 * Where a run may hand in artifacts from: its delegation's workspaces (a helper: its own) and its
 * own artifacts folder. Outside a delegation only the folder.
 */
export async function artifactRoots(ctx: ToolContext): Promise<string[]> {
  const art = await import("../agent/run/artifacts.ts");
  const runId = ctx.runId!;
  const roots = [art.artifactInbox(ctx.app, runId)];
  const me = await getRun(ctx.app, runId);
  const own = me.kind === "agent" ? (me.output.worktrees as import("../../loops/coding/branch/worktree-index.ts").WorktreeRef[] | undefined) : undefined;
  const workId = await art.workOf(ctx.app, runId);
  if (!workId && !own) return roots;
  const { worktreesOf } = await import("../../loops/coding/code.ts");
  const { workDirOf } = await import("../../loops/coding/branch/workspaces.ts");
  const wts = own ?? await worktreesOf(ctx.app, workId!);
  return [...roots, ...(workId ? [join(ctx.app.runsDir, workId, "work")] : []), ...wts.map((w) => workDirOf(w))];
}
