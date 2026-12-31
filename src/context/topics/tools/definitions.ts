import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { space } from "../../../kernel/tools/scope.ts";
import { privateItemTurn } from "../../items/commitments/access.ts";
import type { View } from "../access.ts";
import { catalog, previewTopic } from "../preview.ts";
import { proposeTopic } from "../proposal.ts";
import { factChange, confirmedChange, previewFacts } from "../records/change.ts";
import { proposeFacts } from "../records/proposal.ts";
import { offerWatch } from "../maintenance/proposal.ts";
import { watchReport } from "../maintenance/report.ts";
import { previewWatch, watchQuery, watchChange, watchSigned } from "../maintenance/policy.ts";
import { readTopic } from "../read.ts";
import { change, id, query, sealed, spaceArg } from "../schema.ts";

const def = moduleDef("topics");
export async function topicView(ctx: ToolContext, requested: string, write = false): Promise<View> {
  if (ctx.view || ctx.shadow || ctx.role === "guest" || ctx.role === "front-desk" || ctx.boardAccess || ctx.incomingWork ||
      ctx.spaces && !ctx.spaces.includes(requested) || ctx.sourceSpaces && !ctx.sourceSpaces.includes(requested))
    throw new HttpError(403, "本轮不能查看这组专题");
  const direct = await privateItemTurn(ctx);
  if (write && (!direct || ctx.writable && !ctx.writable.includes(requested))) throw new HttpError(403, "请在本人有权提议的会话里确认范围");
  return { app: ctx.app, viewer: ctx.userId, space: await space(ctx, requested), readers: readersFor(ctx), private: direct, tools: ctx.tools };
}

def({
  name: "list_topics", schema: z.strictObject({ space: spaceArg, topic: id.optional() }), write: false,
  description: "先查要用的专题、可用模板和字段。带 topic 看修订。只查一次可以直接用原工具，不自动建专题。",
  handler: async (ctx, a) => JSON.stringify(await catalog(await topicView(ctx, a.space), a.topic)),
});
def({
  name: "preview_topic", schema: change, write: false,
  description: "把长期要问的问题映射成 draft，或选 template。修改要带 topic 和 base，停用填 pause，恢复填 restore 修订号。先向用户展示范围、旧依据变化与少量试算。不会写入、唤醒模型或发消息。",
  handler: async (ctx, a) => JSON.stringify(await previewTopic(await topicView(ctx, a.space), a)),
});
def({
  name: "propose_topic", schema: sealed, write: true, readsOwnerData: true,
  description: "用户明确要保存后，用刚才 preview_topic 的原参数和 plan.seal 提议。个人由本人、团队由空间管理者决定。不会开启跟进或授权发言。",
  handler: async (ctx, a) => JSON.stringify(await proposeTopic(await topicView(ctx, a.space, true), a, ctx.runId)),
});
def({
  name: "read_topic", schema: query, write: false,
  description: "按当前权限回读专题。refs 可定点查 item:编号、src:编号、page:空间/路径、record:编号。看来源、状态、缺口和分组 key，next 交给 cursor 继续。仅有部分结果不能当全量统计。个人承诺不等于正式截止。",
  handler: async (ctx, a) => JSON.stringify(await readTopic(await topicView(ctx, a.space), a)),
});

def({
  name: "preview_topic_record", schema: factChange, write: false, readsOwnerData: true,
  description: "试算已采用的 records 专题里的补充事实。先查现有编号，同名同型号不能合并。字段、唯一编号和起止时间按 omem_help('topics')。用同空间 src:原件行段和准确原值，不替换矛盾凭据。不会建事项或发消息。",
  handler: async (ctx, a) => JSON.stringify(await previewFacts(await topicView(ctx, a.space, true), a)),
});
def({
  name: "propose_topic_record", schema: confirmedChange, write: true, readsOwnerData: true,
  description: "用户要记下时，用 preview_topic_record 原参数和 seal 提议，由本人或空间管理者核实。说清旧值、冲突和未证实的归属。关系只作依据，不授权。",
  handler: async (ctx, a) => JSON.stringify(await proposeFacts(await topicView(ctx, a.space, true), a, ctx.runId)),
});

def({
  name: "read_topic_watch", schema: watchQuery, write: false, readsOwnerData: true,
  description: "只看本人对指定专题的本机订阅版本、已核实变化、合并后的到期复查与未处理数量。不是团队成员的订阅清单。",
  handler: async (ctx, a) => JSON.stringify(await watchReport(await topicView(ctx, a.space), a.topic)),
});
def({
  name: "preview_topic_watch", schema: watchChange, write: false, readsOwnerData: true,
  description: "用户明确要持续核对时才试算个人订阅。先 read_topic_watch，带上它的 version 作 base 和专题的 revision。settings 选 fields、可选 refs 和 review。停止传 null。仅在应用内核对，不外发。",
  handler: async (ctx, a) => JSON.stringify(await previewWatch(await topicView(ctx, a.space, true), a)),
});
def({
  name: "propose_topic_watch", schema: watchSigned, write: true, readsOwnerData: true,
  description: "用 preview_topic_watch 原参数和 seal 交给本人决定。采用专题和订阅分开，不替团队订阅，不催办。",
  handler: async (ctx, a) => JSON.stringify(await offerWatch(await topicView(ctx, a.space, true), a, ctx.runId)),
});
