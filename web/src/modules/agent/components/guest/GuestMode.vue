<script setup lang="ts">
import { computed } from "vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { GUEST_COMMANDS, blankGuest, type Guest, type GuestAllow, type GuestLookup as Lookup } from "../../lib/guest-mode";
import GuestCommands from "./GuestCommands.vue";
import GuestLookup from "./GuestLookup.vue";

/**
 * 访客模式 of an Agent profile: the `guest` block (src/kernel/agent/prompt/guest-policy.ts). With it the
 * profile answers people in Feishu groups who are not omem users. `saved`: the stored profile already has
 * the block; the form cannot take it out (that is done in 原文). `owner`: only the owner sets which commands
 * may run and who approves them; others read them. `error`: the server's message when a save was refused.
 */
const props = defineProps<{ modelValue: Guest | undefined; saved: boolean; owner: boolean; error?: string; backends: Backend[]; skills: { value: string; label?: string; hint?: string }[] }>();
type Backend = InstanceType<typeof GuestLookup>["$props"]["backends"][number];
const emit = defineEmits<{ "update:modelValue": [value: Guest | undefined] }>();

const on = computed(() => !!props.modelValue);
function toggle(v: boolean) {
  emit("update:modelValue", v ? blankGuest() : undefined);
}
function patch(p: Partial<Guest>) {
  if (props.modelValue) emit("update:modelValue", { ...props.modelValue, ...p });
}

function setLookup(lookup: Lookup | undefined) {
  if (!props.modelValue) return;
  const { lookup: _drop, ...rest } = props.modelValue;
  emit("update:modelValue", lookup ? { ...rest, lookup } : rest);
}
function setAllow(allow: GuestAllow[]) {
  if (!props.modelValue) return;
  const { allow: _drop, ...rest } = props.modelValue;
  emit("update:modelValue", allow.length || props.modelValue.allow ? { ...rest, allow } : rest);
}

const limit = (v: string) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : NaN;
};
const badLimit = computed(() => !!props.modelValue && (!(props.modelValue.perDay > 0) || !(props.modelValue.perChatDay > 0)));
</script>

<template>
  <div class="guest-mode field">
    <UiCheckbox :model-value="on" switch @change="toggle">访客模式：在飞书群里回答不是 omem 用户的人</UiCheckbox>
    <small v-if="!on && saved" class="muted">保存后去掉访客配置。绑了这份档案的群，记得到群设置里解绑。</small>
    <small v-else-if="!on" class="muted">打开后，这份档案可以在群里用 <code>/guest 名称</code> 绑定，或由规则选中。</small>

    <div v-if="modelValue" class="panel">
      <p class="muted small lead">访客档案必须关掉完全访问，并在上面的 omem 工具里逐个列出工具；访客不能用的工具标成了不可选。</p>
      <p v-if="error" class="err small" role="alert">{{ error }}</p>

      <label class="field">
        <span>声明</span>
        <textarea class="input" rows="2" :value="modelValue.notice" placeholder="如：当前是访客模式。我会根据项目资料回答，请勿发送个人信息。" @input="patch({ notice: ($event.target as HTMLTextAreaElement).value })" />
        <small class="hint">加在这个群第一条回答的前面；留空就不加。</small>
      </label>
      <div class="field">
        <span>话题群里声明几次</span>
        <UiSegmented :model-value="modelValue.noticeEvery" size="sm" aria-label="话题群里声明几次" :options="[{ value: 'chat', label: '整个群一次' }, { value: 'topic', label: '每个话题一次' }]" @change="(v) => patch({ noticeEvery: v as Guest['noticeEvery'] })" />
      </div>

      <div class="field">
        <span>可用的斜杠指令</span>
        <UiSelect multiple :model-value="modelValue.commands" :options="GUEST_COMMANDS" placeholder="都不能用" aria-label="访客可用的斜杠指令" @change="(v) => patch({ commands: v as string[] })" />
        <small class="hint">名单外的指令，机器人直接回“不可用”。</small>
      </div>

      <div class="field">
        <span>提问上限</span>
        <div class="limits">
          <label class="limit">每人每天 <input class="input sm num" type="number" min="1" step="1" :value="modelValue.perDay" aria-label="每人每天的提问上限" @input="patch({ perDay: limit(($event.target as HTMLInputElement).value) })" /> 次</label>
          <label class="limit">每群每天 <input class="input sm num" type="number" min="1" step="1" :value="modelValue.perChatDay" aria-label="每群每天的回答上限" @input="patch({ perChatDay: limit(($event.target as HTMLInputElement).value) })" /> 次</label>
        </div>
        <small v-if="badLimit" class="err small">上限要填正整数</small>
        <small v-else class="hint">按服务时区零点重新计数；每人每小时的上限照样生效。</small>
      </div>

      <div class="field">
        <span>一次最多答多久</span>
        <label class="limit"><input class="input sm num" type="number" min="2" max="60" step="1" :value="modelValue.minutes" aria-label="一次最多答几分钟" @input="patch({ minutes: limit(($event.target as HTMLInputElement).value) })" /> 分钟</label>
        <small v-if="!(modelValue.minutes >= 2 && modelValue.minutes <= 60)" class="err small">填 2 到 60</small>
        <small v-else class="hint">到时间就停下，按已经查到的写答复，没查清的会写明还缺什么。等 AI 限额的时间也算在内。</small>
      </div>

      <GuestCommands :model-value="modelValue.allow" :owner="owner" @update:model-value="setAllow" />

      <GuestLookup :model-value="modelValue.lookup" :backends="backends" :skills="skills" @update:model-value="setLookup" />

      <div class="field">
        <span>谁能批准</span>
        <UiSegmented v-if="owner" :model-value="modelValue.approver ?? 'owner'" size="sm" aria-label="谁能批准访客的命令" :options="[{ value: 'owner', label: '只有本人' }, { value: 'members', label: '本人和群里有登录的成员' }]" @change="(v) => patch({ approver: v as Guest['approver'] })" />
        <span v-else class="small">{{ modelValue.approver === "members" ? "本人和群里有登录的成员" : "只有本人" }}<span class="muted">（只有本人能改）</span></span>
        <small v-if="modelValue.allow?.length && modelValue.allow.every((a) => a.readOnly)" class="hint">上面的命令都只能查询，不会发审批卡。</small>
        <small v-else class="hint">{{ (modelValue.approver ?? "owner") === "members" ? "审批卡发到提问的群，谁批准就用谁的登录。" : "审批卡私发给本人。" }}</small>
      </div>

      <div class="field">
        <span>群里有成员时</span>
        <UiSegmented :model-value="modelValue.whenMemberPresent ?? 'guest'" size="sm" aria-label="群里有 omem 成员时" :options="[{ value: 'guest', label: '仍按访客档案回答' }, { value: 'open', label: '交给主助手' }]" @change="(v) => patch({ whenMemberPresent: v as Guest['whenMemberPresent'] })" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.panel {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 12px 14px;
}
.panel :deep(.ui-seg) {
  justify-self: start;
  max-width: 100%;
}
.lead,
.err {
  margin: 0;
}
.err {
  color: var(--danger);
}
.limits {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 20px;
}
.limit {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  white-space: nowrap;
}
.num {
  width: 84px;
}
</style>
