import { seqFilter } from "../../../core/seq.ts";
import { beneficiaryFor } from "../../../kernel/identity/run-subjects.ts";
import { z } from "zod";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { requireItem } from "../access.ts";
import { inScope, space, canRead, writeSpace } from "../../../kernel/tools/scope.ts";
import { HttpError, localStamp } from "../../../core/util.ts";
import { def } from "../../../kernel/tools/registry.ts";

export async function itemFor(ctx: ToolContext, id: string) {
  const userId = beneficiaryFor(ctx);
  const item = await requireItem(ctx.app, id, userId, "write");
  await inScope(ctx, item.spaceId, "事项", "items.edit");
  if (item.userId !== userId) throw new HttpError(403, "不能使用他人的事项");
  return item.id;
}

// ---------------------------------------------------------------- requirements (items/requirements.ts)

const reqFields = {
  title: z.string().max(200).optional(),
  body: z.string().max(8000).optional().describe("需求怎么说：规则、口径、边界，带 [文字](src:<材料id>#L起-L止) 引用"),
  acceptance: z.string().max(4000).optional().describe("怎样算做到了（验收说明）"),
  refs: z.array(z.string().max(300)).max(30).optional().describe("依据：src:<材料id>#L起-L止、mem:<id>"),
  tests: z.array(z.object({ file: z.string().max(300).optional(), name: z.string().max(300).optional() })).max(20).optional().describe("测试点对应的测试（文件、用例名）；只对测试点有效"),
  kind: z.enum(["system", "module", "page", "feature", "test"]).optional().describe("system 系统 / module 模块 / page 页面 / feature 功能（需求点）/ test 测试点（只能在功能或测试点下）"),
};

export function registerRequirementReadTools() {
  def({
    name: "req_tree",
    write: false,
    description: "看一个空间的需求树（系统 → 模块 → 页面 → 功能，功能下挂测试点）：每行一个节点，带固定 id、类型、是否待本人确认、最近一次评审的状态。under 只看某个节点以下；tests=false 不列测试点。",
    schema: z.object({
      space: z.string().optional(),
      under: z.string().optional().describe("节点 id"),
      depth: z.number().int().min(1).max(10).optional(),
      tests: z.boolean().optional(),
      removed: z.boolean().optional().describe("也列出删除、移除的节点"),
    }),
    handler: async (ctx, a) => {
      const { reqTree, reqStatuses, getReq, REQ_KIND_LABEL } = await import("../work/requirements.ts");
      const spaceId = a.under ? await space(ctx, (await getReq(ctx.app, a.under)).spaceId) : await space(ctx, a.space);
      const nodes = await reqTree(ctx.app, spaceId, { under: a.under, depth: a.depth, tests: a.tests, removed: a.removed });
      if (!nodes.length) return `空间 ${spaceId} 还没有需求树。用 save_requirements 建：先系统 / 模块 / 页面，再在下面加功能和测试点。`;
      const states = await reqStatuses(ctx.app, nodes.map((n) => n.id));
      const label: Record<string, string> = { done: "已实现", partial: "部分实现", missing: "没实现", extra: "需求外" };
      return `空间 ${spaceId} 的需求树：\n` + nodes.map((n) => {
        const st = states.get(n.id);
        const tags = [n.status !== "active" ? (n.status === "removed" ? "已移除" : "已删除") : "", !n.confirmed ? "待确认" : "", st ? `${label[st.status] ?? st.status}（${st.runId} 第 ${st.round} 轮）` : ""].filter(Boolean).join("，");
        return `${"  ".repeat(n.depth)}- [${REQ_KIND_LABEL[n.kind]} ${n.id}] ${n.title}${tags ? `（${tags}）` : ""}`;
      }).join("\n");
    },
  });

  def({
    name: "req_read",
    write: false,
    description: "读一个需求点：所在路径、需求原文、验收、依据、测试点、关联的其他需求点（可以在别的业务空间）、每次修改的时间线（更正 / 业务变更及原因）、最近一次评审里的实现状态和代码位置。",
    schema: z.object({ id: z.string().describe("需求点 id（q…，或 req:q…）") }),
    handler: async (ctx, a) => {
      const { reqDetail, REQ_KIND_LABEL, REQ_CHANGE_LABEL } = await import("../work/requirements.ts");
      const d = await reqDetail(ctx.app, a.id);
      await space(ctx, d.node.spaceId);
      const n = d.node;
      const links = await seqFilter(d.links, async link => !link.other || await canRead(ctx, link.other.spaceId));
      return [
        `# [${REQ_KIND_LABEL[n.kind]} ${n.id}] ${n.title}${n.status !== "active" ? `（${n.status === "removed" ? "已移除" : "已删除"}）` : ""}${n.confirmed ? "" : "（待本人确认）"}`,
        `空间 ${n.spaceId} · 路径：${d.path.map((p) => p.title).join(" / ")} · 第 ${n.version} 版`,
        n.body ? `## 需求\n\n${n.body}` : "",
        n.acceptance ? `## 验收\n\n${n.acceptance}` : "",
        n.refs.length ? `依据：${n.refs.join(" ")}` : "",
        n.tests.length ? `对应测试：${n.tests.map((t) => [t.file, t.name].filter(Boolean).join(" › ")).join("；")}` : "",
        d.children.length ? `## 下级\n\n${d.children.map((c) => `- [${REQ_KIND_LABEL[c.kind]} ${c.id}] ${c.title}`).join("\n")}` : "",
        links.length ? `## 关联\n\n${links.map((l) => `- ${l.direction === "out" ? "→" : "←"} ${l.other ? `${l.other.id}「${l.other.title}」（空间 ${l.other.spaceId}）` : "（已不存在）"}${l.note ? `：${l.note}` : ""}`).join("\n")}` : "",
        d.state ? `## 最近一次评审\n\n${d.state.runId} 第 ${d.state.round} 轮：${d.state.status}${d.state.locations.length ? `；位置：${d.state.locations.map((l) => `${l.file}${l.start ? `:${l.start}${l.end ? `-${l.end}` : ""}` : ""}`).join("、")}` : ""}${d.state.note ? `；${d.state.note}` : ""}` : "",
        `## 时间线\n\n${d.versions.map((v) => `- ${localStamp(v.at, ctx.app.config.timezone)} 第 ${v.version} 版 ${REQ_CHANGE_LABEL[v.change]}（${v.by}）${v.reason ? `：${v.reason}` : ""}${v.sourceRefs.length ? ` ${v.sourceRefs.join(" ")}` : ""}`).join("\n")}`,
      ].filter(Boolean).join("\n\n");
    },
  });
}

export function registerSaveRequirementsTool() {
  def({
    name: "save_requirements",
    description:
      "修改需求树（一次一批，原子执行）。op：add 新建（parent 上级 id；同批里可用 key 起名，后面用 \"$key\" 引用）、edit 修改、delete 删除、restore 恢复、link / unlink 关联别的需求点（可以跨业务空间，跨业务的需求互相引用，不要复制一份）。改动分两种，必须选：change: \"correct\"（写错了、拆错了，没有业务含义）或 \"change\"（业务规则变了，要写 reason 和 source_refs，留给以后决策时回溯）。Agent 写的节点标为待本人确认。",
    write: true,
    schema: z.object({
      space: z.string().optional().describe("新建顶层节点所在的空间，默认当前空间"),
      ops: z.array(z.object({
        op: z.enum(["add", "edit", "delete", "restore", "link", "unlink"]),
        id: z.string().optional().describe("edit / delete / restore / link / unlink：节点 id 或 $key"),
        key: z.string().max(40).optional().describe("add：给新节点起个临时名，同批后面的 parent / id / to 用 $key"),
        parent: z.string().nullable().optional().describe("add：上级 id（不填为顶层）；edit：挪到这个上级下面（null 挪到顶层）"),
        after: z.string().optional().describe("add：排在同级的哪个节点后面"),
        to: z.string().optional().describe("link / unlink：另一个需求点 id（可以在别的空间）"),
        note: z.string().max(500).optional().describe("link：关系说明（如“下单时校验对方的资质状态”）"),
        change: z.enum(["correct", "change"]).optional().describe("edit / delete 必填：correct 更正（写错了）/ change 业务变更"),
        reason: z.string().max(1000).optional().describe("change 时必填：业务为什么变"),
        source_refs: z.array(z.string().max(300)).max(20).optional().describe("change 时：变更的依据（群聊、会议、文档的 src: 引用）"),
        ...reqFields,
      })).min(1).max(200),
    }),
    handler: async (ctx, a) => {
      const { saveReqs } = await import("../work/requirements.ts");
      const ops = a.ops.map((o) => {
        const need = (v: unknown, what: string) => {
          if (v === undefined || v === null || v === "") throw new HttpError(400, `${o.op} 缺少 ${what}`);
          return v as string;
        };
        if (o.op === "add") return { op: "add" as const, key: o.key, parent: o.parent ?? undefined, after: o.after, space: o.parent ? undefined : a.space, title: need(o.title, "title"), body: o.body, acceptance: o.acceptance, refs: o.refs, tests: o.tests, kind: o.kind };
        if (o.op === "edit") return { op: "edit" as const, id: need(o.id, "id"), change: need(o.change, "change（correct / change）") as "correct" | "change", reason: o.reason, source_refs: o.source_refs, parent: o.parent, title: o.title, body: o.body, acceptance: o.acceptance, refs: o.refs, tests: o.tests, kind: o.kind };
        if (o.op === "delete") return { op: "delete" as const, id: need(o.id, "id"), change: need(o.change, "change（correct 写错了删掉 / change 业务不要了）") as "correct" | "change", reason: o.reason, source_refs: o.source_refs };
        if (o.op === "restore") return { op: "restore" as const, id: need(o.id, "id"), reason: o.reason };
        return { op: o.op as "link" | "unlink", id: need(o.id, "id"), to: need(o.to, "to"), note: o.note };
      }) as import("../work/requirements.ts").ReqOp[];
      const r = await saveReqs(ctx.app, ops, { by: ctx.actor === "user" ? "user" : "agent", label: ctx.actor === "user" ? "本人" : (ctx.spec ?? ctx.agentProfile ?? ctx.role ?? "agent"), runId: ctx.runId }, {
        canWrite: async (id) => void await writeSpace(ctx, id),
        canRead: async (id) => void await space(ctx, id),
        defaultSpace: a.space ? await space(ctx, a.space) : ctx.spaceId,
      });
      const keys = Object.entries(r.keys);
      return `${r.done.map((d) => `- ${d.what}（${d.id}）`).join("\n")}${keys.length ? `\n新节点：${keys.map(([k, id]) => `$${k}=${id}`).join("，")}` : ""}${ctx.actor === "user" ? "" : "\nAgent 写的需求点标为待本人确认。"}`;
    },
  });
}
