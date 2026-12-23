<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { get } from "../../../api";
import { state, toast } from "../../../store";
import { SITUATION_LIMITS, SITUATION_REPLY_OPTIONS, type SituationFormValue, type SituationLimits } from "../../intake/lib/listen";
import TemplateSelect from "../../agent/components/answer/TemplateSelect.vue";
import { kindOn } from "../../../lib/caps";
import FirstLookFields from "../../rules/components/FirstLookFields.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";

/**
 * What a 持续跟进 rule does when it fires (docs/v2/loops/situations.md), under its action on the rules page:
 * what the owner cares about each time, who handles it, in which space, what may go to this time's
 * group, and 快速通道's three settings. The rule's name, on / off and trigger are the rule's own fields.
 */
const model = defineModel<SituationFormValue>({ required: true });

/** The Agent profiles that may handle it, 主助手 first. */
const specs = ref<{ name: string; description?: string }[]>([]);
onMounted(() => void get<{ name: string; description?: string }[]>("/api/agents").then((r) => (specs.value = r)).catch(() => {}));
const specOptions = computed(() => {
  const list = [{ value: "assistant", label: "主助手", hint: "你的主助手，带着你挂的技能" }];
  for (const s of specs.value) if (s.name !== "assistant") list.push({ value: s.name, label: s.name, hint: s.description ?? "" });
  if (model.value.spec && !list.some((o) => o.value === model.value.spec)) list.push({ value: model.value.spec, label: model.value.spec, hint: "档案不在了" });
  return list;
});
const spaceOptions = computed(() => state.spaces.map((s) => ({ value: s.id, label: s.name })));

const teamUnavailable = computed(() => {
  const f = model.value;
  if (!f.byChat) return "先打开“按群分次”。";
  if (!state.spaces.some(s => s.id === f.spaceId && s.kind === "project")) return "先选择项目空间。";
  if (f.delegated) return "这条规则已指定代办成员。";
  if (f.handlesOthers) return "这条规则已设为由你接手别人的问题。";
  if (f.reply === "shadow") return "影子档不发卡。";
  return "";
});
watch(() => [model.value.byChat, model.value.fast.firstLook], ([byChat, fast]) => {
  if (!byChat || !fast) model.value.teamFirstLook = false;
});

/** A limit typed in: a whole number in range, otherwise the field goes back to what it was. */
function setLimit(key: keyof SituationLimits, e: Event, label: string) {
  const input = e.target as HTMLInputElement;
  const v = Number(input.value), { max } = SITUATION_LIMITS[key];
  if (!Number.isInteger(v) || v < 1 || v > max) {
    input.value = String(model.value.limits[key]);
    return void toast(`${label}填 1–${max} 的整数`, "error");
  }
  model.value.limits[key] = v;
}
</script>

<template>
  <div class="sit-form">
    <label class="field">
      <span>说明</span>
      <textarea v-model="model.note" class="textarea" rows="5" maxlength="2000" placeholder="这类事发生时你在意什么、要盯什么、什么时候告诉你。写意图，不用写步骤" />
      <span class="hint">处理者每一次都带着读；查某个平台的具体做法放在它的技能里，不写在这里。</span>
    </label>
    <div class="two">
      <div class="field"><span>处理者</span><UiSelect v-model="model.spec" :options="specOptions" :search-at="8" aria-label="处理者" /><span class="hint">每一次由它查、复查和写小结。</span></div>
      <div class="field"><span>空间</span><UiSelect v-model="model.spaceId" :options="spaceOptions" aria-label="空间" @change="model.teamFirstLook = false" /><span class="hint">每一次的事项和资料放在这里。</span></div>
    </div>
    <div class="field">
      <UiCheckbox v-model="model.byChat" switch size="sm" aria-label="按群分次">按群分次</UiCheckbox>
      <span class="hint">同一群的信号交给正在跟进的那一次。明确找别人的问题和跟帖默认让开。</span>
    </div>
    <div class="field">
      <span>这一次的群里</span>
      <UiSegmented v-model="model.reply" size="sm" aria-label="这一次的群里" :options="SITUATION_REPLY_OPTIONS" />
      <span class="hint">助手找到这一次对应的群后，把说明里要发到群里的内容发过去；不发时只私下告诉你。</span>
    </div>
    <div v-if="kindOn('answers')" class="field"><span>消息模板</span><TemplateSelect v-model="model.template" :spec="model.spec" /></div>
    <div v-if="kindOn('answers')" class="field"><span>文档模板</span><TemplateSelect v-model="model.docTemplate" use="document" :spec="model.spec" /></div>
    <div class="field">
      <span>上限</span>
      <div class="limits">
        <label class="limit"><span>同时进行</span><input class="input set-num" type="number" inputmode="numeric" min="1" :max="SITUATION_LIMITS.maxActive.max" aria-label="同时进行的上限（回）" :value="model.limits.maxActive" @change="setLimit('maxActive', $event, '同时进行')" /><span>回</span></label>
        <label class="limit"><span>每天新开</span><input class="input set-num" type="number" inputmode="numeric" min="1" :max="SITUATION_LIMITS.maxPerDay.max" aria-label="每天最多新开（回）" :value="model.limits.maxPerDay" @change="setLimit('maxPerDay', $event, '每天新开')" /><span>回</span></label>
        <label class="limit"><span>每一回先盯</span><input class="input set-num" type="number" inputmode="numeric" min="1" :max="SITUATION_LIMITS.windowMinutes.max" aria-label="每一回开始时盯多久（分钟）" :value="model.limits.windowMinutes" @change="setLimit('windowMinutes', $event, '每一回先盯')" /><span>分钟</span></label>
      </div>
      <span class="hint">同时进行的满了，新的一回开不出来。每来一条相关信号，窗口从那时起再顺延同样的时长；处理者也会按说明自己延长或提前结束。</span>
    </div>
    <div class="field">
      <span>你的快速通道</span>
      <FirstLookFields v-model="model.fast" where="situation" />
    </div>
    <div v-if="model.fast.firstLook" class="field">
      <UiCheckbox v-model="model.teamFirstLook" switch size="sm" aria-label="团队私卡" :disabled="!!teamUnavailable">团队私卡</UiCheckbox>
      <span class="hint">{{ teamUnavailable }}开启后，回复建议只给群里被 @ 的项目成员看。没人被点名、你也没接手的问题会跳过。</span>
      <span v-if="model.teamFirstLook" class="hint">只查成员能读的本项目资料，不跑你的预查。身份或权限不明、私卡发不出时就跳过，不会转给你或公开回复。</span>
    </div>
  </div>
</template>

<style scoped>
.sit-form {
  display: grid;
  gap: 14px;
  min-width: 0;
}
/* Side by side, the controls line up at the top: a field's hint sits under its own control. */
.two {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  align-items: start;
  gap: 12px;
}
.two > .field {
  align-content: start;
}
.two > * {
  min-width: 0;
}
.textarea {
  min-height: 0;
}
.limits {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 18px;
}
.limit {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  white-space: nowrap;
}
@media (max-width: 560px) {
  .two {
    grid-template-columns: 1fr;
  }
}
</style>
