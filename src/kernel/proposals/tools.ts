import { z } from "zod";
import { HttpError } from "../../core/util.ts";
import type { ToolContext } from "../tools/context.ts";
import { def } from "../tools/registry.ts";
import { space } from "../tools/scope.ts";
import { findProposalKind } from "./registry.ts";
import { compareProposals, encodeProposalCursor } from "./repository.ts";
import { listVisibleProposals, readProposalDetail, submitProposal } from "./service.ts";
import type { Proposal, ProposalQuery } from "./types.ts";

const text = z.string().min(1);
const query = z.object({ state: z.enum(["draft", "pending", "processing", "applied", "rejected", "expired", "withdrawn"]).optional(),
  space: text.optional(), kind: text.optional(), cursor: text.optional(), limit: z.number().int().min(1).max(200).default(50) });
const target = z.discriminatedUnion("level", [z.object({ level: z.literal("space"), spaceId: text }).strict(),
  z.object({ level: z.literal("library") }).strict()]);
const content = z.unknown().superRefine((value, ctx) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  for (const key of ["from", "origin", "approvers", "sourceVersion", "source_version"]) {
    if (key in value) ctx.addIssue({ code: "custom", path: [key], message: "该字段由宿主生成，不放进晋升内容" });
  }
});

/** Scoped runs list each selected space through the same authorized service, then merge its stable pages. */
async function list(ctx: ToolContext, args: ProposalQuery) {
  const caller = { userId: ctx.userId, runId: ctx.runId };
  if (args.space) return listVisibleProposals(ctx.app, caller, { ...args, space: await space(ctx, args.space) });
  if (ctx.spaces === null) return listVisibleProposals(ctx.app, caller, args);
  const pages = await Promise.all(ctx.spaces.map(space => listVisibleProposals(ctx.app, caller, { ...args, space })));
  const entries = [...new Map(pages.flatMap(page => page.entries).map(p => [`${p.ref.kind}\n${p.ref.id}`, p])).values()].sort(compareProposals);
  return { entries: entries.slice(0, args.limit),
    next: entries.length > args.limit || pages.some(page => page.next) ? encodeProposalCursor(entries[args.limit - 1]) : null };
}

function inReadScope(ctx: ToolContext, p: Proposal) {
  if (ctx.spaces === null) return;
  if ([p.from, p.to].some(level => level && level.level !== "library" && ctx.spaces!.includes(level.spaceId))) return;
  throw new HttpError(404, "本次任务范围内没有这条提议");
}

export function registerProposalTools() {
  def({ name: "list_proposals", write: false, description: "按种类、状态和空间列出你可见的提议，返回 entries/next；下一页传 cursor。草稿只给来源主人，待决定提议只给提议人和决定者。",
    schema: query, handler: async (ctx, args) => JSON.stringify(await list(ctx, args)) });
  def({ name: "read_proposal", write: false, description: "读一条提议的统一详情、diff、当前 actions 和公开来源。此工具只读；采纳、拒绝、撤回和撤销由人通过网页或卡片操作。",
    schema: z.object({ kind: text, id: text }), handler: async (ctx, ref) => {
      const detail = await readProposalDetail(ctx.app, { userId: ctx.userId, runId: ctx.runId }, ref);
      inReadScope(ctx, detail.proposal);
      return JSON.stringify(detail);
    } });
  def({ name: "propose_promotion", write: true,
    description: "提出已登记种类的内容晋升：kind/source/to/content/note。content 按种类 schema 校验，参数见 omem_help(proposals)。只生成提议；源版本、来源人和决定名单由宿主生成。技能继续用 share_skill。",
    schema: z.object({ kind: text, source: text.describe("种类约定的源引用，不带版本"), to: target,
      content: content.describe("该种类的确认版内容"), note: z.string().default("") }).strict(),
    handler: async (ctx, { kind: id, ...input }) => {
      const kind = findProposalKind(id);
      if (!kind?.schema || !kind.create || !kind.promotions?.length || kind.store !== "proposals")
        throw new HttpError(400, "该种类没有登记通用晋升，请查看 omem_help(proposals)");
      const writable = ctx.writable ?? ctx.spaces;
      if (input.to.level === "space") {
        await space(ctx, input.to.spaceId);
        if (writable && !writable.includes(input.to.spaceId)) throw new HttpError(403, "本次任务不能向这个空间提出晋升");
      }
      // To the library only from a team space, and in a limited run only from one of the spaces it works in:
      // the library space itself is written by whoever adopts the proposal, never by the run.
      const inScope = input.to.level === "library" && writable ? (created: Proposal) => {
        if (created.from.level !== "space" || !writable.includes(created.from.spaceId)) throw new HttpError(403, "本次任务不能把这个空间的内容提到全库");
      } : undefined;
      return JSON.stringify(await submitProposal(ctx.app, { userId: ctx.userId, runId: ctx.runId }, { kind: id, input }, { inScope }));
    } });
}

registerProposalTools();
