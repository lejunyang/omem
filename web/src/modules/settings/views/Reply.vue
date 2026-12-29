<script setup lang="ts">
import { hasCap, moduleOn, settingsArea } from "../../../lib/caps";
import { computed, onMounted, ref } from "vue";
import { aiLine } from "../../agent/lib/model-names";
import { get, post } from "../../../api";
import { OTHERS } from "../../../lib/session-others";
import { state, toast } from "../../../store";
import { intIn, useSettings } from "../lib/ctx";
import DoubaoSendStatus from "../components/DoubaoSendStatus.vue";
import HelpText from "../../../ui/HelpText.vue";
import SetCard from "../components/SetCard.vue";
import SetRow from "../components/SetRow.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { FIRST_TO_EFFECT, firstLookOptions, type FirstLookOptions, type FirstTo } from "../../rules/lib/first-look";
import ProbePicker from "../../rules/components/ProbePicker.vue";

/**
 * 设置 → 助手 → 代你回复: someone looking for the owner (有人找你), people who are not users asking the bot,
 * commands in the owner's own private chats, adding people to chats, and checking replies before and after they go out.
 */
const { config, load, saveConfig } = useSettings();

// What became of the drafted replies to people who looked for the owner, and what the owner wrote themselves.
// `rests`: kinds of chat whose drafts rest for now (the owner kept answering those themselves; src/loops/mentions/reply-ladder.ts).
type ReplyRest = { since: string; until: string; why: string };
type ReplyStats = { samples: number; drafts: number; sent: number; edited: number; dropped: number; preempted?: number; ownReplies: number; noReply: number; reasons: Record<string, number>; typicalLength: number; rests?: { group?: ReplyRest; p2p?: ReplyRest } };
const replyStats = ref<ReplyStats | null>(null);
const REASON: Record<string, string> = { "no-need": "不用回", self: "我自己回", wrong: "结论不对", unfit: "内容不合适", "no-conclusion": "没有结论", other: "其他", verbose: "太啰嗦" };
/** “草稿” with drafting resting there: why, and the day it tries again. */
function restHint(kind: "group" | "p2p") {
  const r = replyStats.value?.rests?.[kind];
  if (!r || config.value?.mentions?.reply?.lark?.[kind] !== "draft") return undefined;
  const d = new Date(r.until);
  return `先不拟：${r.why}，${d.getMonth() + 1} 月 ${d.getDate()} 日再试；这期间只提醒你`;
}
/** 还是继续拟: drafts again for that kind of chat now. */
async function endRest(kind: "group" | "p2p") {
  try {
    await post("/api/mentions/reply-rest/end", { kind });
    if (replyStats.value?.rests) delete replyStats.value.rests[kind];
    toast(`${kind === "p2p" ? "私聊" : "群"}里找你的消息照常拟回复`, "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const reasonText = (r: Record<string, number>) => Object.entries(r).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${REASON[k] ?? k} ${n}`).join("、");
onMounted(() => {
  if (moduleOn("mentions") && settingsArea("assistant", "view")) void get<{ replies: ReplyStats | null }>("/api/mentions").then((r) => (replyStats.value = r.replies)).catch(() => {});
});

const off = computed(() => config.value?.mentions?.enabled === false);

// 快速通道 (docs/v2/loops/first-look.md): where a first look's first message goes by default, and which AI looks.
const fl = ref<FirstLookOptions | null>(null);
onMounted(() => {
  if (hasCap("rules.view") && (moduleOn("rules") || moduleOn("intake") || moduleOn("mentions"))) void firstLookOptions(true).then((o) => (fl.value = o)).catch(() => {});
});
const FIRST_TO: { value: FirstTo; label: string }[] = [{ value: "dm", label: "私聊发给我" }, { value: "ephemeral", label: "群里只有我看得到" }, { value: "chat", label: "发到群里" }];
const firstTo = computed<FirstTo>(() => config.value?.firstLook?.to ?? fl.value?.to ?? "dm");
function saveFirstTo(v: FirstTo) {
  saveFirstLook({ to: v }, `第一条默认${FIRST_TO.find((x) => x.value === v)?.label}`);
}
function saveFirstLook(patch: Record<string, unknown>, note = "已保存") {
  void saveConfig({ firstLook: { ...(config.value.firstLook ?? {}), ...patch } }, note);
}
const rulePerDay = computed(() => config.value?.firstLook?.rulePerDay ?? fl.value?.rulePerDay ?? 30);
/** 规则模块自己的一段（`rules`，src/loops/rules/module/activation.ts）：每条规则每小时最多请模型判断几次。 */
const aiPerHour = computed(() => config.value?.rules?.aiPerHour ?? 60);
const saveAiPerHour = (raw: string) => {
  const n = Math.max(0, Math.round(Number(raw)));
  const v = Number.isFinite(n) && raw.trim() !== "" ? n : 60;
  void saveConfig({ rules: { ...(config.value.rules ?? {}), aiPerHour: v } }, v ? `每条规则每小时最多请模型判断 ${v} 次` : "规则不再请模型判断");
};
/**
 * 有人找你的“先帮你回复”（`mentions.firstLook`）：开关，或写成对象带预查和“接着查”（对象也算开着）。
 * 关掉就写回 false；开着时改预查或“接着查”写成对象。
 */
const mentionLook = computed(() => {
  const v = config.value?.mentions?.firstLook;
  const obj = v && typeof v === "object" ? (v as { probes?: string[]; canContinue?: boolean }) : null;
  return { on: !!v, probes: obj?.probes ?? [], canContinue: !!obj?.canContinue };
});
function saveMentionLook(patch: { probes?: string[]; canContinue?: boolean }, note: string) {
  const { probes, canContinue } = { probes: mentionLook.value.probes, canContinue: mentionLook.value.canContinue, ...patch };
  saveMentions({ firstLook: probes.length || canContinue ? { probes, canContinue } : true }, note);
}
/**
 * The AI a first look runs on, worked out the way the server does (src/loops/rules/listen/first-look.ts firstLookAI):
 * the role's own pick in the Agent page, else the 省的 tier at low effort, else the default backend's lowest.
 */
const fastAI = computed(() => {
  const a = config.value?.agents;
  if (!a) return null;
  const role: string | undefined = a.roles?.["first-look"];
  const models: Record<string, { model?: string; effort?: string }> | undefined = a.roleModels?.["first-look"];
  if (role || models) {
    const backend = role || a.default || "";
    const m = (backend && models?.[backend]) || undefined;
    return { what: aiLine({ profile: backend || "默认后端", model: m?.model, effort: m?.effort }), from: "按你在 Agent 页给“帮你回复”指定的" };
  }
  const cheap = a.tiers?.cheap as { profile: string; model?: string; effort?: string } | undefined;
  if (cheap) return { what: aiLine({ profile: cheap.profile, model: cheap.model }) + " · low", from: `跟随“省的”档位，用低 effort（后端没有 low 时用档上写的${cheap.effort ? ` ${cheap.effort}` : ""}，再没有用最低一档）` };
  return { what: `${a.default || "默认后端"} · 最低 effort`, from: "没配“省的”档位：用默认后端的最低 effort" };
});
const skipKeys = [
  { key: "read" as const, label: "已读" },
  { key: "reacted" as const, label: "回了表情" },
  { key: "replied" as const, label: "在那里回复了" },
];
function saveMentions(patch: Record<string, unknown>, note = "已保存") {
  const cur = config.value.mentions ?? { enabled: true, p2p: true, delayMinutes: 3, skipWhen: { read: true, reacted: true, replied: true }, timeoutMinutes: 10, guidance: "", noDecision: "general", perDay: { triage: 80, handle: 1000 }, firstLook: false, reply: { lark: { group: "off", p2p: "off", p2pVia: "group", signedVia: "lark-cli" } } };
  void saveConfig({ mentions: { ...cur, ...patch } }, note);
}
/** Whether members may have it for themselves, and the most each gets in a day; their own values are on their account page (MyMentions.vue). */
function saveMentionMembers(patch: Record<string, unknown>, note?: string) {
  saveMentions({ members: { ...config.value.mentions.members, ...patch } }, note);
}
/** Answering the asker is per channel (`mentions.reply.<channel>`); Feishu is the one there is. */
function saveMentionReply(patch: Record<string, unknown>) {
  const reply = config.value.mentions?.reply ?? {};
  saveMentions({ reply: { ...reply, lark: { ...(reply.lark ?? { group: "off", p2p: "off", p2pVia: "group", signedVia: "lark-cli" }), ...patch } } });
}
const REPLY_MODES = [{ value: "off", label: "只提醒我" }, { value: "draft", label: "草稿" }, { value: "auto", label: "自动" }];
const replyOn = computed(() => [config.value?.mentions?.reply?.lark?.group, config.value?.mentions?.reply?.lark?.p2p].some((m) => m === "draft" || m === "auto"));
const p2pReply = computed(() => (config.value?.mentions?.reply?.lark?.p2p ?? "off") !== "off");
const showMore = ref(false);

const savingGuestSpaces = ref(false);
const guestSpaceOptions = computed(() => [
  ...state.spaces.map((s) => ({ value: s.id, label: s.name, hint: s.id })),
  ...(config.value?.lark?.guests?.spaces ?? []).filter((id: string) => !state.spaces.some((s) => s.id === id)).map((id: string) => ({ value: id, label: `空间不存在：${id}`, hint: "取消选择可移除" })),
].map((o) => ({ ...o, disabled: savingGuestSpaces.value })));
async function saveGuestSpaces(spaces: string[]) {
  if (savingGuestSpaces.value) return;
  savingGuestSpaces.value = true;
  try {
    await saveGuests({ spaces });
  } finally {
    savingGuestSpaces.value = false;
  }
}
function saveGuests(patch: Record<string, unknown>, note = "已保存访客设置") {
  const cur = config.value.lark.guests ?? { enabled: false, p2p: false, requireApproval: false, approvalMinutes: 30, approvalUses: 5, spaces: [], perHour: 20, ownerPresent: "guest", fullAccess: false };
  return saveConfig({ lark: { ...config.value.lark, guests: { ...cur, ...patch } } }, note);
}
// What someone else's message does to a turn another person started (src/kernel/agent/session/turn-others.ts); each member may choose their own on 我的账号.
const OTHERS_HINT: Record<string, string> = {
  follow: "补充和改方向都照做，最后一并回应补充的人；发起人没要求过的改动（写文档、发消息、记记忆等）先向发起人确认。",
  material: "对原来的事有帮助就采纳；改目标或另加要求不照做，会说明需要发起人确认。",
  separate: "不并入进行中的一轮：在话题里排到后面单独答，在群里从那条消息下另开话题。",
};
const others = computed(() => (config.value?.sessions?.others ?? "follow") as string);
const saveOthers = (v: string) => saveConfig({ sessions: { ...config.value.sessions, others: v } });

const guestsOff = computed(() => !config.value?.lark?.guests?.enabled);

function saveCommands(patch: Record<string, unknown>, note = "已保存私聊指令") {
  const cur = config.value.lark.commands ?? { enabled: false, ai: "/ai", group: "/ai拉群", signature: "（此消息由 AI 代发）", context: 30, signedVia: "lark-cli" };
  void saveConfig({ lark: { ...config.value.lark, commands: { ...cur, ...patch } } }, note);
}
const commandsOff = computed(() => !config.value?.lark?.commands?.enabled);

/** 分发时给本人的一条消息只定一个答复入口（`lark.replyClaim`，src/adapters/channels/lark/module/config.ts；默认 single）。 */
const replyClaim = computed(() => config.value?.lark?.replyClaim !== "legacy");
const saveReplyClaim = (on: boolean) => saveConfig({ lark: { ...config.value.lark, replyClaim: on ? "single" : "legacy" } }, on ? "一条消息只让一个入口答" : "各入口照原来的顺序各自处理");

async function saveReplyHours(raw: string) {
  const n = Number(raw);
  const v = Number.isFinite(n) && raw.trim() !== "" ? Math.max(1, Math.min(72, Math.round(n))) : 6;
  await saveConfig({ replies: { ...config.value.replies, outcome: { ...(config.value.replies?.outcome ?? {}), afterHours: v } } }, `回复发出 ${v} 小时后判断有没有用`);
  void load();
}
async function saveReplyReview(patch: Record<string, unknown>, note: string) {
  const outcome = config.value.replies?.outcome ?? {};
  await saveConfig({ replies: { ...config.value.replies, outcome: { ...outcome, review: { ...(outcome.review ?? {}), ...patch } } } }, note);
  void load();
}
function saveReplyReviewMax(raw: string) {
  const n = Number(raw);
  const v = Number.isFinite(n) && raw.trim() !== "" ? Math.max(1, Math.min(5000, Math.round(n))) : 200;
  return saveReplyReview({ max: v }, `每天最多回扫 ${v} 次回答`);
}
/** The hours the sweep starts stretches in: 0–23 to start, 0–24 to end; the same hour twice is the whole day. */
function saveReplyReviewHour(key: "fromHour" | "toHour", raw: string) {
  const n = Number(raw);
  const top = key === "fromHour" ? 23 : 24;
  const v = Number.isFinite(n) && raw.trim() !== "" ? Math.max(0, Math.min(top, Math.round(n))) : key === "fromHour" ? 0 : 7;
  const review = config.value.replies?.outcome?.review ?? {};
  const from = key === "fromHour" ? v : review.fromHour ?? 0, to = key === "toHour" ? v : review.toHour ?? 7;
  return saveReplyReview({ [key]: v }, from === to % 24 ? "回扫全天都排" : `回扫只在 ${from} 点到 ${to} 点排`);
}
const outcomeOff = computed(() => config.value?.replies?.outcome?.enabled === false);
</script>

<template>
  <Skeleton v-if="!config" :rows="6" />
  <div v-else class="stack">
    <SetCard v-if="moduleOn('mentions')" id="set-mentions" title="有人找你" :keys="['mentions']">
      <template #help>有人在群里 @ 你或私聊你，过几分钟你还没处理时，先由一次很小的判断看是什么事：不用管、简短提醒你，还是值得先查；值得查的交给主助手以你的身份读上下文、查资料，再提醒你结论和建议的回复。你回复那条提醒就接着聊。它排在所有规则之后：规则在这条消息上触发过或正等着处理，这里就不管。分诊的标准是“有人找你·分诊”角色，在 Agent 页可以改。</template>
      <SetRow label="有人找你时先分诊再提醒">
        <UiCheckbox :model-value="!off" switch aria-label="有人找你时先分诊再提醒" @change="(v) => saveMentions({ enabled: v }, v ? '有人找你时先分诊再提醒' : '已关闭：有人找你时不再分诊')" />
      </SetRow>
      <SetRow label="私聊也算" hint="同事私聊你的消息" :off="off">
        <UiCheckbox :model-value="config.mentions?.p2p !== false" switch :disabled="off" aria-label="私聊也算" @change="(v) => saveMentions({ p2p: v })" />
      </SetRow>
      <SetRow label="等几分钟再开始" hint="0–240，给你自己先看的时间" :off="off">
        <input class="input set-num" type="number" inputmode="numeric" min="0" max="240" aria-label="消息发出后等几分钟再开始" :disabled="off" :value="config.mentions?.delayMinutes ?? 3" @change="saveMentions({ delayMinutes: Math.max(0, Math.min(240, Math.round(Number(($event.target as HTMLInputElement).value)) || 0)) })" />
      </SetRow>
      <SetRow v-if="moduleOn('lark')" :keys="['mentions.to']" label="群里的提醒发到" hint="发在原来的群里时只有你看得到，不能引用回复接着聊，用卡片上的按钮或网页；你或机器人不在那个群、发不出时改发私聊。附了回复草稿的提醒仍发私聊" :off="off">
        <UiSegmented size="sm" aria-label="群里的提醒发到" :model-value="config.mentions?.to ?? 'ephemeral'" :options="[{ value: 'ephemeral', label: '原来的群，只有你看得到' }, { value: 'dm', label: '和机器人的私聊' }]" @change="(v: string) => saveMentions({ to: v }, v === 'dm' ? '群里的提醒改发私聊' : '群里的提醒发在原来的群，只有你看得到')" />
      </SetRow>
      <SetRow v-if="moduleOn('lark')" :keys="['lark.replyClaim']">
        <template #label>一条消息只让一个入口答</template>
        <template #hint>按当场回答 → 规则 → 持续跟进 → 能回复的关注 → 有人找你的顺序定一个，只管你自己的消息。<br>默认开着：关注看过没管的消息，之后还会作为“有人找你”提醒你。关掉后各入口照原来的做法各自处理。</template>
        <UiCheckbox :model-value="replyClaim" switch aria-label="一条消息只让一个入口答" @change="saveReplyClaim" />
      </SetRow>
      <SetRow label="你做了这些就算处理过" hint="都不勾时，只要没有规则接手，过了上面的时间就分诊" :off="off">
        <UiCheckbox v-for="k in skipKeys" :key="k.key" size="sm" :model-value="config.mentions?.skipWhen?.[k.key] !== false" :disabled="off" @change="(v) => saveMentions({ skipWhen: { read: true, reacted: true, replied: true, ...(config.mentions?.skipWhen ?? {}), [k.key]: v } }, v ? `${k.label}算已处理` : `${k.label}不再算已处理`)">{{ k.label }}</UiCheckbox>
      </SetRow>
      <SetRow label="分诊说明" hint="写给判断的模型：哪些人、哪些群、哪类事一定要查或不用管" block :off="off">
        <textarea class="textarea" rows="3" aria-label="分诊说明" :disabled="off" :value="config.mentions?.guidance ?? ''" placeholder="例如：项目 A 群里问接口和数据口径的都先查；行政通知、团建不用提醒；小王找我的一律提醒" @change="saveMentions({ guidance: ($event.target as HTMLTextAreaElement).value.trim() })" />
      </SetRow>

      <template v-if="moduleOn('lark')">
        <SetRow label="替你回复对方">
          <template #hint>
            <HelpText>草稿：拟好的回复附在提醒下面，你改了再点发送，不发时选个原因；你已经在那里自己回了，卡片自己变灰，不用再点。自动：分诊也认为不用你拍板时直接回，回了什么写在提醒里，每次都记进审计；拿不准时仍是草稿。飞书群里由机器人在对方那条消息的话题里回（机器人不在群里时用你的身份把它拉进来）。草稿连续照发到设定次数后会问你一次要不要改成自动，你点了才改；自动回复被你回了不满意的表情，这一类立刻改回草稿；一类会话的草稿连续 5 次被你自己回掉或说不用回，这一类先停 7 天不拟，只提醒你。</HelpText>
          </template>
        </SetRow>
        <SetRow :keys="['mentions.reply']" label="飞书群里" :off="off">
          <template v-if="restHint('group')" #hint>{{ restHint('group') }} <button type="button" class="btn ghost sm" @click="endRest('group')">还是继续拟</button></template>
          <UiSegmented size="sm" aria-label="群里回复对方" :model-value="config.mentions?.reply?.lark?.group ?? 'off'" :options="REPLY_MODES" @change="(v: string) => saveMentionReply({ group: v })" />
        </SetRow>
        <SetRow :keys="['mentions.reply']" label="飞书私聊" :off="off">
          <template v-if="restHint('p2p')" #hint>{{ restHint('p2p') }} <button type="button" class="btn ghost sm" @click="endRest('p2p')">还是继续拟</button></template>
          <UiSegmented size="sm" aria-label="私聊回复对方" :model-value="config.mentions?.reply?.lark?.p2p ?? 'off'" :options="REPLY_MODES" @change="(v: string) => saveMentionReply({ p2p: v })" />
        </SetRow>
        <SetRow v-if="p2pReply" :keys="['mentions.reply']" label="私聊怎么回" :off="off">
          <UiSegmented size="sm" aria-label="私聊怎么回" :model-value="config.mentions?.reply?.lark?.p2pVia ?? 'group'" :options="[{ value: 'group', label: '拉你、对方和机器人的群' }, { value: 'signed', label: '以你的身份，带署名' }]" @change="(v: string) => saveMentionReply({ p2pVia: v })" />
        </SetRow>
        <template v-if="p2pReply && config.mentions?.reply?.lark?.p2pVia === 'signed'">
          <SetRow :keys="['mentions.reply']" label="以你的身份怎么发" :off="off">
            <template v-if="config.mentions?.reply?.lark?.signedVia === 'doubao'" #hint><HelpText>企业不让 lark-cli 以你的身份发私聊时用这个：每条回复建一个新的豆包会话，只交给它定稿的回复和对方是谁（姓名、邮箱、id），让它原样发出，用完删除会话；发完用 lark-cli 读那个私聊核对。没核对上或没发出都会单独告诉你，不算回复成功。</HelpText></template>
            <UiSegmented size="sm" aria-label="以你的身份怎么发" :model-value="config.mentions?.reply?.lark?.signedVia ?? 'lark-cli'" :options="[{ value: 'lark-cli', label: '用 lark-cli 发' }, { value: 'doubao', label: '经豆包发送' }]" @change="(v: string) => saveMentionReply({ signedVia: v })" />
          </SetRow>
          <div v-if="config.mentions?.reply?.lark?.signedVia === 'doubao'" class="set-pad"><DoubaoSendStatus /></div>
        </template>
        <SetRow v-if="replyOn" :keys="['mentions.reply']" label="连续照发几次草稿后问我要不要改成自动" hint="0 = 不问；群里和私聊分开数" :off="off">
          <input :disabled="off" class="input set-num" type="number" inputmode="numeric" min="0" max="100" aria-label="连续照发多少次草稿后问要不要改成自动" :value="config.mentions?.reply?.promoteAfter ?? 10" @change="saveMentions({ reply: { ...(config.mentions?.reply ?? {}), promoteAfter: Math.max(0, Math.min(100, Math.round(Number(($event.target as HTMLInputElement).value)) || 0)) } })" />
        </SetRow>
      </template>
      <div v-if="replyStats?.samples" class="set-pad small muted">
        <p>近 60 天 {{ replyStats.samples }} 条找你的消息：<template v-if="replyStats.drafts">拟了 {{ replyStats.drafts }} 条回复，照发 {{ replyStats.sent }}、改后发 {{ replyStats.edited }}、没发 {{ replyStats.dropped }}<template v-if="reasonText(replyStats.reasons)">（{{ reasonText(replyStats.reasons) }}）</template><template v-if="replyStats.preempted">，草稿还没到你就自己回了 {{ replyStats.preempted }} 条</template>；</template>你自己回了 {{ replyStats.ownReplies }} 条<template v-if="replyStats.typicalLength">，通常 {{ replyStats.typicalLength }} 字左右</template>，没回 {{ replyStats.noReply }} 条。之后的分诊和草稿会参照这些。</p>
      </div>
      <SetRow :keys="['mentions.firstLook']" label="先帮你回复" :off="off">
        <template #hint><HelpText>值得查的先交给快模型（Agent 页的“帮你回复”角色）在 {{ fl?.budgetSec ?? 90 }} 秒内看一眼：答得了就马上提醒你结论，拟好给对方的回复附在下面（“替你回复对方”是自动也只拟草稿，你点了才发；关着时写在提醒里）；要你拍板的提醒你定；不用回的不打扰你；答不了才交给主助手接着查，带上它看到的。比直接交给主助手快、省，但它答完的不会顺手记事项、跟进问题。</HelpText></template>
        <UiCheckbox :model-value="mentionLook.on" switch :disabled="off" aria-label="先帮你回复" @change="(v) => saveMentions({ firstLook: v }, v ? '值得查的先帮你回复' : '值得查的直接交给主助手')" />
      </SetRow>
      <template v-if="mentionLook.on">
        <SetRow v-if="fl" :keys="['mentions.firstLook']" label="先跑哪些预查" hint="默认不跑；选了的在快模型看之前先跑，结果一起交给它" :off="off">
          <ProbePicker :model-value="mentionLook.probes" :options="fl" :disabled="off" width="220px" @change="(v) => saveMentionLook({ probes: v }, v.length ? `先跑 ${v.length} 个预查` : '不跑预查')" />
        </SetRow>
        <SetRow :keys="['mentions.firstLook']" label="卡片上带“接着查”" hint="默认不带；打开后可以在结论卡片上写一句，交给分诊选的处理者接着查" :off="off">
          <UiCheckbox :model-value="mentionLook.canContinue" switch :disabled="off" aria-label="卡片上带接着查" @change="(v) => saveMentionLook({ canContinue: v }, v ? '帮你回复的卡片上带“接着查”' : '帮你回复的卡片上不带“接着查”')" />
        </SetRow>
      </template>

      <SetRow v-if="moduleOn('lark')" :keys="['mentions.members']" label="允许成员使用">
        <template #hint><HelpText>打开后，每个成员可以在“我的账号 → 有人找你”里给自己打开，默认都是关的。各人的开关、说明和回复方式互不影响，也不动你的；只看机器人和他都在的群、和他自己采集的聊天，花他能用的 AI；回复只由机器人以自己的身份发。关掉后还没发出去的提醒也不再发。</HelpText></template>
        <UiCheckbox :model-value="!!config.mentions?.members?.allow" switch aria-label="允许成员使用有人找你" @change="(v) => saveMentionMembers({ allow: v }, v ? '成员可以给自己打开“有人找你”了' : '成员不能用“有人找你”了')" />
      </SetRow>
      <SetRow v-if="moduleOn('lark') && config.mentions?.members?.allow" :keys="['mentions.members']" label="每个成员每天最多" hint="分诊几次、替他查几次；成员自己只能设得更少，超过就只发简短提醒">
        <span class="small muted">分诊</span>
        <input class="input set-num" type="number" inputmode="numeric" min="0" max="1000" aria-label="每个成员每天最多分诊几次" :value="config.mentions.members.perDay.triage" @change="saveMentionMembers({ perDay: { ...config.mentions.members.perDay, triage: intIn($event, 0, 1000, 30) } })" />
        <span class="small muted">查</span>
        <input class="input set-num" type="number" inputmode="numeric" min="0" max="1000" aria-label="每个成员每天最多替他查几次" :value="config.mentions.members.perDay.handle" @change="saveMentionMembers({ perDay: { ...config.mentions.members.perDay, handle: intIn($event, 0, 1000, 10) } })" />
      </SetRow>

      <SetRow label="次数和时限" hint="没有决策模型时怎么分诊、每天最多几次、查多久" :off="off">
        <button class="btn ghost sm" :aria-expanded="showMore" @click="showMore = !showMore">{{ showMore ? "收起" : "展开" }}</button>
      </SetRow>
      <template v-if="showMore">
        <SetRow label="没有配置决策模型时" block :off="off">
          <UiSelect
            :model-value="config.mentions?.noDecision ?? 'general'"
            size="sm"
            width="100%"
            aria-label="没有决策模型时怎么分诊"
            :disabled="off"
            :options="[
              { value: 'general', label: '用通用模型分诊（助手的后端，一次不带工具的调用）' },
              { value: 'notify', label: '不分诊，都发简短提醒' },
              { value: 'handle', label: '不分诊，都交给助手先查（最费）' },
            ]"
            @change="(v) => saveMentions({ noDecision: v })"
          />
        </SetRow>
        <SetRow label="每天最多分诊" hint="次；超过就只发简短提醒" :off="off">
          <input class="input set-num" type="number" inputmode="numeric" min="0" max="1000" aria-label="每天最多分诊" :disabled="off" :value="config.mentions?.perDay?.triage ?? 80" @change="saveMentions({ perDay: { ...(config.mentions?.perDay ?? { triage: 80, handle: 1000 }), triage: Math.max(0, Math.min(1000, Math.round(Number(($event.target as HTMLInputElement).value)) || 0)) } })" />
        </SetRow>
        <SetRow label="每天最多交给助手查" hint="次；超过就只发简短提醒" :off="off">
          <input class="input set-num" type="number" inputmode="numeric" min="0" max="10000" aria-label="每天最多交给助手查" :disabled="off" :value="config.mentions?.perDay?.handle ?? 1000" @change="saveMentions({ perDay: { ...(config.mentions?.perDay ?? { triage: 80, handle: 1000 }), handle: Math.max(0, Math.min(10000, Math.round(Number(($event.target as HTMLInputElement).value)) || 0)) } })" />
        </SetRow>
        <SetRow label="查背景最多几分钟" hint="1–60；超过就发简短提醒" :off="off">
          <input class="input set-num" type="number" inputmode="numeric" min="1" max="60" aria-label="查背景最多几分钟" :disabled="off" :value="config.mentions?.timeoutMinutes ?? 10" @change="saveMentions({ timeoutMinutes: intIn($event, 1, 60, 10) })" />
        </SetRow>
      </template>
    </SetCard>

    <SetCard v-if="moduleOn('rules') || moduleOn('intake') || moduleOn('mentions')" id="set-first-look" title="快速通道和规则次数" :keys="['firstLook', 'rules']">
      <template #help>规则或关注打开“帮你回复”后，消息一来先跑选的预查，再让快模型在 {{ fl?.budgetSec ?? 90 }} 秒内看一眼：答完了、要接着查、要你定。只有要接着查才起深查。这里定第一条消息默认发到哪，每条规则和每个关注可以自己改。有人找你用上面的“先帮你回复”，结论总是作为提醒发给你。</template>
      <SetRow label="第一条消息默认发到哪" block>
        <UiSegmented :model-value="firstTo" size="sm" :options="FIRST_TO" aria-label="第一条消息默认发到哪" @change="(v) => saveFirstTo(v as FirstTo)" />
        <template #hint>{{ FIRST_TO_EFFECT[firstTo] }}</template>
      </SetRow>
      <SetRow label="帮你回复用的 AI" block>
        <div class="fast-ai">
          <code v-if="fastAI">{{ fastAI.what }}</code>
          <span v-else class="muted">看不到 AI 的设置</span>
          <router-link to="/agents?tab=agents&role=first-look" class="small">在 Agent 页换</router-link>
        </div>
        <template v-if="fastAI" #hint>{{ fastAI.from }}。和其他内置角色一样，在 Agent 页的“帮你回复”角色里改后端、模型和思考强度。</template>
      </SetRow>
      <SetRow v-if="fl && moduleOn('rules')" label="预查库" :hint="fl.probes.length ? `${fl.probes.length} 个预查：${fl.probes.slice(0, 3).map((p) => p.name).join('、')}${fl.probes.length > 3 ? ' 等' : ''}` : '还没有预查'">
        <router-link to="/rules/probes" class="btn sm">管理预查</router-link>
      </SetRow>
      <SetRow v-if="moduleOn('rules')" label="每条规则每天最多帮你回复" hint="默认 30 次；超过的照原来的路径交给规则的 Agent">
        <input class="input set-num" type="number" inputmode="numeric" min="0" aria-label="每条规则每天最多帮你回复几次" :value="rulePerDay" @change="saveFirstLook({ rulePerDay: intIn($event, 0, 100000, 30) }, '已保存每条规则每天帮你回复的次数')" />
      </SetRow>
      <SetRow v-if="moduleOn('rules')" :keys="['rules']" label="每条规则每小时最多请模型判断" hint="默认 60 次；超过的这一小时按没命中算，0 是不请模型">
        <input class="input set-num" type="number" inputmode="numeric" min="0" aria-label="每条规则每小时最多请模型判断几次" :value="aiPerHour" @change="saveAiPerHour(($event.target as HTMLInputElement).value)" />
      </SetRow>
      <SetRow v-if="moduleOn('situations')" label="持续跟进的卡片上带“接着查”" hint="默认不带；打开后可以在帮你回复的卡片上写一句，交回这一回的处理者接着查">
        <UiCheckbox :model-value="!!config.firstLook?.situationCanContinue" switch aria-label="持续跟进的卡片上带接着查" @change="(v) => saveFirstLook({ situationCanContinue: v }, v ? '持续跟进的卡片上带“接着查”' : '持续跟进的卡片上不带“接着查”')" />
      </SetRow>
    </SetCard>

    <SetCard id="set-others" title="别人补充进行中的会话" :keys="['sessions.others']">
      <template #help>一个人交代的事还在做，另一个人在同一个会话或话题里 @ 机器人时怎么办。你自己的补充一律照做；只有发起人能看的内容（个人记忆、个人空间）任何一档都不会对别人说。完全无关的另一件事，在话题里排到这一轮后面单独答，在群里从那条消息下另开话题。空间管理者可以另选一档。发起人在“我的账号”里选过的，优先用他的选择。</template>
      <SetRow label="默认" :hint="OTHERS_HINT[others]">
        <UiSegmented :model-value="others" size="sm" aria-label="别人补充进行中的会话时" :options="OTHERS" @change="saveOthers" />
      </SetRow>
    </SetCard>

    <SetCard v-if="moduleOn('lark') && config.lark?.guests" id="set-guests" title="访客提问" :keys="['lark.guests']">
      <template #help>没有登记为 omem 用户的同事在群里 @ 机器人，或别的机器人 @ 它时：先由“访客提问把关”角色判断该回答、拒绝还是不理（要它执行命令、查私人信息、问无关或敏感的事一律拒绝），再由“回答访客”角色只读这个群的空间（不读任何个人空间）和下面列出的空间作答。两个角色的模型在 Agent 页设置；把关建议用快的小模型，回答访客建议用不带本机命令行的后端。</template>
      <SetRow label="回答未登记的人和别的机器人">
        <UiCheckbox :model-value="!guestsOff" switch aria-label="回答未登记的人和别的机器人" @change="(v) => saveGuests({ enabled: v }, v ? '已开启访客提问' : '已关闭访客提问')" />
      </SetRow>
      <SetRow label="也回答他们的私聊" hint="私聊只读下面“开放给访客的空间”" :off="guestsOff">
        <UiCheckbox :model-value="!!config.lark.guests?.p2p" switch :disabled="guestsOff" aria-label="也回答未登记的人与机器人的私聊" @change="(v) => saveGuests({ p2p: v })" />
      </SetRow>
      <SetRow label="访客使用前需审批" hint="群里有审批人就发群卡，否则优先私聊主人。到时或用完次数后要重新申请。" :off="guestsOff">
        <UiCheckbox :model-value="!!config.lark.guests.requireApproval" switch :disabled="guestsOff" aria-label="访客使用前需审批" @change="(v) => saveGuests({ requireApproval: v })" />
      </SetRow>
      <template v-if="config.lark.guests.requireApproval">
        <SetRow label="默认使用时间（分钟）" hint="从批准时开始计时，审批人可在卡片上修改" :off="guestsOff">
          <input class="input set-num" type="number" inputmode="numeric" min="1" :disabled="guestsOff" aria-label="默认使用时间（分钟）" :value="config.lark.guests.approvalMinutes" @change="saveGuests({ approvalMinutes: intIn($event, 1, Number.MAX_SAFE_INTEGER, 30) })" />
        </SetRow>
        <SetRow label="默认使用次数" hint="包括发起申请的这一次提问" :off="guestsOff">
          <input class="input set-num" type="number" inputmode="numeric" min="1" :disabled="guestsOff" aria-label="默认使用次数" :value="config.lark.guests.approvalUses" @change="saveGuests({ approvalUses: intIn($event, 1, Number.MAX_SAFE_INTEGER, 5) })" />
        </SetRow>
      </template>
      <SetRow label="你也在群里时" block :off="guestsOff">
        <UiSelect
          :model-value="config.lark.guests?.ownerPresent ?? 'guest'"
          size="sm"
          width="100%"
          aria-label="你也在群里时怎么回答访客"
          :disabled="guestsOff"
          :options="[
            { value: 'guest', label: '和别处一样：把关后由“回答访客”受限回答' },
            { value: 'gated', label: '把关后由助理回答（像你自己问的一样，能用全部资料和工具）' },
            { value: 'free', label: '不把关，直接由助理回答' },
          ]"
          @change="(v) => saveGuests({ ownerPresent: v })"
        />
      </SetRow>
      <SetRow label="开放给访客的空间" hint="私聊只读这里选的；群聊还可读群所属的非个人空间" block :off="guestsOff">
        <UiSelect
          :model-value="(config.lark.guests?.spaces ?? []) as string[]"
          multiple
          :options="guestSpaceOptions"
          :disabled="guestsOff"
          aria-label="开放给访客的空间"
          placeholder="未选择空间"
          @change="saveGuestSpaces"
        />
      </SetRow>
      <SetRow label="每人每小时最多提问" hint="1–200" :off="guestsOff">
        <input :disabled="guestsOff" class="input set-num" type="number" inputmode="numeric" min="1" max="200" aria-label="每人每小时最多提问" :value="config.lark.guests?.perHour ?? 20" @change="saveGuests({ perHour: Math.max(1, Math.min(200, Math.round(Number(($event.target as HTMLInputElement).value) || 20))) })" />
      </SetRow>
      <SetRow label="回答访客时完全访问" :off="guestsOff">
        <template #hint>
          <span v-if="config.lark.guests?.fullAccess" class="warn-text">命令不进沙箱、不经审批：访客的话可能让它在这台机器上执行命令。只在回答访客的后端本来就不带本机命令行、或你信任群里的人时打开</span>
          <template v-else>命令不进沙箱、不经审批</template>
        </template>
        <UiCheckbox :model-value="!!config.lark.guests?.fullAccess" switch :disabled="guestsOff" aria-label="回答访客时完全访问" @change="(v) => saveGuests({ fullAccess: v }, v ? '已对访客打开完全访问' : '已对访客关闭完全访问')" />
      </SetRow>
    </SetCard>

    <SetCard v-if="moduleOn('lark') && config.lark?.commands" id="set-commands" title="私聊指令" :keys="['lark.commands']">
      <template #help>在你和别人的私聊里输入指令（每分钟用 lark-cli 读一次你发的私聊消息）。只有你亲手发出指令时，omem 才会以你的身份在那个私聊里发一条消息，结尾带上署名。</template>
      <SetRow label="开启私聊指令">
        <UiCheckbox :model-value="!commandsOff" switch aria-label="开启私聊指令" @change="(v) => saveCommands({ enabled: v }, v ? '已开启私聊指令' : '已关闭私聊指令')" />
      </SetRow>
      <SetRow label="代回" hint="读最近的私聊和指令后面的说明，以你的身份回复对方" :off="commandsOff">
        <input :disabled="commandsOff" class="input sm mono cmd-in" aria-label="代回指令" :value="config.lark.commands?.ai ?? '/ai'" @change="saveCommands({ ai: ($event.target as HTMLInputElement).value.trim() || '/ai' })" />
      </SetRow>
      <SetRow label="拉群" hint="建一个你、对方和机器人的群，机器人在群里接着处理" :off="commandsOff">
        <input :disabled="commandsOff" class="input sm mono cmd-in" aria-label="拉群指令" :value="config.lark.commands?.group ?? '/ai拉群'" @change="saveCommands({ group: ($event.target as HTMLInputElement).value.trim() || '/ai拉群' })" />
      </SetRow>
      <SetRow label="代回怎么发" :off="commandsOff">
        <template v-if="config.lark.commands?.signedVia === 'doubao'" #hint>每次代回建一个新的豆包会话，只交给它定稿的回复和对方是谁，原样发出后删除；发完读私聊核对</template>
        <UiSegmented size="sm" aria-label="代回怎么发" :model-value="config.lark.commands?.signedVia ?? 'lark-cli'" :options="[{ value: 'lark-cli', label: '用 lark-cli 发' }, { value: 'doubao', label: '经豆包发送' }]" @change="(v: string) => saveCommands({ signedVia: v })" />
      </SetRow>
      <div v-if="config.lark.commands?.signedVia === 'doubao'" class="set-pad"><DoubaoSendStatus /></div>
      <SetRow label="代回消息结尾的署名" :off="commandsOff">
        <input :disabled="commandsOff" class="input sm sig-in" aria-label="代回消息结尾的署名" :value="config.lark.commands?.signature ?? '（此消息由 AI 代发）'" @change="saveCommands({ signature: ($event.target as HTMLInputElement).value.trim() || '（此消息由 AI 代发）' })" />
      </SetRow>
      <SetRow label="读最近多少条私聊" hint="1–100" :off="commandsOff">
        <input :disabled="commandsOff" class="input set-num" type="number" inputmode="numeric" min="1" max="100" aria-label="读最近多少条私聊" :value="config.lark.commands?.context ?? 30" @change="saveCommands({ context: Math.max(1, Math.min(100, Math.round(Number(($event.target as HTMLInputElement).value) || 30))) })" />
      </SetRow>
    </SetCard>

    <SetCard v-if="moduleOn('lark') && config.lark?.invite" id="set-invite" title="拉人进群" :keys="['lark.invite']">
      <template #help>助手可以用你的身份把人或机器人拉进你所在的群。拉人每次都要你批准，卡片上列出每个群和每个人；拉机器人（omem 自己的，或在你的群里见过、认得出名字的）默认直接拉，事后在回复里告诉你。</template>
      <SetRow label="拉机器人进群也要我批准">
        <UiCheckbox :model-value="!!config.lark.invite?.botApproval" switch aria-label="拉机器人进群也要我批准" @change="(v) => saveConfig({ lark: { ...config.lark, invite: { ...(config.lark.invite ?? {}), botApproval: v } } }, v ? '拉机器人进群也要你批准' : '拉机器人进群不用批准')" />
      </SetRow>
    </SetCard>

    <SetCard id="set-reply-check" title="回复发出前的检查" :keys="['replies']">
      <template #help>回复里只有“我核对一下”“收到，我看看”，或只有“可能”“建议进一步确认”这类退路、没有结论和依据时，先不发，退回给 Agent 重写一次：要么给出结果和依据，要么说清缺哪一个信息。只拦这几种明显不是回答的样子，不判断回答对不对；它已经安排了之后回来（定了唤醒、交办了任务）时不拦。每次退回都记在那次运行里。</template>
      <SetRow label="空话和只有退路的回复退回重写一次">
        <UiCheckbox :model-value="config.replies?.check !== false" switch aria-label="空话和只有退路的回复退回重写一次" @change="(v) => saveConfig({ replies: { ...(config.replies ?? {}), check: v } }, v ? '已打开回复检查' : '已关闭回复检查')" />
      </SetRow>
    </SetCard>

    <SetCard id="set-reply-outcome" title="回复发出后看有没有用" :keys="['replies']">
      <template #help>助手的回答发出几小时后，取同一个会话或群里之后大家说的话，请决策模型标一个结果：解决了、被追问、被纠正、别人接手了、看不出；没人接话的不问模型。结果记在那次运行上（运行页能看到依据，标错了你可以改），数据页的“做得怎么样”按它统计。没配决策模型时只记“没人接话”。</template>
      <SetRow label="按之后大家说的话判断回复有没有用">
        <UiCheckbox :model-value="!outcomeOff" switch aria-label="按回复之后大家说的话判断它有没有用" @change="(v: boolean) => saveConfig({ replies: { ...config.replies, outcome: { ...(config.replies?.outcome ?? {}), enabled: v } } }, v ? '回复发出后会看后续' : '不再看回复的后续')" />
      </SetRow>
      <SetRow label="发出几小时后判断" hint="1–72" :off="outcomeOff">
        <input :disabled="outcomeOff" class="input set-num" type="number" inputmode="numeric" min="1" max="72" aria-label="发出几小时后判断" :value="config.replies?.outcome?.afterHours ?? 6" @change="saveReplyHours(($event.target as HTMLInputElement).value)" />
      </SetRow>
      <SetRow label="回扫" :off="outcomeOff">
        <template #hint><HelpText>发出满一天的回答，由 outcome-reviewer 读那个会话的整段对话：分成一件件事，重新判每次回答的结果、缺了什么，记下任务类型和查数记录；第一遍的标注留着，你标的和按表情记的不改。回扫只用 Agent 页给它选的那个 AI，它用不了时等它恢复，不换别的模型。</HelpText></template>
        <UiCheckbox :disabled="outcomeOff" :model-value="config.replies?.outcome?.review?.enabled !== false" switch aria-label="回扫回答" @change="(v: boolean) => saveReplyReview({ enabled: v }, v ? '回扫回答' : '不再回扫回答')" />
      </SetRow>
      <SetRow label="回扫的时段" hint="只在这段时间里排新的一段，默认凌晨；两个数一样是全天。按定时任务页的时区" :off="outcomeOff || config.replies?.outcome?.review?.enabled === false">
        <label class="hour-pair">
          <input :disabled="outcomeOff || config.replies?.outcome?.review?.enabled === false" class="input set-num" type="number" inputmode="numeric" min="0" max="23" aria-label="回扫开始（时）" :value="config.replies?.outcome?.review?.fromHour ?? 0" @change="saveReplyReviewHour('fromHour', ($event.target as HTMLInputElement).value)" />
          <span class="muted small">点到</span>
          <input :disabled="outcomeOff || config.replies?.outcome?.review?.enabled === false" class="input set-num" type="number" inputmode="numeric" min="0" max="24" aria-label="回扫结束（时）" :value="config.replies?.outcome?.review?.toHour ?? 7" @change="saveReplyReviewHour('toHour', ($event.target as HTMLInputElement).value)" />
          <span class="muted small">点</span>
        </label>
      </SetRow>
      <SetRow label="每天最多回扫几次回答" hint="1–5000" :off="outcomeOff || config.replies?.outcome?.review?.enabled === false">
        <input :disabled="outcomeOff || config.replies?.outcome?.review?.enabled === false" class="input set-num" type="number" inputmode="numeric" min="1" max="5000" aria-label="每天最多回扫几次回答" :value="config.replies?.outcome?.review?.max ?? 200" @change="saveReplyReviewMax(($event.target as HTMLInputElement).value)" />
      </SetRow>
    </SetCard>
  </div>
</template>

<style scoped>
.hour-pair { display: flex; align-items: center; gap: 8px; }
.hour-pair .set-num.input { width: 64px; }
.fast-ai {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 12px;
  min-width: 0;
}
.fast-ai code {
  overflow-wrap: anywhere;
  word-break: break-all;
}
.cmd-in {
  width: 140px;
}
.sig-in {
  width: 220px;
  max-width: 100%;
}
.warn-text {
  color: var(--warn);
}
</style>
