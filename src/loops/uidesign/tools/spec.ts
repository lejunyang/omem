import { moduleDef } from "../../../kernel/tools/registry.ts";
import { z } from "zod";
import { space, runThread } from "../../../kernel/tools/scope.ts";
import { all } from "../../../core/db.ts";
import { spaceSpecs, pickSpaceSpec, specNameFor, scopeText, specExists, readSpec } from "../spec.ts";
import { specText } from "../spec-text.ts";
import { specProposalInput, proposeSpecChange } from "../spec-proposals.ts";

const def = moduleDef("uidesign");

// Design specs (docs/v2/loops/ui-design.md §4, loops/uidesign/spec.ts): read the space's spec, propose a change to it.
def({
  name: "uidesign_spec",
  description: "读这个空间的界面设计规范（已合并继承）。part：summary（默认：token 档位、组件和自有块的名字、页面模式和它们的状态、开着的规则）、tokens、components（name 按名字筛）、pattern:<id>、rules（规则、例外、容差）、readme（范围、主题、软规则）。仓库空间没设时用所属业务空间的规范。空间按目录或页面用几份规范（比如 PC 端和移动端各一份）时，summary 先列出这几份和各自管的范围，再给默认那份；用 spec（规范名）或 for（一个文件路径或页面地址）读其中一份。",
  schema: z.strictObject({
    part: z.string().max(100).optional().describe("summary | tokens | components | pattern:<id> | rules | readme"),
    space: z.string().max(100).optional().describe("默认当前空间"),
    name: z.string().max(100).optional().describe("part=components 时按组件名或 Figma 名筛"),
    spec: z.string().max(64).optional().describe("读这个空间能用的哪一份（规范名），默认按 for 选，再没有就是默认那份"),
    for: z.string().max(2000).optional().describe("按这个位置选规范：仓库里的文件路径（如 wap/src/pages/refund.vue），或页面地址（https://… 或 /m/…）"),
  }),
  handler: async (ctx, a) => {
    const id = await space(ctx, a.space);
    const all = await spaceSpecs(ctx.app, id);
    if (!all.length) return `这个空间还没有设计规范（空间 ${id} 的设置 uidesign.spec 和 uidesign.specs 都没有指定，所属的业务空间也没有）。`;
    const at = a.for?.trim();
    const which = a.spec?.trim()
      ? await pickSpaceSpec(ctx.app, id, a.spec)
      : at
        ? await (async () => {
          const c = await specNameFor(ctx.app, id, /^https?:\/\//i.test(at) || at.startsWith("/") ? { page: at } : { file: at });
          return c ? all.find((s) => s.name === c.name && (c.scope ? !s.default : s.default)) ?? null : null;
        })()
        : all.find((s) => s.default) ?? null;
    const listed = all.length > 1 || !all[0].default
      ? `这个空间能用 ${all.length} 份设计规范（靠前的先中，都不中用默认那份）：\n${all.map((s) => `- ${s.name}：${scopeText(s)}`).join("\n")}\n用 spec 或 for 读其中一份。`
      : "";
    if (!which) return [listed, at ? `${at} 没有对应的设计规范。` : "这个空间没有默认的那份规范。"].filter(Boolean).join("\n\n");
    if (!specExists(ctx.app, which.name)) return [listed, `空间 ${which.from} 的设置指定了设计规范 ${which.name}，但知识库里还没有这份规范（library/_uidesign/${which.name}/）。`].filter(Boolean).join("\n\n");
    const part = a.part ?? "summary";
    const text = specText(readSpec(ctx.app, which.name), part, { from: which.from, name: a.name });
    // The list only goes with the summary asked without a choice: a part of one spec is that spec alone.
    return listed && part === "summary" && !a.spec && !at ? `${listed}\n\n下面是默认那份：\n\n${text}` : text;
  },
});

def({
  name: "uidesign_spec_propose", write: true, schema: specProposalInput,
  description: "提议改这个空间的设计规范（不会直接改）：change.kind 是 component（组件对照）、custom-block（项目自有的块）、override（某组件允许的样式覆盖）、exception（规则例外）、pattern（页面模式）、rule（规则开关和参数）或 token（path 如 color.primary、space）。每条带 reason 和 evidence（材料引用）。有“改设计规范”权限的人接受后才写进规范文件并提交。",
  handler: async (ctx, a) => {
    const id = await space(ctx, a.space);
    const p = await proposeSpecChange(ctx.app, { space: id, spec: a.spec, change: a.change }, { userId: ctx.userId, runId: ctx.runId, conversationId: await runThread(ctx) });
    return `已记下提议 ${p.id}：规范 ${p.spec} 的 ${p.file}（${p.target}）。等有“改设计规范”权限的人接受后才生效。`;
  },
});
