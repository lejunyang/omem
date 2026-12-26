import { seqFilter, seqSome } from "../../core/seq.ts";
import { policyScope } from "../../kernel/agent/prompt/ai-policy.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { getItem, type Item } from "../../context/items/store.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { canWrite } from "../../core/users.ts";
import { HttpError, json, now } from "../../core/util.ts";
import { git } from "../../core/git.ts";
import { getSpace } from "../../core/spaces.ts";
import { validateExecution, type Execution } from "../../kernel/agent/execution.ts";

/** The AI the study's code changes are written with, and the one that reviews them; unset takes omem's defaults for coding and review. */
export type FixAI = { coder?: { profile: string; model?: string; effort?: string }; reviewer?: { profile: string; model?: string; effort?: string } };
export function fixExecutions(scope: { fixAI: FixAI }): { execution?: Execution; reviewExecution?: Execution } {
  const as = (a: FixAI["coder"], what: string): Execution | undefined => a?.profile ? { ...a, source: "user", reason: `研究范围里本人指定${what}用的 AI` } : undefined;
  return { execution: as(scope.fixAI.coder, "改代码"), reviewExecution: as(scope.fixAI.reviewer, "评审改动") };
}

export async function studyRepos(app: App, item: Item) {
  const candidates = await all<{ id: string; name: string; root_path: string | null }>(app.db,
    "select id,name,root_path from spaces where kind='repo' and (id=? or parent_id=?) order by case when id=? then 0 else 1 end,rowid", item.spaceId, item.spaceId, item.spaceId);
  return seqFilter(candidates, (r) => can(app, item.userId, "space.read", r.id));
}
export async function studyScope(app: App, itemId: string) {
  const item = await getItem(app, itemId), candidates = await studyRepos(app, item);
  const saved = await one<{ repos: string; allow_code: number; third_party: number; push_remote: string; push_prefix: string; fix_ai: string }>(app.db, "select * from study_scopes where item_id=?", itemId);
  const ids = saved ? json<string[]>(saved.repos, []) : candidates.some((r) => r.id === item.spaceId) ? [item.spaceId] : candidates.map((r) => r.id);
  return { repos: ids.flatMap((id) => { const r = candidates.find((r) => r.id === id); return r ? [{ id: r.id, name: r.name }] : []; }), allowCode: !!saved?.allow_code, thirdParty: !!saved?.third_party, pushRemote: saved?.push_remote ?? "", pushPrefix: saved?.push_prefix ?? "", fixAI: json<FixAI>(saved?.fix_ai ?? "{}", {}) };
}
export async function scopeView(app: App, itemId: string) {
  return { ...await studyScope(app, itemId), candidates: (await studyRepos(app, await getItem(app, itemId))).map(({ id, name }) => ({ id, name })) };
}
export async function putScope(app: App, itemId: string, patch: { repos?: string[]; allowCode?: boolean; thirdParty?: boolean; pushRemote?: string; pushPrefix?: string; fixAI?: FixAI }, user: string) {
  const item = await getItem(app, itemId);
  if (item.userId !== user || !await canWrite(app, user, item.spaceId)) throw new HttpError(403, "只有事项本人且空间可写时能修改范围");
  const candidates = await studyRepos(app, item);
  if (patch.repos?.some((id) => !candidates.some((r) => r.id === id))) throw new HttpError(400, "仓库必须是事项空间自己或下面本人可读的仓库空间");
  const current = await studyScope(app, itemId);
  const repos = [...new Set(patch.repos ?? current.repos.map((r) => r.id))];
  const remote = patch.pushRemote ?? current.pushRemote, prefix = patch.pushPrefix ?? current.pushPrefix;
  if (prefix && (!prefix.endsWith("/") || /\.\.|\s|:/.test(prefix) || !git(app.home, ["check-ref-format", `refs/heads/${prefix}${itemId}/test`]).ok)) throw new HttpError(400, "分支前缀必须以 / 结尾，不能含 ..、空白、冒号或非法 Git 字符");
  if (remote && (!repos.length || /^-|\s|:|[/\\]/.test(remote) || await seqSome(repos, async (id) => {
    const root = (await getSpace(app, id)).rootPath;
    const r = root ? git(root, ["remote"]) : null;
    return !r?.ok || !r.stdout.split(/\r?\n/).includes(remote);
  }))) throw new HttpError(400, "远端必须已配置在范围内的每个仓库里");
  const fixAI = patch.fixAI ?? current.fixAI;
  // Checked like any AI the owner names: the backend exists and the model is one it offers.
  const picks = fixExecutions({ fixAI });
  await validateExecution(app, picks.execution, user, false, policyScope(app, "code"));
  await validateExecution(app, picks.reviewExecution, user, false, policyScope(app, "review"));
  await run(app.db, `insert into study_scopes(item_id,repos,allow_code,third_party,push_remote,push_prefix,fix_ai,updated_at) values(?,?,?,?,?,?,?,?)
    on conflict(item_id) do update set repos=excluded.repos,allow_code=excluded.allow_code,third_party=excluded.third_party,push_remote=excluded.push_remote,push_prefix=excluded.push_prefix,fix_ai=excluded.fix_ai,updated_at=excluded.updated_at`,
    itemId, JSON.stringify(repos), (patch.allowCode ?? current.allowCode) ? 1 : 0, (patch.thirdParty ?? current.thirdParty) ? 1 : 0, remote, prefix, JSON.stringify(fixAI), now());
  return scopeView(app, itemId);
}
