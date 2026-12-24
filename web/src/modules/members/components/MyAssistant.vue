<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, put } from "../../../api";
import MemberQuietHours from "./MemberQuietHours.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import { state, toast } from "../../../store";
import { capAnywhere, featureOn as active, moduleOn } from "../../../lib/caps";
import { ownerCalled } from "../../../lib/owner-name";
import { selfHint, SWITCH_LABEL, usesText, type AssistView } from "../lib/member-assist";

/**
 * 助手替我做的事 (GET/PUT /api/me/assist, src/kernel/identity/member-assist.ts): what the owner turned on for me — the
 * routine work on my lines and whose AI it uses, the review when a flow of mine ends, my daily item
 * card, whether item notices reach my Feishu, and whether progress is asked with an @ in a group. The last
 * three are mine to turn off; so is how many reminders a day may be pushed to me. Whether the bot may be brought into my requirements' groups as me is mine alone.
 */
const ownerName = computed(() => ownerCalled(state.me));
const assist = ref<AssistView | null>(null);
async function loadAssist() {
  if (!state.me || state.me.role === "owner" || state.me.role === "observer" || !active("items") || !capAnywhere("items.edit")) return;
  assist.value = await get<AssistView>("/api/me/assist").catch(() => null);
}
const routine = computed(() => assist.value?.routine ?? null);
const setSelf = (key: "push" | "today" | "groupAsk" | "joinGroups", on: boolean) => save({ [key]: on }, on ? "已打开" : "已关掉");
/** 空着是跟默认。 */
function setPerDay(event: Event) {
  const text = (event.target as HTMLInputElement).value.trim();
  void save({ noticesPerDay: text ? Number(text) : null }, text ? "改好了" : "改回默认了");
}
async function save(patch: Record<string, unknown>, note: string) {
  try {
    assist.value = await put<AssistView>("/api/me/assist", patch);
    toast(note, "ok");
  } catch (e) {
    toast((e as Error).message, "error");
    assist.value = await get<AssistView>("/api/me/assist").catch(() => assist.value);
  }
}
const routineHint = computed(() => {
  const r = routine.value;
  if (!r) return "";
  const what = "每天看一次你自己的线：写现状、提下一步、跟进没动的事、问要不要结束。";
  if (!r.on) return `${what}要花 AI 的钱，只有${ownerName.value}能打开。`;
  const use = r.sources?.find((s) => s.ok);
  const count = r.perDay !== undefined ? `今天 ${r.today ?? 0}/${r.perDay} 次。` : "";
  return r.ready ? `${what}现在走${use?.label ?? "能用的账号"}。${count}` : `开着，但现在不会跑：${r.reason ?? "没有可用的 AI 账号"}。`;
});
onMounted(loadAssist);
</script>

<template>
  <section v-if="assist && routine" class="stack my-assistant">
    <h2 class="section-title">助手替我做的事</h2>
    <p class="muted small sec-note">{{ ownerName }}给你开了哪些、现在能不能跑。推到飞书和每天的事项卡你可以自己关；例行推进和用谁的 AI 要花钱，只有{{ ownerName }}能开。</p>
    <div class="card pad stack assist">
      <div v-if="active('lines')" class="row wrap feature">
        <div class="stack tight">
          <span>{{ SWITCH_LABEL.routine }}<span class="badge" :class="routine.on ? (routine.ready ? 'accent' : 'warn') : ''">{{ routine.on ? (routine.ready ? "开着" : "开着，现在不跑") : "没开" }}</span></span>
          <span class="muted small">{{ routineHint }}</span>
        </div>
      </div>
      <div v-if="active('lines') && routine.on" class="stack tight small">
        <span class="muted">用谁的 AI：{{ usesText(assist.effective.uses) }}</span>
        <ul class="sources">
          <li v-for="s in routine.sources ?? []" :key="s.use"><span :class="s.ok ? 'ok-text' : 'muted'">{{ s.ok ? "能用" : "用不了" }}</span> {{ s.label }}<template v-if="!s.ok && s.reason">：{{ s.reason }}</template></li>
        </ul>
      </div>
      <div v-if="active('flows')" class="row wrap feature">
        <div class="stack tight">
          <span>{{ SWITCH_LABEL.flowReview }}<span class="badge" :class="assist.effective.flowReview ? 'accent' : ''">{{ assist.effective.flowReview ? "开着" : "没开" }}</span></span>
          <span class="muted small">你事项上的流程走完或停下时，把写好的回顾发给你。{{ ownerName }}给你开的。</span>
        </div>
      </div>
      <div class="row wrap feature">
        <div class="stack tight">
          <span>{{ SWITCH_LABEL.today }}</span>
          <span class="muted small">{{ selfHint("today", assist, ownerName) }}</span>
        </div>
        <span class="spacer" />
        <UiCheckbox :model-value="assist.today.on" switch size="sm" :disabled="assist.today.locked" aria-label="每天一张我的事项卡" @change="(v) => setSelf('today', v)" />
      </div>
      <div v-if="moduleOn('lark')" class="row wrap feature">
        <div class="stack tight">
          <span>{{ SWITCH_LABEL.push }}</span>
          <span class="muted small">{{ selfHint("push", assist, ownerName) }}</span>
        </div>
        <span class="spacer" />
        <UiCheckbox :model-value="assist.push.on" switch size="sm" :disabled="assist.push.locked" aria-label="助手自己发起的事项提醒推到我的飞书" @change="(v) => setSelf('push', v)" />
      </div>
      <div v-if="active('lines')" class="row wrap feature">
        <div class="stack tight">
          <span>问进度时在群里 @ 我</span>
          <span class="muted small">{{ assist.self.groupAsk === false ? "不在群里 @ 你：问题只出现在工作页的“需要你处理”和每天的事项卡上。" : "机器人问你手上的事到哪了时，在相关的群里 @ 你。关掉后只在工作页和每天的事项卡上问。" }}</span>
        </div>
        <span class="spacer" />
        <UiCheckbox :model-value="assist.self.groupAsk !== false" switch size="sm" aria-label="问进度时在群里 @ 我" @change="(v) => setSelf('groupAsk', v)" />
      </div>
      <div v-if="moduleOn('lark') && moduleOn('tracking')" class="row wrap feature">
        <div class="stack tight">
          <span>用我的身份把机器人拉进我的需求群</span>
          <span class="muted small">{{ assist.self.joinGroups ? "你在里面的需求群，机器人还没进去时用你的飞书身份拉它，只拉它一个，每次都有记录。" : "打开后，你在里面的需求群，机器人可以用你的飞书身份自己进去，不用每次点卡片。" }}要先<router-link to="/login?provider=lark&amp;features=chat-invite">授权“拉人进群”</router-link>。</span>
        </div>
        <span class="spacer" />
        <UiCheckbox :model-value="assist.self.joinGroups === true" switch size="sm" aria-label="用我的身份把机器人拉进我的需求群" @change="(v) => setSelf('joinGroups', v)" />
      </div>
      <div class="row wrap feature">
        <div class="stack tight">
          <span>每天最多直接提醒我几条</span>
          <span class="muted small">再多的进下一次汇总，一条不丢；0 是不限，空着跟默认的 {{ assist.noticesPerDay || "不限" }}。要你回答或审批的、omem 自己出了问题的、紧急的、到点的和别人直接找你的不算。</span>
        </div>
        <span class="spacer" />
        <input class="input sm per-day" type="number" min="0" max="1000" :value="assist.self.noticesPerDay ?? ''" :placeholder="String(assist.noticesPerDay)" aria-label="每天最多直接提醒我几条" @change="setPerDay" />
      </div>
      <MemberQuietHours v-if="active('lines')" :assist="assist" @update="(v) => (assist = v)" />
    </div>
  </section>
</template>

<style scoped>
.tight {
  gap: 2px;
}
.feature {
  border-top: 1px solid var(--line);
  padding-top: 6px;
  gap: 8px;
  min-width: 0;
}
.sec-note {
  margin: -4px 0 0;
  max-width: 62ch;
}
.assist > .feature:first-child {
  border-top: 0;
  padding-top: 0;
}
.assist .badge {
  margin-left: 8px;
}
.per-day {
  width: 84px;
}
.sources {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 2px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.ok-text {
  color: var(--ok);
}
</style>
