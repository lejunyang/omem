<script setup lang="ts">
import { ref } from "vue";
import { checkHostPattern } from "../shared/host-patterns";
import UiButton from "../shared/ui/controls/UiButton.vue";
import UiInput from "../shared/ui/controls/UiInput.vue";

// 一份主机模式名单的增删（管理页里“允许助手使用的站点”“排除的站点”两处）：每行一个模式和「移除」，
// 下面一个输入框和「加上」。格式校验在 shared/host-patterns.ts，只收主机，不收协议和路径；不合格的就地说明原因。
// disabled：名单暂时不起作用（例如「这一页」打开了“所有网站都查”），整块置灰、不能改，名单本身保留。
const props = defineProps<{ items: string[]; label: string; empty: string; describe?: (pattern: string) => string; testid: string; disabled?: boolean }>();
const emit = defineEmits<{ change: [items: string[]] }>();
const draft = ref("");
const error = ref("");

function add(): void {
  const check = checkHostPattern(draft.value);
  if (!check.ok) {
    error.value = check.error;
    return;
  }
  if (props.items.includes(check.pattern)) {
    error.value = `${check.pattern} 已经在名单里了`;
    return;
  }
  error.value = "";
  draft.value = "";
  emit("change", [...props.items, check.pattern]);
}

function remove(pattern: string): void {
  emit("change", props.items.filter((item) => item !== pattern));
}
</script>

<template>
  <div class="adm-hosts" :class="{ 'is-disabled': disabled }" :data-testid="testid" :aria-disabled="disabled || undefined">
    <ul v-if="items.length" class="adm-host-list" :aria-label="label">
      <li v-for="pattern in items" :key="pattern" class="adm-host" :class="{ 'is-plain': !describe }" :data-testid="`${testid}-item`">
        <span class="adm-host-pat">{{ pattern }}</span>
        <span v-if="describe" class="adm-host-what">{{ describe(pattern) }}</span>
        <UiButton size="xs" variant="danger" :disabled="disabled" :aria-label="`移除 ${pattern}`" @click="remove(pattern)">移除</UiButton>
      </li>
    </ul>
    <p v-else class="adm-none">{{ empty }}</p>
    <form class="adm-host-add" @submit.prevent="add">
      <UiInput v-model="draft" mono placeholder="主机模式，例如 *.example.test" :aria-label="`加进${label}`" :aria-invalid="error ? 'true' : undefined" :disabled="disabled" :data-testid="`${testid}-input`" @update:model-value="error = ''" />
      <UiButton type="submit" :disabled="disabled" :data-testid="`${testid}-add`">加上</UiButton>
    </form>
    <p v-if="error" class="adm-error" role="alert" :data-testid="`${testid}-error`">{{ error }}</p>
  </div>
</template>

<style>
.adm-hosts {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.adm-hosts.is-disabled {
  opacity: 0.55;
}
.adm-host-list {
  display: grid;
  margin: 0;
  padding: 0;
  list-style: none;
}
.adm-host {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr) auto;
  gap: 12px;
  align-items: center;
  min-width: 0;
  padding: 8px 0;
  border-top: 1px solid var(--line);
}
.adm-host.is-plain {
  grid-template-columns: minmax(0, 1fr) auto;
}
.adm-host:first-child {
  border-top: 0;
}
.adm-host-pat {
  min-width: 0;
  font-family: var(--mono);
  font-size: 13px;
  overflow-wrap: anywhere;
}
.adm-host-what {
  min-width: 0;
  color: var(--muted);
  font-size: 12.5px;
}
.adm-host-add {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.adm-host-add .ui-input-wrap {
  flex: 1 1 200px;
  max-width: 340px;
}
.adm-error {
  color: var(--danger);
  font-size: 12px;
}
@media (max-width: 760px) {
  .adm-host {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .adm-host-what {
    grid-row: 2;
    grid-column: 1 / -1;
  }
}
</style>
