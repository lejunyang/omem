<script setup lang="ts">
import { computed, ref } from "vue";
import { put } from "../../../api";
import UiSelect from "../../../ui/UiSelect.vue";
import { toast } from "../../../store";
import type { AssistView } from "../lib/member-assist";

/**
 * A member's own quiet hours for 团队线问进度 (`self.quietStart` / `self.quietEnd` of GET/PUT /api/me/assist,
 * src/kernel/identity/member-assist.ts), on the account page: in these hours the bot does not come to ask
 * them about progress. Either end not set follows the instance's quiet hours; null goes back to it.
 */
const props = defineProps<{ assist: AssistView }>();
const emit = defineEmits<{ update: [view: AssistView] }>();

type Key = "quietStart" | "quietEnd";
const hours = [{ value: null as number | null, label: "跟默认" }, ...Array.from({ length: 24 }, (_, h) => ({ value: h as number | null, label: `${h} 点` }))];
const start = computed(() => props.assist.self.quietStart ?? null);
const end = computed(() => props.assist.self.quietEnd ?? null);
const own = computed(() => start.value !== null || end.value !== null);
const hint = computed(() => {
  if (start.value !== null && end.value !== null) {
    return start.value === end.value ? "开始和结束是同一个钟点：这样等于不设时段。" : `${start.value} 点到${start.value > end.value ? "第二天 " : ""}${end.value} 点不来问你，过了这段再问。`;
  }
  return own.value ? "没设的那一头按默认的免打扰时段。" : "现在按默认的免打扰时段。团队线问进度时，这段时间里不来找你。";
});

const busy = ref(false);
async function save(patch: Partial<Record<Key, number | null>>, note: string) {
  if (busy.value) return;
  busy.value = true;
  try {
    emit("update", await put<AssistView>("/api/me/assist", patch));
    toast(note, "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}
const pick = (key: Key, v: number | null) => void save({ [key]: v }, v === null ? "这一头改回默认了" : "改好了");
</script>

<template>
  <div class="row wrap feature quiet">
    <div class="stack tight">
      <span>这段时间不来问我进度</span>
      <span class="muted small">{{ hint }}</span>
    </div>
    <span class="spacer" />
    <span class="row hours">
      <UiSelect :model-value="start" size="sm" :options="hours" :disabled="busy" aria-label="从几点开始不来问" width="96px" @change="(v) => pick('quietStart', v as number | null)" />
      <span class="small muted">到</span>
      <UiSelect :model-value="end" size="sm" :options="hours" :disabled="busy" aria-label="到几点为止" width="96px" @change="(v) => pick('quietEnd', v as number | null)" />
      <button v-if="own" type="button" class="btn ghost sm" :disabled="busy" @click="save({ quietStart: null, quietEnd: null }, '改回默认的免打扰时段')">恢复默认</button>
    </span>
  </div>
</template>

<style scoped>
.quiet { border-top: 1px solid var(--line); padding-top: 6px; gap: 8px; min-width: 0; }
.tight { gap: 2px; }
.hours { gap: 6px; align-items: center; flex-wrap: wrap; }
</style>
