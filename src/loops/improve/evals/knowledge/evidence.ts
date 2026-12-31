import type { App } from "../../../../core/app.ts";
import { all, dbTurn, one } from "../../../../core/db.ts";
import { seqMap } from "../../../../core/seq.ts";
import { HttpError, json, sha256, sliceLines } from "../../../../core/util.ts";
import { reuseNotice } from "../../../../context/sources/products/links.ts";
import { notesOf } from "../../../../context/sources/intake/attention.ts";
import { sourceText } from "../../../../context/sources/store.ts";
import { entryResolver } from "../../../../context/sources/shared/access.ts";
import { can, canReadRun, requirePerm } from "../../../../kernel/identity/permissions.ts";
import { runSpaceLimit, runSubjects } from "../../../../kernel/identity/run-subjects.ts";
import { closedClassOf } from "../../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../../kernel/modules/context-state.ts";
import { privatelyHeld } from "../../../../kernel/identity/visibility/private.ts";
import { sourceVisible, sourceVisibleViaEntry } from "../../../../kernel/identity/visibility.ts";
import type { EvalCase } from "../cases.ts";
import { references, type Criteria, type Reference } from "./score.ts";

/** Never duplicate the answer, excerpts or a recording in the independent key. */
export type Stamp = {
  space: string; revision: string; anchor: string; work: boolean; ignored: boolean; notice?: string;
  /** Identifies two entries for the same object without revealing an inaccessible original id. */
  object: string;
};
export type Evidence = Stamp & { title: string; returnedRevision?: string; updatedAt?: string };
export class Unavailable extends HttpError {
  constructor(publicReason: "revision" | "access" = "access") {
    super(publicReason === "access" ? 404 : 409, publicReason === "access"
      ? "原题或依据不可用，请核对阅读范围" : "依据已改变，请重新打开核实后再保存");
  }
}

export async function questionScope(app: App, c: EvalCase, turn: string) {
  await requirePerm(app, c.userId, "improve.cases.edit");
  if (turn !== c.baseRunId && !c.turns.some(t => t.runId === turn) || !turn || !await canReadRun(app, c.userId, turn))
    throw new Unavailable();
  const { identityId, beneficiaryId } = await runSubjects(app, turn);
  if (identityId !== c.userId || beneficiaryId !== c.userId) throw new Unavailable();
  const limit = await runSpaceLimit(app, turn);
  return (limit ?? (await all<{ id: string }>(app.db, "select id from spaces")).map(s => s.id)).sort();
}

/** Visible in both the original question's scope and today's. A check-only title is insufficient. */
async function resolveReference(app: App, userId: string, spaces: readonly string[], ref: Reference) {
  if (!contextActive(ref.kind === "source" ? "sources" : ref.kind === "page" ? "pages" : "memory")) throw new Unavailable();
  const entry = ref.kind === "source" ? await entryResolver(app)(ref.id) : null;
  const id = entry?.originalId ?? ref.id;
  if (!entry && (await privatelyHeld(app, ref.kind, [id])).size) throw new Unavailable();
  const row: { space: string; hash: string; title: string; at: string; kind?: string; uri?: string; slug?: string; meta?: string; attention?: string | null } | undefined = ref.kind === "source"
    ? await one<{ space: string; hash: string; title: string; at: string; kind: string; uri: string; meta: string; attention: string | null }>(app.db,
      "select space_id as space,hash,title,updated_at as at,kind,uri,meta,attention from sources where id=? and deleted_at is null", id)
    : ref.kind === "page"
      ? await one<{ space: string; hash: string; title: string; at: string; kind: string; slug: string }>(app.db,
        "select space_id as space,hash,title,updated_at as at,kind,slug from pages where id=?", id)
      : await one<{ space: string; hash: string; title: string; at: string }>(app.db,
        "select space_id as space,content as hash,subject as title,updated_at as at from memories where id=? and status='active'", id);
  const space = entry?.entrySpaceId ?? row?.space;
  if (!space || !row || !spaces.includes(space) || !await can(app, userId, "space.read", space) ||
      !await can(app, userId, ref.kind === "source" ? "sources.view" : ref.kind === "page" ? "wiki.view" : "memories.view", space))
    throw new Unavailable();
  if ("uri" in row && closedClassOf("sources", row) ||
      "slug" in row && closedClassOf("pages", row)) throw new Unavailable();
  if (ref.kind === "source" && (entry ? await sourceVisibleViaEntry(app, userId, id, space)
    : await sourceVisible(app, userId, id)) !== true) throw new Unavailable();
  const object = sha256(JSON.stringify([ref.kind, id]));
  const revision = sha256(JSON.stringify([object, space, row.at, row.hash]));
  let anchor = revision;
  if (ref.from && ref.to) {
    const lines = (await sourceText(app, id)).split("\n");
    if (ref.to > lines.length) throw new Unavailable("revision");
    anchor = sha256(lines.slice(ref.from - 1, ref.to).join("\n"));
  }
  // A shared entry grants access to the text, not annotations from the original space.
  const notice = !entry && ref.kind === "source" && row.kind
    ? await reuseNotice(app, { id, kind: row.kind, meta: json(row.meta ?? "{}", {}) },
      (await notesOf(app, [id])).get(id), ref.from, ref.to)
    : undefined;
  return { id, evidence: { title: row.title, ...(notice && { notice }), space, revision, anchor, object,
    ...(!entry && ref.kind === "source" && { returnedRevision: sha256(JSON.stringify([id, row.hash])), updatedAt: row.at }), work: "kind" in row && row.kind === "work",
    ignored: "attention" in row && row.attention === "ignore" } };
}

export async function inspectReference(app: App, userId: string, spaces: readonly string[], ref: Reference): Promise<Evidence> {
  return (await resolveReference(app, userId, spaces, ref)).evidence;
}

export function requireIndependentEvidence(evidence: Evidence) {
  if (evidence.ignored) throw new HttpError(409, "过程记录请交给人工单独核实");
  if (evidence.notice) throw new HttpError(409, "这份依据需要人工核实");
}

/** Only open the original resolved by this permission check. Never resolve the share a second time. */
export function openEvidence(app: App, userId: string, spaces: readonly string[], ref: Reference) {
  return dbTurn(async () => {
    const { id, evidence } = await resolveReference(app, userId, spaces, ref);
    requireIndependentEvidence(evidence);
    if (ref.kind === "source") {
      if (!ref.from || !ref.to || ref.to - ref.from >= 80) throw new HttpError(400, "材料请指定不超过 80 行的依据");
      return { evidence, text: sliceLines(await sourceText(app, id), ref.from, ref.to) };
    }
    const text = ref.kind === "page"
      ? (await one<{ body: string }>(app.db, "select body from pages where id=?", id))?.body
      : (await one<{ content: string }>(app.db, "select content from memories where id=? and status='active'", id))?.content;
    return { evidence, text };
  });
}

export const inspectAll = (app: App, userId: string, spaces: string[], key: Criteria) =>
  seqMap(references(key), ref => inspectReference(app, userId, spaces, ref));
export const stamps = (seen: Evidence[]): Stamp[] => seen.map(({ title: _title, returnedRevision: _returned, updatedAt: _at, ...stamp }) => stamp);
export function sameEvidence(before: Stamp[], after: Stamp[]) {
  return before.length === after.length && before.every((r, i) => r.revision === after[i].revision &&
    r.notice === after[i].notice && r.ignored === after[i].ignored && r.anchor === after[i].anchor && r.object === after[i].object && r.space === after[i].space);
}
