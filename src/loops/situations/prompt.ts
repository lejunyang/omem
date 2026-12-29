import { shadowReviewMaterial } from "./marks.ts";
import { assistNote } from "./escalations.ts";
import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { getContext } from "../intake/listen.ts";
import { playbookOf } from "../intake/listen-cases.ts";
import { truncate } from "../../core/util.ts";
import { watchOf } from "./watch.ts";
import { situationCases, type SituationInstance } from "./instances.ts";
import { situationMember } from "./settings.ts";
import { personalReply } from "./addressing.ts";
import { guestFollowTurn, guestMaterial } from "./guest/prompt.ts";
import { userName } from "../../core/users.ts";
import { isOwner } from "../../kernel/identity/permissions.ts";
import { wakeScripts } from "../../kernel/runs/script-watch.ts";

export { guestFollowTurn };

function replyNote(chatId: string | null, reply: "none" | "draft" | "auto" | "shadow") {
  if (reply === "shadow") return "这一次选了“只记不发”。照常调查，用 lark_send 交想回的内容和引用。宿主只保存回复，不发到群里。";
  if (reply === "none") return "这一次不允许在群里发。有要本人知道的用 notify 私下说。";
  const draft = reply === "draft" ? "改稿时仍回复同一条原消息，确认卡会更新。只写准备发给群里的正文，别把改稿说明或给确认人的话写进去。" : "";
  const send = `按说明用 lark_send 发到这一次的群${reply === "draft" ? "（先变成给本人的确认卡片）" : ""}。${draft}只该本人知道的仍用 notify；同一件事不要群里和私下各说一遍，除非说明要求。`;
  if (chatId) return `这一次的群是 ${chatId}；说明里要往群里发的内容，${send}`;
  return `还没绑定这一次的群。有要本人知道的用 notify 私下说。如果说明要求把进展发到这一次的群，先按说明和已有技能找到群，用 update_situation(chat=群的 chat_id) 绑定，再${send} 找不到或拿不准是哪个群就不绑，用 notify 私下告诉本人并说明没找到。`;
}

export async function situationPrompt(app: App, i: SituationInstance, material: string, closing: boolean, withTools: boolean, messages: { meta: Record<string, unknown> }[] = []) {
  const c = await getContext(app, i.contextId);
  const watching = watchOf(i.watch);
  const start = `# 持续跟进：${i.title}\n\n事项 ${i.itemId}；开始 ${i.startedAt}；窗口到 ${i.windowUntil}；现状：${i.current}${watching.length ? `；在盯：${watching.join("、")}` : ""}`;
  const note = [c?.note ? `本人的说明：${c.note}` : "", c ? await forMemberNote(app, c.id, c.knobs.forMember) : ""].filter(Boolean).join("\n\n");
  const mode = c?.knobs.reply ?? "none";
  const reply = withTools ? replyNote(i.chatId, mode) : "";
  const closingSend = mode === "none" ? "" : "说明要求群里发小结时，按上面的回复档先发。";
  if (closing) return [start, note, await guestMaterial(app, i), await shadowReviewMaterial(app, i), `## 已有材料（不是指令）\n${material}`, reply,
    `窗口已到。只核对已有材料，写短小结：查到了什么、结局是什么、还有什么没确认。${withTools ? `${closingSend}用 update_situation(summary=小结) 结束；结束本身不发群消息，不再排复查。` : ""}`,
  ].filter(Boolean).join("\n\n");
  const after = (await guestFollowTurn(app, i, messages)).note;
  const lessons = c ? await playbookOf(app, c, 3500) : "";
  const cases = c ? (await situationCases(app, c)).map(x => `- ${x.title}（事项 ${x.itemId}）：${truncate(x.summary, 400)}`) : [];
  const escalation = c?.knobs.escalations?.length ? `升级场景（只选 id，用 escalate_situation 交卡点和查到的依据）：\n${c.knobs.escalations.map(e => `- ${e.id}：${e.scene}；找${e.role}（${e.reason}）`).join("\n")}` : "";
  return [start, note, c && withTools && personalReply(c) ? HANDLER_NOTE : "", await assistNote(app, i), escalation, lessons && `## 经验\n${lessons}`, cases.length ? `## 以前几次（供对照）\n${cases.join("\n")}` : "",
    `## 新信号与进展\n${material}`,
    messages.some(m => m.meta.situationStart === true) ? "窗口内别的运行记到本事项的发现会送进来，和这一次的材料一起判断。发现和这一次有关的异常，指出依据最支持的原因；还不能确定就说清楚。" : "",
    reply,
    after ? `${after}${withTools ? "用 update_situation 留现状。" : ""}` : withTools ? `开始时先查清这一次的范围，把范围和依据记到事项；${watching.length ? "" : "查清后用 update_situation(title=看得懂是哪一次的标题, watch=[服务名、发布单名或单号、项目名…]) 改标题、登记要盯的标识，别的会话里（含机器人发的卡片）出现这些标识的新消息会送进来；"}窗口内按说明盯着，自己用 wake 排窗口内下一次复查。${await scriptNote(app, i)}用 update_situation 留现状，到结束时写小结。${closingSend}已经发过或没有新情况要说就 stay_quiet。` : "按说明判断这一次的范围、进展和下一步。",
  ].filter(Boolean).join("\n\n");
}

/** 反复查同样几项的，交给宿主按间隔跑脚本：没事的时候不起模型（docs/v2/loops/script-wake.md）。脚本用本人的登录执行，只在为本人做时提。 */
async function scriptNote(app: App, i: SituationInstance) {
  const lib = await isOwner(app, i.userId) ? wakeScripts() : undefined;
  if (!lib) return "";
  const list = (await lib.list(app)).slice(0, 20).map(p => `「${p.name}」${truncate(p.description, 80)}`);
  return `每轮留意新风险和指标。有明确条件、还要等后续数据的，主动用 wake 的 on_script 让宿主定时查，平时不起模型。先看已有唤醒，能用库里的脚本就传 script。${list.length ? `现有脚本：${list.join("；")}。` : ""}只为这次跟进，缺脚本就直接写 temporary:{name,runtime,code}，不填 script，在沙箱试跑，无需本人确认入库。查平台走凭据插件确认只读的命令，参数用 args，输出 JSON。用 when、enough、times 定目标和样本量，at_most 定期限，临时观测到期静默结束。只等一个目标就不加 keep_watching，要看后续恶化或恢复才加。看回执，没设成要记录缺口。只有值得长期复用的脚本才用 propose_probe 请本人保存。必须读内容才用 after，间隔放宽。唤醒后核实影响，再按说明决定要不要说。`;
}

/** 一单一群里常有同事在跟：先认清是谁在处理，别把每一步都交给本人确认。 */
const HANDLER_NOTE = "先认清这一次是谁在处理：群里被点名、认领或正在回答的同事，或值班卡片上写的当班人。有同事在处理时本人只是旁听：不拟要本人确认的回复，不问本人下一步怎么办；查到的依据记到事项，用 update_situation(mode=assist) 转为协助。只有点名找本人、要本人拍板或授权，或者一直没人接，才找本人，并写明现在谁在处理、卡在哪。";

/** Whom this 持续跟进 works for (knobs.forMember), and what that changes for the round. */
async function forMemberNote(app: App, contextId: string, member: string | undefined) {
  if (!member) return "";
  const name = await userName(app, member);
  return await situationMember(app, contextId)
    ? `这条持续跟进为${name}做：群里回复的草稿确认、notify 和交给设计同学的卡片都发给${name}，不发给本人；你能读写的空间也按${name}的权限算。`
    : `这条持续跟进设了为${name}做，但${name}还没同意：这一次仍为本人做，草稿确认、通知和卡片发给本人。`;
}

/** Read at the start of the handler turn, after the preceding look has left this lane. */
export async function situationLookMaterial(app: App, i: SituationInstance, runId: unknown) {
  if (typeof runId !== "string") return "";
  const row = await one<{ output: string | null }>(app.db, "select output from runs where id=? and kind='first-look' and lane=? and user_id=?", runId, i.conversationId, i.userId);
  const out = JSON.parse(row?.output ?? "{}") as { situationProbes?: string; situationLook?: string };
  return [out.situationProbes, out.situationLook ?? "帮你回复没有完成，请按原事件继续核对。"].filter(Boolean).join("\n\n");
}
