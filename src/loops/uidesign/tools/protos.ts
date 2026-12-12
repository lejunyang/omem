import { moduleDef } from "../../../kernel/tools/registry.ts";
import { briefArgs, submitBrief } from "../briefs.ts";
import { HttpError } from "../../../core/util.ts";
import { requireItem } from "../../../context/items/access.ts";
import { OWNER } from "../../../core/users.ts";
import { space, runThread, codeSpace } from "../../../kernel/tools/scope.ts";
import { actingFor } from "../../rules/acting.ts";
import { z } from "zod";
import { snapshotArgs, handoffArgs } from "../protos/proto-args.ts";
import { addRunEvent } from "../../../kernel/agent/run/runs.ts";
import { can } from "../../../kernel/identity/permissions.ts";

const def = moduleDef("uidesign");

def({
  name: "uidesign_brief",
  description: "设计助理交简报：把群里一个界面问题问清楚、对照规范后交一次（docs/v2/loops/ui-design.md 第 5 节）。covered=yes 规范覆盖，设计同学收到带“不对，我来看”的知会，你可以按 answer 在群里答；choice 给两到四种做法，设计同学在卡片上选；no 只整理背景，设计同学回复要定的那一点。设计同学是这次运行为谁做的那个人（为成员做的规则里是那位成员），他的选择或回复会回到这个会话，你再回群里。choice 时填 prototype_in（业务仓库的空间 id），宿主在那个仓库里把几种做法并排做成一个原型：做好后卡片换成带预览链接和截图的，这个会话收到一条 [原型] 消息，设计同学选定后原型收敛成那一种。同一件事改了再交，传同样的 title，旧的那张卡片会收回。",
  write: true,
  schema: briefArgs,
  handler: async (ctx, a) => {
    if (!ctx.runId || ctx.actor !== "agent") throw new HttpError(403, "只在 Agent 的运行里交简报");
    if (a.item_id) {
      const item = requireItem(ctx.app, a.item_id, ctx.userId ?? OWNER, "read");
      space(ctx, item.spaceId);
    }
    // The designer: the member a rule's run works for after act_as (runAsFor member), else the run's own person.
    const requester = ctx.userId ?? OWNER;
    const spaceId = space(ctx);
    // The repository the ways are prototyped in: one this run may work in (the scope check), like uidesign_proto_start.
    const protoRepo = a.prototype_in ? space(ctx, a.prototype_in) : undefined;
    return submitBrief({ app: ctx.app, runId: ctx.runId, requester, designer: actingFor(ctx) ?? requester, spaceId, ...(protoRepo ? { protoRepo } : {}) }, a);
  },
});

// Prototypes in a business repository (docs/v2/loops/ui-design.md §6.1, loops/uidesign/protos/index.ts).
def({
  name: "uidesign_proto_start",
  description: "在业务仓库的真实页面上做一个原型：宿主从主干开分支 proto/<原型 id>，租工作区、用仓库的预览命令带 Mock 起开发服务，交给原型处理者（档案 uidesign-prototyper）去改。仓库空间要先在设置里配好原型约定（uidesign.repoProto），没配时会说缺什么。每交一版，结果和确认卡片回到这个会话。之后的修改要求用 uidesign_proto_continue，进度用 uidesign_proto_status。要比较几种做法时给 options（两到四种）：处理者把它们并排做在一个原型里，用地址参数切，版本消息按做法列出链接和截图；这样的一版不能确认，选定后用 uidesign_proto_continue 让处理者只留那一种。",
  write: true,
  schema: z.object({
    repo_space: z.string().min(1).max(100).describe("业务仓库的空间 id"),
    title: z.string().trim().min(1).max(120).describe("原型做什么，一句话（“退款详情页加撤回弹窗”）"),
    brief: z.string().trim().max(6000).optional().describe("要做的内容：页面、入口、状态、文案；或设计助理交的简报 id（udb…），背景、链路、状态和设计同学的决定都从简报里取"),
    item_id: z.string().max(80).optional().describe("关联的事项：确认后的交付包挂在它上面"),
    from_branch: z.string().max(200).optional().describe("从哪个分支开；默认仓库的主干"),
    options: z.array(z.object({ label: z.string().trim().min(1).max(40).describe("做法的名字"), note: z.string().trim().max(500).optional().describe("这种做法是什么，一两句") })).min(2).max(4).optional().describe("要并排做出来比较的几种做法；brief 是一份还在等设计同学选的简报时不用写，用简报里的选项"),
    carrier: z.enum(["repo", "page"]).optional().describe("repo（默认）：在业务仓库的真实页面上改；page：和现有代码没关系的页面，做成原型工作区（空间设置 uidesign.playground）里 protos/<原型 id>/ 下的独立页面，数据写死、状态用地址参数切。page 时 repo_space 写设了 uidesign.playground 的空间"),
  }),
  handler: async (ctx, a) => {
    const repo = space(ctx, a.repo_space);
    if (a.item_id) requireItem(ctx.app, a.item_id, ctx.userId ?? OWNER, "read");
    const { startProto } = await import("../protos/index.ts");
    const { proto, runId } = await startProto(ctx.app, { userId: ctx.userId ?? OWNER, repoSpace: repo, title: a.title, brief: a.brief, itemId: a.item_id, fromBranch: a.from_branch, conversationId: runThread(ctx), carrier: a.carrier, options: a.options });
    return `已发起原型 ${proto.id}（分支 ${proto.branch}），处理者的运行 ${runId}。每交一版，场景链接、检查结果和“确认这一版”的卡片会发到这个会话；要改什么用 uidesign_proto_continue(proto="${proto.id}", request=…)，看进度用 uidesign_proto_status(proto="${proto.id}")。`;
  },
});

def({
  name: "uidesign_proto_continue",
  description: "对一个原型提新的修改要求（“把按钮挪到右边”“加一个空态”）：交给同一个处理者的同一个会话，工作区和开发服务不关，改完交新一版。comments=true 是“按批注改”：把现在待改的批注作为一批交给处理者（request 可以补一句），这批标成“在改”，交新一版时改了的记在那一版上、没改的退回待改。处理者还在做上一个要求时会被拒，等它交了再提。",
  write: true,
  schema: z.object({
    proto: z.string().min(1).max(80).describe("原型 id（udp…）"),
    request: z.string().trim().max(6000).optional().describe("要改什么，写清哪个页面、哪个状态；comments=true 时是给这批批注的补充，可不写"),
    comments: z.boolean().optional().describe("按批注改：把待改的批注作为一批交给处理者"),
  }),
  handler: async (ctx, a) => {
    if (a.comments) {
      const { handOffComments } = await import("../comments.ts");
      const r = handOffComments(ctx.app, ctx.userId ?? OWNER, a.proto, a.request);
      return `已把 ${r.comments.length} 条批注（${r.comments.map((c) => `#${c.seq}`).join("、")}）作为一批交给原型「${r.proto.title}」的处理者（运行 ${r.runId}），改完会交第 ${r.proto.version + 1} 版，版本消息里会列出改了哪些、没改哪些。`;
    }
    if (!a.request) throw new HttpError(400, "写清要改什么（request），或者用 comments=true 按批注改");
    const { continueProto } = await import("../protos/index.ts");
    const { proto, runId } = continueProto(ctx.app, ctx.userId ?? OWNER, a.proto, a.request);
    return `已交给原型「${proto.title}」的处理者（运行 ${runId}），改完会交第 ${proto.version + 1} 版。`;
  },
});

def({
  name: "uidesign_proto_snapshot",
  description: "原型处理者交一个版本：宿主提交工作区的改动、核对改动都在原型约定的目录里（越界的这一版不收，会列出文件）、跑仓库的快速检查、按场景拼出地址并确认打得开、跑源码检查，有页面快照时再截图和做页面检查，然后存成新版本、发到发起的会话等人确认。有没过的检查原样回给你，这一版仍然存下但标“有没过的检查”。",
  write: true,
  schema: snapshotArgs,
  handler: async (ctx, a) => {
    if (!ctx.runId || ctx.actor !== "agent") throw new HttpError(403, "只在原型处理者的运行里交版本");
    const { snapshotProto } = await import("../protos/index.ts");
    return snapshotProto(ctx.app, ctx.runId, a);
  },
});

def({
  name: "uidesign_proto_handoff",
  description: "原型处理者交交付说明（确认前交一次，之后又改了再交）：做了什么、没做什么、原型假设的接口（请求和返回的样子）、和原始需求不一致的决定。确认时宿主把它和场景、改动的文件一起整理成交付包。",
  write: true,
  schema: handoffArgs,
  handler: async (ctx, a) => {
    if (!ctx.runId || ctx.actor !== "agent") throw new HttpError(403, "只在原型处理者的运行里交交付说明");
    const { handoffProto } = await import("../protos/index.ts");
    return handoffProto(ctx.app, ctx.runId, a);
  },
});

def({
  name: "uidesign_proto_comments",
  description: "读一个原型的批注（预览页上点元素提的、浏览器扩展“提给原型”的、飞书里回复版本消息的、omem 网页提的）：编号、状态、谁提的、场景、选择器和元素的文字、正文、图片、处理者的回话。给 version 时只列那一版的（最新一版还带着之前没改完的），status 只列一种状态。原型处理者在自己那一轮里用 update 逐条交代：done（改好了，note 写一句怎么改的，交下一版时记在那一版上）或 ask（拿不准或不打算改，note 写问题或理由，留给提的人看）。",
  schema: z.object({
    proto: z.string().min(1).max(80).describe("原型 id（udp…）"),
    version: z.number().int().min(1).optional(),
    status: z.enum(["open", "doing", "done", "dropped"]).optional().describe("只列这种状态：open 待改、doing 这一批在改、done 改好了、dropped 关掉了"),
    update: z.array(z.object({
      comment: z.number().int().min(1).describe("批注的编号"),
      status: z.enum(["done", "ask", "cannot"]),
      note: z.string().trim().min(1).max(1000).describe("done：一句怎么改的；ask：问提的人的话，或不改的理由；cannot：样式补丁写不回的原因（找不到落点、要动结构），宿主把它退成普通批注"),
    })).min(1).max(100).optional().describe("只给原型处理者：逐条交代这一批批注"),
  }),
  handler: async (ctx, a) => {
    const comments = await import("../comments.ts");
    if (a.update) {
      if (ctx.shadow) throw new HttpError(403, "对比运行不改批注");
      if (!ctx.runId || ctx.actor !== "agent") throw new HttpError(403, "只有原型处理者在原型的运行里能交代批注");
      const lines = comments.prototyperUpdate(ctx.app, ctx.runId, a.proto, a.update);
      addRunEvent(ctx.app, ctx.runId, "tool-write", { name: "uidesign_proto_comments", args: { update: a.update.map((u) => ({ comment: u.comment, status: u.status })) }, result: `${a.update.length} 条` });
      return lines.join("\n");
    }
    return comments.commentsText(ctx.app, ctx.userId ?? OWNER, a.proto, { version: a.version, status: a.status });
  },
});

def({
  name: "uidesign_proto_status",
  description: "看一个原型的进度：状态、每一版的说明、场景和链接、检查摘要、截图。能看这个空间的人都能读。key_link=true 时（只有发起人能要）另给一个没有账号的人也能开的钥匙链接。",
  schema: z.object({ proto: z.string().min(1).max(80), key_link: z.boolean().optional() }),
  handler: async (ctx, a) => {
    const { protoStatusText } = await import("../protos/index.ts");
    return protoStatusText(ctx.app, ctx.userId ?? OWNER, a.proto, { keyLink: a.key_link });
  },
});

def({
  name: "uidesign_proto_promote",
  description: "把一个已确认的仓库原型转成正式代码：发起一次普通的编码交办（完整的检查和评审）。任务书由宿主按交付包拼：确认的版本和场景、从最新主干新开分支只迁业务代码、拆掉演示依赖、接真实接口和权限（没确认的接口保留标明的 Mock 并列为“未接入”）、视觉以确认的版本为准、仓库配的转正技能和检查命令、原型转正检查表。交办评审通过后原型进“前端迁移完成”；“真实接口接入完成”“上线检查通过”由人确认。和 delegate_code 一样要有交办编码的权限；只在本人或发起人明确要转正式代码时用。",
  write: true,
  schema: z.object({
    proto: z.string().min(1).max(80).describe("原型 id（udp…），要已确认最新一版"),
    branch: z.string().trim().max(200).optional().describe("新工作分支的名字（本人指定了才传）；不传用临时名"),
    note: z.string().trim().max(4000).optional().describe("本人的补充：先迁哪部分、真实接口的情况、哪些接口还没定"),
  }),
  handler: async (ctx, a) => {
    if (ctx.peer) throw new HttpError(400, "设备的外部 Agent 不能发起原型转正");
    const user = ctx.userId ?? OWNER;
    if (user !== OWNER && !can(ctx.app, user, "code.delegate")) throw new HttpError(403, "没有交办编码的权限（code.delegate），转成正式代码是一次交办");
    const { readProto } = await import("../protos/index.ts");
    codeSpace(ctx, readProto(ctx.app, user, a.proto).repoSpaceId);
    const { promoteProto } = await import("../protos/promote.ts");
    const { proto, runId } = await promoteProto(ctx.app, { userId: user, id: a.proto, branch: a.branch, note: a.note, parentRunId: ctx.runId });
    return `已交办原型「${proto.title}」第 ${proto.promote!.version} 版的转正，运行 ${runId}${proto.promote!.checkCommand ? `，检查命令：${proto.promote!.checkCommand}` : ""}。评审通过后原型进“前端迁移完成”；后两档由人确认。进度用 read_run 或 uidesign_proto_status(proto="${proto.id}")。`;
  },
});
