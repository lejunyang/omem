import { dirname, join, relative, sep } from "node:path";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { listSpaces } from "../../../core/spaces.ts";
import { accessSocket, readableSpaces } from "./asset-access.ts";
import { canonical } from "./own-sandbox.ts";

/** What a run sees of the data directory. Attachments and artifacts are not in it: the view asks for
 * each at `access`, as the person the run is for, when it is opened (asset-access.ts). */
export type SandboxData = { data: string; spaces: string[] | null; repos: Record<string, boolean>; access?: { socket: string; user: string } };

export async function sandboxData(app: App, user: string): Promise<SandboxData> {
  const data = canonical(app.home);
  const spaces = await readableSpaces(app, user);
  const roots = new Map<string, boolean>();
  const repoDir = join(data, "repos");
  const pulled = join(repoDir, "pulled");
  const grantRepo = (root: string, space: string) => {
    const path = relative(data, root);
    roots.set(path, !!roots.get(path) || !spaces || spaces.includes(space));
  };
  for (const space of await listSpaces(app)) {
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
  const socket = await accessSocket(app);
  return { data, spaces, repos: Object.fromEntries(roots), ...(socket && { access: { socket, user } }) };
}
