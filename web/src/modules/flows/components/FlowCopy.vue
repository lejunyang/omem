<script setup lang="ts">
import { computed, ref } from "vue";
import { post } from "../../../api";
import { state } from "../../../store";
import UiSelect from "../../../ui/UiSelect.vue";
import { editableSpaces } from "../lib/team";

/** 把一份通用流程复制给自己的团队改：记下从哪来，之后两份各改各的。 */
const props = defineProps<{ from: string; name: string; taken: string[] }>();
/** `ask`：里面有插件执行的阶段，要主人批准才会有。 */
const emit = defineEmits<{ copied: [r: { id: string; ask?: string }]; cancel: [] }>();
const spaces = computed(() => editableSpaces().map((s) => ({ value: s.id, label: s.name })));
const first = spaces.value.find((s) => s.value === state.space)?.value ?? spaces.value[0]?.value ?? "";
const space = ref(first), name = ref(props.name), id = ref(`${props.from}-${first}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 48)), busy = ref(false), error = ref("");
const taken = computed(() => props.taken.includes(id.value.trim()));
async function copy() {
  busy.value = true; error.value = "";
  try {
    const r = await post<{ askId?: string }>(`/api/flows/${encodeURIComponent(props.from)}/copy`, { space: space.value, id: id.value.trim(), name: name.value.trim() });
    emit("copied", { id: id.value.trim(), ask: r.askId });
  } catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; }
}
</script>

<template>
  <form class="copy" @submit.prevent="copy">
    <p class="small">复制出来的归团队，改它不影响原来这份。原来这份以后改了什么，在复制出来的那份上看得到，不会自己合过去。</p>
    <div class="pair">
      <div class="field"><span>给哪个空间</span><UiSelect v-model="space" aria-label="给哪个空间" :options="spaces" width="100%" /></div>
      <label class="field"><span>叫什么</span><input v-model="name" class="input" maxlength="200" /></label>
      <label class="field"><span>编号</span><input v-model="id" class="input mono" maxlength="48" pattern="[a-z0-9][a-z0-9\-]*" title="小写字母、数字和连字符" /></label>
    </div>
    <p v-if="taken || error" class="err small" role="alert">{{ error || "这个编号已经有一份流程在用，换一个。" }}</p>
    <div class="acts"><button type="submit" class="btn primary sm" :disabled="busy || taken || !space || !id.trim() || !name.trim()">复制</button><button type="button" class="btn ghost sm" :disabled="busy" @click="emit('cancel')">取消</button></div>
  </form>
</template>

<style scoped>
.copy { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; max-width: 680px; padding: 12px 14px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); }
.copy p { margin: 0; line-height: 1.6; }
.pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px; }
.field { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; }
.field > span { font-size: 12.5px; color: var(--ink-2); }
.mono { font-family: var(--mono); font-size: 12.5px; }
.acts { display: flex; gap: 6px; }
.err { color: var(--danger); }
</style>
