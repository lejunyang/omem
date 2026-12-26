import { moduleDef } from "../../../kernel/tools/registry.ts";
import { siteQuerySchema } from "../hosts.ts";
import { z } from "zod";
import { listMockSets, getMockSpace, getMockSet } from "../store.ts";
import { space, writeSpace, runThread } from "../../../kernel/tools/scope.ts";
import { HttpError } from "../../../core/util.ts";
import { proposalInput, proposeMockChange } from "../proposals.ts";

const def = moduleDef("mocks");

def({
  name: "list_mock_sets", write: false, description: "按空间或站点查 Mock 集的场景概要。每页最多 100 项，用上一页最后的 id 传 after。",
  schema: siteQuerySchema.extend({ space: z.string().max(100).optional() }),
  handler: async (ctx, a) => JSON.stringify(await listMockSets(ctx.app, {
    ...a, spaces: a.space ? [await space(ctx, a.space)] : ctx.spaces,
  })),
});

def({
  name: "read_mock_set", write: false, description: "读取 Mock 集、其中一个接口（含变体）或一个场景。",
  schema: z.strictObject({ id: z.string().max(80), interface: z.string().max(80).optional(), scene: z.string().max(80).optional() })
    .refine(a => !(a.interface && a.scene), "一次选接口或场景中的一种"),
  handler: async (ctx, a) => {
    await space(ctx, await getMockSpace(ctx.app, a.id));
    const set = await getMockSet(ctx.app, a.id);
    if (!a.interface && !a.scene) return JSON.stringify(set);
    const value = a.interface ? set.content.interfaces.find(v => v.id === a.interface) : set.content.scenes.find(v => v.id === a.scene);
    if (!value) throw new HttpError(404, "集里找不到指定的接口或场景");
    return JSON.stringify({ id: set.id, revision: set.revision, value });
  },
});

def({
  name: "propose_mock_change", write: true, schema: proposalInput,
  description: "按顺序试套一组有出处和理由的小改动，交给用户预览和接受。新建集从 create 开始，其余条目按 id 添加或替换。",
  handler: async (ctx, a) => {
    const target = await writeSpace(ctx, a.setId ? await getMockSpace(ctx.app, a.setId) : a.space, "sources.edit");
    if (a.space && a.space !== target) throw new HttpError(400, "集不在指定空间");
    return JSON.stringify(await proposeMockChange(ctx.app, a, target, ctx.runId, await runThread(ctx)));
  },
});
