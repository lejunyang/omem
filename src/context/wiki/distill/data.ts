import { seqEvery } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { HttpError, json, now } from "../../../core/util.ts";
import { spaceHome } from "../../../kernel/identity/context-ownership.ts";
import { can, canReadRun } from "../../../kernel/identity/permissions.ts";
import { runSpaceLimit } from "../../../kernel/identity/run-subjects.ts";
import { spaceJobUser } from "../../../kernel/identity/space-jobs.ts";
import { keptHere } from "../../../kernel/identity/visibility.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { usableDefinitionRange } from "../../metrics/definition/review.ts";
import { relatedEvidence } from "../../metrics/definition/scope.ts";
import { isDefinitionPath } from "../../metrics/definitions.ts";
import { validateItemRefs } from "../../items/work/evidence.ts";
import { sourceForReaders } from "../../shared/addresses/resolve.ts";
import { isPrivateChat } from "../../sources/intake/archive.ts";
import { acceptsDefinitions } from "../../metrics/accepts.ts";
import type { Existing, NominationRow } from "./nominations.ts";

export const DATA_REVIEW = "口径暂存为线索。请核实目标空间的口径栏目和可用依据";
export const FROM_EVIDENCE = "根据所引业务材料核查数据口径，只采用原文能证实的内容";

const team = async (app: App, space: string) => (await spaceHome(app, space))?.level === "space";

/** 跨空间使用原件时，目标读者也须能读依据。 */
async function reaches(app: App, from: string, to: string) {
  if (from === to) return true;
  if (!await team(app, from)) return false;
  for (const { id } of await all<{ id: string }>(app.db, "select id from users where disabled_at is null"))
    if (await can(app, id, "wiki.view", to) && !await can(app, id, "sources.view", from)) return false;
  return true;
}

export async function sharedEvidence(app: App, refs: string[], user: string, scope: string[] | null, target?: string, readers: readonly string[] = [user]) {
  const spaces = new Set<string>();
  const related = target && relatedEvidence(app, target, readers, scope, true);
  for (const ref of refs) {
    const id = /^src:([\w-]+)(?:#L[1-9]\d*(?:-L[1-9]\d*)?)?$/.exec(ref)?.[1];
    if (!id) return null;
    const s = await sourceForReaders(app, id, readers, scope);
    if (!s) return null;
    const home = await spaceHome(app, s.space);
    if (home?.level === "personal") {
      if (target !== s.space || home.userId !== user || readers.length !== 1) return null;
    } else {
      if (!home || s.original.visibility !== "space" || await keptHere(app, s.original.id)) return null;
      // 只允许能逐行比回同版原件的段落。内嵌表格、同步块和整篇引用留待核实。
      const source = await one<{ meta: string }>(app.db, "select meta from sources where id=? and deleted_at is null", s.original.id);
      if (!source || json<{ perReader?: unknown }>(source.meta, {}).perReader &&
        !await usableDefinitionRange(app, { space: target ?? s.space, readers, spaces: scope }, ref)) return null;
    }
    if (related && s.space !== target && (s.id !== s.original.id || !await related(s.id, s.space))) return null;
    spaces.add(s.space);
  }
  try { for (const reader of readers) await validateItemRefs(app, refs, reader, scope); }
  catch (e) { if (e instanceof HttpError) return null; throw e; }
  return spaces;
}

export async function privateChat(app: App, chat: string | null) {
  return !!chat && await isPrivateChat(app, { kind: "chat", meta: { chatId: chat } });
}

type Check = Pick<NominationRow, "space_id" | "origin_space" | "refs" | "target" | "item_id" | "task_id" | "query_id"> & Partial<Pick<NominationRow, "run_id" | "existing">>;

/** 每次重新派写和实际启动前都复核旧记录。不能只根据提名时的空间或当时的授权放行。 */
export async function dataWritable(app: App, n: Check) {
  const space = n.space_id;
  const home = await spaceHome(app, space);
  if (!home || !acceptsDefinitions(app, space) || n.origin_space && !await reaches(app, n.origin_space, space)) return false;
  const personal = home.level === "personal";
  const writer = await spaceJobUser(app, space);
  if (!writer || !await can(app, writer, "sources.edit", space) || !await can(app, writer, "wiki.write", space)) return false;
  // 转入团队的线索不再带原运行作依据，但原提名人失去目标空间权限时不能继续代写。
  if (n.run_id) {
    const job = await one<{ space_id: string | null; user_id: string | null }>(app.db, "select space_id,user_id from runs where id=?", n.run_id);
    if (job && job.space_id !== space) {
      const limit = await runSpaceLimit(app, n.run_id);
      if (!job.user_id || limit && !limit.includes(space) || !await can(app, job.user_id, "memory.write", space)) return false;
    }
  }
  const refs = json<string[]>(n.refs, []);
  // 共同读者是额外约束。交还账号后，旧提名也不能借后台写作账号的权限扩大受众。
  const joint = json<Existing>(n.existing ?? "{}", {}).readers;
  if (joint && (!joint.length || !await seqEvery(joint, reader => can(app, reader, "memory.write", space))
    || !await sharedEvidence(app, [...refs.filter(r => r.startsWith("src:")), ...(n.target ? [n.target] : [])], joint[0], null, space, joint))) return false;
  if (n.target) {
    const target = await sourceForReaders(app, n.target.slice(4), [writer], [space]);
    if (!target || target.original.kind !== "work" || !isDefinitionPath(target.original.uri)
      || !await sharedEvidence(app, [n.target], writer, [space], space)) return false;
  }
  const sources = refs.filter(r => r.startsWith("src:"));
  if (sources.length && !await sharedEvidence(app, sources, writer, null, space)) return false;
  const runs = new Set<string>();
  for (const ref of refs) {
    if (ref.startsWith("src:") || n.item_id && ref === "item:" + n.item_id) continue;
    if (personal && ref.startsWith("conv:") && await one(app.db, "select 1 from conversations where id=? and user_id=? and space_id=?", ref.slice(5), writer, space)) continue;
    if (!ref.startsWith("run:")) return false;
    runs.add(ref.slice(4));
  }
  if (n.item_id) {
    const item = await one(app.db, "select 1 from items where id=? and space_id=? and visibility<>'private' and status<>'candidate'", n.item_id, space);
    if (!item || !await can(app, writer, "items.view", { kind: "item", id: n.item_id })) return false;
  }
  if (n.task_id) {
    const task = await one<{ chat_id: string | null }>(app.db, "select chat_id from reply_tasks where id=?", n.task_id);
    if (!task || !personal && await privateChat(app, task.chat_id)) return false;
    for (const row of await all<{ run_id: string }>(app.db, "select run_id from reply_outcomes where task_id=?", n.task_id)) runs.add(row.run_id);
  }
  if (n.query_id) {
    const query = await one<{ run_id: string }>(app.db, "select run_id from data_queries where id=? and space_id=?", n.query_id, space);
    if (!query) return false;
    runs.add(query.run_id);
  }
  for (const id of runs) {
    const r = await one<{ space_id: string | null; chat_id: string | null }>(app.db,
      "select r.space_id,o.chat_id from runs r left join reply_outcomes o on o.run_id=r.id where r.id=?", id);
    if (!r?.space_id || !personal && await privateChat(app, r.chat_id) || !await reaches(app, r.space_id, space) || !await canReadRun(app, writer, id)) return false;
  }
  return !!(sources.length || runs.size || n.item_id || n.target);
}

export const dataEnabled = () => contextActive("definitions") && contextActive("sources") && contextActive("pages");

export async function holdData(app: App, n: NominationRow) {
  await run(app.db, `update distill_nominations set status='owner', note=?, batch_run=null, write_run=null, ready_since=null, updated_at=?
    where kind='data' and id=? and status=? and space_id=? and updated_at=?`, DATA_REVIEW, now(), n.id, n.status, n.space_id, n.updated_at);
}
