<script setup lang="ts">
import { computed, ref } from "vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import Icon from "../../../ui/Icon.vue";
import CronEditor from "../../runs/components/CronEditor.vue";
import RuleConditions from "./RuleConditions.vue";
import type { Action, Rule } from "../lib/rule-model";
import ItemActionFields from "./ItemActionFields.vue";
import SectionPick from "../../wiki/components/outline/SectionPick.vue";
import { state } from "../../../store";
import { actions, events, fields, metricOps, newAction, newTrigger, ops, triggers } from "../lib/space-rule";
import { choices, newOwnAction, newOwnTrigger, ownActions, ownConditions, ownTriggers, type OwnOptions } from "../lib/own-rule";

/** 成员编辑规则：共享空间的规则，或自己的规则（传 `own`）。只列他能用的触发和动作。 */
const props = defineProps<{ own?: OwnOptions; ai?: boolean; drafting?: boolean }>();
const emit = defineEmits<{ draft: [] }>();
const form = defineModel<Rule>({ required: true });
const adding = ref<string | null>(null);
type Step = Parameters<typeof newAction>[0];
const step = (v: string): Action => (props.own ? newOwnAction(v as "notify", props.own) : newAction(v as Step));
const steps = computed(() => (props.own ? ownActions(props.own, !!props.ai) : actions));
/** 用 AI 的动作在权限收回以后仍显示名字。 */
const stepsFor = (a: Action) => (props.own && !steps.value.some((s) => s.value === a.type) ? ownActions(props.own, true) : steps.value);
const conditions = computed(() => props.own && ownConditions(props.own, form.value, state.spaces));
const kind = computed(() => props.own?.objectKinds.find((k) => k.kind === form.value.trigger.objectKind));
const judges = computed(() => [{ value: "code" as const, label: "按条件判断" }, { value: "code+ai" as const, label: "命中后由模型确认" }, { value: "ai" as const, label: "让模型按说明判断" }]
  .filter((j) => !props.own || props.ai || j.value === "code" || j.value === form.value.judge));
function changeEvent(event: Rule["trigger"]["event"]) {
  if (event === form.value.trigger.event) return;
  form.value.trigger = props.own ? newOwnTrigger(event) : newTrigger(event);
  form.value.conditions = null;
  // Only a group message has a group to reply in.
  for (const a of form.value.actions) if (props.own && a.type === "agent" && event !== "message") a.reply = "none";
}
function move(i: number) {
  const list = form.value.actions;
  list.splice(i - 1, 0, ...list.splice(i, 1));
}
const replies = [{ value: "none", label: "只告诉我" }, { value: "draft", label: "先给我看草稿" }, { value: "auto", label: "由机器人在群里回" }];
const REPLY_HINT: Record<string, string> = {
  none: "结论只发给你，群里看不到。",
  draft: "写好要在群里说的话先给你看，你点了才由机器人发到群里。",
  auto: "由机器人回在那条消息下面。已经有人在答的，不再在群里发，只把结论给你。",
};
const docLinks = (text: string) => text.split(/\s+/).filter(Boolean);
</script>

<template>
  <p v-if="own" class="muted small">在你看得到的事上触发，用你自己的额度，结果只给你。保存就生效，不用主人确认。</p>
  <p v-else class="muted small">规则只在当前空间生效。启用规则或修改正在运行的规则后，需要主人重新确认。</p>
  <label class="field"><span>说明</span><textarea v-model="form.description" class="textarea" maxlength="2000" rows="2" :placeholder="own && ai ? '用一句话说清什么时候做什么，例如：测试群里有人说线上报错，先让助手查一下再告诉我' : '说明触发时要做什么，留空沿用规则名'" /></label>
  <div v-if="own && ai" class="row"><button type="button" class="btn sm" :disabled="drafting || !form.description.trim()" @click="emit('draft')"><Icon name="sparkles" :size="13" />{{ drafting ? "生成中…" : "按说明生成" }}</button><small class="muted">生成后先核对，保存才生效。</small></div>
  <section class="block">
    <div class="block-head"><h3>什么时候</h3>
      <UiSelect :model-value="form.trigger.event" :options="own ? ownTriggers : triggers" size="sm" aria-label="触发方式" @change="changeEvent" />
    </div>
    <CronEditor v-if="form.trigger.event === 'schedule'" :model-value="form.trigger.cron ?? ''" @change="v => form.trigger.cron = v" />
    <template v-else>
      <UiSelect v-if="form.trigger.event === 'omem'" :model-value="form.trigger.omemTypes ?? []" multiple @update:model-value="v => form.trigger.omemTypes = v" :options="own ? own.omemTypes.map(t => ({ value: t.type, label: t.label })) : events" aria-label="事件" />
      <template v-if="own">
        <small v-if="form.trigger.event === 'message'" class="muted">你和机器人都在的群里的新消息。私聊、你进群以前的消息和主人设成仅私下的群不算。</small>
        <small v-else-if="form.trigger.event === 'omem'" class="muted">运行、评审和交办只看你自己的；事项、流程和指标看你看得到的。</small>
        <textarea v-else-if="form.trigger.event === 'doc'" :value="(form.trigger.docs ?? []).join('\n')" class="textarea" rows="2" aria-label="看哪些文档" placeholder="只看这些文档：飞书链接一行一个，不填就是收进 omem 的、你能读的文档" @change="e => { const links = docLinks((e.target as HTMLTextAreaElement).value); form.trigger.docs = links.length ? links : undefined; }" />
        <div v-else-if="form.trigger.event === 'object'" class="row wrap">
          <UiSelect :model-value="form.trigger.objectKind ?? ''" size="sm" :options="[{ value: '', label: '所有对象' }, ...own.objectKinds.map(k => ({ value: k.kind, label: k.label }))]" aria-label="对象类型" @change="v => { form.trigger.objectKind = v || undefined; form.trigger.objectStatuses = undefined; }" />
          <UiSelect v-if="kind" :model-value="form.trigger.objectStatuses ?? []" multiple size="sm" placeholder="变成任何状态" :options="Object.entries(kind.statuses).map(([value, label]) => ({ value, label }))" aria-label="变成什么状态" @update:model-value="v => form.trigger.objectStatuses = v.length ? v : undefined" />
          <small class="muted">只看你看得到的事项上挂着的对象。</small>
        </div>
      </template>
      <p class="small muted">切换触发方式会清空原有条件。</p>
      <RuleConditions v-if="conditions" :key="form.trigger.event" v-model="form.conditions" structured-only v-bind="conditions" :ops="ops" :field-ops="metricOps" />
      <RuleConditions v-else :key="form.trigger.event" v-model="form.conditions" structured-only :fields="fields[form.trigger.event]" :ops="ops" :field-ops="metricOps" />
      <template v-if="own && form.trigger.event === 'message'">
        <label class="row small">命中后等<input v-model.number="form.trigger.waitMinutes" type="number" min="0" max="1440" class="input sm num" aria-label="等待分钟" />分钟再处理</label>
        <div class="row wrap">
          <UiCheckbox v-model="form.trigger.unless" value="owner-engaged" size="sm">我已在这段讨论里就跳过</UiCheckbox>
          <UiCheckbox v-model="form.trigger.unless" value="answered" size="sm">已有人回复就跳过</UiCheckbox>
          <UiCheckbox :model-value="form.trigger.once === 'chat'" size="sm" @change="v => form.trigger.once = v ? 'chat' : 'event'">每个群只一次</UiCheckbox>
        </div>
      </template>
    </template>
    <UiSelect v-if="judges.length > 1" v-model="form.judge" size="sm" aria-label="判断方式" :options="judges" />
  </section>
  <section class="block">
    <div class="block-head"><h3>按顺序做什么</h3></div>
    <div v-for="(a, i) in form.actions" :key="i" class="action">
      <div class="row wrap">
        <UiSelect :model-value="a.type" :options="stepsFor(a)" size="sm" aria-label="动作" @change="v => form.actions[i] = step(v)" />
        <span class="spacer" />
        <button v-if="i" class="btn ghost sm" @click="move(i)">上移</button>
        <button v-if="form.actions.length > 1" class="btn ghost sm icon" aria-label="移除动作" @click="form.actions.splice(i, 1)"><Icon name="x" :size="14" /></button>
      </div>
      <UiCheckbox v-if="a.type === 'notify' && own" :model-value="!!a.quiet" size="sm" @change="v => a.quiet = v || undefined">只记进 omem 的通知列表，不推送</UiCheckbox>
      <UiCheckbox v-else-if="a.type === 'notify'" v-model="a.urgent" size="sm">紧急，夜间也推送</UiCheckbox>
      <label v-else-if="a.type === 'delay'" class="row small">等待<input v-model.number="a.minutes" type="number" min="1" max="10080" class="input sm num" />分钟</label>
      <textarea v-else-if="a.type === 'check'" v-model="a.question" class="textarea" rows="2" aria-label="判断问题" placeholder="模型判断为“是”时，继续做后面的动作" />
      <template v-else-if="a.type === 'agent'">
        <textarea v-model="a.task" class="textarea" rows="2" :aria-label="own ? '助手的任务' : '主助手的任务'" :placeholder="own ? '要做什么，触发的内容会自动附上' : '要做什么，结论只告诉主人'" />
        <template v-if="own">
          <template v-if="form.trigger.event === 'message'">
            <UiSegmented v-model="a.reply" size="sm" :options="replies" aria-label="结论给谁" />
            <small class="muted">{{ REPLY_HINT[a.reply] }}</small>
          </template>
          <div v-if="own.spaces.length > 1" class="row small"><span class="nowrap">放在</span><UiSelect :model-value="a.space ?? own.spaces[0].id" size="sm" :options="choices(own.spaces)" aria-label="放在哪个空间" @change="v => a.space = v === own!.spaces[0].id ? undefined : v" /></div>
        </template>
        <SectionPick :model-value="a.section" of="这条规则" @update:model-value="v => a.section = v || undefined" />
      </template>
      <UiSelect v-else-if="a.type === 'context'" v-model="a.context" size="sm" :options="choices(own?.contexts ?? [])" aria-label="哪个关注" />
      <ItemActionFields v-else-if="a.type === 'create-item' || a.type === 'start-flow'" :model-value="a" :space="form.spaceId" />
    </div>
    <UiSelect v-if="form.actions.length < 8" v-model="adding" size="sm" :options="steps" placeholder="＋ 添加动作" aria-label="添加动作" @change="v => { if (v) form.actions.push(step(v)); adding = null; }" />
  </section>
</template>

<style scoped src="../styles/rules.css"></style>
<style scoped>
.nowrap {
  flex: none;
}
</style>
