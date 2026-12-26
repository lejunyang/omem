import { z } from "zod";
import { HttpError, webLink } from "../../../core/util.ts";
import { eraseHref } from "../../../kernel/base/erase-scope.ts";
import { answersAlone } from "../../../kernel/identity/visibility/private.ts";
import { def } from "../../../kernel/tools/registry.ts";
import type { Listed } from "../plan.ts";
import { privateChatsWith, type Scope } from "../scope.ts";
import { preview } from "../service.ts";

const at = z.string().refine((v) => !Number.isNaN(Date.parse(v)), "时间要是 ISO 格式").optional();
const named = (list: Listed[]) => list.slice(0, 5).map((t) => `「${t.title}」${t.lines ? `里 ${t.lines} 条` : ""}`).join("、") + (list.length > 5 ? `等 ${list.length} 份` : "");

/** What a person asks the assistant to delete: worked out and linked to, never carried out. The page is where they look through it and confirm. */
export function registerFindToDeleteTool() {
  def({
    name: "find_to_delete",
    description:
      "用户要删掉收来的内容时用（“把和小王昨天那段删掉”“这篇别留了”“和小王有关的都删了”）。只读：算出会删哪些、牵连哪些，给出“删之前先看影响”那一页的链接。你不能替他删：把链接给他，说清是哪一段、几条，由他在那一页确认；不要说已经删了。只在他和你的私聊或网页里用，群里不用。"
      + "范围填一种：source（材料 id，先用 list_sources 或 search 查到；聊天是整个会话），加 from、to 就只是这段时间；person（对方在飞书里的名字或邮箱），加 from、to 是和他的单聊里的这段时间，不加是和他有关的全部；只填 from、to 是这段时间收来的全部。时间写带时区的 ISO。",
    schema: z.object({ source: z.string().trim().min(1).max(200).optional(), person: z.string().trim().min(1).max(200).optional(), from: at, to: at }),
    handler: async (ctx, a) => {
      const { app, userId } = ctx;
      if (ctx.runId && !await answersAlone(app, ctx.runId)) throw new HttpError(403, "删除只在他和你的私聊或网页里说，群里说的不听：请他私聊你，或者自己到账号页的“采集设置 → 已采集的内容”里删");
      if (a.source && a.person) throw new HttpError(400, "source 和 person 只填一个");
      if (!a.from !== !a.to) throw new HttpError(400, "from 和 to 要一起填");
      const when = a.from && a.to ? { from: new Date(a.from).toISOString(), to: new Date(a.to).toISOString() } : null;
      let scope: Scope;
      if (a.person && when) {
        const chats = await privateChatsWith(app, userId, a.person);
        if (!chats.length) throw new HttpError(404, `没有收过和“${a.person}”的单聊：换成他在飞书里的全名或邮箱，或者用 source 指定是哪个会话`);
        if (chats.length > 1) throw new HttpError(409, `和“${a.person}”对得上的单聊有几个，问清是哪一个，再用 source 指定：${chats.map((c) => `${c.id}「${c.title}」`).join("、")}`);
        scope = { kind: "period", chat: chats[0].id, ...when };
      } else if (a.person) scope = { kind: "person", person: a.person };
      else if (when) scope = { kind: "period", ...when, ...(a.source ? { chat: a.source } : {}) };
      else if (a.source) scope = { kind: "sources", sources: [{ id: a.source, chat: true }] };
      else throw new HttpError(400, "填 source、person，或者 from 和 to");
      const p = await preview(app, userId, scope);
      if (!p.targets.length && !p.apply.length && !p.withdraw.length) return "这个范围里没有收过东西，没有可删的。";
      return [
        p.targets.length ? `会删：${named(p.targets)}。${p.only.length ? `只靠它写的 ${p.only.length} 处一起删；` : ""}${p.shared.length ? `还有别的依据的 ${p.shared.length} 处去掉它再写；` : ""}${p.beyond.length ? `有 ${p.beyond.length} 类清不掉，页面上写着在哪；` : ""}`.replace(/；$/, "。") : "",
        p.withdraw.length ? `别人也采了的，只撤他自己那份：${named(p.withdraw)}。` : "",
        p.apply.length ? `别人采的，要申请：${named(p.apply)}。` : "",
        `还没有删。让他打开这一页看过再确认：${webLink(app, eraseHref(scope))}`,
      ].filter(Boolean).join("\n");
    },
  });
}
