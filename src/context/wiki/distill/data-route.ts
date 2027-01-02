import { seqEvery } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { json, now } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { runSpaceLimit } from "../../../kernel/identity/run-subjects.ts";
import { spaceHome } from "../../../kernel/identity/context-ownership.ts";
import { sourceForReaders } from "../../shared/addresses/resolve.ts";
import { acceptsDefinitions } from "../../metrics/accepts.ts";
import type { Existing, NominationRow } from "./nominations.ts";
import { dataWritable, sharedEvidence, holdData, FROM_EVIDENCE } from "./data.ts";

type Route = {
  user: string; person: string; readers?: readonly string[]; scope: string[] | null; runId?: string | null;
  refs: string[]; named?: string | null; target?: string | null;
};

type Candidate = { id: string; space_id: string };

/**
 * 只匹配同类、同地址、同版本的公开副本。相同标题、表名、只重合几行都不能转移原引用。
 * 加号让 SQLite 从这一份出发按地址去找，不加它会先翻所有空间可见的材料，一份要三秒。
 */
async function copies(app: App, id: string) {
  return all<Candidate>(app.db, `select c.id,c.space_id from sources s join sources c
    on c.kind=s.kind and c.uri=s.uri and c.hash=s.hash and c.id<>s.id
    join spaces p on p.id=c.space_id and p.kind not in ('personal','worktree')
    where s.id=? and s.deleted_at is null and c.deleted_at is null and +c.visibility='space'
    and coalesce(c.attention,'')<>'ignore' and coalesce(c.node_level,'')<>'ignore'`, id);
}

/** 仅为本批材料的精确副本预留派写范围。核查角色依然只读线索所在空间。 */
export async function scoutDestinations(app: App, user: string, space: string, ids: string[]) {
  if (acceptsDefinitions(app, space)) return [];
  const targets = new Set<string>();
  for (const id of new Set(ids)) {
    if (!await sourceForReaders(app, id, [user], [space])) continue;
    for (const row of await copies(app, id)) {
      if (acceptsDefinitions(app, row.space_id) && await can(app, user, "memory.write", row.space_id)
        && await sharedEvidence(app, ["src:" + row.id], user, [row.space_id])) targets.add(row.space_id);
    }
  }
  return [...targets];
}

/** 另一个空间只得到自己可见的原文。没有明确目的地时，直接引用优先于副本，多个同级候选不猜。 */
export async function routeData(app: App, o: Route) {
  const readers = o.readers ?? [o.user];
  const job = o.runId && await one<{ kind: string; user_id: string }>(app.db, "select kind,user_id from runs where id=?", o.runId);
  const limit = job ? await runSpaceLimit(app, o.runId!) : o.scope;
  // 后台核查工具只看本空间，宿主可在排批时已授权的范围内核实同一材料的副本。
  const automatic = readers.length === 1 && job && job.user_id === o.user && ["ingest", "distill-scout", "file-scout"].includes(job.kind);
  const allowed = async (space: string) => (!limit || limit.includes(space)) && (automatic || !o.scope || o.scope.includes(space))
    && acceptsDefinitions(app, space) && (await spaceHome(app, space))?.level === "space"
    && await seqEvery(readers, reader => can(app, reader, "memory.write", space)) && await can(app, o.person, "space.read", space);
  if (o.named && !await allowed(o.named)) return;
  const direct = new Map<string, Set<string>>(), matches = new Map<string, Set<string>>();
  const replaced = new Map<string, Set<string>>();
  const add = (to: Map<string, Set<string>>, space: string, ref: string) => {
    if (!to.has(space)) to.set(space, new Set());
    to.get(space)!.add(ref);
  };
  for (const ref of o.refs) {
    const match = /^src:([\w-]+)(#L[1-9]\d*(?:-L[1-9]\d*)?)?$/.exec(ref);
    if (!match) continue;
    const source = await sourceForReaders(app, match[1], readers, o.scope);
    if (!source || limit && !limit.includes(source.space)) continue;
    if (await sharedEvidence(app, [ref], o.user, o.scope, undefined, readers)) add(direct, source.space, ref);
    for (const row of await copies(app, source.original.id)) {
      if (o.named && row.space_id !== o.named || !await allowed(row.space_id)) continue;
      const replacement = "src:" + row.id + (match[2] ?? "");
      if (await sharedEvidence(app, [replacement], o.user, limit, undefined, readers)) {
        add(matches, row.space_id, replacement);
        add(replaced, row.space_id, ref);
      }
    }
  }
  const preferred: string[] = [];
  for (const space of direct.keys()) if (await allowed(space)) preferred.push(space);
  const candidates = o.named ? [o.named] : preferred.length ? preferred : [...matches.keys()];
  if (candidates.length !== 1) return;
  const space = candidates[0];
  const safe = new Set([...(direct.get(space) ?? []), ...(matches.get(space) ?? [])]);
  // 有同版副本就不再打开原空间。其余公开原件仅在不会扩大阅读范围时可一并使用。
  for (const [from, refs] of direct) {
    const missing = [...refs].filter(ref => !replaced.get(space)?.has(ref));
    if (from !== space && missing.length && await sharedEvidence(app, missing, o.user, o.scope, space, readers))
      for (const ref of missing) safe.add(ref);
  }
  // 已明确指定团队旧口径时，可以只对照它原有的公开依据复核，绝不传递个人草稿。
  if (!safe.size && (!o.target || !await sharedEvidence(app, [o.target], o.user, [space], space, readers))) return;
  const refs = [...safe];
  if (await dataWritable(app, { run_id: o.runId, space_id: space, origin_space: space, refs: JSON.stringify(refs),
    target: o.target ?? null, task_id: null, item_id: null, query_id: null })) return { space, refs };
}

/** 已经在队列里的提名也按当前栏目复核。没有有效出处时保留旧记录，不恢复已人工搁置的提名。 */
export async function reviewDataQueue(app: App) {
  const waiting = await all<{ space_id: string }>(app.db,
    "select distinct space_id from distill_nominations where kind='data' and status in ('pending','insufficient')");
  const disabled = waiting.filter(row => !acceptsDefinitions(app, row.space_id));
  for (const { space_id } of disabled) {
    const rows = await all<NominationRow>(app.db, `select * from distill_nominations where kind='data' and status in ('pending','insufficient')
      and space_id=? order by created_at,id limit 100`, space_id);
    for (const n of rows) {
      const job = n.run_id && await one<{ user_id: string | null }>(app.db, "select user_id from runs where id=?", n.run_id);
      // 旧委派的临时授权不能在另一轮巡检中重新使用。
      const joint = json<Existing>(n.existing, {}).readers;
      const routed = !joint && job && job.user_id && n.run_id && !n.query_id && !n.finding_id && !n.task_id && !n.item_id && !n.target
        && await routeData(app, { user: job.user_id, person: job.user_id, scope: await runSpaceLimit(app, n.run_id),
          runId: n.run_id, refs: json<string[]>(n.refs, []) });
      if (!routed) {
        await holdData(app, n);
        continue;
      }
      await run(app.db, `update distill_nominations set space_id=?,origin_space=?,refs=?,conclusion=?,detail='',why='',wrong=null,
        existing='{}',topic='',object=null,corrected=0,batch_run=null,write_run=null,tries=0,status='pending',note='',ready_since=null,updated_at=?
        where id=? and status=? and space_id=? and updated_at=?`, routed.space, routed.space, JSON.stringify(routed.refs),
        FROM_EVIDENCE, now(), n.id, n.status, n.space_id, n.updated_at);
    }
  }
}
