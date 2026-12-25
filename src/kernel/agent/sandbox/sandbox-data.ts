import { dirname, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { restrictedSourceFilter } from "../../identity/visibility.ts";
import { spacesWithCapability } from "../../identity/capabilities.ts";
import { runAudience } from "../../identity/permissions.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { listSpaces } from "../../../core/spaces.ts";
import { accessibleSpaces } from "../../../core/users.ts";
import { extensions } from "../../modules/extension-points.ts";
import { SandboxStartError } from "./sandbox.ts";
import type { SandboxAssets, SandboxScope } from "./sandbox-assets.ts";
import { canonical } from "./own-sandbox.ts";

declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    sandboxAssets: (app: App, scope: SandboxScope) => Promise<SandboxAssets>;
  }
}

type Roots = { data: string; spaces: string[] | null; repos: Record<string, boolean> };
export type SandboxData = Roots & SandboxAssets;

async function sandboxRoots(app: App, user: string): Promise<Roots> {
  const data = canonical(app.home);
  const allowed = await accessibleSpaces(app, user);
  const known = await listSpaces(app);
  const spaces = allowed && known.map(s => s.id).filter(id => allowed.includes(id)).sort();
  const roots = new Map<string, boolean>();
  const repoDir = join(data, "repos");
  const pulled = join(repoDir, "pulled");
  const grantRepo = (root: string, space: string) => {
    const path = relative(data, root);
    roots.set(path, !!roots.get(path) || !spaces || spaces.includes(space));
  };
  for (const space of known) {
    if (!space.rootPath) continue;
    const root = canonical(space.rootPath);
    const expected = join(data, relative(app.home, space.rootPath));
    if (expected.startsWith(pulled + sep) && root !== expected) continue;
    if (root.startsWith(repoDir + sep)) grantRepo(root, space.id);
  }
  for (const copy of await all<{ space_id: string; checkout: string }>(app.db, "select space_id, checkout from pulled_repositories")) {
    const root = join(pulled, copy.checkout);
    if (dirname(root) === pulled && canonical(root) === root) grantRepo(root, copy.space_id);
  }
  return { data, spaces, repos: Object.fromEntries(roots) };
}

async function sandboxScope(app: App, user: string, { spaces }: Roots): Promise<SandboxScope> {
  if (!spaces) return null;
  const readable = await spacesWithCapability(app, user, "sources.view");
  const viewer = await runAudience(app, user);
  viewer?.spaces.sort();
  viewer?.ownSpaces?.sort();
  return {
    spaces, viewer, restricted: await restrictedSourceFilter(app, user),
    readable: readable ? spaces.filter(s => readable.includes(s)) : spaces,
  };
}

/** Planning is synchronous, including for runs that reconnect without launching a process.
 * Only a new launch needs to enumerate publications. Its probe and command share one result. */
export async function sandboxData(app: App, user: string): Promise<SandboxData | (Roots & { load(): Promise<SandboxData> })> {
  const roots = await sandboxRoots(app, user);
  if (!await one(app.db, "select 1 from run_artifacts limit 1") &&
      (!roots.spaces || !await one(app.db, "select 1 from stored_file_refs where origin in ('sources','lark_messages') limit 1")))
    return { ...roots, files: [], artifacts: [], artifactLinks: {} };

  const scope = await sandboxScope(app, user, roots);
  return { ...roots, async load() {
    const read = extensions("sandboxAssets")[0];
    if (!read) throw new SandboxStartError("沙箱的只读查询未注册");
    let assets: SandboxAssets;
    try { assets = await read(app, scope); }
    catch (error) { throw new SandboxStartError("沙箱读取附件和产物失败：" + (error as Error).message); }
    // A queued request must not mount files under a space or role grant revoked while it waited.
    const current = await sandboxRoots(app, user);
    if (!isDeepStrictEqual(current, roots) || !isDeepStrictEqual(await sandboxScope(app, user, current), scope))
      throw new SandboxStartError("准备沙箱期间可读范围已变化");
    return { ...roots, ...assets };
  } };
}
