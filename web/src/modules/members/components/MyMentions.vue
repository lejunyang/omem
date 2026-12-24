<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import { get, post, put } from "../../../api";
import { moduleOn } from "../../../lib/caps";
import { ownerCalled } from "../../../lib/owner-name";
import { state, toast } from "../../../store";
import HelpText from "../../../ui/HelpText.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import MyMentionRow from "./MyMentionRow.vue";
import { shownAs, TO, REPLY, type MentionPrefs, type MyMentions } from "../lib/my-mentions";

/**
 * 账号页 → 有人找你（GET / PUT /api/mentions/mine，src/kernel/runs/mention-settings.ts）：一个成员自己的提醒设置。
 * 和本人在 设置 → 代你回复 里的是同一套，每一项都写明是自己设的还是跟着默认，自己设的可以一键改回。
 * 做不到的几项留在原处写清原因，不藏起来。
 */
const route = useRoute();
const ownerName = computed(() => ownerCalled(state.me));
const mine = ref<MyMentions | null>(null);
const error = ref(""), busy = ref(false);
const card = ref<HTMLElement>();
async function load() {
  error.value = "";
  try {
    mine.value = await get<MyMentions>("/api/mentions/mine");
  } catch (e) {
    error.value = (e as Error).message;
  }
}
const shown = computed(() => moduleOn("mentions") && !!state.me && state.me.role !== "owner" && state.me.role !== "observer");
onMounted(async () => {
  if (!shown.value) return;
  await load();
  // 提醒里“在哪儿改”的链接指到这里。
  if (route.query.card === "mentions") void nextTick(() => card.value?.scrollIntoView({ block: "start" }));
});

async function save(patch: { [K in keyof MentionPrefs]?: MentionPrefs[K] | null }, note = "已保存") {
  if (busy.value) return;
  busy.value = true;
  try {
    mine.value = await put<MyMentions>("/api/mentions/mine", patch);
    toast(note, "ok");
  } catch (e) {
    toast((e as Error).message, "error");
    await load();
  } finally {
    busy.value = false;
  }
}
const off = computed(() => !mine.value?.values.enabled || !mine.value.allow);
/** 一行上“跟着默认 / 自己设的”和恢复默认要的几样。 */
const row = (key: keyof MentionPrefs) => ({
  own: mine.value!.own.includes(key), busy: busy.value, fallback: shownAs(key, mine.value!.defaults[key]),
  onReset: () => void save({ [key]: null }, "改回默认了"),
});
const int = (e: Event, max: number) => Math.max(0, Math.min(max, Math.round(Number((e.target as HTMLInputElement).value)) || 0));
/** 草稿停拟着：为什么、到哪天再试。 */
const rest = computed(() => {
  const r = mine.value?.values["reply.group"] === "draft" ? mine.value.replies.rests.group : undefined;
  return r ? `${r.why}，${new Date(r.until).getMonth() + 1} 月 ${new Date(r.until).getDate()} 日再试` : "";
});
async function endRest() {
  try {
    await post("/api/mentions/reply-rest/end", { kind: "group" });
    toast("下一条起接着拟回复", "ok");
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const statsText = computed(() => {
  const r = mine.value?.replies;
  return r?.samples ? `近 60 天 ${r.samples} 条找你的消息，拟了 ${r.drafts} 条回复：照发 ${r.sent}、改后发 ${r.edited}、没发 ${r.dropped}。` : "";
});
</script>

<template>
  <section v-if="shown" id="my-mentions" ref="card" class="stack">
    <h2 class="section-title">有人找你</h2>
    <HelpText class="note">群里有人 @ 你，过几分钟你还没处理时，先判断是什么事：不用管、简短提醒你，还是先替你查一下再提醒，查到的附上建议的回复。只看机器人和你都在的群，还有你自己打开采集的聊天；不按名字猜是不是找你。</HelpText>
    <p v-if="error" class="small warn-text" role="alert">{{ error }} <button type="button" class="btn ghost sm" @click="load">重试</button></p>
    <Skeleton v-else-if="!mine" variant="lines" :rows="4" />
    <div v-else class="card">
      <p v-if="!mine.allow" class="set-pad small muted first">{{ ownerName }}还没有开放给成员用，下面的设置改了也不会生效。</p>
      <p v-else-if="mine.unavailable.lark" class="set-pad small warn-text first">{{ mine.unavailable.lark }}，打开了也收不到提醒。</p>
      <MyMentionRow label="有人找你时提醒我" v-bind="row('enabled')" hint="关掉后，还没发出去的提醒也不再发">
        <UiCheckbox :model-value="mine.values.enabled" switch :disabled="busy || (!mine.allow && !mine.values.enabled)" aria-label="有人找你时提醒我" @change="(v) => save({ enabled: v }, v ? '有人找你时会提醒你' : '已关掉，不再提醒')" />
      </MyMentionRow>
      <p v-if="!off && mine.ai" class="set-pad small muted">现在没有你能用的 AI（{{ mine.ai }}），只发简短提醒，不判断也不查。</p>
      <MyMentionRow label="私聊也算" v-bind="row('p2p')" :off="off" :hint="mine.unavailable.p2p ?? '你采集进来的私聊里别人发给你的消息'">
        <UiCheckbox :model-value="mine.values.p2p && !mine.unavailable.p2p" switch :disabled="busy || !!mine.unavailable.p2p" aria-label="私聊也算" @change="(v) => save({ p2p: v })" />
      </MyMentionRow>
      <MyMentionRow label="等几分钟再开始" v-bind="row('delayMinutes')" :off="off" hint="0–240，给你自己先看的时间">
        <input class="input set-num" type="number" inputmode="numeric" min="0" max="240" aria-label="消息发出后等几分钟再开始" :disabled="busy" :value="mine.values.delayMinutes" @change="save({ delayMinutes: int($event, 240) })" />
      </MyMentionRow>
      <MyMentionRow label="提醒发到" v-bind="row('to')" :off="off" hint="发在原来的群里时只有你看得到；发不出时改发私聊。附了回复草稿的提醒都发私聊。免打扰时段按你自己设的，没设按默认">
        <UiSegmented size="sm" aria-label="提醒发到" :model-value="mine.values.to" :options="TO" @change="(v: MentionPrefs['to']) => save({ to: v })" />
      </MyMentionRow>
      <MyMentionRow label="在那里回复了就算处理过" v-bind="row('skipWhen.replied')" :off="off">
        <UiCheckbox :model-value="mine.values['skipWhen.replied']" switch :disabled="busy" aria-label="在那里回复了就算处理过" @change="(v) => save({ 'skipWhen.replied': v })" />
      </MyMentionRow>
      <MyMentionRow label="点了表情就算处理过" v-bind="row('skipWhen.reacted')" :off="off">
        <UiCheckbox :model-value="mine.values['skipWhen.reacted']" switch :disabled="busy" aria-label="点了表情就算处理过" @change="(v) => save({ 'skipWhen.reacted': v })" />
      </MyMentionRow>
      <MyMentionRow label="已读就算处理过" :hint="mine.unavailable.read" off>
        <UiCheckbox :model-value="false" switch disabled aria-label="已读就算处理过（做不到）" />
      </MyMentionRow>
      <MyMentionRow label="判断时要看的说明" v-bind="row('guidance')" :off="off" block hint="哪些人、哪些群、哪类事一定要提醒或不用管">
        <textarea class="textarea" rows="3" maxlength="4000" aria-label="判断时要看的说明" :disabled="busy" :value="mine.values.guidance" placeholder="例如：项目 A 群里问接口的都先查；团建通知不用提醒；小王找我的一律提醒" @change="save({ guidance: ($event.target as HTMLTextAreaElement).value.trim() })" />
      </MyMentionRow>
      <MyMentionRow label="每天最多判断几次" v-bind="row('perDay.triage')" :off="off" :hint="`最多 ${mine.limits.triage} 次，今天 ${mine.today.triage} 次；超过就只发简短提醒`">
        <input class="input set-num" type="number" inputmode="numeric" min="0" :max="mine.limits.triage" aria-label="每天最多判断几次" :disabled="busy" :value="mine.values['perDay.triage']" @change="save({ 'perDay.triage': int($event, mine.limits.triage) })" />
      </MyMentionRow>
      <MyMentionRow label="每天最多替我查几次" v-bind="row('perDay.handle')" :off="off" :hint="`最多 ${mine.limits.handle} 次，今天 ${mine.today.handle} 次；超过就只发简短提醒`">
        <input class="input set-num" type="number" inputmode="numeric" min="0" :max="mine.limits.handle" aria-label="每天最多替我查几次" :disabled="busy" :value="mine.values['perDay.handle']" @change="save({ 'perDay.handle': int($event, mine.limits.handle) })" />
      </MyMentionRow>
      <MyMentionRow label="群里回复对方" v-bind="row('reply.group')" :off="off" hint="草稿：拟好了你点发送才发。自动：不用你拍板的由机器人直接回，回了什么告诉你。都是机器人以它自己的身份回，不会以你的身份发">
        <UiSegmented size="sm" aria-label="群里回复对方" :model-value="mine.values['reply.group']" :options="REPLY" @change="(v: MentionPrefs['reply.group']) => save({ 'reply.group': v })" />
      </MyMentionRow>
      <p v-if="!off && rest" class="set-pad small muted">先不拟回复：{{ rest }}；这期间只提醒你。<button type="button" class="btn ghost sm" @click="endRest">还是继续拟</button></p>
      <MyMentionRow label="私聊里回复对方" :hint="mine.unavailable.replyP2p" off>
        <span class="small muted">做不到</span>
      </MyMentionRow>
      <MyMentionRow v-if="mine.values['reply.group'] !== 'off'" label="连续照发几次草稿后问我要不要改成自动" v-bind="row('reply.promoteAfter')" :off="off" hint="0 是不问">
        <input class="input set-num" type="number" inputmode="numeric" min="0" max="100" aria-label="连续照发几次草稿后问我要不要改成自动" :disabled="busy" :value="mine.values['reply.promoteAfter']" @change="save({ 'reply.promoteAfter': int($event, 100) })" />
      </MyMentionRow>
      <p v-if="statsText" class="set-pad small muted">{{ statsText }}</p>
    </div>
  </section>
</template>

<style scoped>
.note {
  margin: -4px 0 0;
}
.set-pad {
  margin: 0;
}
.card > :first-child {
  border-top: 0;
}
</style>
