<script setup lang="ts">
import { computed, ref } from "vue";
import { elementLabel, expectLine, findingCopyText, type WalkFinding } from "../../shared/pick/walk";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import UiTextarea from "../../shared/ui/controls/UiTextarea.vue";

// 走查清单的一条（WalkPanel.vue 按规则分组后逐条放）：左边一道色条是级别（错误红、提醒暖、规范要改蓝），
// 第一行元素（选择器最后一段和元素文字），第二行期望 → 实际，第三行建议。
// 点整条选中：页面上框出元素（父组件做），下面展开忽略、提给原型、复制；悬停时页面上临时框一下。
// 忽略就地展开一个小表单：理由（可空），勾“记成例外”时理由必填（omem 那边同样要求）。
const props = defineProps<{ finding: WalkFinding; selected: boolean; missing: boolean; canProto: boolean }>();
const emit = defineEmits<{
  select: [];
  hover: [on: boolean];
  ignore: [note: string, exception: boolean, done: (error?: string) => void];
  reopen: [];
  proto: [done: (text: string, ok: boolean) => void];
}>();

const label = computed(() => elementLabel(props.finding));
const line = computed(() => expectLine(props.finding));
const ignoring = ref(false);
const note = ref("");
const exception = ref(false);
const saving = ref(false);
const message = ref<{ text: string; ok: boolean } | null>(null);
const copied = ref(false);
const needsNote = computed(() => exception.value && !note.value.trim());

function submitIgnore(): void {
  if (needsNote.value || saving.value) return;
  saving.value = true;
  emit("ignore", note.value, exception.value, (error) => {
    saving.value = false;
    if (error) message.value = { text: error, ok: false };
    else {
      ignoring.value = false;
      message.value = null;
    }
  });
}

function sendProto(): void {
  message.value = null;
  saving.value = true;
  emit("proto", (text, ok) => {
    saving.value = false;
    message.value = { text, ok };
  });
}

async function copy(): Promise<void> {
  await navigator.clipboard.writeText(findingCopyText(props.finding)).catch(() => undefined);
  copied.value = true;
  setTimeout(() => (copied.value = false), 1600);
}
</script>

<template>
  <li
    class="walk-item"
    :class="[`is-${finding.level}`, { 'is-selected': selected, 'is-ignored': finding.status === 'ignored' }]"
    :data-finding="finding.id"
    data-testid="walk-item"
    @mouseenter="emit('hover', true)"
    @mouseleave="emit('hover', false)"
  >
    <button class="walk-item-main" type="button" :aria-pressed="selected" :title="finding.sel" data-testid="walk-item-select" @click="emit('select')">
      <span class="walk-el">
        <code>{{ label.name }}</code>
        <span v-if="label.text" class="walk-el-text">「{{ label.text }}」</span>
      </span>
      <span v-if="line" class="walk-expect">{{ line }}</span>
      <span v-if="finding.fix" class="walk-fix">{{ finding.fix }}</span>
      <span v-if="finding.status === 'ignored' && finding.note" class="walk-fix">已忽略：{{ finding.note }}</span>
    </button>
    <div v-if="selected" class="walk-item-more">
      <p v-if="missing" class="walk-missing" role="status">页面上找不到这个元素了：页面可能变了，或它在关着的 Shadow DOM、跨域的内嵌页面里。</p>
      <p v-if="finding.src" class="walk-src">源码 <code>{{ finding.src }}</code></p>
      <form v-if="ignoring" class="walk-ignore" data-testid="walk-ignore-form" @submit.prevent="submitIgnore">
        <UiTextarea v-model="note" :rows="2" placeholder="为什么这里可以不改（记成例外时必填）" aria-label="忽略的理由" data-testid="walk-ignore-note" @submit="submitIgnore" />
        <div class="walk-ignore-row">
          <UiCheckbox v-model="exception" size="sm" data-testid="walk-ignore-exception">记成规范的例外</UiCheckbox>
          <span class="ui-grow" />
          <UiButton size="xs" variant="ghost" @click="ignoring = false">取消</UiButton>
          <UiButton size="xs" variant="primary" type="submit" :busy="saving" :disabled="needsNote" data-testid="walk-ignore-submit">忽略</UiButton>
        </div>
        <p v-if="exception" class="walk-hint">例外由能改规范的人在 omem 里确认后才生效。</p>
      </form>
      <div v-else class="walk-actions">
        <UiButton v-if="finding.status === 'ignored'" size="xs" @click="emit('reopen')">重新打开</UiButton>
        <UiButton v-else size="xs" data-testid="walk-ignore" @click="ignoring = true">忽略</UiButton>
        <UiButton v-if="canProto" size="xs" :busy="saving" data-testid="walk-proto" title="把这条问题连同元素记成原型的一条批注" @click="sendProto">提给原型</UiButton>
        <UiButton size="xs" variant="ghost" :icon="copied ? 'check' : 'copy'" data-testid="walk-copy" title="复制选择器、期望和实际" @click="copy">{{ copied ? "已复制" : "复制" }}</UiButton>
      </div>
      <p v-if="message" class="walk-message" :class="{ 'is-ok': message.ok }" role="status">{{ message.text }}</p>
    </div>
  </li>
</template>
