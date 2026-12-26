<script setup lang="ts">
import { ref } from "vue";
import { fmtTime } from "../../../../store";
import { restorePages, type Shelved } from "../../lib/shelf";

/** 打开的这页收起了：什么时候、为什么，能写的人可以恢复。 */
const props = defineProps<{ space: string; slug: string; shelved: Shelved; editable: boolean }>();
const emit = defineEmits<{ restored: [] }>();
const busy = ref(false);
async function restore() {
  busy.value = true;
  if (await restorePages(props.space, [props.slug])) emit("restored");
  busy.value = false;
}
</script>

<template>
  <div class="note" role="status">
    <p><strong>这页收起了</strong><span class="small muted">{{ fmtTime(shelved.at, false) }} · {{ shelved.why }}</span></p>
    <button v-if="editable" type="button" class="btn sm" :disabled="busy" @click="restore">{{ busy ? "正在恢复…" : "恢复" }}</button>
  </div>
</template>

<style scoped>
.note { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; margin: 12px 0 16px; padding: 10px 14px; border-radius: 8px; background: var(--sunken); }
.note p { display: grid; flex: 1 1 220px; gap: 2px; margin: 0; min-width: 0; overflow-wrap: anywhere; }
</style>
