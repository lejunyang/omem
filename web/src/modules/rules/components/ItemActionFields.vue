<script setup lang="ts">
import { onMounted, ref } from "vue";
import { get } from "../../../api";
import UiSelect from "../../../ui/UiSelect.vue";
import type { FlowFile } from "../../flows/lib/flow";
import type { Action } from "../lib/rule-model";

/** “建一件事项”和“开始流程”的设置：两种规则编辑页共用。 */
const props = defineProps<{ space?: string }>();
const emit = defineEmits<{ change: [] }>();
const action = defineModel<Extract<Action, { type: "create-item" | "start-flow" }>>({ required: true });
const flows = ref<{ value: string; label: string }[] | null>(null), error = ref("");
const set = (patch: { owner?: string } | { flow: string }) => { Object.assign(action.value, patch); emit("change"); };
async function load() {
  try {
    const { flows: all } = await get<{ flows: FlowFile[] }>("/api/flows");
    flows.value = all.flatMap(({ id, definition: d }) => (d && (!d.space || d.space === props.space) ? [{ value: id, label: d.name }] : []));
    error.value = "";
  } catch (e) { error.value = (e as Error).message; }
}
onMounted(() => { if (action.value.type === "start-flow") void load(); });
</script>

<template>
  <template v-if="action.type === 'create-item'">
    <div class="row wrap">
      <input v-model="action.title" class="input sm grow" maxlength="200" placeholder="事项标题，不填就用触发的标题" aria-label="事项标题" @input="emit('change')" />
      <input :value="action.owner ?? ''" class="input sm who" placeholder="归谁，不填归主人" aria-label="事项归谁" @input="e => set({ owner: (e.target as HTMLInputElement).value.trim() || undefined })" />
    </div>
    <small class="muted">直接建，不经过模型。事项归这条规则的空间，没选空间就归触发它的那个空间；说明里写上触发的内容。归谁写 omem 里的名字。</small>
  </template>
  <template v-else>
    <p v-if="error" class="err small" role="alert">没取到有哪些流程：{{ error }} <button type="button" class="btn ghost sm" @click="load">重试</button></p>
    <UiSelect v-else :model-value="action.flow" size="sm" width="240px" :disabled="!flows" :placeholder="flows ? '选一份流程' : '读取中…'" :options="flows ?? []" aria-label="流程" @update:model-value="v => set({ flow: String(v ?? '') })" />
    <small class="muted">开在前面刚建的事项上；没有建的，开在触发里带着的事项上。事项是别人的，先问他要不要开始。</small>
  </template>
</template>

<style scoped>
.grow { flex: 1 1 260px; min-width: 0; width: auto; }
.who { flex: 0 1 200px; min-width: 0; width: auto; }
</style>
