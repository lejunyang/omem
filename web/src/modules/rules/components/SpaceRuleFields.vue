<script setup lang="ts">
import { ref } from "vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import Icon from "../../../ui/Icon.vue";
import CronEditor from "../../runs/components/CronEditor.vue";
import RuleConditions from "./RuleConditions.vue";
import type { Rule } from "../lib/rule-model";
import ItemActionFields from "./ItemActionFields.vue";
import { actions, events, fields, metricOps, newAction, newTrigger, ops, triggers } from "../lib/space-rule";

const form = defineModel<Rule>({ required: true });
const adding = ref<typeof actions[number]["value"] | null>(null);
function changeEvent(event: Rule["trigger"]["event"]) {
  if (event === form.value.trigger.event) return;
  form.value.trigger = newTrigger(event);
  form.value.conditions = null;
}
function move(i: number) {
  const list = form.value.actions;
  list.splice(i - 1, 0, ...list.splice(i, 1));
}
</script>

<template>
  <p class="muted small">规则只在当前空间生效。启用规则或修改正在运行的规则后，需要主人重新确认。</p>
  <label class="field"><span>说明</span><textarea v-model="form.description" class="textarea" maxlength="2000" rows="2" placeholder="说明触发时要做什么，留空沿用规则名" /></label>
  <section class="block">
    <div class="block-head"><h3>什么时候</h3>
      <UiSelect :model-value="form.trigger.event" :options="triggers" size="sm" aria-label="触发方式" @change="changeEvent" />
    </div>
    <CronEditor v-if="form.trigger.event === 'schedule'" :model-value="form.trigger.cron ?? ''" @change="v => form.trigger.cron = v" />
    <template v-else>
      <UiSelect v-if="form.trigger.event === 'omem'" :model-value="form.trigger.omemTypes ?? []" multiple @update:model-value="v => form.trigger.omemTypes = v" :options="events" aria-label="事件" />
      <p class="small muted">切换触发方式会清空原有条件。</p>
      <RuleConditions :key="form.trigger.event" v-model="form.conditions" structured-only :fields="fields[form.trigger.event]" :ops="ops" :field-ops="metricOps" />
    </template>
    <UiSelect v-model="form.judge" size="sm" aria-label="判断方式" :options="[{ value: 'code', label: '按条件判断' }, { value: 'code+ai', label: '命中后由模型确认' }, { value: 'ai', label: '让模型按说明判断' }]" />
  </section>
  <section class="block">
    <div class="block-head"><h3>按顺序做什么</h3></div>
    <div v-for="(a, i) in form.actions" :key="i" class="action">
      <div class="row wrap">
        <UiSelect :model-value="a.type" :options="actions" size="sm" aria-label="动作" @change="v => form.actions[i] = newAction(v as typeof actions[number]['value'])" />
        <span class="spacer" />
        <button v-if="i" class="btn ghost sm" @click="move(i)">上移</button>
        <button v-if="form.actions.length > 1" class="btn ghost sm icon" aria-label="移除动作" @click="form.actions.splice(i, 1)"><Icon name="x" :size="14" /></button>
      </div>
      <UiCheckbox v-if="a.type === 'notify'" v-model="a.urgent" size="sm">紧急，夜间也推送</UiCheckbox>
      <label v-else-if="a.type === 'delay'" class="row small">等待<input v-model.number="a.minutes" type="number" min="1" max="10080" class="input sm num" />分钟</label>
      <textarea v-else-if="a.type === 'check'" v-model="a.question" class="textarea" rows="2" aria-label="判断问题" placeholder="模型判断为“是”时，继续做后面的动作" />
      <textarea v-else-if="a.type === 'agent'" v-model="a.task" class="textarea" rows="2" aria-label="主助手的任务" placeholder="要做什么，结论只告诉主人" />
      <ItemActionFields v-else-if="a.type === 'create-item' || a.type === 'start-flow'" :model-value="a" :space="form.spaceId" />
    </div>
    <UiSelect v-if="form.actions.length < 8" v-model="adding" size="sm" :options="actions" placeholder="＋ 添加动作" aria-label="添加动作" @change="v => { if (v) form.actions.push(newAction(v)); adding = null; }" />
  </section>
</template>

<style scoped src="../styles/rules.css"></style>
