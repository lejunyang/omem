<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { MockJson } from "../../../shared/mock/mock-set";
import { jsonText } from "../../../shared/mock/panel/mock-view";

// 变体的响应体、补丁的 JSON 编辑：等宽、带行号；输入时校验，合法才交回去（不合法时草稿里还是上一份合法的值，
// 下面一行红字写第几行出错）。非 JSON 的响应体（纯文本）原样当字符串存：allowText 时不报错。
// 文本框按行数长高，外面的框统一滚动，行号和文字一起走；行号只画前 2000 行，再长的往后不画，免得撑出一大片 DOM。

const props = defineProps<{ modelValue: MockJson | undefined; label: string; allowText?: boolean; rows?: number; testid?: string }>();
const emit = defineEmits<{ change: [value: MockJson | undefined] }>();

const text = ref("");
const error = ref("");
/** 自己刚交出去的值：父组件回传时不重写文本（保留本人的格式和光标） */
let echoed: string | null = null;
watch(
  () => props.modelValue,
  (value) => {
    const next = typeof value === "string" && props.allowText ? value : jsonText(value);
    if (echoed !== null && echoed === JSON.stringify(value)) return;
    text.value = next;
    error.value = "";
  },
  { immediate: true }
);
const lineCount = computed(() => Math.min(2000, text.value.split("\n").length));

function onInput(value: string): void {
  text.value = value;
  if (!value.trim()) {
    error.value = "";
    echoed = JSON.stringify(undefined);
    emit("change", undefined);
    return;
  }
  try {
    const parsed = JSON.parse(value) as MockJson;
    error.value = "";
    echoed = JSON.stringify(parsed);
    emit("change", parsed);
  } catch (failure) {
    if (props.allowText) {
      error.value = "";
      echoed = JSON.stringify(value);
      emit("change", value);
      return;
    }
    const match = /position (\d+)/.exec((failure as Error).message);
    const line = match ? value.slice(0, Number(match[1])).split("\n").length : null;
    error.value = `不是合法的 JSON${line ? `：第 ${line} 行附近` : ""}（这一处没改进草稿）`;
  }
}

/** 格式化：重新排成两格缩进（不合法时不动） */
function format(): void {
  try {
    text.value = JSON.stringify(JSON.parse(text.value), null, 2);
    error.value = "";
  } catch {
    // 不合法的留着给本人改
  }
}
defineExpose({ format });
</script>

<template>
  <div class="mke-json" :class="{ 'is-bad': error }">
    <div class="mke-json-box">
      <pre class="mke-json-no" aria-hidden="true">{{ Array.from({ length: lineCount }, (_, i) => i + 1).join("\n") }}</pre>
      <textarea
        class="mke-json-text"
        spellcheck="false"
        :rows="Math.max(rows ?? 8, lineCount + 1)"
        :value="text"
        :aria-label="label"
        :aria-invalid="!!error"
        :data-testid="testid"
        @input="onInput(($event.target as HTMLTextAreaElement).value)"
      />
    </div>
    <p v-if="error" class="mke-json-error" role="alert">{{ error }}</p>
  </div>
</template>
