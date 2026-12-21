<script setup lang="ts">
import UiSelect from "../../../ui/UiSelect.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import { choices, delivery, type Catalog, type Share } from "../lib/queries";
defineProps<{ data: Catalog }>();
const share = defineModel<Share>({ required: true });
</script>

<template>
  <div class="stack">
    <div class="field">允许哪些成员使用
      <UiSelect v-model="share.members" multiple aria-label="允许使用的成员" width="100%" :options="choices(data.members)" placeholder="选择成员" />
    </div>
    <div class="field">仅限这个群
      <UiSelect v-model="share.chat" width="100%" aria-label="允许使用的群" :options="choices(data.groups)" placeholder="选择飞书群" />
      <small class="muted">只有以上成员在这个群直接提问时才能用，包括群里的话题。</small>
    </div>
    <div class="field">每次查询前
      <UiSegmented v-if="data.lending === 'auto'" v-model="share.mode" aria-label="审批" :options="[{value:'confirm',label:'先问我'},{value:'auto',label:'直接查询'}]" />
      <span v-else class="muted">凭据出借设置要求每次先问你。</span>
    </div>
    <div class="field">谁能看到结果
      <UiSegmented v-model="share.audience" aria-label="查询结果" :options="['private','group'].map(value => ({value, label:delivery(value)}))" />
      <small :class="share.audience === 'group' ? 'warn-text' : 'muted'">{{ share.audience === 'private' ? '结果进入提问人的个人通知，群里的助手看不到字段值。' : '助手会看到选中的字段，可以在群里分析并回答。群内所有人都可能看到结果。' }}</small>
    </div>
    <div class="row wrap">
      <label class="field">有效天数<input v-model.number="share.days" class="input" type="number" min="1" max="365" /></label>
      <label class="field">每人每 24 小时最多<input v-model.number="share.limit" class="input" type="number" min="1" max="100" /></label>
    </div>
  </div>
</template>
<style scoped>
label { flex: 1; min-width: 115px; }
small { line-height: 1.6; }
</style>
