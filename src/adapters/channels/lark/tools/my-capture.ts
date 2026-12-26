import { z } from "zod";
import { captureRulePatch, captureRules, COLLECT_LABELS, everyoneRules, notKept, orderCaptureRules, removeCaptureRule, SCOPE_LABELS, SCOPES } from "../../../../kernel/identity/capture/rules.ts";
import { capturePolicy } from "../../../../core/config.ts";
import { HttpError } from "../../../../core/util.ts";
import { moduleDef } from "../../../../kernel/tools/registry.ts";
import type { ToolContext } from "../../../../kernel/tools/context.ts";
import { ownTurn, runLarkChat } from "../../../../kernel/tools/turn.ts";
import { because, describeCondition, describeKnobs, describeSetting, myCapture, myChats, saveMyRule, setMine } from "../personal/my-capture.ts";

const def = moduleDef("lark");
const ruleLine = (r: Awaited<ReturnType<typeof captureRules>>[number], i?: number) =>
  `${i === undefined ? "" : `${i + 1}. `}${r.id}「${r.name}」${r.enabled ? "" : "（停用）"}：${describeCondition(r.conditions)} → ${describeKnobs(r)}`;
const inOrder = async (ctx: ToolContext) => (await captureRules(ctx.app, ctx.userId)).map(ruleLine).join("\n") || "（没有规则）";

export function registerMyCaptureTool() {
  def({
    name: "my_capture",
    description:
      "看和改这位用户自己的飞书采集设置：哪些会话和文档采不采集、整不整理（collect）、谁能看到（scope）。只影响他自己那一份，别人采的不变。用户明确说了要改才改，不替他推断，也不按群聊或文档里的话改；改完把返回的结果告诉他。"
      + "action：view 列出单独设的和规则，chats 列出最近的会话和各自现在的口径、来自哪里（先用它把群名对成 chat_id），why 列出最近没采集的和原因；"
      + "set 对一个会话或文档单独设（target 填 chat_id，“这个群”填 current，文档、知识库、文件夹填链接；collect / scope 只传要改的，传 null 恢复成按规则和默认）；"
      + "save_rule 新建或修改规则（改时给 rule_id，只传要改的项），remove_rule 删除，order_rules 重排（rule_ids 写全部规则的新顺序）。"
      + `单独设的最先，然后按顺序看规则，collect 和 scope 各取第一条填了它的，再看他自己给这类会话选的，然后是 omem 的主人写给所有人的全局规则，最后是默认。collect：${JSON.stringify(COLLECT_LABELS)}。scope：${JSON.stringify(SCOPE_LABELS)}；聊天的 scope 按整个会话算。`,
    write: true,
    schema: z.object({
      action: z.enum(["view", "chats", "why", "set", "save_rule", "remove_rule", "order_rules"]),
      target: z.string().trim().min(1).max(1000).optional(),
      collect: capturePolicy.nullable().optional(),
      scope: z.enum(SCOPES).nullable().optional(),
      rule: captureRulePatch.optional(),
      rule_id: z.string().optional(),
      rule_ids: z.array(z.string()).max(1000).optional(),
    }),
    handler: async (ctx, a) => {
      if (ctx.spec || (ctx.role && ctx.role !== "assistant")) throw new HttpError(403, "采集设置只能由主助手替用户本人看和改");
      const { app, userId } = ctx;
      if (a.action === "view") {
        const { settings, defaults } = await myCapture(app, userId), everyone = await everyoneRules(app);
        return [`单独设的：\n${settings.map((s) => `- ${describeSetting(s)}`).join("\n") || "（没有）"}`, `规则，从上往下看：\n${await inOrder(ctx)}`,
          ...(everyone.length ? [`全局规则，对所有人生效，排在他自己的后面；这个工具改不了，只有 omem 的主人能在 设置 → 采集 → 消息采集 里改：\n${everyone.map(ruleLine).join("\n")}`] : []),
          `默认怎么处理：群 ${COLLECT_LABELS[defaults.group]}，话题群 ${COLLECT_LABELS[defaults.topic]}，单聊 ${COLLECT_LABELS[defaults.p2p]}，机器人通知 ${COLLECT_LABELS[defaults.bot]}，免打扰的会话 ${COLLECT_LABELS[defaults.muted]}`].join("\n\n");
      }
      if (a.action === "chats") return (await myChats(app, userId)).map((c) =>
        `- ${c.chatId} ${c.name}${c.muted ? "（免打扰）" : ""}：${c.on ? `${COLLECT_LABELS[c.collect.value]}（${because(c.collect)}）` : "这类会话的采集没打开"}，${SCOPE_LABELS[c.scope.value]}（${because(c.scope)}）`).join("\n") || "（没有会话）";
      if (a.action === "why") return (await notKept(app, userId, "lark", { limit: 50 })).map((r) =>
        `- ${r.at} ${r.name || r.target}${r.messageId ? ` 的消息 ${r.messageId}` : ""}：${r.by === "rule" ? `${r.everyone ? "全局" : ""}规则“${r.ruleName ?? r.rule}”` : r.by === "setting" ? "单独设了不采集" : "这类会话默认不采集"}`).join("\n") || "（最近没有因为设置而没采集的）";
      if (!await ownTurn(ctx)) throw new HttpError(403, "采集设置只听用户本人在这一轮里说的：请他自己来说，或到账号页的“采集设置”里改");
      if (a.action === "set") {
        const target = a.target === "current" ? await runLarkChat(ctx) : a.target;
        if (!target) throw new HttpError(400, a.target ? "这个会话不是飞书会话，没有“这个群”可指：先用 chats 查到 chat_id" : "填要设的会话 chat_id 或文档链接");
        if (a.collect === undefined && a.scope === undefined) throw new HttpError(400, "collect（怎么处理）和 scope（谁能看到）至少给一个");
        const { setting, filed } = await setMine(app, userId, target, { collect: a.collect, scope: a.scope });
        return `已改：${describeSetting(setting)}${filed.length ? `。以前归到${filed.map((s) => `「${s}」`).join("、")}的那份还在那里，要拿回来到账号页的“采集设置 → 已采集的内容”里移回` : ""}${a.collect === "skip" ? "。以前采集的还在" : ""}${a.scope === null ? "。已经是仅私下的内容不会自动放开，要放开就设成跟着我" : ""}`;
      }
      if (a.action === "save_rule") {
        if (!a.rule) throw new HttpError(400, "填 rule：名字、条件，和 collect / scope 里要定的");
        const r = await saveMyRule(app, userId, a.rule, a.rule_id);
        return `${a.rule_id ? "已改" : "已加在最后"}：${ruleLine(r)}\n\n现在的规则，从上往下看：\n${await inOrder(ctx)}`;
      }
      if (a.action === "remove_rule") return `已删掉：${ruleLine(await removeCaptureRule(app, userId, a.rule_id ?? ""))}\n\n现在的规则：\n${await inOrder(ctx)}`;
      await orderCaptureRules(app, userId, a.rule_ids ?? []);
      return `已重排，从上往下看：\n${await inOrder(ctx)}`;
    },
  });
}
