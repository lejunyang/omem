<script setup lang="ts">
import UiSelect from "../../../ui/UiSelect.vue";
import { useSourceModels } from "../lib/member-sources";
const props = defineProps<{ backend?: string; modelValue?: string; empty?: string; size?: "md" | "sm" }>();
const emit = defineEmits<{ change: [value: string] }>();
const { binding, options, message, needsCredential, list, phase, refresh } = useSourceModels(() => props.backend);

</script>
<template>
  <div class="stack tight source-model">
    <UiSelect :model-value="modelValue ?? ''" :options="options(modelValue, empty || '后端默认')" :disabled="!list.length" :size="size" aria-label="模型" @change="v => emit('change', v)" />
    <span v-if="message || !binding" class="small muted" role="status">{{ message || "模型来源暂不可用" }}</span>
    <RouterLink v-if="binding && needsCredential" :to="{ path: '/account', query: { credential: binding.source.credentialKind } }" class="small">去账号页连接</RouterLink>
    <button v-if="binding?.source.enabled && binding.source.runtimes[binding.runtime].enabled" type="button" class="btn ghost sm refresh" :disabled="phase === 'loading'" @click="refresh">刷新我的模型</button>
  </div>
</template>
<style scoped>
.source-model { min-width: 0; } .refresh { align-self: flex-start; }
</style>
