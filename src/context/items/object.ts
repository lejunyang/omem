import { seqEvery } from "../../core/seq.ts";
import { sha256 } from "../../core/util.ts";
import { closedClassOf } from "../../kernel/modules/context-classes.ts";
import { missingObject, type FieldValue, type ObjectInput, type ObjectReader } from "../../kernel/modules/context-objects.ts";
import { itemAccess } from "./access.ts";
import { findItem } from "./store.ts";

export async function objectItem({ app, readers, spaces, query }: ObjectInput) {
  if (!query.where.ref?.startsWith("item:")) return;
  const item = await findItem(app, query.where.ref.slice(5));
  if (!item || closedClassOf("items", item) || (spaces && !spaces.includes(item.spaceId))) return;
  if (!await seqEvery(readers, reader => itemAccess(app, reader, item, "read"))) return;
  return item;
}

export const itemReader: ObjectReader = {
  async read(input) {
    const item = await objectItem(input);
    if (!item) return missingObject();
    const ref = "item:" + item.id;
    const { title, status, userId: owner, dueAt: due, updatedAt, spaceId } = item;
    const values: FieldValue[] = Object.entries({ title, status, owner, due }).map(([field, v]) => ({
      field, state: v ? "recorded" : "empty", value: v || undefined, evidence: ref,
    }));
    const revisions: string[] = [];
    const personal = ["promiser", "promise", "review", "promiseState"];
    if (input.readers.length === 1 && input.readers[0] === owner && input.fields.some(f => personal.includes(f))) {
      const { currentCommitments } = await import("./commitments/store.ts");
      const current = await currentCommitments(input.app, item, owner);
      for (const r of current) {
        revisions.push(r.version);
        if (input.query.key && input.query.key !== r.id) continue;
        const proof = { key: r.id, evidence: ref + "#change=" + r.id, confirmedBy: owner, asOf: r.confirmedAt };
        values.push(
          { ...proof, field: "promiser", state: "recorded", value: r.member },
          { ...proof, field: "promise", state: "reported", value: r.promised },
          { ...proof, field: "review", state: r.checkAt ? "recorded" : "empty", value: r.checkAt ?? undefined },
          { ...proof, field: "promiseState", state: "recorded", value: r.state, asOf: r.reviewedAt ?? r.confirmedAt },
        );
      }
      if (!current.length && !input.query.key)
        for (const field of personal) values.push({ field, state: "empty", evidence: ref });
    }
    const revision = sha256(JSON.stringify([ref, spaceId, updatedAt, title, status, owner, due, ...revisions]));
    return { status: "found", records: [{ ref, spaceId, updatedAt, revision, values }] };
  },
};
