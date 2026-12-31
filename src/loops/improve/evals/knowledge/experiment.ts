import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { App } from "../../../../core/app.ts";
import { seqMap } from "../../../../core/seq.ts";
import { isOwner } from "../../../../kernel/identity/permissions.ts";
import { HttpError } from "../../../../core/util.ts";
import { evalsDir } from "../cases.ts";
import { listWorlds, readManifest, worldChanged, type Manifest } from "../../worlds/store.ts";
import { runInWorld } from "../../worlds/host.ts";
import { restoreWorld } from "../../worlds/restore.ts";
import { inspectReference } from "./evidence.ts";
import { type Exercise, type Probe } from "./probe.ts";

export async function availableWorlds(app: App, user: string) {
  if (!await isOwner(app, user)) return [];
  return listWorlds(evalsDir(app)).filter(w => w.user === user).map(({ id, name, at }) => ({ id, name, at }));
}
export async function snapshot(app: App, user: string, id: string) {
  if (!await isOwner(app, user)) throw new HttpError(403, "不能使用该冻结库");
  const root = evalsDir(app);
  try {
    const manifest = readManifest(root, id);
    if (manifest.user === user && manifest.id === id) return { manifest, changed: worldChanged(root, id) };
  } catch { /* deleted or unreadable snapshot */ }
  throw new HttpError(404, "没有可用的冻结库");
}

export function frozenScope(world: Manifest, spaces: string[]) {
  return world.spaces.filter(s => s.why !== "cited" && spaces.includes(s.id)).map(s => s.id).sort();
}

/** Never return a hit count or a rank computed from an object no longer visible in the live library. */
async function checkReturned(app: App, q: Exercise, result: Probe): Promise<Probe> {
  try {
    for (const h of result.hits) await inspectReference(app, q.lookup.user, q.lookup.spaces, { kind: h.kind, id: h.id });
    return result;
  } catch { return { hits: [], ms: result.ms, reason: "access" }; }
}

/** Restore once for all the questions. Inputs and ranked candidate ids stay in the disposable directories. */
export async function frozenProbe(app: App, world: Manifest, changed: number, questions: Exercise[]): Promise<Probe[]> {
  if (!questions.length) return [];
  const root = evalsDir(app), dir = await mkdtemp(join(tmpdir(), "omem-evidence-"));
  const unavailable = (reason: "changed" | "timeout" | "error"): Probe[] => questions.map(() => ({ reason, hits: [], ms: 0 }));
  try {
    const home = join(dir, "world");
    await restoreWorld(root, world.id, home);
    if (worldChanged(root, world.id) !== changed) return unavailable("changed");
    const result = await runInWorld({ name: "knowledge", home, at: world.at, out: join(dir, "run"),
      params: { exercises: questions }, timeoutMs: 120_000 + 15_000 * questions.length });
    if (result.status !== "done" || result.output?.length !== questions.length)
      return unavailable(result.status === "timeout" ? "timeout" : "error");
    if (worldChanged(root, world.id) !== changed) return unavailable("changed");
    return seqMap(result.output, (r, i) => checkReturned(app, questions[i], r));
  } catch { return unavailable("error"); }
  finally { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}
