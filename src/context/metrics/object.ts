import { seqMap } from "../../core/seq.ts";
import { sha256 } from "../../core/util.ts";
import { closedClassOf } from "../../kernel/modules/context-classes.ts";
import { missingObject, type ObjectReader } from "../../kernel/modules/context-objects.ts";
import { readableSourceIdsFor, spacesWithCapabilityFor } from "../../kernel/identity/visibility/readers.ts";
import { notesOf, notesOn } from "../sources/intake/attention.ts";
import { sourceFlags } from "../sources/guard.ts";
import { getSource, sourceText } from "../sources/store.ts";
import { workRevision } from "../sources/work.ts";
import { isDefinitionPath, readableDefinitions } from "./definitions.ts";
import { definitionFields } from "./fields.ts";
import { evidenceState } from "./definition/review.ts";
import { definitionKey, matching, tableName } from "./identity.ts";

/** An exact reference may point to an old file with an unresolved name. A name alone cannot select that file. */
export const definitionReader: ObjectReader = {
  async read({ app, readers, spaces, fields, query: { where, key } }) {
    let ids: string[], candidates = false;
    if (where.name !== undefined) {
      const list = await readableDefinitions(app, spaces ? [...spaces] : null, readers);
      const matches = matching(list.filter(d => !!d.table), where.name);
      const name = tableName(where.name);
      candidates = !name || matches.length !== 1 || matches[0].table?.name !== name;
      ids = matches.map(d => d.id);
    } else {
      if (!/^src:[\w-]+$/.test(where.ref)) return missingObject();
      ids = [where.ref.slice(4)];
    }
    if (!ids.length) return missingObject();
    const allowed = await spacesWithCapabilityFor(app, readers, "sources.view");
    const visible = await readableSourceIdsFor(app, readers, ids.slice(0, 12));
    const notes = await notesOf(app, [...visible]);
    const records = (await seqMap([...visible], async id => {
      const source = await getSource(app, id);
      if (source.id !== id || source.deletedAt || source.kind !== "work" || !isDefinitionPath(source.uri) ||
          closedClassOf("sources", source) || (allowed && !allowed.includes(source.spaceId)) || (spaces && !spaces.includes(source.spaceId))) return [];
      const text = await sourceText(app, id);
      const values = definitionFields(id, source.uri, text, true);
      const proof = !candidates ? await evidenceState(app, source, text, readers, spaces) : undefined;
      if (!values.length) return [];
      const picked = values.filter(v => fields.includes(v.field) && (!candidates || ["title", "table", "alias"].includes(v.field))
        && (!key || !v.key || definitionKey(key) === definitionKey(v.key)));
      const flags = await sourceFlags(app, id);
      const omitted = source.level?.level === "ignore" || source.attention === "ignore";
      const shown = picked.filter(v => {
        const n = Number(/#L(\d+)/.exec(v.evidence)?.[1]);
        if (proof?.excluded(n, v.field)) return false;
        if (flags.some(f => !n || f.lineStart <= n && n <= f.lineEnd)) return false;
        if (notesOn(notes.get(id), n || undefined, n || undefined).some(a => ["exclude", "outdated", "wrong"].includes(a.kind))) return false;
        return !omitted && String(v.value ?? "").length <= 1500;
      }).slice(0, 80);
      return [{ ref: "src:" + id, spaceId: source.spaceId, revision: sha256(JSON.stringify([workRevision(source), omitted, notes.get(id)?.map(n => [n.id, n.status]), flags, ...(proof?.total ? [proof.stamp] : [])])),
        updatedAt: source.updatedAt, values: shown, ...(shown.length < picked.length && { partial: true }) }];
    })).flat();
    return { status: candidates ? "candidates" : "found", records, ...(ids.length > 12 && { partial: true }) };
  },
};
