<script setup lang="ts">
import { ref, watch } from "vue";
import { fmtTime, relTime } from "../../../store";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import SetCard from "../../settings/components/SetCard.vue";
import SetRow from "../../settings/components/SetRow.vue";
import { joinText, type Settings } from "../lib/settings";

/** 机器人自动进需求群（docs/v2/loops/team-tracking.md 5.6）：开关、每天最多几个、最近进了哪些。 */
const props = defineProps<{ settings: Settings; owner: string; /** 看的人就是主人自己。 */ mine: boolean; busy: boolean; save: (join: Settings["join"]) => Promise<boolean> }>();
/** 主人自己打开时，默认连同他的身份一起，不要的话在下面去掉；别人打开的，由主人另外答应。 */
const setEnabled = (enabled: boolean) => props.save({ ...props.settings.join, enabled, ...(enabled && props.mine ? { asOwner: true } : {}) });
const perDay = ref(String(props.settings.join.perDay));
watch(() => props.settings.join.perDay, v => { perDay.value = String(v); });
async function setPerDay() {
  const n = Math.min(50, Math.max(1, Math.round(Number(perDay.value)) || props.settings.join.perDay));
  perDay.value = String(n);
  if (n !== props.settings.join.perDay) await props.save({ ...props.settings.join, perDay: n });
}
</script>

<template>
  <SetCard title="自动进需求群">
    <template #help>机器人自己进单子和共同的线对应的群，群里的消息归到这个空间。{{ owner }}允许的话先用{{ owner }}的身份拉，再用群里打开了“用我的身份把机器人拉进我的需求群”的成员的，都不行就私聊负责人，请他点一下。有外部人员的群先问{{ owner }}；被移出过的群不再自己进。</template>
    <SetRow label="让机器人自己进群" hint="单子绑了新的群时几分钟内去看，其余的每个工作日上午看一次。">
      <UiCheckbox :model-value="settings.join.enabled" switch size="sm" :disabled="busy" aria-label="让机器人自己进群" @change="setEnabled" />
    </SetRow>
    <SetRow :label="mine ? '可以用我的身份拉' : `用${owner}的身份拉`" :off="!settings.join.enabled" :hint="mine ? '你在里面的需求群，用你的飞书身份把机器人拉进去，只拉它一个。' : `只有${owner}自己能改。第一次打开自动进群时会问他一次。`">
      <UiCheckbox v-if="mine" :model-value="settings.join.asOwner" switch size="sm" :disabled="busy" aria-label="可以用我的身份拉" @change="v => save({ ...settings.join, asOwner: v })" />
      <span v-else class="small muted">{{ settings.join.asOwner ? "已经允许" : "还没允许" }}</span>
    </SetRow>
    <SetRow label="每天最多进几个群" :off="!settings.join.enabled">
      <input v-model="perDay" class="input sm set-num" type="number" inputmode="numeric" min="1" max="50" :disabled="busy" aria-label="每天最多进几个群" @change="setPerDay" />
    </SetRow>
    <div class="set-pad">
      <div class="small muted">最近进的群</div>
      <p v-if="!settings.joins.length" class="small muted none">还没有。</p>
      <ul v-else class="joins">
        <li v-for="j in settings.joins" :key="j.at + j.who.id">
          <span class="what">{{ j.group ?? "一个你看不到名字的群" }}<span class="result" :class="j.result">{{ joinText(j) }}</span></span>
          <span class="small muted">
            <router-link v-if="j.item?.canOpen" :to="`/${j.item.line ? 'work' : 'items'}/${j.item.id}`">{{ j.item.title }}</router-link><template v-else>{{ j.item?.title ?? "一件你打不开的事" }}</template>
            · 用{{ j.who.name }}的身份 · <span :title="fmtTime(j.at)">{{ relTime(j.at) }}</span>
          </span>
        </li>
      </ul>
    </div>
  </SetCard>
</template>

<style scoped>
.none { margin: 4px 0 0; }
.joins { margin: 4px 0 0; padding: 0; list-style: none; }
.joins li { display: grid; gap: 2px; padding: 7px 0; min-width: 0; overflow-wrap: anywhere; }
.joins li + li { border-top: 1px dashed var(--line); }
.what { display: flex; flex-wrap: wrap; gap: 2px 8px; font-size: 13px; }
.result { color: var(--muted); }
.result.joined { color: var(--ok); }
.result.pending { color: var(--warn); }
</style>
