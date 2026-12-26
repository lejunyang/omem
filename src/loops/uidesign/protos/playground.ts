/**
 * The second carrier of a prototype, a standalone page (docs/v2/loops/ui-design.md §6.2): a page under
 * `protos/<prototype id>/` in the team's prototype workspace, a repository space named by the space
 * setting `uidesign.playground`. Data and state changes are written into the page (no mocks); each
 * state opens by an address parameter (`state` unless the setting names another). Everything else —
 * versions, checks, confirming — is the repository prototype's code (loops/uidesign/protos/index.ts), with the
 * conventions made here instead of read from `uidesign.repoProto`.
 */
import type { App } from "../../../core/app.ts";
import { findSpace, getSpace, type Space } from "../../../core/spaces.ts";
import { DEFAULT_STATE_PARAM, playgroundSchema, type Playground, type RepoProto } from "./repo-proto.ts";

function playgroundOf(space: Pick<Space, "settings"> | null | undefined): Playground | null {
  const raw = (space?.settings?.uidesign as { playground?: unknown } | undefined)?.playground;
  if (raw === undefined || raw === null || raw === "") return null;
  const r = playgroundSchema.safeParse(raw);
  return r.success ? r.data : null;
}

/**
 * The prototype workspace for a request made in `spaceId`: the setting on that space, else on its
 * parent (a repository under a business space). `home`: the space the prototype belongs to.
 */
export async function playgroundFor(app: App, spaceId: string): Promise<{ home: Space; repo: Space | null; cfg: Playground } | null> {
  const s = await getSpace(app, spaceId);
  const parent = s.parentId ? await findSpace(app, s.parentId) : null;
  const own = playgroundOf(s);
  const cfg = own ?? playgroundOf(parent);
  if (!cfg) return null;
  const owner = own ? s : parent!;
  // A repository space naming itself belongs to its business space.
  const home = owner.kind === "repo" && owner.parentId ? (await findSpace(app, owner.parentId) ?? owner) : owner;
  return { home, repo: await findSpace(app, cfg.space) ?? null, cfg };
}

/** The setting a page prototype runs by: the one on its space naming its workspace, else on the workspace itself, else the defaults. */
export async function playgroundOfProto(app: App, p: { spaceId: string; repoSpaceId: string }): Promise<Playground> {
  for (const id of [p.spaceId, p.repoSpaceId]) {
    const cfg = playgroundOf(await findSpace(app, id));
    if (cfg && cfg.space === p.repoSpaceId) return cfg;
  }
  return { space: p.repoSpaceId };
}

/** What the workspace still lacks before a page prototype can start in it. Empty: ready. */
export function playgroundGaps(repo: Space | null, cfg: Playground, commands: { name: string }[]): string[] {
  if (!repo) return [`uidesign.playground 指向的空间 ${cfg.space} 不存在`];
  const out: string[] = [];
  if (repo.kind !== "repo" || !repo.rootPath) out.push(`原型工作区 ${repo.id} 不是关联了 Git 目录的仓库空间`);
  if (!commands.length) out.push(`原型工作区 ${repo.id} 还没有预览命令：在它的空间设置里加一条起开发服务的命令（用 OMEM_PREVIEW_BASE 设基础路径）`);
  else if (cfg.command && !commands.some((c) => c.name === cfg.command)) out.push(`uidesign.playground.command 是“${cfg.command}”，但 ${repo.id} 的预览命令里没有这一条（现有：${commands.map((c) => c.name).join("、")}）`);
  return out;
}

/** The conventions a page prototype is made by: its own folder, states by an address parameter, the workspace's preview command. */
export function pageConventions(protoId: string, cfg: Playground, commands: { name: string }[]): RepoProto {
  return {
    command: cfg.command ?? commands[0]?.name,
    sceneParam: `${cfg.stateParam ?? DEFAULT_STATE_PARAM}={scene}`,
    paths: [`protos/${protoId}/**`],
    ...(cfg.quickCheck ? { quickCheck: cfg.quickCheck } : {}),
  };
}
