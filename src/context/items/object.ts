import { seqEvery } from "../../core/seq.ts";
import { sha256 } from "../../core/util.ts";
import { closedClassOf } from "../../kernel/modules/context-classes.ts";
import { missingObject, type ObjectInput, type ObjectReader } from "../../kernel/modules/context-objects.ts";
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
    const revision = sha256(JSON.stringify([ref, spaceId, updatedAt, title, status, owner, due]));
    return { status: "found", records: [{ ref, spaceId, updatedAt, revision,
      values: Object.entries({ title, status, owner, due }).map(([field, v]) => ({
        field, state: v ? "recorded" : "empty", value: v || undefined, evidence: ref,
      })),
    }] };
  },
};
