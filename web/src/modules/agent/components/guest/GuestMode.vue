<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { get } from "../../../../api";
import Icon from "../../../../ui/Icon.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { GUEST_COMMANDS, allowOf, blankGuest, declaredCommands, rowsOf, type AllowRow, type Guest, type GuestAllow } from "../../lib/guest-mode";

/**
 * 访客模式 of an Agent profile: the `guest` block (src/kernel/agent/prompt/guest-policy.ts). With it the
 * profile answers people in Feishu groups who are not omem users. `saved`: the stored profile already has
 * the block; the form cannot take it out (that is done in 原文). `owner`: only the owner sets which commands
 * may run and who approves them; others read them. `error`: the server's message when a save was refused.
 */
const props = defineProps<{ modelValue: Guest | undefined; saved: boolean; owner: boolean; error?: string }>();
const emit = defineEmits<{ "update:modelValue": [value: Guest | undefined] }>();

const on = computed(() => !!props.modelValue);
function toggle(v: boolean) {
  emit("update:modelValue", v ? blankGuest() : undefined);
}
function patch(p: Partial<Guest>) {
  if (props.modelValue) emit("update:modelValue", { ...props.modelValue, ...p });
}

// Commands a credential plugin declares; without any the command is typed and the server checks it on save.
const declared = ref<{ value: string; label: string; hint: string }[] | null>(null);
onMounted(async () => {
  try {
    const r = await get<{ credentials: { name: string; commands: string[] }[] }>("/api/credentials");
    declared.value = declaredCommands(r.credentials ?? []);
  } catch {
    declared.value = [];
  }
});
const commandOptions = (current: string) => {
  const list = declared.value ?? [];
  return current && !list.some((o) => o.value === current) ? [...list, { value: current, label: current, hint: "没有凭据插件声明" }] : list;
};

// Rows keep what is typed (a trailing space in the prefix); the profile gets the parsed list.
const rows = ref<AllowRow[]>(rowsOf(props.modelValue?.allow));
watch(() => props.modelValue?.allow, (allow) => {
  if (JSON.stringify(allow ?? []) !== JSON.stringify(allowOf(rows.value))) rows.value = rowsOf(allow);
});
function setRows(next: AllowRow[]) {
  rows.value = next;
  const allow = allowOf(next);
  if (!props.modelValue) return;
  const { allow: _drop, ...rest } = props.modelValue;
  emit("update:modelValue", allow.length || props.modelValue.allow ? { ...rest, allow } : rest);
}
const editRow = (i: number, p: Partial<AllowRow>) => setRows(rows.value.map((r, j) => (j === i ? { ...r, ...p } : r)));

const limit = (v: string) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : NaN;
};
const badLimit = computed(() => !!props.modelValue && (!(props.modelValue.perDay > 0) || !(props.modelValue.perChatDay > 0)));
const allowText = (a: GuestAllow) => [a.command, ...(a.lead ?? []).map((option) => `[${option}]`), ...(a.prefix ?? [])].join(" ");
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
        <span>能跑的命令</span>
        <template v-if="owner">
          <div v-for="(r, i) in rows" :key="i" class="allow-row">
            <UiSelect v-if="declared?.length" :model-value="r.command" :options="commandOptions(r.command)" placeholder="选命令" size="sm" :aria-label="`第 ${i + 1} 条的命令`" @change="(v) => editRow(i, { command: v as string })" />
            <input v-else class="input sm mono" :value="r.command" placeholder="命令名，如 acct" :aria-label="`第 ${i + 1} 条的命令`" @input="editRow(i, { command: ($event.target as HTMLInputElement).value })" />
            <input class="input sm mono" :value="r.prefix" placeholder="子命令前缀，可不填，如 user get" :aria-label="`第 ${i + 1} 条的子命令前缀`" @input="editRow(i, { prefix: ($event.target as HTMLInputElement).value })" />
            <button type="button" class="btn ghost sm icon" :aria-label="`移除第 ${i + 1} 条`" title="移除" @click="setRows(rows.filter((_, j) => j !== i))"><Icon name="x" :size="14" /></button>
            <label class="field allow-lead">
              <span>子命令前可带的参数</span>
              <input class="input sm mono" :value="r.lead" placeholder="--site= --json" :aria-label="`第 ${i + 1} 条的子命令前可带的参数`" @input="editRow(i, { lead: ($event.target as HTMLInputElement).value })" />
              <small class="hint">用空格分隔。参数名以 <code>=</code> 结尾表示要带一个值。</small>
            </label>
          </div>
          <div class="row wrap small">
            <button type="button" class="btn ghost sm" @click="setRows([...rows, { command: '', prefix: '', lead: '' }])"><Icon name="plus" :size="13" />加一条</button>
            <span v-if="declared && !declared.length" class="muted">还没有凭据插件声明命令，名字保存时由服务端核对。</span>
          </div>
        </template>
        <template v-else>
          <div v-if="modelValue.allow?.length" class="chips">
            <code v-for="a in modelValue.allow" :key="allowText(a)" class="chip">{{ allowText(a) }}</code>
          </div>
          <span v-else class="muted small">一条都没有</span>
        </template>
        <small class="hint">只读查询优先用本人的登录，本人没有可用登录时可用成员开放的登录。其余命令要审批，名单外的不能跑。不写子命令就允许全部子命令。</small>
      </div>

      <div class="field">
        <span>谁能批准</span>
        <UiSegmented v-if="owner" :model-value="modelValue.approver ?? 'owner'" size="sm" aria-label="谁能批准访客的命令" :options="[{ value: 'owner', label: '只有本人' }, { value: 'members', label: '本人和群里有登录的成员' }]" @change="(v) => patch({ approver: v as Guest['approver'] })" />
        <span v-else class="small">{{ modelValue.approver === "members" ? "本人和群里有登录的成员" : "只有本人" }}<span class="muted">（只有本人能改）</span></span>
        <small class="hint">{{ (modelValue.approver ?? "owner") === "members" ? "审批卡发到提问的群，谁批准就用谁的登录。" : "审批卡私发给本人。" }}</small>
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
.allow-row {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 3fr) auto;
  gap: 8px;
  align-items: center;
}
.allow-lead {
  grid-column: 1 / -2;
  grid-template-columns: subgrid;
  align-items: center;
}
.allow-lead .hint {
  grid-column: 1 / -1;
}
@media (max-width: 520px) {
  .allow-row {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .allow-row > :nth-child(2) {
    grid-column: 1;
    grid-row: 2;
  }
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.chip {
  background: var(--hover);
  border-radius: 999px;
  padding: 1px 10px;
  font-size: 12px;
  overflow-wrap: anywhere;
}
</style>
