import type { App } from "../../core/app.ts";
import { createRun, getRun, setRunOutput, type Run } from "../../kernel/agent/run/runs.ts";
import { noteLadderHeld, sharedLadder, takeLadder } from "../../kernel/runs/ladder.ts";
import { noteLookVerdict } from "../../kernel/agent/first-look/first-look-claims.ts";
import { noteYield, singleReply } from "../../kernel/runs/handling.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { requireHostRun } from "../../kernel/identity/space-jobs.ts";
import { mentionSettings } from "../../kernel/runs/mention-settings.ts";
import { truncate } from "../../core/util.ts";
import { resumeDirections, unfinishedText, type FirstLookInput, type LookMessage, type Outcome } from "../../kernel/agent/first-look/first-look.ts";
import { probesText, type ProbeResult } from "../rules/probes/probes.ts";
import { mentionChannel, type MentionChannel, type MentionMessage } from "./channel.ts";
import { cardLinks, mentionInfo, replyMode, ruleTook, startHandling, type MentionRunInput } from "./mentions.ts";
import { mentionReplyClaims, capNote, spend, shortReminder } from "./handling.ts";
import { mentionTitle, ownerText, pointText } from "./wording.ts";
import { afterPreempted } from "./reply-ladder.ts";
import { noteDraft, noteHandling as noteSample, noteOwnerAnswered, ownerAnswered } from "./reply-learn.ts";
import { localTime, PEOPLE_CHATS, type Triage } from "./triage.ts";

export { resumeDirections };

/**
 * 帮你回复 for 有人找你 (setting `mentions.firstLook`, docs/v2/loops/first-look.md “有人找你”): after the triage
 * chose a handling (or a reminder on the shared ladder), the fast first look goes first. It
 * reads what the triage gathered and answers within its budget:
 *
 * - answered: the reminder, the reply drafted under it (the 有人找你 draft card, mention-reply.ts) when the
 *   owner lets omem answer the asker, else written into the reminder. Never sent by itself, `auto` or not;
 * - owner: a reminder with what is the owner's to decide, its choices as buttons when the look gave
 *   some (decide.ts): the owner's choice starts the handling the triage chose, with it;
 * - quiet: nothing, the handling ledger says why;
 * - escalate, a time-out or nothing handed in: the handling the triage chose, as before, with what this
 *   look found in its task.
 *
 * The run carries `mention` as a handling does, so the draft card, its 发送 and what the owner does with
 * it (reply-learn.ts) work on it the same way.
 */
export type MentionLook = { input: MentionRunInput; triage: Triage; from: { id: string; spaceId: string | null } };

/** What of the triage's material the fast look reads with the brief (the talk around is its discussion). */
const BRIEF_PARTS = ["发送人", PEOPLE_CHATS, "本人的分诊说明", "本人给这个会话设的规则", "可能相关的在办事项", "相关的记忆和页面", "本人以往回不回", "相近的案例", "有人找你的经验", "本人说过不用提醒的"];

const whereOf = (input: Pick<MentionRunInput, "chatKind" | "chatName">, sender: string) => (input.chatKind === "p2p" ? `和 ${sender} 的私聊` : `群「${input.chatName}」`);
const handlerName = (t: Triage) => (t.handler === "assistant" ? "主助手" : t.handler);

/** Queue the fast look in place of the handling (mentions.ts, after the triage). */
export async function queueMentionLook(app: App, channel: MentionChannel, from: { id: string; spaceId: string | null }, input: MentionRunInput, open: MentionMessage[], t: Triage, material: Record<string, string>): Promise<Run> {
  const { userId, runSpace } = await requireHostRun(app, from.id);
  const last = open[open.length - 1];
  const { firstLook, to } = await mentionSettings(app, userId);
  const reply = await replyMode(app, userId, channel, input) === "off" ? "off" : "draft";
  const brief = [
    `${channel.label}上${whereOf(input, last.sender)}里有人找本人，本人还没看。${t.what ? `分诊看来：${t.what}。` : ""}`,
    `先看能不能直接答：答得了交 answered，text 就是拟给对方的回复（${reply === "off" ? "本人没开回复对方，它写进给本人的提醒" : "附在给本人的提醒下面，本人看过再发"}），照下面本人以往的样子写；要读代码、查日志、问人或多步排查的交 escalate，由${handlerName(t)}接着查；要本人拍板的交 owner，带上 options；对方不用回、本人也不用知道的交 quiet。结果是给本人看的提醒，按角色说明里“有人找本人”那一段写 point 和 evidence。`,
    ...BRIEF_PARTS.filter((k) => material[k]).map((k) => `### ${k}\n\n${truncate(material[k], 1500)}`),
  ].join("\n\n");
  const look: FirstLookInput = {
    source: "mention",
    userId,
    chat: { id: input.chatId, name: input.chatKind === "p2p" ? last.sender : input.chatName, kind: input.chatKind },
    messages: open.map((m): LookMessage => ({ id: m.id, text: m.text, sender: m.sender, topicId: m.topicId, at: new Date(m.atMs).toISOString() })),
    brief,
    probes: typeof firstLook === "boolean" ? [] : firstLook.probes,
    to: await sharedLadder(app, userId) && input.chatKind === "group" ? to : "dm",
    direct: false,
    ...(material["前后的聊天"] ? { discussion: material["前后的聊天"] } : {}),
    // As the handling: every space the owner can read.
    spaces: null,
    mention: mentionInfo(channel, input, open, reply, t.urgency, t.what, from.id),
    mentionLook: { input, triage: t.action === "notify" ? { ...t, canProgress: false } : t, from },
  };
  const r = await createRun(app, {
    kind: "first-look",
    spaceId: runSpace ?? await channel.spaceOf(app, input.chatId, open[0].id),
    title: truncate(`帮你回复（有人找你）：${last.sender}：${last.text.replace(/\s+/g, " ")}`, 80),
    input: look,
    lane: `firstlook:mention:${input.chatId}#${input.topicId ?? ""}`,
    userId,
  });
  // What the owner does with its draft is learnt as with a handling's (reply-learn.ts); a handling it hands on to takes the sample over.
  await noteSample(app, from.id, r.id, t.what);
  return r;
}

function lookedText(o: Outcome, results: ProbeResult[]) {
  return [
    "# 帮你回复已经看过的（快模型几步内看的，要核对，不要照抄）",
    "",
    o.by === "model"
      ? `已经知道的：${o.text || "（没写）"}${o.evidence ? `\n依据：${o.evidence}` : ""}\n还要查：${o.next || "（没写）"}${o.reason ? `\n为什么还要查：${o.reason}` : ""}`
      : unfinishedText(o),
    results.length ? `\n预查结果：\n${probesText(results, 2500)}` : "",
  ].filter(Boolean).join("\n");
}

/** Both an unfinished look and a request on its card go to the handler chosen in triage. */
export async function handOffMentionLook(app: App, input: FirstLookInput, looked: string | { requested: string; lookRunId: string }) {
  const ml = input.mentionLook!;
  const channel = mentionChannel(input.mention!.channel);
  const open = await channel.messages(app, input.userId, singleReply(app) ? input.mention!.messageIds : ml.input.messageIds);
  if (!open.length) return null;
  const material = (await getRun(app, ml.from.id)).output.material as Record<string, string> | undefined;
  const h = await startHandling(app, channel, ml.from, ml.input, open, ml.triage, null, material, undefined, looked);
  await setRunOutput(app, ml.from.id, { handleRun: h.id });
  return { runId: h.id, detail: `交给${handlerName(ml.triage)}接着查（${h.id}）` };
}

/** 快看占一份处理次数。快看转交的深查和它共用这份次数。 */
export async function admitMentionLook(app: App, r: Run, input: FirstLookInput, messages: LookMessage[], level: "quick" | "deep" | "direct") {
  const allowed = level === "deep" ? await takeLadder(app, input.userId, level)
    : await spend(app, input.userId, "handle", level === "direct" ? undefined : level);
  if (allowed === true) return true;
  if (level === "direct") await noteLadderHeld(app, input.userId, "quick");
  const m = input.mention!, ml = input.mentionLook!;
  const note = allowed === "total" || level === "deep"
    ? `今天的${level === "quick" ? "快看" : "深查"}次数已到上限，只发简短提醒` : await capNote(app, input.userId, "handle", true);
  const open = await mentionChannel(m.channel).messages(app, input.userId, messages.map(x => x.id));
  await shortReminder(app, ml.input, open, ml.from.id, { note, what: pointText(messages.at(-1)!.text), urgency: m.urgency });
  await noteLookVerdict(app, r, input, messages, "notify");
  return false;
}

/** The look ended (firstLookRun): tell the owner, say nothing, or hand on to the handling. */
export async function settleMentionLook(app: App, r: Run, input: FirstLookInput, messages: LookMessage[], o: Outcome, results: ProbeResult[]): Promise<{ to: "dm" | "ephemeral" | "none"; why: string[]; outcome?: "notify"; deep?: { runId: string; detail: string } }> {
  const { userId } = await requireHostRun(app, r.id);
  const m = input.mention!;
  const ml = input.mentionLook!;
  const recordOutcome = () => noteLookVerdict(app, r, input, messages, o.outcome);
  const claims = mentionReplyClaims(app, userId, m.channel, m.messageIds);
  if (await claims.blocked()) {
    await recordOutcome();
    return { to: "none", why: ["别的入口已经接手，这里不再提醒"] };
  }
  // A rule took the messages while this looked (the rules were handed them later): it handles them, nothing from here.
  const rule = ml.input.returned ? null : await ruleTook(app, userId, m);
  if (rule) {
    await recordOutcome();
    for (const x of messages) await noteYield(app, { event: x.id, actor: "mention", to: `规则「${rule.rule}」`, reason: `帮你回复看的时候规则${rule.waiting ? "接下了" : "处理了"}这条消息`, runId: r.id });
    return { to: "none", why: [`规则「${rule.rule}」${rule.waiting ? "接下了" : "处理了"}这条消息，这里不再提醒`] };
  }
  if (o.outcome === "quiet") {
    await claims.release();
    await noteLookVerdict(app, r, input, messages, o.outcome, { decision: "ignored", reason: `帮你回复：不用告诉本人${o.text ? `（${truncate(o.text, 120)}）` : ""}` });
    return { to: "none", why: ["帮你回复认为对方不用回、本人也不用知道，没有提醒"] };
  }
  if (o.outcome === "escalate") {
    if (!await admitMentionLook(app, r, input, messages, "deep")) return { to: "none", outcome: "notify", why: ["深查已到上限，改发简短提醒"] };
    await recordOutcome();
    const deep = await handOffMentionLook(app, input, lookedText(o, results));
    if (!deep) return { to: "none", why: ["消息已经不在了，没有接着查"] };
    return { to: "none", why: ["答不完：交给处理者接着查，查完再提醒"], deep };
  }
  // answered / owner: the reminder; an answer with the reply drafted under it, a decision with its choices as buttons.
  // The owner answered there themselves while it looked: no draft to click, and the answer is not a ping (the day's summary).
  const self = o.outcome === "answered" ? await ownerAnswered(app, userId, m) : null;
  const proposed = o.outcome === "answered" && m.reply !== "off" ? o.text.trim() : "";
  // The sample keeps what was drafted (reply-learn.ts), whatever becomes of it.
  if (proposed) await noteDraft(app, r.id, proposed);
  if (self && proposed) await noteOwnerAnswered(app, r.id, self, true);
  const rested = self && proposed ? await afterPreempted(app, userId, m.channel, m.chatKind) : "";
  if (self) for (const x of messages) await noteYield(app, { event: x.id, actor: "mention", to: "本人", reason: "本人已经自己回复", runId: r.id });
  const draft = self ? "" : proposed;
  const lines = o.text.trim().split("\n");
  const question = pointText(lines[0], 120);
  const options = o.outcome === "owner" ? (o.options ?? []).filter((x) => x.label?.trim()) : [];
  const decide = options.length >= 2;
  const title = mentionTitle(m, o.point || ml.triage.what || (o.outcome === "owner" ? question : ""), o.outcome === "owner");
  const body = [
    messages.map((x) => `**${x.sender}**（${localTime(app, Date.parse(x.at))}）：${truncate(x.text.replace(/\s+/g, " "), 200)}`).join("\n"),
    // With buttons the choices are on the card: only the question is said here (decide.ts adds what each choice sets off).
    o.outcome === "owner" ? `**要你定**：${decide ? question : await ownerText(app, o.text)}` : draft ? "" : self ? `**你已经自己回了**：${truncate(self.text.replace(/\s+/g, " "), 80)}\n\n**帮你回复查到的**：${o.text}` : `**可以这样回**：\n${o.text}`,
    // The grounds as the look wrote them (a short account, citations where they belong): not cut into a list.
    o.evidence ? truncate(await ownerText(app, o.evidence), 1500) : "",
    rested ? `（${rested}。）` : "",
  ].filter(Boolean).join("\n\n");
  let ask: { id: string } | null = null;
  try {
    await claims.finish();
    if (decide) ask = await (await import("./decide.ts")).askDecision(app, r.id, m, { title, body, question, options, links: await cardLinks(app, r.id) });
    await notify(app, {
      userId,
      title,
      body,
      sourceRefs: m.refs,
      runId: r.id,
      waited: true,
      link: ask ? `#/ui/${ask.id}` : `#/runs/${r.id}`,
      urgency: self && !decide && m.urgency !== "urgent" ? (app.config.notify.laterTimes.length ? "later" : "silent") : m.urgency,
      agentInitiated: true,
      ...(draft ? { replyDraft: draft } : {}),
      ...(ask ? { askId: ask.id } : {}),
    });
  } catch (e) {
    if (ask) await (await import("../../kernel/asks/asks.ts")).cancelAsk(app, ask.id, "提醒没有发出");
    await recordOutcome();
    return { to: "none", why: [`提醒没有发出：${truncate((e as Error).message, 120)}`] };
  }
  if (self) await recordOutcome();
  else await noteLookVerdict(app, r, input, messages, o.outcome, { decision: o.outcome === "owner" ? "handed" : "drafted", reason: o.outcome === "owner" ? "帮你回复：要本人定" : `帮你回复给本人看了${draft ? "，附了拟好的回复" : ""}` });
  return { to: !draft && input.to === "ephemeral" ? "ephemeral" : "dm", why: self ? ["你已经在那里自己回了：不附回复草稿，结论放进汇总"] : draft || o.outcome === "owner" ? [] : ["本人没开回复对方，回复写在提醒里"] };
}
