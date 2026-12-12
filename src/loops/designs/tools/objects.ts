import type { ToolContext } from "../../../kernel/tools/context.ts";
import { scopeFor, OWNER } from "../../../core/users.ts";
import { one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { validateItemRefs } from "../../../context/items/work/evidence.ts";
import { runThread } from "../../../kernel/tools/scope.ts";
import { requireReadable } from "../../../kernel/identity/visibility.ts";
import { getRun, runUser } from "../../../kernel/agent/run/runs.ts";
import { resolveSource, studyIdLabel } from "../../../context/sources/tools/resolve.ts";

export async function flowRefs(ctx: ToolContext, list: string[], itemId?: string) {
  const allowed = scopeFor(ctx.app, ctx.userId ?? OWNER, ctx.spaces);
  for (const ref of list) {
    if (ref.startsWith("msg:") && ctx.role === "flow-reconcile") {
      await resolveSource(ctx, ref);
      if (!one(ctx.app.db, "select 1 from messages m join conversations c on c.id=m.conversation_id where m.id=? and c.user_id=?", ref.slice(4), ctx.userId ?? OWNER)) throw new HttpError(403, "不能引用其他用户的会话");
      continue;
    }
    if (ref.startsWith("src:")) {
      validateItemRefs(ctx.app, [ref], ctx.userId ?? OWNER, ctx.spaces, runThread(ctx));
      await requireReadable(ctx.app, ctx.userId ?? OWNER, ref.slice(4).split("#")[0]);
      continue;
    }
    if (ref.startsWith("object:") && itemId) {
      const r = ctx.runId ? getRun(ctx.app, ctx.runId) : null;
      const id = ref.slice(7);
      if (!one(ctx.app.db, "select 1 from item_materials where item_id=? and kind='object' and ref=?", itemId, id)
        || r?.kind === "flow-reconcile" && !(r.output.reconcileRead as string[] | undefined)?.includes(id)) throw new HttpError(403, "只能引用这次读到的已关联对象");
      continue;
    }
    if (ref.startsWith("design:")) {
      const d = (await import("../store.ts")).getDesign(ctx.app, ref.slice(7));
      if (d.userId !== (ctx.userId ?? OWNER) || allowed && !allowed.includes(d.spaceId)) throw new HttpError(403, "不能引用该方案");
    } else {
      const id = ref.replace(/^(?:run:|code-work:)/, "");
      const study = studyIdLabel(id);
      if (study) throw new HttpError(400, `evidence 里填的是研究的${study} id。用 read_ledger 找对应证据，再在 evidence 填材料引用或运行 id，正文走 evidence_text。`);
      if (/^https?:\/\//i.test(id)) throw new HttpError(400, "evidence 请填材料引用或运行 id。要让本人打开网页、文档或表格，把 http(s) 链接放在 links。");
      const r = getRun(ctx.app, id);
      if (runUser(ctx.app, r.id) !== (ctx.userId ?? OWNER) || allowed && (!r.spaceId || !allowed.includes(r.spaceId))) throw new HttpError(403, "不能引用该运行");
    }
  }
}
