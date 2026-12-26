// What a flow stage sees of designs (src/loops/flows/ports/object-ports.ts): the `design` object a stage
// follows or is done on, and the stage that makes one and has tech-designer write it.
import { extend } from "../../../kernel/modules/extension-points.ts";
import { createDesign, designFeedback, designForWork, designsOfItem, getDesign } from "../store.ts";

extend("designs", "flowObjectKinds", {
  order: 40, kind: "design", label: "方案",
  find: async (app, item, lookup) => {
    const root = await lookup.latestCodeWorkRoot();
    const d = (root ? await designForWork(app, root) : null) ?? (await designsOfItem(app, item.id))[0];
    if (!d || d.userId && d.userId !== item.userId) return null;
    const done = d.status === "approved" && (await designFeedback(app, d.id)).some((f) => f.revision === d.revision && f.action === "approve" && f.by === item.userId);
    return { ref: `design:${d.id}`, title: d.title, status: d.status, done, link: `#/design/${d.id}` };
  },
});

extend("designs", "flowObjectStages", {
  kind: "design", inputKey: "designId", actor: "tech-designer",
  create: async (app, item) => (await createDesign(app, { spaceId: item.spaceId, title: item.title, origin: "own", itemId: item.id, userId: item.userId })).id,
  run: async (ctx, o) => {
    const { runDesigner } = await import("../designer.ts");
    const result = await runDesigner(ctx.app, { design: await getDesign(ctx.app, o.id), run: ctx.run, task: o.task, spaces: o.spaces, signal: ctx.signal, event: ctx.event });
    return { result, report: result.design
      ? { state: "done", note: "方案已交，等本人确认", evidence: [`design:${result.design.id}`] }
      : { state: "blocked", note: "这一段的运行结束了，没有交代结果：没有提交方案", waitingOn: "owner" } };
  },
});
