import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run, tx } from "../../core/db.ts";
import { getSpace, siteRepository } from "../../core/spaces.ts";
import { HttpError, newId, now, sha256 } from "../../core/util.ts";
import { accessibleSpaces } from "../../core/users.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { mockContentSchema, mockFromSchema } from "./schema.ts";
import { getMockSet, MockConflict, noteSchema, parseMock, publishMockSet, saveMockSet,
  snapshotSchema, type Snapshot } from "./store.ts";
import { sitesSchema } from "./hosts.ts";

const types = mockContentSchema.shape;
const api = types.interfaces.element;
const dimension = types.dimensions.element;
const parentId = z.string().min(1).max(80);
const evidence = { from: mockFromSchema, reason: noteSchema };
const changesSchema = z.array(z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("create"), ...evidence, ...snapshotSchema.pick({ name: true, sites: true, repo: true }).shape }),
  z.strictObject({ kind: z.literal("sites"), ...evidence, sites: sitesSchema }),
  z.strictObject({ kind: z.literal("interface"), ...evidence, value: api }),
  z.strictObject({ kind: z.literal("variant"), ...evidence, interface: parentId, value: api.shape.variants.element }),
  z.strictObject({ kind: z.literal("dimension"), ...evidence, value: dimension }),
  z.strictObject({ kind: z.literal("dimensionValue"), ...evidence, dimension: parentId, value: dimension.shape.values.element }),
  z.strictObject({ kind: z.literal("switch"), ...evidence, value: types.switches.element }),
  z.strictObject({ kind: z.literal("flow"), ...evidence, value: types.flows.element }),
  z.strictObject({ kind: z.literal("scene"), ...evidence, value: types.scenes.element }),
])).min(1).max(100);
export const proposalInput = z.strictObject({
  setId: z.string().max(80).optional(), space: z.string().max(100).optional(),
  baseRevision: z.number().int().nonnegative().optional(), changes: changesSchema,
});
type Change = z.infer<typeof changesSchema>[number];
type Draft = z.infer<typeof proposalInput>;

function snapshotOf(set: Awaited<ReturnType<typeof getMockSet>>): Snapshot {
  return { name: set.name, sites: set.sites, repo: set.repo, content: set.content };
}

function applyChanges(base: Snapshot | null, changes: Change[], expected?: string[]) {
  let draft = base;
  const guards: string[] = [];
  for (const [i, change] of changes.entries()) {
    function guard(previous: unknown) {
      const hash = sha256(JSON.stringify(previous ?? null));
      if (expected && expected[i] !== hash) throw new HttpError(409, `changes.${i}（${change.kind}）的目标已被修改`);
      guards.push(hash);
    }
    function put<T extends {id: string}>(items: T[], value: T) {
      const index = items.findIndex(item => item.id === value.id);
      guard(items[index]);
      if (index === -1) items.push(value);
      else items[index] = value;
    }

    if (change.kind === "create") {
      if (draft || i > 0) throw new HttpError(400, `changes.${i}：只能在首项新建集`);
      guard(null);
      draft = { name: change.name, sites: change.sites, repo: change.repo, content: {
        interfaces: [], dimensions: [], switches: [], flows: [], scenes: [],
      } };
      continue;
    }
    if (!draft) throw new HttpError(400, "changes.0：请指定已有集，或先用 create 新建");
    const content = draft.content;
    switch (change.kind) {
      case "sites": guard(draft.sites); draft.sites = change.sites; break;
      case "interface": put(content.interfaces, { ...change.value, from: change.from }); break;
      case "scene": put(content.scenes, { ...change.value, from: change.from }); break;
      case "variant": {
        const item = content.interfaces.find(v => v.id === change.interface);
        if (!item) throw new HttpError(400, `changes.${i}.interface：找不到接口 ${change.interface}`);
        put(item.variants, { ...change.value, from: change.from });
        break;
      }
      case "dimensionValue": {
        const item = content.dimensions.find(v => v.id === change.dimension);
        if (!item) throw new HttpError(400, `changes.${i}.dimension：找不到维度 ${change.dimension}`);
        put(item.values, { ...change.value, from: change.from });
        break;
      }
      case "dimension": put(content.dimensions, change.value); break;
      case "switch": put(content.switches, change.value); break;
      case "flow": put(content.flows, change.value); break;
    }
  }
  return { result: parseMock(snapshotSchema, draft), guards };
}

async function publish(app: App, setId: string, proposalId: string, space: string, runId: string | null, conversationId: string | null) {
  await app.emit({ type: "changed", entity: "mock-proposal", id: setId, proposalId, spaceId: space, runId, conversationId });
}

/** Work conversations belong to the Mock dialogue that opened them. Follow primary keys, at most 32 levels. */
async function proposalConversation(app: App, conversationId: string | null) {
  if (!conversationId) return null;
  return (await one<{ id: string }>(app.db, `with recursive parents(id,parent_id,channel,depth) as (
    select id,parent_id,channel,0 from conversations where id=?
    union all select c.id,c.parent_id,c.channel,p.depth+1 from parents p join conversations c on c.id=p.parent_id where p.depth<31
  ) select id from parents where channel='mock-assist' order by depth limit 1`, conversationId))?.id ?? conversationId;
}

export async function proposeMockChange(app: App, input: Draft, space: string, runId: string | null, conversationId: string | null) {
  conversationId = await proposalConversation(app, conversationId);
  const changes = parseMock(changesSchema, input.changes);
  const id = newId("mp");
  const setId = input.setId ?? newId("ms");
  const baseRevision = await tx(app.db, async () => {
    const set = input.setId ? await getMockSet(app, setId) : null;
    if (set && set.space !== space) throw new HttpError(403, "集不在指定空间");
    const revision = set?.revision ?? 0;
    if (input.baseRevision !== undefined && input.baseRevision !== revision) throw new MockConflict(revision);
    // Keep the submitted operations immutable when a later operation edits an earlier value.
    const { result, guards } = applyChanges(set && snapshotOf(set), structuredClone(changes));
    await siteRepository(app, await getSpace(app, space), result.repo);
    await run(app.db, `insert into mock_proposals(id,set_id,space_id,base_revision,changes,guards,result,run_id,conversation_id,created_at)
      values(?,?,?,?,?,?,?,?,?,?)`, id, setId, space, revision, JSON.stringify(changes), JSON.stringify(guards),
      JSON.stringify(result), runId, conversationId, now());
    return revision;
  });
  await publish(app, setId, id, space, runId, conversationId);
  return { id, setId, space, baseRevision, status: "pending", conversationId };
}

type Meta = { id: string; setId: string; baseRevision: number; status: string; runId: string | null; conversationId: string | null; createdAt: string };
const metaColumns = "id,set_id setId,base_revision baseRevision,status,run_id runId,conversation_id conversationId,created_at createdAt";
export async function listProposals(app: App, setId: string, after = "") {
  return all<Meta>(app.db, `select ${metaColumns} from mock_proposals where set_id=? and status='pending' and id>? order by id limit 100`, setId, after);
}

/** 只取这段对话的待处理概要，空间过滤在同一条索引查询里完成。 */
export async function listConversationProposals(app: App, conversationId: string, spaces: string[] | null, setId?: string) {
  return all<Meta>(app.db, `select ${metaColumns} from mock_proposals where conversation_id=? and status='pending'
    ${setId ? "and set_id=?" : ""} ${spaces ? "and space_id in (select value from json_each(?))" : ""}
    order by id limit 100`, conversationId, ...(setId ? [setId] : []), ...(spaces ? [JSON.stringify(spaces)] : []));
}

async function proposalRow(app: App, setId: string, pid: string) {
  const row = await one<Meta & { space: string; changes: string; guards: string; result: string }>(app.db,
    `select ${metaColumns},space_id space,changes,guards,result from mock_proposals where id=? and set_id=?`, pid, setId);
  if (!row) throw new HttpError(404, "提议不存在");
  return row;
}
export async function previewProposal(app: App, setId: string, pid: string) {
  const { guards, changes, result, ...meta } = await proposalRow(app, setId, pid);
  return { ...meta, changes: JSON.parse(changes) as Change[], result: JSON.parse(result) as Snapshot };
}

/** The same space visibility and capability as the dedicated HTTP decision routes. */
export async function authorizeMockProposal(app: App, space: string, user: string, edit = false) {
  const spaces = await accessibleSpaces(app, user);
  if (spaces && !spaces.includes(space)) throw new HttpError(404, "提议不存在");
  if (edit && !await can(app, user, "sources.edit", space)) throw new HttpError(403, "你不能决定这个空间的 Mock 提议");
}

export async function decideProposal(app: App, setId: string, pid: string, user: string, accept: boolean) {
  const outcome = await tx(app.db, async () => {
    const row = await proposalRow(app, setId, pid);
    await authorizeMockProposal(app, row.space, user, true);
    if (row.status !== "pending") throw new HttpError(409, "提议已处理");
    let revision: number | undefined;
    if (accept) {
      if (row.baseRevision) {
        const deleted = await one<{ revision: number }>(app.db, "select revision from mock_sets where id=? and status='deleted'", setId);
        if (deleted) throw new MockConflict(deleted.revision, "集已删除");
      }
      const set = row.baseRevision ? await getMockSet(app, setId) : null;
      const latest = set?.revision ?? 0;
      const changes: Change[] = JSON.parse(row.changes);
      let result: Snapshot = JSON.parse(row.result);
      if (set && latest !== row.baseRevision) {
        try { result = applyChanges(snapshotOf(set), changes, JSON.parse(row.guards)).result; }
        catch (error) {
          if (error instanceof HttpError) throw new MockConflict(latest, error.message);
          throw error;
        }
      }
      revision = (await saveMockSet(app, result, { id: setId, space: row.space, baseRevision: latest, user,
        note: changes[0].reason, conversationId: row.conversationId })).revision;
    }
    const status = accept ? "accepted" : "rejected";
    await run(app.db, "update mock_proposals set status=? where id=?", status, pid);
    return { id: pid, setId, space: row.space, runId: row.runId, conversationId: row.conversationId, status, revision };
  });
  if (accept) await publishMockSet(app, setId, outcome.space);
  await publish(app, setId, pid, outcome.space, outcome.runId, outcome.conversationId);
  return outcome;
}
