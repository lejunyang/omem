import type { App } from "../src/core/app.ts";
import { signedIn } from "../src/context/topics/access.ts";
import { examples, type Change } from "../src/context/topics/schema.ts";
import { previewTopic } from "../src/context/topics/preview.ts";
import { proposeTopic } from "../src/context/topics/proposal.ts";
import { previewFacts, type FactChange } from "../src/context/topics/records/change.ts";
import { proposeFacts } from "../src/context/topics/records/proposal.ts";
import { decideProposal } from "../src/kernel/proposals/service.ts";
import { upsertSource } from "../src/context/sources/store.ts";
import { upsertItem } from "../src/context/items/store.ts";
import { previewWatch } from "../src/context/topics/maintenance/policy.ts";
import { offerWatch } from "../src/context/topics/maintenance/proposal.ts";
import { sweep } from "../src/context/topics/maintenance/worker.ts";
import { current } from "../src/context/topics/store.ts";

/** All approvals stay in the disposable example database. */
export async function seedTopics(app: App) {
  const user = { userId: "owner", runId: null };
  const adopt = (p: { kind: string; id: string; version: string }) =>
    decideProposal(app, user, { id: p.id, kind: p.kind }, { action: "adopt", version: p.version });
  const save = async (input: Change) => {
    const ctx = signedIn(app, input.space, user.userId);
    const preview = await previewTopic(ctx, input);
    const response = await adopt(await proposeTopic(ctx, { ...input, seal: preview.plan.seal }, null));
    return current(ctx, response.resultRefs[0].slice(6).split("@")[0]);
  };
  const space = "personal", scope = "personal", view = signedIn(app, space, user.userId);
  const draft = { ...examples.warranty, question: "两台同型号的投影仪，哪台还在维修，分别保修到哪天？",
    columns: examples.warranty.columns.filter(c => c.field !== "records.replacement") };
  const prior = await save({ space, scope, template: "warranty" });
  const head = await save({ space, scope, topic: prior.id, base: prior.revision, draft });
  const repair = await upsertItem(app, undefined, { spaceId: space, title: "投影仪更换镜头", kind: "todo" }, "user");
  for (const [i, serial] of ["PJ-2041", "PJ-2052"].entries()) {
    const model = "便携投影仪 A", start = i ? "2025-05-16" : "2025-02-03", end = new Date(Date.now() + (i ? 3 : 5) * 86400_000).toISOString().slice(0, 10);
    const source = await upsertSource(app, { spaceId: space, kind: "note", uri: "note:projector-" + i, title: model + " · 保修凭据",
      text: ["设备编号 " + serial, "型号 " + model, "起保日期 " + start, "保修到期 " + end, ...(i ? [] : [repair.title])].join("\n") });
    const pick = (field: string, n: number, quote: string, target?: string) => ({ field, source: { ref: `src:${source.id}#L${n}-L${n}`, quote, target } });
    const change: FactChange = { space, topic: head.id, revision: head.revision, from: start,
      changes: [pick("serial", 1, serial), pick("model", 2, model), pick("since", 3, start), pick("through", 4, end),
        ...(i ? [] : [pick("repair", 5, repair.title, "item:" + repair.id)])] };
    const { seal } = await previewFacts(view, change);
    await adopt(await proposeFacts(view, { ...change, seal }, null));
  }
  const subscription = { space, topic: head.id, revision: head.revision,
    settings: { fields: ["records.through", "items.status"], review: { field: "records.through", days: 7, onlyOpenItem: true } } };
  const { seal } = await previewWatch(view, subscription);
  await adopt(await offerWatch(view, { ...subscription, seal }, null));
  await sweep(app);
  await save({ space, scope, template: "commitments" });
  await save({ space, scope, template: "guide" });
  await save({ space: "shipping", scope: "space", template: "delivery" });
}
