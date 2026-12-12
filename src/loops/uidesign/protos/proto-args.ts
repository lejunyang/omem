/** The arguments of the prototype tools (loops/uidesign/protos/index.ts), kept apart so the tool table can load them early. */
import { z } from "zod";

const sceneName = z.string().trim().min(1).max(80).regex(/^[^\s?&#/]+$/, "场景名里不要有空格和 ? & # /");
export const snapshotArgs = z.object({
  note: z.string().trim().min(1).max(3000).describe("这一版改了什么、还差什么；最后一版写做了什么和没做什么"),
  scenes: z.array(z.object({
    name: sceneName.describe("场景名：放进地址里选场景的那个值（原型约定的 sceneParam 里的 {scene}）"),
    title: z.string().trim().max(80).optional().describe("给人看的名字，如“审核中可撤回”"),
    path: z.string().trim().min(1).max(500).describe("页面在应用里的路径，如 /refund/detail/1（不含预览的基础路径）；并排做几种做法时把切做法的参数带上，如 /refund/detail/1?variant=b"),
    option: z.string().trim().min(1).max(40).optional().describe("并排做几种做法时：这个场景演示的是哪一种（任务里那种做法的名字，原样写）。只做一种时不写"),
    value: sceneName.optional().describe("放进地址里选场景的值和 name 不一样时写（几种做法共用一个 Mock 场景：name 各起各的，value 写那个共用的场景）"),
  })).min(1).max(20).describe("这一版的场景：每个状态一个；并排做几种做法时每种做法的每个状态各一个"),
});
export type SnapshotArgs = z.infer<typeof snapshotArgs>;

export const handoffArgs = z.object({
  done: z.string().trim().min(1).max(4000).describe("做了什么：页面、组件、状态"),
  not_done: z.string().trim().max(4000).optional().describe("没做的、留给开发的"),
  apis: z.array(z.object({
    name: z.string().trim().max(80).optional(),
    method: z.string().trim().max(10).optional(),
    path: z.string().trim().min(1).max(300),
    request: z.string().trim().max(2000).optional().describe("请求的样子"),
    response: z.string().trim().max(4000).optional().describe("返回的样子"),
    note: z.string().trim().max(500).optional(),
  })).max(30).optional().describe("原型假设的接口"),
  deviations: z.array(z.string().trim().min(1).max(500)).max(20).optional().describe("和原始需求不一致的决定，每条写为什么"),
  note: z.string().trim().max(2000).optional(),
});
export type HandoffArgs = z.infer<typeof handoffArgs>;
