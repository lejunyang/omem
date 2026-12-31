import { seqEvery } from "../../../core/seq.ts";
import { sha256 } from "../../../core/util.ts";
import { objectItem } from "../../../context/items/object.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { missingObject, type FieldValue, type ObjectReader } from "../../../kernel/modules/context-objects.ts";
import { itemFlow, itemStages, stageLog } from "../store.ts";

export const flowReader: ObjectReader = {
  async read(input) {
    const item = await objectItem(input);
    const { app, readers, query } = input;
    if (!item || !await seqEvery(readers, user => can(app, user, "flows.view", item.spaceId))) return missingObject();
    const flow = await itemFlow(app, item.id);
    if (!flow) return missingObject();
    const rows = await itemStages(app, item.id);
    const latest = (await stageLog(app, item.id, 1))[0];
    const ref = "item:" + item.id, at = `${ref}#flow=${flow.id}&start=${flow.startedAt}&round=${flow.round}`;
    const values: FieldValue[] = [
      { field: "item", value: ref, evidence: at, state: "recorded" },
      { field: "round", value: flow.round, evidence: at, state: "recorded" },
    ];
    // A generic role, an item's owner or an earlier assignment says nothing about who holds this stage now.
    for (const stage of flow.definition.stages) {
      const key = stage.id;
      if (query.key && key !== query.key) continue;
      const row = rows.find(s => s.id === key && s.round === flow.round);
      const evidence = `${at}&stage=${key}`;
      values.push({ field: "stage", value: stage.name, key, state: "recorded", evidence });
      values.push({ field: "state", value: row?.state, key, state: row ? "recorded" : "unknown", evidence });
      let assignee = flow.endedAt ? undefined : row?.assignee || undefined;
      if (stage.acceptance) {
        const { checkedAcceptance } = await import("../engine/acceptance-check.ts");
        const { status, record: a } = await checkedAcceptance(app, item, flow, stage, row);
        if (status !== "review") assignee = undefined;
        const confirmed = a?.decidedAt ? { confirmedBy: a.reviewer, asOf: a.decidedAt } : {};
        values.push({ field: "acceptance", value: status, key, state: "recorded", evidence, ...confirmed });
        values.push({ field: "reviewer", value: a?.reviewer, key, state: a?.reviewer ? "recorded" : "unknown", evidence, confirmedBy: a?.assignedBy });
        values.push({ field: "deliverable", value: a?.version, key, state: a?.version ? "reported" : "unknown", evidence });
      }
      const assignment = assignee && row?.control.assignment;
      values.push({ field: "assignee", value: assignee, state: assignee ? "recorded" : "unknown",
        evidence: assignment ? evidence + "&assignment=" + assignment : evidence, key });
    }
    const updatedAt = [flow.startedAt, flow.endedAt, latest?.at, ...rows.map(s => s.since)].filter((s): s is string => !!s).sort().at(-1)!;
    const revision = sha256(JSON.stringify([at, flow.endedAt, latest?.id, values.filter(v => v.field === "acceptance"), flow.definition.stages.map(s => [s.id, s.name]),
      rows.map(s => [s.id, s.state, s.round, s.assignee, s.since, s.control.acceptance, s.control.assignment]).sort()]));
    return { status: "found", records: [{ ref, spaceId: item.spaceId, revision, updatedAt, values }] };
  },
};
