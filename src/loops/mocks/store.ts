import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { getSpace, siteRepository } from "../../core/spaces.ts";
import { HttpError, newId, now } from "../../core/util.ts";
import { hostCandidates, sitesSchema } from "./hosts.ts";
import { mockContentSchema } from "./schema.ts";

export function parseMock<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const r = schema.safeParse(data);
  if (!r.success) throw new HttpError(400, r.error.issues.slice(0, 12).map(i => `${i.path.join(".") || "Mock"}：${i.message}`).join("；"));
  return r.data;
}

export const snapshotSchema = z.strictObject({
  name: z.string().trim().min(1).max(160), sites: sitesSchema,
  repo: z.string().trim().min(1).max(512).nullable().default(null), content: mockContentSchema,
});
export type Snapshot = z.output<typeof snapshotSchema>;
export const revisionSchema = z.number().int().positive();
export const noteSchema = z.string().trim().min(1).max(300);

export class MockConflict extends HttpError {
  readonly revision: number;
  constructor(revision: number, reason = "集已更新，请重新读取") {
    super(409, reason, { revision });
    this.revision = revision;
  }
}

type SummaryRow = { id: string; space: string; name: string; sites: string; repo: string | null;
  revision: number; scenes: string };
type SceneSummary = Pick<Snapshot["content"]["scenes"][number], "id" | "label">;
type Row = SummaryRow & { content: string; updatedBy: string; updatedAt: string };
const summaryColumns = "id,space_id as space,name,sites,repo,revision,scenes";
function summary(row: SummaryRow) {
  return { id: row.id, space: row.space, name: row.name, sites: JSON.parse(row.sites) as Snapshot["sites"],
    repo: row.repo, revision: row.revision, scenes: JSON.parse(row.scenes) as SceneSummary[] };
}

export async function getMockSpace(app: App, id: string) {
  const row = await one<{ space: string }>(app.db, "select space_id space from mock_sets where id=? and status='active'", id);
  if (!row) throw new HttpError(404, "Mock 集不存在");
  return row.space;
}

export async function getMockSet(app: App, id: string) {
  const row = await one<Row>(app.db, `select ${summaryColumns},content,updated_by updatedBy,updated_at updatedAt
    from mock_sets where id=? and status='active'`, id);
  if (!row) throw new HttpError(404, "Mock 集不存在");
  return { ...summary(row), content: JSON.parse(row.content) as Snapshot["content"], updatedBy: row.updatedBy, updatedAt: row.updatedAt };
}

export async function listMockSets(app: App, options: { site?: string; path?: string; spaces?: string[] | null; after?: string }) {
  const where = ["status='active'", "id>?"];
  const args = [options.after ?? ""];
  if (options.site) {
    where.push(`id in (select set_id from mock_set_sites where host_pattern in (select value from json_each(?))
      and (?='' or path_prefix='/' or ?=path_prefix or instr(?,rtrim(path_prefix,'/')||'/')=1))`);
    args.push(JSON.stringify(hostCandidates(options.site)), options.path ?? "", options.path ?? "", options.path ?? "");
  }
  if (options.spaces) {
    where.push("space_id in (select value from json_each(?))");
    args.push(JSON.stringify(options.spaces));
  }
  return (await all<SummaryRow>(app.db, `select ${summaryColumns} from mock_sets where ${where.join(" and ")} order by id limit 100`, ...args)).map(summary);
}

/** The caller publishes after its outermost transaction commits (accept also changes the proposal). */
export async function publishMockSet(app: App, id: string, space: string) {
  await app.emit({ type: "changed", entity: "mock-set", id, spaceId: space });
}
export async function saveMockSet(app: App, data: Snapshot, options: {
  id?: string; space: string; baseRevision: number; user: string; note: string; conversationId?: string | null;
}) {
  const snapshot = parseMock(snapshotSchema, data);
  const { name, sites, repo, content } = snapshot;
  const { space, baseRevision, user, note } = options;
  await siteRepository(app, await getSpace(app, space), repo);
  const id = options.id ?? newId("ms");
  const at = now();
  const scenes = JSON.stringify(content.scenes.map(({ id, label }) => ({ id, label })));
  return withinTx(app.db, async () => {
    const head = await one<{ revision: number; status: string; space: string }>(app.db,
      "select revision,status,space_id space from mock_sets where id=?", id);
    if (head && (head.status !== "active" || head.space !== space) || !head && baseRevision !== 0) throw new HttpError(404, "Mock 集不存在");
    if ((head?.revision ?? 0) !== baseRevision) throw new MockConflict(head!.revision);
    const revision = baseRevision + 1;
    const values = [name, JSON.stringify(sites), repo, JSON.stringify(content), scenes, revision, user, at];
    if (head) await run(app.db, `update mock_sets set name=?,sites=?,repo=?,content=?,scenes=?,revision=?,updated_by=?,updated_at=? where id=?`, ...values, id);
    else await run(app.db, `insert into mock_sets(name,sites,repo,content,scenes,revision,updated_by,updated_at,id,created_at,space_id,conversation_id)
      values(?,?,?,?,?,?,?,?,?,?,?,?)`, ...values, id, at, space, options.conversationId ?? null);
    await run(app.db, "insert into mock_set_revisions(set_id,revision,snapshot,note,updated_by,updated_at) values(?,?,?,?,?,?)",
      id, revision, JSON.stringify(snapshot), note, user, at);
    return { id, space, revision };
  });
}

export async function mockRevisions(app: App, id: string) {
  return all<{ revision: number; note: string; updatedBy: string; updatedAt: string }>(app.db,
    "select revision,note,updated_by updatedBy,updated_at updatedAt from mock_set_revisions where set_id=? order by revision desc limit 50", id);
}

export async function revertMockSet(app: App, id: string, revision: number, baseRevision: number, user: string) {
  return withinTx(app.db, async () => {
    const space = await getMockSpace(app, id);
    const row = await one<{snapshot: string}>(app.db, "select snapshot from mock_set_revisions where set_id=? and revision=?", id, revision);
    if (!row) throw new HttpError(404, "找不到这一版 Mock 集");
    return saveMockSet(app, JSON.parse(row.snapshot), { id, space, baseRevision, user, note: `恢复第 ${revision} 版` });
  });
}

export async function deleteMockSet(app: App, id: string, user: string) {
  const result = await one<{ space: string }>(app.db, `update mock_sets set status='deleted',updated_by=?,updated_at=?
    where id=? and status='active' returning space_id space`, user, now(), id);
  if (!result) throw new HttpError(404, "Mock 集不存在");
  await publishMockSet(app, id, result.space);
}
