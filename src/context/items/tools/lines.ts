import { z } from "zod";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { lineStateSchema, proposeSchema } from "../work/line-schemas.ts";
import { HttpError, localStamp, truncate } from "../../../core/util.ts";
import { CHANGE_TYPES } from "../changes/changes.ts";
import { OWNER, nameForOthers, findUser } from "../../../core/users.ts";
import { requirePersonalTask } from "../../../kernel/runs/member-maintenance.ts";
import { isToolOwner } from "../../../kernel/identity/tools.ts";
import { taskTool } from "../../../kernel/tools/turn.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { findItem } from "../store.ts";
import { itemReferences } from "./list.ts";

// The lines module's tools (src/context/items/lines/module.ts): in the registry only while it is on.
const def = moduleDef("lines");

export function registerWorkLineTools() {
  def({
    name: "submit_line_state", description: "交这次看一条工作线（或一件顶层事项）的结果：一句“截至今天……”（now）、相关的人和各自的角色、最近几周各一句、最多三条下一步，可选的 phase（判断它还在做、做完了进入观察、还是确实结束了，带依据和把握）。宿主存到这条线上，按把握决定观察或结束。下一步里不用本人拍板的（只读、可撤回、不花额外预算）宿主直接开始做；要本人点头的（code，或你用 ask 写了一句问本人的话：追加预算、推送、对外发消息、改线上）才放进本人早上的卡片，一条一句。不用再通知本人。线结束后的收尾那一轮交 summary（收尾小结）。只给看工作线现状的运行交结果。",
    write: true, schema: lineStateSchema,
    handler: async (ctx, a) => {
      if (!ctx.runId) throw new HttpError(403, "只有看工作线现状的运行能交");
      return (await import("../work/lines.ts")).submitLineState(ctx.app, ctx.runId, a);
    },
  });

  def({
    name: "read_line_overview",
    write: false,
    description: "读共同的线的近况。按人统计未结、卡住、等人、临期或逾期和本周关闭的事项，列出谁在等谁、最近进展时间和缺少会话的事项。按人的数包括这条线所在空间里挂着的全部事项，明细只列本次能读的。",
    schema: z.object({
      line: z.string().trim().min(1).describe("共同的线的事项 id"),
      stallDays: z.number().int().positive().optional().describe("超过多少天没进展算卡住，不填用设置里的天数（默认 5 天）"),
    }),
    handler: async (ctx, a) => {
      const { teamLineOverview } = await import("../members/line-overview.ts");
      const overview = await teamLineOverview(ctx.app, a.line, readersFor(ctx).at(-1)!, Date.now(), a.stallDays, ctx.spaces);
      const view = (await itemReferences(ctx, overview)).clean(overview);
      const { line, people } = view;
      const names = new Map(people.map(p => [p.userId, p.name]));
      const stamp = (at: string) => localStamp(at, ctx.app.config.timezone);
      const noChat = new Set(view.noChat);
      const limit = 3000;
      let text = [
        `「${truncate(line.title, 120)}」${line.id}（空间 ${line.spaceId}，主人 ${names.get(line.ownerId)}）截至 ${stamp(view.generatedAt)}`,
        "成员｜未结｜卡住｜等人｜3 天内到期或已过期｜本周关闭",
        ...people.map(p => [p.name, p.open, p.stalled, p.waiting, p.dueSoon, p.closedThisWeek].join("｜")),
        ...(view.hidden ? [`（其中 ${view.hidden} 件没结的这次读不到内容，下面不列）`] : []),
      ].join("\n");
      for (const item of view.items) {
        const waiting = item.blockedBy ? names.get(item.blockedBy) : item.waitingOn;
        text += "\n" + [
          `- ${item.id} [${item.kind}/${item.status}] ${item.title}`,
          `${names.get(item.ownerId)}${waiting ? `在等${waiting}` : ""}`,
          item.waitsFor && `先等${item.waitsFor.map(w => `「${w.title}」${w.days} 个工作日`).join("、")}`,
          `最近进展 ${stamp(item.lastProgressAt)}`,
          item.stalledDays && `卡住 ${item.stalledDays} 天`,
          item.dueAt && `截止 ${stamp(item.dueAt)}`,
          noChat.has(item.id) && "未关联会话",
          view.signals?.[item.id] && `提醒：${view.signals[item.id].map(s => `${s.label}（${s.source}）`).join("、")}`,
        ].filter(Boolean).join(" · ");
        if (text.length > limit) break;
      }
      return truncate(text, limit);
    },
  });

  def({
    name: "line_people",
    description: "共同的线（共享空间里的顶层工作线，几个人一起跟）的跟进人：list 看谁在跟、各自的角色和关注点（关注哪些变化）；set 把人加上去或改他的角色、关注点（只能加在这个空间里有“看工作线”的人；改别人只有线的主人、代理负责人和本人能做，跟进人自己能改自己的、muted 只能自己设）；remove 把人移走（自己退出，或主人、本人移走别人；主人移不走）。共享空间里还没人跟的线，set 第一个人后就成了共同的线，主人自动在上面。每个人只收到他关注点内的变化，主人收到全部。在对话里本人或同事说“小林也在跟这条线、他只关心提测和缺陷”这类话时用。",
    write: true,
    schema: z.object({
      line: z.string().trim().min(1).describe("工作线的事项 id"),
      action: z.enum(["list", "set", "remove"]),
      user: z.string().trim().max(100).optional().describe("user_id 或 omem 里的名字；set / remove 不填就是自己"),
      role: z.string().trim().max(40).optional().describe("他在这条线上做什么：产品、研发、测试……"),
      focus: z.object({
        types: z.array(z.enum(CHANGE_TYPES)).max(11).optional().describe("关心的变化种类：scope 范围 / decision 决定 / deadline 时间 / blocker 阻塞 / info 其他 / stage 阶段 / result 结果 / owner 负责人 / resolved 风险解除 / todo 待办 / question 问题"),
        words: z.array(z.string().trim().min(1).max(12)).max(8).optional().describe("变化里提到就算的词，如 提测、缺陷"),
        note: z.string().trim().max(120).optional().describe("一句话说他关心什么"),
      }).optional().describe("关注点：都不填就是全部变化"),
      muted: z.boolean().optional().describe("只能给自己设：true 不再收这条线的变化"),
    }),
    handler: async (ctx, a) => {
      const actor = ctx.userId;
      const people = await import("../members/people.ts");
      const { seesLine, viewerOf } = await import("../members/member-work.ts");
      const line = await findItem(ctx.app, a.line);
      if (!line || (actor !== OWNER && line.userId !== actor && !seesLine(await viewerOf(ctx.app, actor), line, await people.isShared(ctx.app, line)))) throw new HttpError(404, "工作线不存在");
      if (ctx.spaces && !ctx.spaces.includes(line.spaceId)) throw new HttpError(403, "这条线不在这次运行能用的空间里");
      if (!await people.joinableLine(ctx.app, line)) throw new HttpError(400, "只有共享空间里的顶层工作线有跟进人：个人空间的线只给自己看");
      const view = async () => ({ line: { id: line.id, title: line.title, owner: await nameForOthers(ctx.app, line.userId) },
        people: (await people.linePeople(ctx.app, line.id)).map((p) => ({ user_id: p.userId, name: p.name, role: p.role, focus: people.focusText(p.focus), ...(p.owner ? { owner: true } : {}), ...(p.muted ? { muted: true } : {}) })) });
      if (a.action === "list") return JSON.stringify(await view());
      const { listUsers } = await import("../../../core/users.ts");
      const wanted = a.user?.trim();
      const named = wanted ? (await listUsers(ctx.app)).filter((u) => u.name === wanted) : [];
      if (named.length > 1) throw new HttpError(409, `叫“${wanted}”的有 ${named.length} 位，请用 user_id`);
      const target = !wanted ? actor : ((await findUser(ctx.app, wanted))?.id ?? named[0]?.id ?? (wanted === OWNER ? OWNER : null));
      if (!target) throw new HttpError(404, `omem 里没有“${wanted}”这个人：只能加用 omem 的人`);
      const manages = await people.managesLine(ctx.app, line, actor);
      if (target !== actor && !manages) throw new HttpError(403, "只有这条线的主人和本人能加、改或移走别人（代理负责人也可以）；你只能改自己的");
      if (a.action === "remove") {
        if (!await people.personOn(ctx.app, line.id, target)) throw new HttpError(404, `${await nameForOthers(ctx.app, target)}不在这条线上`);
        await people.removePerson(ctx.app, line.id, target, actor);
        return JSON.stringify(await view());
      }
      if (a.muted !== undefined && target !== actor) throw new HttpError(403, "收不收这条线的变化由那个人自己定");
      if (await people.personOn(ctx.app, line.id, target)) await people.updatePerson(ctx.app, line.id, target, { role: a.role, focus: a.focus, muted: a.muted });
      else {
        await people.addPerson(ctx.app, line.id, target, { role: a.role, focus: a.focus }, actor);
        if (a.muted) await people.updatePerson(ctx.app, line.id, target, { muted: true });
      }
      return JSON.stringify(await view());
    },
  });

  def({
    name: "propose_lines", description: "整理近况时，把本人这几周在推动、还没结束的几条线交给宿主：名字、目标、为什么算本人在推动（why）、相关事项、群和文档。和已有工作线对得上的（同名，或列了它下面的事项）宿主直接补材料、把没挂的事项挂上去；新的、里面有本人还开着的事项的，宿主直接归成一条助手自己跟着的线，不问本人（工作页上能改名、解散）。已经结束的事、别人负责的事不交。只给 work-state 角色交结果。",
    write: true, schema: proposeSchema, available: taskTool("work-state", "work-state"),
    handler: async (ctx, a) => {
      if (!ctx.runId) throw new HttpError(403, "只有近况整理能归工作线");
      if (!isToolOwner(ctx.userId)) await requirePersonalTask(ctx.app, ctx.runId, "work-state");
      return (await import("../work/lines.ts")).proposeLines(ctx.app, ctx.runId, a, ctx.writable ?? ctx.spaces);
    },
  });
}

// Registered when loaded (src/app/module-code.ts).
registerWorkLineTools();
