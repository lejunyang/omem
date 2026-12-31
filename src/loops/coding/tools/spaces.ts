import { isAbsolute } from "node:path";
import { z } from "zod";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { findSpace, createSpace, listSpaces, repositoryParent, setSpaceParent, updateSpace } from "../../../core/spaces.ts";
import { HttpError, slugify } from "../../../core/util.ts";
import { syncDirectorySpace, repoFiles } from "../../../context/sources/import.ts";
import { def, moduleDef } from "../../../kernel/tools/registry.ts";
import { space, writeSpace } from "../../../kernel/tools/scope.ts";
import { addMember } from "../../../core/users.ts";
import { can, requirePerm } from "../../../kernel/identity/permissions.ts";
import { isToolOwner } from "../../../kernel/identity/tools.ts";
import { hostConsent } from "../../../kernel/tools/approval.ts";
import { initRepository, repositoryRoot, cloneRepository, remoteKeys, sameRepository } from "../../../kernel/base/repositories.ts";
import { all, run, withinTx } from "../../../core/db.ts";

/** Creation makes the requester the manager, without widening an already issued tool token. */
async function newSpace(ctx: ToolContext, input: Parameters<typeof createSpace>[1]) {
  await requirePerm(ctx.app, ctx.userId, "spaces.create");
  if (input.kind === "personal" && !isToolOwner(ctx.userId)) throw new HttpError(403, "个人空间由 omem 建");
  return withinTx(ctx.app.db, async () => {
    const s = await createSpace(ctx.app, input);
    if (!isToolOwner(ctx.userId)) {
      await run(ctx.app.db, "update spaces set owner_id=? where id=?", ctx.userId, s.id);
      await addMember(ctx.app, s.id, ctx.userId, "manager");
    }
    return s;
  });
}

async function managedTarget(ctx: ToolContext, id: string) {
  if (!await can(ctx.app, ctx.userId, "space.manage", id)) throw new HttpError(403, "目标空间不可管理");
  return writeSpace(ctx, id, "space.manage");
}

/** Point a repository space at another checkout of the same repository (repo-relink.ts). */
async function relinkSpace(ctx: ToolContext, id: string, root: string) {
  const s = (await findSpace(ctx.app, id))!;
  const { relinkRepoSpace } = await import("../branch/repo-relink.ts");
  const r = await relinkRepoSpace(ctx.app, id, root);
  if (!r.done) throw new HttpError(409, `空间 ${id} 还有没应用的交办（${r.pending.map((p) => p.run).join("、")}），它们的工作区在原来的仓库里；先应用，或本人同意后用 clean_code_runs 丢弃再改`);
  const report = await syncDirectorySpace(ctx.app, id, undefined, ctx.userId);
  return `空间 ${id}（${s.name}）改为关联 ${r.root}（原来是 ${r.old}）。重新导入：新增 ${report.created}，更新 ${report.updated}。${r.pool ? `omem 自建的 ${r.pool} 个工作区属于原来的仓库，已删掉，下次交办在新目录的仓库上重建。` : ""}交办在 repo_spaces 里写 "${id}"。`;
}

export function registerRepositoryTools() {
  def({
    name: "create_space",
    readsOwnerData: true,
    description: "本人要求时创建知识空间。先 list_spaces 去重；关联仓库用 connect_repository。相同 id 重试返回已有空间。本人明确要求时用 parent 指定业务上级，也可给已有业务空间换上级，空字符串移出。",
    schema: z.object({ id: z.string().optional(), name: z.string().trim().min(1), kind: z.enum(["personal", "project", "repo", "learning", "topic"]).optional(), description: z.string().optional(), parent: z.string().optional() }),
    write: true,
    handler: async (ctx, a) => {
      const existing = await findSpace(ctx.app, slugify(a.id || a.name));
      if (a.parent) await managedTarget(ctx, a.parent);
      if (a.parent !== undefined && ["repo", "personal", "worktree"].includes(existing?.kind ?? a.kind ?? ""))
        throw new HttpError(400, "这里只能设置业务空间的上级，仓库请用 connect_repository");
      if (existing) {
        await managedTarget(ctx, existing.id);
        if (existing.name !== a.name || (a.kind && existing.kind !== a.kind) || (a.description !== undefined && existing.description !== a.description))
          throw new HttpError(409, `空间 ${existing.id} 已存在且配置不同；请使用已有空间或换一个 id`);
        if (a.parent !== undefined && (existing.businessParentId ?? "") !== a.parent) {
          if (existing.businessParentId) await managedTarget(ctx, existing.businessParentId);
          await setSpaceParent(ctx.app, existing.id, a.parent || null);
          return a.parent ? `已将 ${existing.id} 挂到 ${a.parent} 下。` : `已将 ${existing.id} 移到顶层。`;
        }
        return `空间 ${existing.id} 已存在（${existing.name}，${existing.kind}）。`;
      }
      const s = await newSpace(ctx, { ...a, parentId: a.parent || null });
      return `已创建空间 ${s.id}（${s.name}，${s.kind}）。`;
    },
  });

  moduleDef("coding")({
    name: "connect_repository",
    readsOwnerData: true,
    description: "本人要求接入仓库时使用：本地绝对路径关联 Git 根目录；HTTP(S)/SSH Git 链接尝试 clone 到 omem 数据目录 repos/ 后关联。可指定已有空间；否则按仓库路径复用或创建 repo 空间。自动导入代码。不会覆盖已有的不同仓库。仓库属于某个业务（项目）时传 parent：它挂到那个业务空间下，检索、交办、评审和编码记录都算在业务空间里；已接入的仓库再调一次带 parent 就是归过去（parent 传空字符串是移出）。\n同一个仓库（git remote 相同）已经有空间、只是关联的是别处的目录时，不新建空间，返回那个空间：交办直接用它。本人要让那个空间改用这个目录（比如这里装好了依赖、平时在这里开发）时，带 space 和 relink: true 再调；那个空间还有没应用的交办时不能改。\n本人要从零开始一个新项目时带 create: true：repository 写名字（建在 omem 数据目录的 repos/<名字>）或本地绝对路径（不存在或空目录），宿主 git init 并做一次空提交，再像上面一样建空间，之后就能交办编码。",
    schema: z.object({ repository: z.string().trim().min(1), create: z.boolean().optional().describe("新建一个空的 Git 仓库再关联：repository 是名字或不存在 / 空的本地绝对路径"), space: z.string().optional(), id: z.string().optional(), name: z.string().trim().min(1).optional(), description: z.string().optional(), relink: z.boolean().optional().describe("本人同意后，让同一仓库（remote 相同）的已有空间改为关联这个目录"), parent: z.string().optional().describe("这个仓库所属的业务空间 id；空字符串表示移出，不属于任何业务") }),
    write: true,
    handler: async (ctx, a) => {
      if (a.space && a.id) throw new HttpError(400, "关联已有空间用 space；新建空间用 id，不要同时填写");
      const target = a.space ? await findSpace(ctx.app, await space(ctx, a.space)) : a.id ? await findSpace(ctx.app, slugify(a.id)) : null;
      if (target) {
        await managedTarget(ctx, target.id);
        if (target.kind === "personal") throw new HttpError(403, "请使用项目或仓库空间");
        await requirePerm(ctx.app, ctx.userId, "sources.edit", target.id);
        if (target.parentId && a.parent !== undefined) await managedTarget(ctx, target.parentId);
      } else await requirePerm(ctx.app, ctx.userId, "spaces.create");
      if (isAbsolute(a.repository) || a.relink) await requirePerm(ctx.app, ctx.userId, "code.delegate");
      if (a.create) {
        if (target?.rootPath) throw new HttpError(409, `空间 ${target.id} 已关联仓库 ${target.rootPath}；新仓库用新的空间`);
        const id = slugify(a.id || a.name || a.repository.split(/[\\/]/).filter(Boolean).pop() || "");
        if (!target && await findSpace(ctx.app, id)) throw new HttpError(409, `空间 ${id} 已存在；换一个 id，或用 space 关联到它`);
      }
      const under = a.parent === undefined ? undefined : a.parent ? await managedTarget(ctx, a.parent) : null;
      // Before init or clone, so a refused parent leaves no directory behind.
      if (under) await repositoryParent(ctx.app, under);
      const consent = await hostConsent(ctx, "connect_repository", a, "用本机 Git 接入并导入仓库（包含子模块）");
      if (consent) return consent;
      const root = a.create ? initRepository(ctx.app, a.repository) : isAbsolute(a.repository) ? repositoryRoot(a.repository) : await cloneRepository(ctx.app, a.repository);
      const rootOf = (p: string) => { try { return repositoryRoot(p); } catch { return null; } };
      const same = (await listSpaces(ctx.app)).find((s) => !!s.rootPath && rootOf(s.rootPath) === root);
      // Another checkout of a repository that already has a space (same remote, different directory).
      const mine = remoteKeys(root);
      const twin = same ? undefined : (await listSpaces(ctx.app)).find((s) => s.kind === "repo" && !!s.rootPath && rootOf(s.rootPath) !== root && [...remoteKeys(s.rootPath)].some((k) => mine.has(k)));
      for (const existing of [same, twin]) if (existing) {
        await managedTarget(ctx, existing.id);
        await requirePerm(ctx.app, ctx.userId, "sources.edit", existing.id);
        if (existing.parentId && under !== undefined) await managedTarget(ctx, existing.parentId);
      }
      if (target?.rootPath && rootOf(target.rootPath) !== root) {
        if (!sameRepository(target.rootPath, root)) throw new HttpError(409, `空间 ${target.id} 已关联另一仓库；请创建独立空间，未更改原关联`);
        if (!a.relink) return `空间 ${target.id}（${target.name}）和这个目录是同一个仓库（remote 相同），它现在关联的是 ${target.rootPath}。交办可以直接用它；本人同意让它改用 ${root} 时，带 relink: true 再调。没有改动。`;
        return relinkSpace(ctx, target.id, root);
      }
      if (target && same && target.id !== same.id) throw new HttpError(409, `仓库已关联空间 ${same.id}；请直接使用该空间`);
      if (!target && twin) {
        if (!a.relink) return `这个仓库已经有空间 ${twin.id}（${twin.name}，remote 相同），关联的是另一个目录 ${twin.rootPath}，没有新建空间。交办直接在 repo_spaces 里写 "${twin.id}"，编码在那个目录的仓库上做。要让 ${twin.id} 改用 ${root}（比如这里装好了依赖、平时在这里开发），本人同意后带 space: "${twin.id}" 和 relink: true 再调。`;
        return relinkSpace(ctx, twin.id, root);
      }
      let s = target ?? same;
      // Already connected: only where it belongs changes.
      if (s?.rootPath && under !== undefined && rootOf(s.rootPath) === root) {
        if (s.kind !== "repo") throw new HttpError(400, "请用 create_space 调整业务空间的上级");
        const moved = await setSpaceParent(ctx.app, s.id, under);
        return moved.parentId ? `仓库 ${s.id}（${s.name}）已归到业务空间 ${moved.parentId} 下：检索、交办、评审和编码记录都算在那里。` : `仓库 ${s.id}（${s.name}）已移出业务空间，现在是独立仓库。`;
      }
      if (!s) {
        const name = a.name ?? root.split(/[\\/]/).pop()!;
        const id = slugify(a.id || name);
        if (await findSpace(ctx.app, id)) throw new HttpError(409, `空间 ${id} 已存在；指定 space 关联或用不同 id 新建`);
        s = await newSpace(ctx, { id, name, kind: "repo", description: a.description, rootPath: root, parentId: under ?? null });
      } else if (!s.rootPath) {
        const files = new Set(repoFiles(root));
        const collision = (await all<{ uri: string }>(ctx.app.db, "select uri from sources where space_id=? and deleted_at is null", s.id)).find((source) => files.has(source.uri));
        if (collision) throw new HttpError(409, `空间 ${s.id} 已有材料 ${collision.uri} 与仓库文件同名；请使用独立仓库空间，未更改原关联`);
        s = await updateSpace(ctx.app, s.id, { rootPath: root });
      }
      try {
        const { syncSubmodules } = await import("../../../kernel/agent/jobs.ts");
        const sub = await syncSubmodules(ctx.app, s.id);
        const report = await syncDirectorySpace(ctx.app, s.id, undefined, ctx.userId);
        const subText = !sub
          ? ""
          : `\n子模块：共 ${sub.total} 个，已检出并索引 ${sub.ready} 个${sub.failed.length ? `；拉取失败 ${sub.failed.length} 个（${sub.failed.map((f) => `${f.path}：${f.error}`).join("；").slice(0, 600)}）` : ""}${!sub.managed && sub.ready < sub.total ? "；本地仓库由本人管理，未检出的子模块需要本人在仓库里 git submodule update --init --recursive 后再同步" : ""}`;
        const home = (await findSpace(ctx.app, s.id))?.parentId;
        return `已关联仓库到空间 ${s.id}（${s.name}）${home ? `，在业务空间 ${home} 下` : ""}。\n目录：${root}\n导入：新增 ${report.created}，更新 ${report.updated}，跳过 ${report.skipped.length}。${subText}\n交办编码请在 repo_spaces 里写 "${s.id}"。`;
      } catch {
        return `空间 ${s.id} 已关联仓库 ${root}，但索引同步失败；关联已保留，重试 connect_repository 可重新同步。`;
      }
    },
  });
}
