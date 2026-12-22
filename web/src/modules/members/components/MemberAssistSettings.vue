<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { get, put } from "../../../api";
import { toast } from "../../../store";
import { routineText, type Routine } from "../../work/lib/routine";
import {
  choiceOf, choiceOptions, choicePatch, earlier, overrideSummary, SWITCH_LABEL, USE_HINT, USE_LABEL, USES, usesText,
  type AccountUse, type Assist, type AssistOverride, type AssistView, type Choice, type MembersAssist, type SwitchKey,
} from "../lib/member-assist";
import Icon from "../../../ui/Icon.vue";
import SetCard from "../../settings/components/SetCard.vue";
import SetRow from "../../settings/components/SetRow.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * 设置 → 成员 → 成员的助手 (`members.assist`, src/kernel/identity/member-assist.ts), the owner's alone. Without
 * `user`: the card on top of the page with the members' defaults and who has something set apart. With
 * `user`: under that member's row, each item following the default or set apart for them.
 */
const props = defineProps<{ user?: string; userName?: string }>();
/** `open`: the card asks for a member's row; `changed`: a member's routine after a save there. */
const emit = defineEmits<{ open: [id: string]; defaults: [value: Assist]; changed: [routine: Routine] }>();
const all = ref<MembersAssist | null>(null);
const one = ref<AssistView | null>(null);
const error = ref("");

async function load() {
  error.value = "";
  try {
    if (props.user) one.value = await get<AssistView>(`/api/members/${encodeURIComponent(props.user)}/assist`);
    else all.value = await get<MembersAssist>("/api/members/assist");
  } catch (e) {
    error.value = (e as Error).message;
  }
}
onMounted(load);

const defaults = computed<Assist | null>(() => all.value?.defaults ?? one.value?.defaults ?? null);
watch(defaults, value => { if (!props.user && value) emit("defaults", value); });
const ownerAt = computed(() => all.value?.ownerTodayAt ?? one.value?.ownerTodayAt ?? "09:30");
/** What the rows show: the defaults, or what applies to this member. */
const values = computed<Assist | null>(() => (props.user ? one.value?.effective ?? null : defaults.value));
const override = computed<AssistOverride>(() => one.value?.override ?? {});
const who = computed(() => props.userName ?? "成员");

/** `null` (a member's row): everything set apart for them goes back to the defaults. */
async function save(change: Record<string, unknown> | null, said: string) {
  try {
    const r = await put<MembersAssist>("/api/members/assist", props.user ? { people: { [props.user]: change } } : { defaults: change });
    if (!props.user) all.value = r;
    else {
      const mine = r.members.find((m) => m.id === props.user);
      if (mine) one.value = { ...mine, defaults: r.defaults, ownerTodayAt: r.ownerTodayAt };
      else await load();
      if (one.value) emit("changed", one.value.routine);
    }
    toast(said, "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const onOff = (v: boolean) => (v ? "打开" : "关掉");
function setSwitch(key: SwitchKey, on: boolean) {
  return save({ [key]: on }, `成员默认${onOff(on)}${SWITCH_LABEL[key]}`);
}
function choose(key: SwitchKey, v: Choice) {
  return save(choicePatch(key, v), v === "default" ? `${who.value}的${SWITCH_LABEL[key]}改回跟默认` : `替${who.value}${onOff(v === "on")}${SWITCH_LABEL[key]}`);
}

// 用谁的 AI: the sources in order; a member's row may follow the default or keep its own order.
const ownUses = computed(() => !props.user || override.value.uses !== undefined);
const uses = computed<AccountUse[]>(() => values.value?.uses ?? []);
const missing = computed(() => USES.filter((u) => !uses.value.includes(u)).map((u) => ({ value: u, label: USE_LABEL[u], hint: USE_HINT[u] })));
const saveUses = (next: AccountUse[] | null) => save({ uses: next }, next ? `账号来源：${usesText(next)}` : `${who.value}的账号来源改回跟默认`);
/** Each source's readiness for this member (their row only). */
const sources = computed(() => one.value?.routine.sources ?? []);

function setPerDay(event: Event) {
  const el = event.target as HTMLInputElement;
  const raw = el.value.trim();
  if (!raw && props.user) return save({ perDay: null }, `${who.value}的每天上限改回跟默认`);
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 200) {
    el.value = String(props.user ? override.value.perDay ?? "" : values.value?.perDay ?? "");
    return toast("每天最多写 0–200 的整数", "error");
  }
  return save({ perDay: n }, `每天最多 ${n} 次`);
}
function setTodayAt(event: Event) {
  const el = event.target as HTMLInputElement;
  const raw = el.value.trim();
  if (!raw) return save({ todayAt: null }, props.user ? `${who.value}的事项卡时间改回跟默认` : "事项卡跟你的“今天”同一时间发");
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(raw)) {
    el.value = (props.user ? override.value.todayAt : values.value?.todayAt) ?? "";
    return toast("时间请写成 HH:mm", "error");
  }
  return save({ todayAt: raw }, `事项卡 ${raw} 发`);
}
/** The time the card goes, as the placeholder when none is set here. */
const atPlaceholder = computed(() => (props.user ? defaults.value?.todayAt ?? ownerAt.value : ownerAt.value));

const HINT: Record<SwitchKey, string> = {
  routine: "每天看他们自己的线、自己推进下一步、跟进事项、接手和核对流程、收尾。要花 AI 的钱，默认关",
  today: "要他定的下一步、等他做的事、三天内到期的事。绑了飞书由机器人私聊发，没绑只在工作页看。成员自己能关",
  flowReview: "他事项上的流程走完或停下时，写好的回顾发给他",
  push: "助手自己发起的事项提醒（整理、巡检、事项跟进和收尾、流程、事项汇总）推到他的飞书私聊；不推的照样记在网页的通知里。成员自己能关",
  listen: "他能在自己的关注页建关注：看他采集的群和机器人也在、他也在的群，用他的身份和上面的 AI 账号来源运行，算进每天的次数；回群里的先拟成草稿私聊给他，他点发送后由机器人发。和能力表里的“观察自己的群”是同一项",
  skills: "他能建只有自己的助手会用的技能（说明文字和参考资料，不带脚本），别的成员看不到，你看得到；用得好可以提给团队。和能力表里的“建自己的技能”是同一项",
};
const ROWS: SwitchKey[] = ["routine", "today", "flowReview", "push", "listen", "skills"];
const selfOff = (key: "push" | "today") => one.value?.self[key] === false;
const hasOverride = computed(() => Object.keys(override.value).length > 0);
async function clearAll() {
  await save(null, `${who.value}的都改回跟默认`);
}
</script>

<template>
  <component :is="user ? 'div' : SetCard" v-bind="user ? { class: 'ma-embed' } : { id: 'set-member-assist', title: '成员的助手', keys: ['members.assist'] }">
    <template v-if="!user" #help>你给成员的助手开哪些：替他们推进自己的线、用谁的 AI、每天最多几次、每天的事项卡、流程回顾、推到飞书。这里是所有成员的默认，下面每个成员的详情里可以逐项单独设。推到飞书和每天的卡，成员可以在账号页自己关掉。</template>
    <Skeleton v-if="!values && !error" variant="list" :rows="3" />
    <div v-else-if="error" class="set-pad row" role="alert"><span class="grow small">读不到成员的助手：{{ error }}</span><button class="btn ghost sm" @click="load">重试</button></div>
    <template v-else-if="values && defaults">
      <template v-for="key in ROWS" :key="key">
        <SetRow :label="SWITCH_LABEL[key]">
          <template #hint>
            <template v-if="user && key === 'routine'"><span :class="one!.routine.on && !one!.routine.ready ? 'warn-text' : ''">{{ routineText(one!.routine, who) }}</span></template>
            <template v-else-if="user && (key === 'push' || key === 'today') && one![key].locked">你给{{ who }}关了，他自己打不开</template>
            <template v-else-if="user && (key === 'push' || key === 'today') && selfOff(key)">{{ who }}自己关了</template>
            <template v-else-if="user && (key === 'push' || key === 'today') && values[key] && !one![key].lark">{{ who }}还没绑定飞书：只在网页上看</template>
            <template v-else>{{ HINT[key] }}</template>
          </template>
          <div class="ma-ctl">
            <span v-if="key === 'today' && values.today" class="time-chip">
              <input class="time" :value="(user ? override.todayAt : values.todayAt) ?? ''" :placeholder="atPlaceholder" :aria-label="`${user ? who : '成员'}每天的事项卡几点发`" :title="'空着：' + atPlaceholder + ' 发'" maxlength="5" @change="setTodayAt" />
            </span>
            <UiSegmented v-if="user" :model-value="choiceOf(override, key)" size="sm" :aria-label="`${who}的${SWITCH_LABEL[key]}`" :options="choiceOptions(defaults, key)" @change="(v: Choice) => choose(key, v)" />
            <UiCheckbox v-else switch :model-value="values[key]" :aria-label="`成员默认${SWITCH_LABEL[key]}`" @change="(v) => setSwitch(key, v)" />
          </div>
        </SetRow>
        <template v-if="key === 'routine'">
          <SetRow label="用谁的 AI" block :off="!values.routine">
            <template #hint>按顺序试，前面的用不了才用后面的。{{ user && !ownUses ? `跟默认：${usesText(defaults.uses)}` : "" }}</template>
            <div class="ma-uses">
              <template v-if="ownUses">
                <span v-for="(u, i) in uses" :key="u" class="use-chip" :title="USE_HINT[u]">
                  <span class="use-n">{{ i + 1 }}</span>
                  <span class="ellipsis">{{ USE_LABEL[u] }}</span>
                  <button v-if="i > 0" class="x" type="button" :aria-label="`${USE_LABEL[u]}往前挪`" title="往前挪" @click="saveUses(earlier(uses, u))"><Icon name="left" :size="12" /></button>
                  <button v-if="uses.length > 1" class="x" type="button" :aria-label="`不用${USE_LABEL[u]}`" title="不用这种" @click="saveUses(uses.filter((x) => x !== u))"><Icon name="x" :size="12" /></button>
                </span>
                <UiSelect v-if="missing.length" variant="inline" :model-value="''" placeholder="＋ 加一种" aria-label="加一种账号来源" :options="missing" @change="(v) => saveUses([...uses, v as AccountUse])" />
                <button v-if="user" class="btn ghost sm" type="button" @click="saveUses(null)">改回跟默认</button>
              </template>
              <button v-else class="btn ghost sm" type="button" @click="saveUses([...defaults.uses])">单独设</button>
            </div>
            <ul v-if="user && sources.length" class="ma-sources small">
              <li v-for="s in sources" :key="s.use"><span :class="s.ok ? 'ok-text' : 'muted'">{{ s.ok ? "能用" : "用不了" }}</span> {{ s.label }}<template v-if="!s.ok && s.reason">：{{ s.reason }}</template></li>
            </ul>
          </SetRow>
          <SetRow label="每天最多" :off="!values.routine">
            <template #hint>例行推进每人每天最多排几次；成员自己点的“更新”“就这么做”不算。<template v-if="user">今天排了 {{ one!.routine.today ?? 0 }} 次。</template></template>
            <label class="ma-num">
              <input class="input set-num" type="number" inputmode="numeric" min="0" max="200" :value="user ? override.perDay ?? '' : values.perDay" :placeholder="String(defaults.perDay)" :aria-label="`${user ? who : '成员'}每天最多几次例行推进`" @change="setPerDay" />
              <span class="muted small">次</span>
            </label>
          </SetRow>
        </template>
      </template>
      <div v-if="user && hasOverride" class="ma-foot small">
        <span class="muted">单独设了：{{ overrideSummary(override) }}</span>
        <button class="btn ghost sm" type="button" @click="clearAll">都改回跟默认</button>
      </div>
      <div v-if="!user && all?.members.length" class="set-pad ma-people">
        <div v-for="m in all.members" :key="m.id" class="ma-person small">
          <span class="ma-name ellipsis">{{ m.name }}</span>
          <span class="ma-state ellipsis" :class="{ 'warn-text': m.routine.on && !m.routine.ready }" :title="routineText(m.routine, m.name)">{{ routineText(m.routine, m.name) }}</span>
          <span class="muted ellipsis ma-own" :title="overrideSummary(all.people[m.id] ?? {})">{{ overrideSummary(all.people[m.id] ?? {}) || "都跟默认" }}</span>
          <button class="btn ghost sm" type="button" :aria-label="`单独设${m.name}的助手`" @click="emit('open', m.id)">单独设</button>
        </div>
      </div>
    </template>
  </component>
</template>

<style scoped>
.warn-text {
  color: var(--warn);
}
.ok-text {
  color: var(--ok, var(--accent));
}
.grow {
  flex: 1;
  min-width: 0;
}
.ma-embed {
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 0 12px;
  min-width: 0;
}
.ma-ctl {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  justify-content: flex-end;
}
.time-chip {
  display: inline-flex;
  align-items: center;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--panel);
}
.time {
  width: 46px;
  border: 0;
  background: none;
  font: inherit;
  font-size: 13px;
  font-family: var(--mono);
  color: var(--ink);
  padding: 0;
}
.ma-uses {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.use-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-width: 0;
  height: 28px;
  padding: 0 4px 0 4px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--panel);
  font-size: 13px;
}
.use-n {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 20px;
  height: 20px;
  border-radius: 999px;
  background: var(--soft, var(--line));
  font-size: 12px;
  font-family: var(--mono);
}
.use-chip .x {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 20px;
  height: 20px;
  border: 0;
  border-radius: 999px;
  background: none;
  color: var(--muted);
  cursor: pointer;
}
.use-chip .x:hover {
  color: var(--ink);
  background: var(--line);
}
.ma-sources {
  margin: 8px 0 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 2px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.ma-num {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ma-num .set-num.input {
  width: 72px;
}
.ma-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 0;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.ma-foot .muted {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.ma-people {
  display: grid;
  gap: 4px;
}
.ma-person {
  display: grid;
  grid-template-columns: minmax(48px, 96px) minmax(0, 1.4fr) minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 4px 0;
}
@media (max-width: 640px) {
  .ma-person {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .ma-person .ma-state,
  .ma-person .ma-own {
    grid-column: 1 / -1;
    grid-row: auto;
  }
  .ma-person .ma-state {
    order: 3;
  }
  .ma-person .ma-own {
    order: 4;
  }
}
</style>
